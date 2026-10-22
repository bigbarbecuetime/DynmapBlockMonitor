"""GPU (torch) version of boxhmm.py: same model, one process, players batched.

The CPU is shared with other work, so everything heavy runs on CUDA and the host
side stays single-threaded. Data loading, sessions, sensors and scoring are reused
from boxhmm.py; this file replaces the per-step grid arithmetic.

usage: python boxhmm_gpu.py FEED.npz DATA_DIR CALIBRATION_CSV [--em N] [--lag S]
                            [--only-cal] [--save S.npz] [--load S.npz] [--tracks T.csv]
"""
import argparse, csv, math, os, time
from datetime import datetime, timezone
import numpy as np
import torch
import torch.nn.functional as F

import boxhmm as bh
from boxhmm import R, DT, ts, iso

torch.set_num_threads(1)
DEV = torch.device('cuda')
LOGIN_STAY = bh.LOGIN_STAY
MODEL = 'union'
TEMPER = 1.0        # <1 flattens the likelihood: renders are not independent given the boxes
EXITS = None        # world (2*WORLD)^2 map: expected ELSEWHERE -> grid arrivals (portals)
EDIT = 0.0          # per-step render rate of the 3x3 chunks around a player from their own edits
EDIT_HI = 0.0       # the same for a render the pixel-diff classifier calls an edit
EDIT_ON = False
RING = 0.0          # sensor rate in the Chebyshev-11 ring, as a fraction of the chunk's q
FOLLOW = 0.0        # share of a jump that lands where the other online players are
GEN = 0.0           # P(first render of a chunk in a step | a player within R_GEN); 0 = off
R_GEN = 12          # generation reaches view distance + 2 (p263 truth: 261 events at exactly 12)
LINKS = {}          # (session start, name, step of a logout) -> that name's next login posterior
LINK_LAG = 4        # steps after a login at which its posterior is taken for LINKS
HOMES = {}          # name -> (cx, cz, w) world occupancy from the previous pass
# Render delay, tick -> tile, from clean edges on elgeis: first render after a login to
# an empty server p10/p50/p90 24/40/87 s, last render after the last logout 6/24/84 s.
SOFT = [(25.0, 0.3), (45.0, 0.45), (75.0, 0.25)]


def build_links(sessions, logins):
    """logins: [(time, name, sparse posterior)] -> LINKS for every logout in sessions."""
    import bisect
    from collections import defaultdict
    by = defaultdict(list)
    for t, n, sp in sorted(logins, key=lambda x: x[0]):
        by[n].append((t, sp))
    LINKS.clear()
    for S in sessions:
        for n, al in S.alive.items():
            if n.startswith('?') or n not in by:
                continue
            times = [t for t, _ in by[n]]
            for k in np.nonzero(al & ~np.append(al[1:], False))[0].tolist():
                j = bisect.bisect_left(times, S.a + (k + 1) * DT)
                if j < len(times):
                    LINKS[(S.a, n, k)] = by[n][j][1]


def build_homes(sessions, r=2):
    """Per-name occupancy from every MAP track point, weighted by confidence and
    spread over a (2r+1)^2 neighbourhood."""
    from collections import defaultdict
    acc = defaultdict(lambda: defaultdict(float))
    for S in sessions:
        for n, tr in S.track.items():
            if n.startswith('?') or not len(tr):
                continue
            w = tr[:, 3] * (1 - tr[:, 4])
            for cx, cz, wi in zip(tr[:, 1].astype(int), tr[:, 2].astype(int), w):
                if wi > 0.05:
                    acc[n][(cx, cz)] += wi
    out = {}
    for n, d in acc.items():
        sp = defaultdict(float)
        for (cx, cz), wi in d.items():
            for dx in range(-r, r + 1):
                for dz in range(-r, r + 1):
                    sp[(cx + dx, cz + dz)] += wi
        k = np.array(list(sp.keys()), np.int32)
        v = np.array(list(sp.values()), np.float32)
        out[n] = (k[:, 0], k[:, 1], v / v.sum())
    return out


def tbox(x, r):
    """Sum over the (2r+1)^2 square around each cell, zero outside. x: (B, H, W)."""
    k = 2 * r + 1
    y = F.avg_pool2d(x.unsqueeze(1), (k, 1), stride=1, padding=(r, 0), count_include_pad=True)
    y = F.avg_pool2d(y, (1, k), stride=1, padding=(0, r), count_include_pad=True)
    return y.squeeze(1) * (k * k)


class Motion(bh.Motion):
    """X: where a player leaving ELSEWHERE lands, (H, W) summing to 1 (portals);
    None = uniform. Fo: (P, H, W), each summing to 1 -- where the OTHER online players
    are. A share FOLLOW of every jump lands there: people travel together, teleport to
    each other and take portals as a group. Without it a player whose box sits inside a
    friend's has no evidence of their own, and when the group moves they are left to
    drift to some barren spot (p263: 93% of points had a track in place, 33% the name)."""

    def step(self, a, e, X=None, Fo=None):
        s = a.sum((1, 2))
        G = a.shape[1] * a.shape[2]
        f = FOLLOW if Fo is not None else 0.0
        p = self.stay * a + self.wander * tbox(a, 1) / 9 + self.run * tbox(a, 10) / 441 \
            + ((1 - f) * self.tele * s / G)[:, None, None]
        if f > 0:
            p = p + (f * self.tele * s)[:, None, None] * Fo
        p = p + (self.back * e)[:, None, None] * (X[None] if X is not None else 1.0 / G)
        return p, e * (1 - self.back) + self.out * s

    def back_step(self, v, ve, X=None, Fo=None):
        sv = v.sum((1, 2))
        G = v.shape[1] * v.shape[2]
        f = FOLLOW if Fo is not None else 0.0
        tv = (1 - f) * sv / G + (f * (v * Fo).sum((1, 2)) if f > 0 else 0.0)
        nb = self.stay * v + self.wander * tbox(v, 1) / 9 + self.run * tbox(v, 10) / 441 \
            + (self.tele * tv + self.out * ve)[:, None, None]
        xv = (v * X[None]).sum((1, 2)) if X is not None else sv / G
        return nb, (1 - self.back) * ve + self.back * xv


def follow_density(a, on):
    """For each player, the other online players' position mass, normalised (P, H, W).
    A player alone gets uniform (so the follow share falls back to a plain jump)."""
    P, H, W = a.shape
    m = a * on[:, None, None]
    tot = m.sum(0, keepdim=True)
    o = tot - m
    s = o.sum((1, 2), keepdim=True)
    return torch.where(s > 1e-6, o / s.clamp(min=1e-12), torch.full_like(o, 1.0 / (H * W)))


class GSession:
    """GPU-side view of a boxhmm.Session."""

    def __init__(self, S, q, b):
        self.S = S
        self.names = list(S.players)
        self.P = len(self.names)
        self.q = torch.tensor(q, dtype=torch.float32, device=DEV)
        self.S0 = tbox(torch.log1p(-self.q)[None], R)[0]
        self.hz = torch.tensor(S.hz, dtype=torch.long, device=DEV)
        self.hx = torch.tensor(S.hx, dtype=torch.long, device=DEV)
        self.qh = torch.tensor(q[S.hz, S.hx], dtype=torch.float32, device=DEV)
        self.bh = torch.tensor(b[S.hz, S.hx], dtype=torch.float32, device=DEV)
        self.alive = torch.tensor(np.stack([S.alive[n] for n in self.names]), device=DEV)   # (P, K)
        self.cov = torch.tensor(np.stack([S.cov[n] for n in self.names]), dtype=torch.float32, device=DEV)
        self.hstart = S.hstart

    def gains(self, idx, lo, hi, cov_self=None):
        """Render gain for players idx at hits [lo, hi), the others as background."""
        qh, bh_ = self.qh[lo:hi], self.bh[lo:hi]
        lall = torch.log1p(-(qh[None] * self.cov[:, lo:hi]).clamp(max=0.999999)).sum(0)      # all players
        mine = self.cov[idx, lo:hi] if cov_self is None else cov_self
        other = torch.exp(lall[None] - torch.log1p(-(qh[None] * mine).clamp(max=0.999999)))
        bp = (1 - (1 - bh_[None]) * other).clamp(min=1e-9)
        return torch.log1p(qh[None] * (1 - bp) / bp) - torch.log1p(-qh)[None]

    def lik(self, gain, lo, hi, B):
        """log-likelihood image per player: (B, H, W)."""
        H, W = self.S0.shape
        L = self.S0.expand(B, H, W).clone()
        if hi > lo:
            I = torch.zeros((B, H, W), device=DEV)
            bi = torch.arange(B, device=DEV)[:, None].expand(B, hi - lo)
            I.index_put_((bi.reshape(-1), self.hz[lo:hi].repeat(B), self.hx[lo:hi].repeat(B)),
                         gain.reshape(-1), accumulate=True)
            L += tbox(I, R)
        return L


def login_prior(G_, S, n, prior):
    if prior is None:
        return None
    a, pe = bh.to_grid(S, prior)
    return torch.tensor(a, device=DEV), float(pe)


def joint_filter(G_, motion, priors):
    """All players forward in lockstep; longest-present claims a step's renders first."""
    S = G_.S
    P, K = G_.P, S.K
    H, W = G_.S0.shape
    Gc = H * W
    uni = torch.full((H, W), 1.0 / (Gc + 1), device=DEV)
    cur_a = torch.zeros((P, H, W), device=DEV); cur_e = torch.zeros(P, device=DEV)
    have = [False] * P
    last = [login_prior(G_, S, n, priors.get(n)) for n in G_.names]
    since = [0] * P
    alive = G_.alive.cpu().numpy()
    cov = torch.zeros_like(G_.cov)
    for k in range(K):
        lo, hi = int(S.hstart[k]), int(S.hstart[k + 1])
        act = [i for i in range(P) if alive[i, k]]
        for i in range(P):
            if not alive[i, k] and have[i]:
                last[i] = (cur_a[i].clone(), float(cur_e[i]))
                have[i] = False
        if not act:
            continue
        ai = torch.tensor(act, device=DEV)
        pa, pe = motion.step(cur_a[ai], cur_e[ai])
        for j, i in enumerate(act):
            if not have[i]:
                since[i] = k
                if last[i] is None:
                    pa[j] = uni; pe[j] = 1.0 / (Gc + 1)
                else:
                    pa[j] = LOGIN_STAY * last[i][0] + (1 - LOGIN_STAY) * uni
                    pe[j] = LOGIN_STAY * last[i][1] + (1 - LOGIN_STAY) / (Gc + 1)
        if hi > lo:
            G_.cov[:, lo:hi] = 0
            G_.cov[ai, lo:hi] = tbox(pa, R).clamp(0, 1)[:, G_.hz[lo:hi], G_.hx[lo:hi]]
        for j in sorted(range(len(act)), key=lambda j: since[act[j]]):
            i = act[j]
            if hi > lo:
                L = G_.lik(G_.gains([i], lo, hi), lo, hi, 1)[0]
            else:
                L = G_.S0
            m = max(float(L.max()), 0.0)
            a = pa[j] * torch.exp(L - m); e = pe[j] * math.exp(-m)
            s = a.sum() + e
            cur_a[i] = a / s; cur_e[i] = e / s
            have[i] = True
            if hi > lo:
                c = tbox(cur_a[i][None], R).clamp(0, 1)[0][G_.hz[lo:hi], G_.hx[lo:hi]]
                G_.cov[i, lo:hi] = c
                cov[i, lo:hi] = c
    G_.cov = cov


def fb_batch(G_, idx, motion, priors, acc, keep):
    """Forward-backward for players idx (batched); others fixed at G_.cov.
    Returns logZ per player, new coverage rows, tracks, posteriors at keep steps, logouts."""
    S = G_.S
    K = S.K
    H, W = G_.S0.shape
    Gc = H * W
    B = len(idx)
    it = torch.tensor(idx, device=DEV)
    alive = G_.alive[it]                       # (B, K)
    al = alive.cpu().numpy()
    uni = torch.full((H, W), 1.0 / (Gc + 1), device=DEV)
    last_a = torch.zeros((B, H, W), device=DEV); last_e = torch.zeros(B, device=DEV)
    has_last = torch.zeros(B, dtype=torch.bool, device=DEV)
    for j, i in enumerate(idx):
        lp = login_prior(G_, S, G_.names[i], priors.get(G_.names[i]))
        if lp is not None:
            last_a[j], last_e[j], has_last[j] = lp[0], lp[1], True
    alpha = torch.zeros((K, B, H, W), device=DEV)
    ealpha = torch.zeros((K, B), device=DEV)
    logZ = torch.zeros(B, device=DEV, dtype=torch.float64)
    gains = {}
    for k in range(K):
        if not al[:, k].any():
            continue
        lo, hi = int(S.hstart[k]), int(S.hstart[k + 1])
        cont = (alive[:, k] & alive[:, k - 1]) if k > 0 else torch.zeros(B, dtype=torch.bool, device=DEV)
        if k > 0:
            pa, pe = motion.step(alpha[k - 1], ealpha[k - 1])
        else:
            pa, pe = torch.zeros((B, H, W), device=DEV), torch.zeros(B, device=DEV)
        ia = LOGIN_STAY * last_a + (1 - LOGIN_STAY) * uni
        ie = LOGIN_STAY * last_e + (1 - LOGIN_STAY) / (Gc + 1)
        ia = torch.where(has_last[:, None, None], ia, uni.expand(B, H, W))
        ie = torch.where(has_last, ie, torch.full_like(ie, 1.0 / (Gc + 1)))
        pa = torch.where(cont[:, None, None], pa, ia)
        pe = torch.where(cont, pe, ie)
        if hi > lo:
            gains[k] = G_.gains(idx, lo, hi)
        L = G_.lik(gains.get(k), lo, hi, B) if hi > lo else G_.S0.expand(B, H, W)
        m = L.amax((1, 2)).clamp(min=0)
        a = pa * torch.exp(L - m[:, None, None]); e = pe * torch.exp(-m)
        s = a.sum((1, 2)) + e
        on = alive[:, k]
        logZ += torch.where(on, torch.log(s) + m, torch.zeros_like(s)).double()
        alpha[k] = torch.where(on[:, None, None], a / s[:, None, None], torch.zeros_like(a))
        ealpha[k] = torch.where(on, e / s, torch.zeros_like(e))
        end = on & ~alive[:, k + 1] if k + 1 < K else on
        last_a = torch.where(end[:, None, None], alpha[k], last_a)
        last_e = torch.where(end, ealpha[k], last_e)
        has_last = has_last | end
    logouts = {}
    for j, i in enumerate(idx):
        if al[j].any():
            logouts[G_.names[i]] = bh.sparse(S, last_a[j].cpu().numpy(), float(last_e[j]))
    cov = torch.zeros((B, len(S.hk)), device=DEV)
    beta = torch.ones((B, H, W), device=DEV); eb = torch.ones(B, device=DEV)
    track = torch.zeros((K, B, 4), device=DEV)          # map index, pmax, pelse, alive
    post = {}
    for k in range(K - 1, -1, -1):
        if not al[:, k].any():
            beta.fill_(1); eb.fill_(1)
            continue
        on = alive[:, k]
        nxt = alive[:, k + 1] if k + 1 < K else torch.zeros(B, dtype=torch.bool, device=DEV)
        beta = torch.where((on & ~nxt)[:, None, None], torch.ones_like(beta), beta)
        eb = torch.where(on & ~nxt, torch.ones_like(eb), eb)
        g = alpha[k] * beta
        ge = ealpha[k] * eb
        s = (g.sum((1, 2)) + ge).clamp(min=1e-30)
        g = g / s[:, None, None]; ge = ge / s
        if k in keep:
            post[k] = (g.cpu().numpy(), ge.cpu().numpy())
        flat = g.reshape(B, -1)
        pm, am = flat.max(1)
        track[k] = torch.stack([am.float(), pm, ge, on.float()], 1)
        lo, hi = int(S.hstart[k]), int(S.hstart[k + 1])
        if hi > lo or acc is not None:
            C = tbox(g, R).clamp(0, 1)
            if hi > lo:
                cov[:, lo:hi] = C[:, G_.hz[lo:hi], G_.hx[lo:hi]]
            if acc is not None:
                acc[1] += C.sum(0)
                if hi > lo:
                    allc = G_.cov[:, lo:hi].sum(0)[None] - G_.cov[it, lo:hi] + cov[:, lo:hi]
                    w = cov[:, lo:hi] / allc.clamp(min=1)
                    acc[0].index_put_((G_.hz[lo:hi], G_.hx[lo:hi]), w.sum(0), accumulate=True)
        if k > 0:
            cont = on & alive[:, k - 1]
            L = G_.lik(gains.get(k), lo, hi, B) if hi > lo else G_.S0.expand(B, H, W)
            m = L.amax((1, 2)).clamp(min=0)
            nb, ne = motion.back_step(torch.exp(L - m[:, None, None]) * beta, torch.exp(-m) * eb)
            z = torch.maximum(nb.amax((1, 2)), ne).clamp(min=1e-30)
            beta = torch.where(cont[:, None, None], nb / z[:, None, None], torch.ones_like(nb))
            eb = torch.where(cont, ne / z, torch.ones_like(ne))
    tr = track.cpu().numpy()
    tracks = {}
    for j, i in enumerate(idx):
        ks = np.nonzero(tr[:, j, 3] > 0)[0]
        am = tr[ks, j, 0].astype(np.int64)
        tracks[G_.names[i]] = np.stack([ks, S.x0 + am % W, S.z0 + am // W, tr[ks, j, 1], tr[ks, j, 2]], 1)
    posts = {G_.names[i]: {k: (v[0][j], float(v[1][j])) for k, v in post.items() if al[j, k]}
             for j, i in enumerate(idx)}
    return logZ.cpu().numpy(), cov, tracks, posts, logouts


def smooth(S, q, b, motion, keep, learn, priors, budget):
    """Union-coverage model, all players in lockstep (forward filter, backward smoother).

    A chunk ticks once however many boxes cover it, so for player i with the others'
    union coverage u (from their predicted / smoothed boxes):
      render, c in box(p_i):    q          c not in box:  q u + b (1 - u)
      silence, c in box(p_i):   1 - q      c not in box:  1 - q u - b (1 - u)
    Standing next to someone already pinned costs nothing and gains nothing: the data
    cannot tell that from the nether or a barren spot, so continuity and the login
    position decide -- instead of the old independent-sources form, which charged the
    second player full silence and pushed them away.

    Filtered posteriors are kept top-k compressed (rest spread uniformly) so the
    backward pass fits on the GPU for 29-player sessions."""
    P, K = len(S.players), S.K
    names = list(S.players)
    H, W = q.shape
    G = H * W
    qt = torch.tensor(q, dtype=torch.float32, device=DEV)
    bt = torch.tensor(b, dtype=torch.float32, device=DEV)
    lq = torch.log1p(-qt)
    hz = torch.tensor(S.hz, dtype=torch.long, device=DEV)
    hx = torch.tensor(S.hx, dtype=torch.long, device=DEV)
    hw = torch.tensor(getattr(S, 'hw', np.ones(len(S.hz), np.float32)), device=DEV)
    he = torch.tensor(getattr(S, 'he', np.full(len(S.hz), -1.0, np.float32)), device=DEV)
    # A render the diff classifier calls an edit is no evidence about ticking boxes; it
    # is strong evidence that someone stands within a chunk (rate EDIT_HI). Unknown
    # renders keep both readings at the base edit rate.
    known = he >= 0
    tick_w = torch.where(known, 1 - he, torch.ones_like(he))
    hf = torch.tensor(getattr(S, 'hf', np.zeros(len(S.hz), bool)), device=DEV)
    if GEN > 0:
        # A chunk's first render in the log: generation, which reaches 12 chunks (view
        # distance + 2). Kept out of the 10-box tick term -- in fresh terrain the 10-box
        # could only explain the ring at 11-12 by parking a second player's box a few
        # chunks off the group (p263: Charlie a steady 95 blocks from where he stood).
        tick_w = torch.where(hf, torch.zeros_like(tick_w), tick_w)
    edit_w = torch.where(known, he, torch.ones_like(he))
    edit_eps = torch.where(known, torch.full_like(he, EDIT_HI), torch.full_like(he, max(EDIT, 1e-6)))
    alive = torch.tensor(np.stack([S.alive[n] for n in names]), device=DEV)
    al = alive.cpu().numpy()
    N = int(min(G, max(512, budget / max(1, K * P * 8))))
    uni = torch.full((H, W), 1.0 / (G + 1), device=DEV)
    # Portal map: where players come back from ELSEWHERE, learned last pass; half uniform
    # (a player leaving a barren dead zone can reappear anywhere).
    Xn = torch.full((H, W), 1.0 / G, device=DEV)
    if EXITS is not None:
        xs = torch.tensor(S.crop(EXITS), dtype=torch.float32, device=DEV)
        if float(xs.sum()) > 0:
            Xn = 0.5 * xs / xs.sum() + 0.5 / G

    def weights(Uo, lo, hi, scale=1.0):
        """Per-chunk log ratio (P, H, W), 'c in my box' vs not. scale < 1: the
        block-ticking ring one chunk past the box, where only scheduled ticks run."""
        qs = qt * scale
        Wt = torch.log1p(-qs) - torch.log((1 - qs * Uo - bt * (1 - Uo)).clamp(min=1e-9))
        if hi > lo:
            z, x = hz[lo:hi], hx[lo:hi]
            qh, w = qs[z, x], hw[lo:hi]
            hit = torch.log(qh / (qh * Uo[:, z, x] + bt[z, x] * (1 - Uo[:, z, x])).clamp(min=1e-12))
            Wt[:, z, x] = w * tick_w[lo:hi] * hit + (1 - w) * Wt[:, z, x]
        return Wt

    def others(C):
        Cl = C.clamp(0, 0.999)
        l1 = torch.log1p(-Cl)
        lv = l1.sum(0, keepdim=True)
        return 1 - torch.exp(lv - l1), 1 - torch.exp(lv[0])

    # Edits: a player placing or breaking blocks re-renders their own and the adjacent
    # chunks (QA: 99.4% of edit tiles within 8 blocks of the editor), whatever those
    # chunks would do on their own. With rate eps per step in the 3x3 around the player:
    #   in my 3x3:      P2 = 1 - (1-b)(1-q)(1-eps)
    #   only my box:    P1 = 1 - (1-b)(1-q)(1-eps v)      v = others' 3x3 coverage
    # A render in a chunk that never changes by itself (stone, while mining) is then
    # nearly certain to be an edit, and says where the player is to within a chunk --
    # the sub-box signal the box kernel cannot give.
    def nweights(Vo, lo, hi):
        Wn = math.log1p(-EDIT) - torch.log1p(-EDIT * Vo)
        if hi > lo:
            z, x = hz[lo:hi], hx[lo:hi]
            stay_ = (1 - bt[z, x]) * (1 - qt[z, x])
            eps = edit_eps[lo:hi]
            p2 = 1 - stay_ * (1 - eps)
            p1 = 1 - stay_ * (1 - eps * Vo[:, z, x])
            w = hw[lo:hi]
            Wn[:, z, x] = w * edit_w[lo:hi] * torch.log(p2 / p1.clamp(min=1e-12)) + (1 - w) * Wn[:, z, x]
        return Wn

    def gweights(Uo, lo, hi):
        """First renders: explained by any player within R_GEN; no silence term (which
        chunks are still ungenerated is unknown)."""
        Wg = torch.zeros_like(Uo)
        if hi > lo:
            z, x = hz[lo:hi], hx[lo:hi]
            f = hf[lo:hi]
            if bool(f.any()):
                z, x, w = z[f], x[f], hw[lo:hi][f]
                g = torch.log(GEN / (GEN * Uo[:, z, x] + bt[z, x] * (1 - Uo[:, z, x])).clamp(min=1e-12))
                Wg[:, z, x] = w * g
        return Wg

    def lik_img(Uo, Vo, lo, hi):
        L = tbox(weights(Uo, lo, hi), R)
        if GEN > 0:
            L = L + tbox(gweights(Uo, lo, hi), R_GEN)
        if RING > 0:
            # Chebyshev 11: block ticking (scheduled ticks: forming, falling, flow) runs one
            # chunk past random ticking -- 7% of p263 truth changes sat exactly there,
            # and a hard 10-box dragged the estimate a chunk toward every one of them.
            Wr = weights(Uo, lo, hi, RING)
            L = L + tbox(Wr, R + 1) - tbox(Wr, R)
        if EDIT_ON:
            L = L + tbox(nweights(Vo, lo, hi), 1)
        return L * TEMPER

    last_a = torch.zeros((P, H, W), device=DEV); last_e = torch.zeros(P, device=DEV)
    has_last = torch.zeros(P, dtype=torch.bool, device=DEV)
    for i, n in enumerate(names):
        lp = login_prior(None, S, n, priors.get(n))
        if lp is not None:
            last_a[i], last_e[i], has_last[i] = lp[0], lp[1], True
    # Habits: where each name spends its time (last pass), as the non-logout part of a
    # login prior. Half uniform, so a player somewhere new is still found.
    home = uni.expand(P, H, W).clone()
    for i, n in enumerate(names):
        hp = HOMES.get(n)
        if hp is not None:
            h, _ = bh.to_grid(S, (hp[0], hp[1], hp[2], 0.0))
            if h.sum() > 0:
                h = torch.tensor(h, device=DEV)
                home[i] = 0.5 * h / h.sum() + 0.5 * uni
    store = [None] * K
    a = torch.zeros((P, H, W), device=DEV); e = torch.zeros(P, device=DEV)
    logZ = 0.0
    since = [0] * P
    for k in range(K):
        on = alive[:, k]
        if not al[:, k].any():
            a.zero_(); e.zero_()
            continue
        lo, hi = int(S.hstart[k]), int(S.hstart[k + 1])
        cont = on & alive[:, k - 1] if k > 0 else torch.zeros_like(on)
        pa, pe = motion.step(a, e, Xn, follow_density(a, on) if FOLLOW > 0 else None)
        ia = torch.where(has_last[:, None, None], LOGIN_STAY * last_a + (1 - LOGIN_STAY) * home, home)
        ie = torch.where(has_last, LOGIN_STAY * last_e + (1 - LOGIN_STAY) / (G + 1), torch.full_like(e, 1.0 / (G + 1)))
        pa = torch.where(cont[:, None, None], pa, ia) * on[:, None, None]
        pe = torch.where(cont, pe, ie) * on
        # Gauss-Seidel within the step: players who logged in together are exchangeable,
        # and a simultaneous update keeps them identical forever (all five players of
        # 07-26 19:43 sat on one cluster). One at a time, longest-present first, each
        # against the others' latest boxes: the first takes the strongest box, the next
        # what is left unexplained.
        cn = cont.cpu().numpy()
        for i in range(P):
            if al[i, k] and not cn[i]:
                since[i] = k
        l1 = torch.log1p(-tbox(pa, R).clamp(0, 0.999))
        lv = l1.sum(0)
        n1 = torch.log1p(-tbox(pa, 1).clamp(0, 0.999)) if EDIT_ON else l1
        nv = n1.sum(0)
        a = torch.zeros_like(pa); e = torch.zeros_like(pe)
        # Who claims contested renders first: the player whose prior best predicts this
        # step's evidence (log of sum_p prior(p) lik(p), the others at their predicted
        # boxes). A box appearing at a portal 3 min after a box vanished is the vanished
        # player coming back (ELSEWHERE -> grid 0.03/step), not a diffuse neighbour
        # teleporting (0.002/step) -- sharpness alone handed it to the neighbour.
        Lj = lik_img(1 - torch.exp(lv[None] - l1), 1 - torch.exp(nv[None] - n1), lo, hi)
        mj = Lj.amax((1, 2)).clamp(min=0)
        pz = (torch.log(((pa * torch.exp(Lj - mj[:, None, None])).sum((1, 2)) + pe * torch.exp(-mj))
                        .clamp(min=1e-38)) + mj).cpu().numpy()
        for i in sorted(np.nonzero(al[:, k])[0].tolist(), key=lambda i: (-pz[i], since[i], names[i])):
            Uo = (1 - torch.exp(lv - l1[i]))[None]
            Vo = (1 - torch.exp(nv - n1[i]))[None]
            L = lik_img(Uo, Vo, lo, hi)[0]
            m = max(float(L.max()), 0.0)
            ai = pa[i] * torch.exp(L - m); ei = pe[i] * math.exp(-m)
            s = max(float(ai.sum()) + float(ei), 1e-30)
            logZ += math.log(s) + m
            a[i] = ai / s; e[i] = ei / s
            new = torch.log1p(-tbox(a[i][None], R)[0].clamp(0, 0.999))
            lv = lv - l1[i] + new
            l1[i] = new
            if EDIT_ON:
                new = torch.log1p(-tbox(a[i][None], 1)[0].clamp(0, 0.999))
                nv = nv - n1[i] + new
                n1[i] = new
        flat = a.reshape(P, G)
        if N < G:
            v, ix = flat.topk(N, 1)
            store[k] = (v, ix.int(), (1 - v.sum(1) - e).clamp(min=0) / (G - N), e.clone())
        else:
            store[k] = (flat.clone(), None, None, e.clone())
        end = on & ~alive[:, k + 1] if k + 1 < K else on
        last_a = torch.where(end[:, None, None], a, last_a)
        last_e = torch.where(end, e, last_e)
        has_last = has_last | end
    S.logout = {n: bh.sparse(S, last_a[i].cpu().numpy(), float(last_e[i]))
                for i, n in enumerate(names) if al[i].any()}
    S.logins = []
    acc_n = torch.zeros((H, W), device=DEV); acc_d = torch.zeros((H, W), device=DEV)
    macc = torch.zeros(7, device=DEV, dtype=torch.float64)
    xacc = torch.zeros((H, W), device=DEV); nacc = torch.zeros((H, W), device=DEV)
    beta = torch.ones((P, H, W), device=DEV); eb = torch.ones(P, device=DEV)
    track = torch.zeros((K, P, 4), device=DEV)
    post = {}

    run0 = np.zeros((P, K), np.int64)                 # first step of the run each step is in
    for i in range(P):
        for k in range(1, K):
            run0[i, k] = run0[i, k - 1] if al[i, k - 1] else k

    def unpack(st):
        v, ix, res, ea = st
        if ix is None:
            return v.reshape(P, H, W), ea
        ak = res[:, None].expand(P, G).clone()
        ak.scatter_(1, ix.long(), v)
        return ak.reshape(P, H, W), ea
    for k in range(K - 1, -1, -1):
        if store[k] is None:
            beta.fill_(1); eb.fill_(1)
            continue
        on = alive[:, k]
        nxt = alive[:, k + 1] if k + 1 < K else torch.zeros_like(on)
        rs = on & ~nxt
        beta = torch.where(rs[:, None, None], torch.ones_like(beta), beta)
        eb = torch.where(rs, torch.ones_like(eb), eb)
        # A logout is where that name next logs in (Minecraft puts them back there):
        # the next login's posterior from the last pass is evidence about this logout,
        # the mirror of the login prior. It lets a later session undo a swap here.
        for i in np.nonzero(rs.cpu().numpy())[0].tolist():
            nl = LINKS.get((S.a, names[i], k))
            if nl is not None:
                h, he = bh.to_grid(S, nl)
                beta[i] = LOGIN_STAY * torch.tensor(h, device=DEV) * G + (1 - LOGIN_STAY)
                eb[i] = LOGIN_STAY * he * G + (1 - LOGIN_STAY)
                z = max(float(beta[i].max()), float(eb[i]))
                beta[i] /= z; eb[i] /= z
        ak, ea = unpack(store[k])
        g = ak * beta * on[:, None, None]
        ge = ea * eb * on
        s = (g.sum((1, 2)) + ge).clamp(min=1e-30)
        g = g / s[:, None, None]; ge = ge / s
        # A login, as the next session sees it: LINK_LAG steps in, once its box has had
        # time to render. At the login step itself the posterior is mostly the login
        # prior -- the previous logout -- and linking to it would only echo that back.
        for i in range(P):
            if not al[i, k]:
                continue
            k0 = run0[i, k]
            if k - k0 == LINK_LAG or (k - k0 < LINK_LAG and (k + 1 >= K or not al[i, k + 1])):
                S.logins.append((k0, names[i], bh.sparse(S, g[i].cpu().numpy(), float(ge[i]))))
        if k in keep:
            post[k] = (g.cpu().numpy(), ge.cpu().numpy())
        pm, am = g.reshape(P, G).max(1)
        track[k] = torch.stack([am.float(), pm, ge, on.float()], 1)
        lo, hi = int(S.hstart[k]), int(S.hstart[k + 1])
        C = tbox(g, R)
        Uo, U = others(C)
        Vo, V = others(tbox(g, 1)) if EDIT_ON else (Uo, None)
        if learn:
            acc_d += U
            if hi > lo:
                z, x = hz[lo:hi], hx[lo:hi]
                qh, bb, uu = qt[z, x], bt[z, x], U[z, x]
                # share of the render owed to ticking -- not to background, and not to an
                # edit by a player standing in this 3x3 (else q swallows every base's edits)
                ph = qh * uu + bb * (1 - uu)
                if EDIT_ON:
                    ph = 1 - (1 - ph) * (1 - edit_eps[lo:hi] * V[z, x])
                acc_n.index_put_((z, x), hw[lo:hi] * tick_w[lo:hi] * qh * uu / ph.clamp(min=1e-12),
                                 accumulate=True)
        store[k] = None
        if k > 0:
            cont = on & alive[:, k - 1]
            L = lik_img(Uo, Vo, lo, hi)
            m = L.amax((1, 2)).clamp(min=0)
            v = torch.exp(L - m[:, None, None]) * beta
            ve = torch.exp(-m) * eb
            if learn and store[k - 1] is not None and bool(cont.any()):
                # Baum-Welch: expected use of each motion component on k-1 -> k
                ap, ep = unpack(store[k - 1])
                sa, sv = ap.sum((1, 2)), v.sum((1, 2))
                xv = (v * Xn[None]).sum((1, 2))
                t = torch.stack([
                    motion.stay * (ap * v).sum((1, 2)),
                    motion.wander * (tbox(ap, 1) / 9 * v).sum((1, 2)),
                    motion.run * (tbox(ap, 10) / 441 * v).sum((1, 2)),
                    motion.tele * sa * sv / G,
                    motion.out * sa * ve,
                    (1 - motion.back) * ep * ve,
                    motion.back * ep * xv], 1)
                tot = t.sum(1).clamp(min=1e-30)
                macc += (t / tot[:, None])[cont].sum(0).double()
                # where the ELSEWHERE -> grid mass lands, and where grid -> ELSEWHERE leaves
                w = (cont / tot)[:, None, None]
                xacc += (w * motion.back * ep[:, None, None] * Xn[None] * v).sum(0)
                nacc += (w * motion.out * ap * ve[:, None, None]).sum(0)
            nb, ne = motion.back_step(v, ve, Xn, follow_density(g, on) if FOLLOW > 0 else None)
            z = torch.maximum(nb.amax((1, 2)), ne).clamp(min=1e-30)
            beta = torch.where(cont[:, None, None], nb / z[:, None, None], torch.ones_like(nb))
            eb = torch.where(cont, ne / z, torch.ones_like(ne))
    tr = track.cpu().numpy()
    S.track = {}
    for i, n in enumerate(names):
        ks = np.nonzero(tr[:, i, 3] > 0)[0]
        am = tr[ks, i, 0].astype(np.int64)
        S.track[n] = np.stack([ks, S.x0 + am % W, S.z0 + am // W, tr[ks, i, 1], tr[ks, i, 2]], 1)
    S.post = {n: {k: (v[0][i], float(v[1][i])) for k, v in post.items() if al[i, k]} for i, n in enumerate(names)}
    out = (acc_n.cpu().numpy(), acc_d.cpu().numpy(), macc.cpu().numpy(),
           xacc.cpu().numpy(), nacc.cpu().numpy()) if learn else None
    del store, beta, a
    torch.cuda.empty_cache()
    return logZ, out


def infer(S, q, b, motion, sweeps, keep, learn, priors, budget):
    if MODEL == 'union':
        return smooth(S, q, b, motion, keep, learn, priors, budget)
    G_ = GSession(S, q, b)
    H, W = G_.S0.shape
    if G_.P > 1:
        joint_filter(G_, motion, priors)
    per = S.K * H * W * 4 * 1.2
    bs = max(1, int(budget // per))
    acc = [torch.zeros((H, W), device=DEV), torch.zeros((H, W), device=DEV)] if learn else None
    tot = 0.0
    for sw in range(sweeps):
        fin = sw == sweeps - 1
        newcov = torch.zeros_like(G_.cov)
        tot = 0.0
        S.post, S.track, S.logout = {}, {}, {}
        for c0 in range(0, G_.P, bs):
            idx = list(range(c0, min(G_.P, c0 + bs)))
            lz, cov, tracks, posts, logouts = fb_batch(G_, idx, motion, priors, acc if fin else None,
                                                      keep if fin else ())
            newcov[idx] = cov
            tot += float(lz.sum())
            if fin:
                S.track.update(tracks); S.post.update(posts); S.logout.update(logouts)
        G_.cov = newcov                          # Jacobi: all players see last sweep's others
    S.cov = {n: G_.cov[i].cpu().numpy() for i, n in enumerate(G_.names)}
    out = None if acc is None else (acc[0].cpu().numpy(), acc[1].cpu().numpy())
    del G_
    torch.cuda.empty_cache()
    return tot, out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('feed'); ap.add_argument('data'); ap.add_argument('cal')
    ap.add_argument('--em', type=int, default=3)
    ap.add_argument('--lag', type=float, default=45.0)
    ap.add_argument('--sweeps', type=int, default=2)
    ap.add_argument('--only-cal', action='store_true')
    ap.add_argument('--save'); ap.add_argument('--load')
    ap.add_argument('--tracks')
    ap.add_argument('--budget', type=float, default=3.0, help='GPU GB for one batch of forward messages')
    ap.add_argument('--login', type=float, default=LOGIN_STAY)
    ap.add_argument('--q0', type=float, default=0.002, help='prior render prob per ticked chunk per step')
    ap.add_argument('--model', default='union', choices=['union', 'meanfield'])
    ap.add_argument('--homes', action='store_true', help='per-name occupancy from the last pass in login priors')
    ap.add_argument('--soft', action='store_true', help='spread each render over its possible cause steps')
    ap.add_argument('--iso', type=float, default=0.0, help='hit weight of one t-map render over its footprint')
    ap.add_argument('--learn-motion', action='store_true', help='Baum-Welch the motion weights each pass')
    ap.add_argument('--state', help='whole-log run: write homes/logouts here; --only-cal run: read them')
    ap.add_argument('--shrink', type=float, default=0.0, help='pool q toward the 5x5 neighbourhood (pseudo-steps)')
    ap.add_argument('--portals', action='store_true', help='learn where players return from ELSEWHERE')
    ap.add_argument('--edit', type=float, default=0.0, help='edit render rate in the 3x3 around a player')
    ap.add_argument('--init-state', help='whole-log run: start from this state (homes, portals, motion)')
    ap.add_argument('--link', action='store_true', help='pull each logout toward that name\'s next login')
    ap.add_argument('--pedit', help='editclf.py output: P(edit) per pixel-diffed render')
    ap.add_argument('--ring', type=float, default=0.0, help='q fraction in the Chebyshev-11 block-ticking ring')
    ap.add_argument('--follow', type=float, default=0.0, help='share of a jump landing on the other players')
    ap.add_argument('--gen', type=float, default=0.0, help='first-render (generation) rate within 12 chunks; 0 off')
    ap.add_argument('--edit-hi', type=float, default=0.5, help='edit rate for a render classified as an edit')
    ap.add_argument('--temper', type=float, default=1.0, help='scale log-likelihoods (model misspecification)')
    args = ap.parse_args()
    globals()['LOGIN_STAY'] = args.login
    globals()['MODEL'] = args.model
    globals()['TEMPER'] = args.temper
    globals()['EDIT'] = args.edit
    globals()['RING'] = args.ring
    globals()['FOLLOW'] = args.follow
    globals()['GEN'] = args.gen
    globals()['EDIT_HI'] = args.edit_hi if args.pedit else 0.0
    globals()['EDIT_ON'] = args.edit > 0 or (args.pedit is not None and args.edit_hi > 0)
    t0 = time.time()
    feed = bh.Feed(args.feed)
    if args.pedit:
        print('renders with a P(edit): %d' % feed.load_pedit(args.pedit), flush=True)
    roster = bh.Roster(os.path.join(args.data, 'players.csv'))
    roster.clip_to(bh.alive_intervals(args.data))
    cal = list(csv.DictReader(open(args.cal, newline='')))
    calt = [ts(r['time']) for r in cal]
    sensors = bh.Sensors(q0=args.q0)
    sensors.shrink = args.shrink
    sessions = []
    for a, b, st in roster.sessions():
        if b - a < DT or (args.only_cal and not any(a <= t < b for t in calt)):
            continue
        sessions.append(bh.Session(feed, a, b, st, args.lag, SOFT if args.soft else None, args.iso))
        sensors.add_session(sessions[-1])
    print('sessions %d, online steps %d, player-steps %d, %.0fs' % (
        len(sessions), sensors.non, sum(int(S.alive[n].sum()) for S in sessions for n in S.players), time.time() - t0))
    if args.load:
        Z = np.load(args.load)
        sensors.qn, sensors.qd = Z['qn'], Z['qd']
        if 'hall' in Z.files:                  # background needs the whole log's online totals
            sensors.hall, sensors.non = Z['hall'], float(Z['non'])
    state_logouts, state_logins = [], []
    motion0 = None
    if args.init_state:                         # a whole-log run starting from an earlier one
        import pickle
        st_ = pickle.load(open(args.init_state, 'rb'))
        HOMES.update(st_['homes'])
        if args.portals and st_.get('exits') is not None:
            globals()['EXITS'] = st_['exits']
        if args.learn_motion and 'motion' in st_:
            motion0 = Motion(*st_['motion'])
        print('init state: %d homes, motion %s' % (len(HOMES), st_.get('motion')), flush=True)
    if args.state and os.path.exists(args.state) and args.only_cal:
        import pickle
        st_ = pickle.load(open(args.state, 'rb'))
        HOMES.update(st_['homes'])
        state_logouts = st_['logouts']          # (time, name, sparse) from a whole-log run
        state_logins = st_.get('logins', [])
        if args.link:                           # links from the whole-log run's logins
            build_links(sessions, state_logins)
        if args.portals and st_.get('exits') is not None:
            globals()['EXITS'] = st_['exits']
        if 'motion' in st_ and args.learn_motion:
            motion0 = Motion(*st_['motion'])
            print('  state motion', st_['motion'])
    keep = [set(int((t - S.a) // DT) for t in calt if S.a <= t < S.b) for S in sessions]
    motion = motion0 or Motion()
    for it in range(args.em + 1):
        learn = it < args.em or bool(args.save)
        q, b = sensors.q(), sensors.b()
        acc_n, acc_d = np.zeros_like(sensors.qn), np.zeros_like(sensors.qd)
        macc = np.zeros(7)
        xw, nw = np.zeros_like(sensors.qn), np.zeros_like(sensors.qn)
        tot = 0.0
        for i, S in enumerate(sessions):
            pri = {}
            for n in S.players:
                if n.startswith('?'):
                    continue
                for P in reversed(sessions[:i]):     # that name's last logout (this pass if done, else last)
                    if n in P.logout and P.logout[n] is not None:
                        pri[n] = P.logout[n]
                        break
                if n not in pri:                      # sessions skipped by --only-cal
                    prev = [x for x in state_logouts if x[1] == n and x[0] <= S.a]
                    if prev:
                        pri[n] = max(prev, key=lambda x: x[0])[2]
            lz, acc = infer(S, S.crop(q), S.crop(b), motion, args.sweeps, keep[i], learn, pri, args.budget * 1e9)
            tot += lz
            if acc is not None:
                acc_n[S.slc] += acc[0]; acc_d[S.slc] += acc[1]
                if len(acc) > 2:
                    macc += acc[2]
                    xw[S.slc] += acc[3]; nw[S.slc] += acc[4]
        print('pass %d loglik %.1f  %.0fs' % (it, tot, time.time() - t0), flush=True)
        bh.report(bh.score(sessions, cal), 'pass %d' % it)
        bh.report(bh.score(sessions, cal, oracle=True), 'pass %d, ORACLE identity (nearest track of any name)' % it)
        if args.homes:
            HOMES.clear(); HOMES.update(build_homes(sessions))
            print('  homes for %d names' % len(HOMES), flush=True)
        if args.link:
            all_logins = [(S.a + k * DT, n, sp) for S in sessions for k, n, sp in getattr(S, 'logins', [])]
            if args.only_cal:
                all_logins += state_logins
            build_links(sessions, all_logins)
            print('  logout links %d' % len(LINKS), flush=True)
        if args.portals and xw.sum() > 0:
            from scipy.ndimage import uniform_filter
            globals()['EXITS'] = uniform_filter(xw, 3) * 9
            top = np.argsort(xw.ravel())[::-1][:8]
            print('  portal exits (block x,z: mass):', ', '.join('%d,%d: %.1f' % (
                (t % xw.shape[1] - bh.WORLD) * 16 + 8, (t // xw.shape[1] - bh.WORLD) * 16 + 8, xw.ravel()[t]) for t in top),
                flush=True)
        if macc.sum() > 0:
            g = macc[:5].sum()
            print('  motion E-counts stay %.0f wander %.0f run %.0f tele %.1f out %.1f | ee %.0f back %.1f' % tuple(macc))
            if args.learn_motion:
                motion = Motion(wander=macc[1] / g, run=macc[2] / g, tele=max(macc[3] / g, 1e-4),
                                out=max(macc[4] / g, 1e-4), back=min(0.5, max(macc[6] / max(macc[5] + macc[6], 1e-9), 1e-3)))
                print('  motion now stay %.3f wander %.3f run %.3f tele %.4f out %.4f back %.3f' % (
                    motion.stay, motion.wander, motion.run, motion.tele, motion.out, motion.back), flush=True)
        if learn:
            sensors.qn, sensors.qd = acc_n, acc_d
            print('  q: chunks exposed>1 step %d, q>=0.05 %d' % ((sensors.qd > 1).sum(), (sensors.q() >= 0.05).sum()),
                  flush=True)
            if args.save:
                np.savez_compressed(args.save, qn=sensors.qn, qd=sensors.qd, hall=sensors.hall,
                                    non=np.array(sensors.non))
        if args.state and not args.only_cal:       # every pass, so a run can be cut short
            import pickle
            logs = [(S.b, n, lp) for S in sessions for n, lp in S.logout.items()
                    if lp is not None and not n.startswith('?')]
            lins = [(S.a + k * DT, n, sp) for S in sessions for k, n, sp in getattr(S, 'logins', [])
                    if not n.startswith('?')]
            pickle.dump({'homes': dict(HOMES), 'logouts': logs, 'exits': EXITS, 'logins': lins,
                         'motion': (motion.wander, motion.run, motion.tele, motion.out, motion.back)},
                        open(args.state, 'wb'))
            print('state: %d homes, %d logouts -> %s' % (len(HOMES), len(logs), args.state), flush=True)
    if args.tracks:
        rows = []
        for S in sessions:
            for n, tr in S.track.items():
                for k, cx, cz, pm, pe in tr:
                    rows.append((S.a + k * DT, n, int(cx), int(cz), pm, pe))
        with open(args.tracks, 'w', newline='') as f:
            w = csv.writer(f)
            w.writerow(['time', 'player', 'cx', 'cz', 'pmax', 'pelse'])
            for t, n, cx, cz, pm, pe in sorted(rows):
                w.writerow([datetime.fromtimestamp(t, timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'), n, cx, cz,
                            '%.3f' % pm, '%.3f' % pe])


if __name__ == '__main__':
    main()
