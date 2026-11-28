"""Joint tick-box HMM: every online player's chunk, inferred from the whole log.

Physics (elgeis, Purpur 26.3, see kernel-purpur263-2026-10-17.txt): a player keeps the
chunks at Chebyshev distance <= R (10) from their own chunk ticking. Ticking chunks
change (leaf decay, crops, grass, ...) and Dynmap re-renders them some time later.
So a render at chunk c means SOME online player stood within R chunks of c a render
delay earlier -- or a background source (loader, spawn) ticked it.

Model, on a DT-second grid of host-clock steps:
  state     each online player is at a chunk p, or ELSEWHERE (nether/end, or a spot
            with nothing that can change; both emit nothing)
  sensors   chunk c renders in a step with prob q_c while some player ticks it, b_c
            while nobody does (b from empty-server time, q by EM over the whole log)
  joint     mean field: player i sees the others' expected coverage as extra background
              P(hit | c in box(p_i)) = 1-(1-b')(1-q),  P(hit | not) = b'
              b' = 1-(1-b) prod_j!=i (1 - q cov_j)
            so silence costs log(1-q) per covered chunk and a render pays
            log(1 + q(1-b')/b') -- a render another player already explains pays ~0
  motion    stay / wander (3x3) / run (box 21) / teleport (uniform) / to and from
            ELSEWHERE
Forward-backward per player, sweeping players until the coverage settles; EM on q.

usage: python boxhmm.py FEED.npz DATA_DIR CALIBRATION_CSV [--em N] [--lag S] [--only-cal]
"""
import argparse, csv, math, os, re, time
from collections import defaultdict
from datetime import datetime, timezone
import numpy as np
from scipy.ndimage import uniform_filter

R = 10                      # tick box half-width, chunks (Chebyshev)
DT = 30.0                   # step, seconds
WORLD = 344                 # world border 5504 blocks = 344 chunks
SKEW = 16.6                 # Dynmap clock - host clock (min capture - tile_ts)
SWEEPS = [('2026-10-15T23:00:00', '2026-10-17T01:00:00')]   # render sweep, not players
GEN_WINDOW = 300.0          # s after a chunk's first render in the log still read as generation


def ts(s):
    return datetime.strptime(s[:19], '%Y-%m-%dT%H:%M:%S').replace(tzinfo=timezone.utc).timestamp()


def iso(t):
    return datetime.fromtimestamp(t, timezone.utc).strftime('%m-%d %H:%M:%S')


# ------------------------------------------------------------------ data

class Feed:
    """flat2 native renders: host time, chunk."""

    def __init__(self, npz):
        F = np.load(npz)
        f = F['map'] == 0
        skew = float(F['skew']) if 'skew' in F.files else SKEW
        t = F['R'][f] - skew
        tx, ty = F['tx'][f], F['ty'][f]
        cx = np.floor(tx * 8 / 16).astype(np.int32)
        cz = np.floor(-(ty + 1) * 8 / 16).astype(np.int32)
        keep = (abs(cx) < WORLD) & (abs(cz) < WORLD)
        for a, b in SWEEPS:
            keep &= ~((t >= ts(a)) & (t <= ts(b)))
        o = np.argsort(t[keep], kind='stable')
        self.t, self.cx, self.cz = t[keep][o], cx[keep][o], cz[keep][o]
        self.pe = np.full(len(self.t), -1.0, np.float32)      # P(edit) from a pixel diff, -1 unknown
        # First render of a chunk anywhere in the log: in fresh terrain that is chunk
        # GENERATION, which reaches view distance + 2 (12), not the 10-chunk tick box.
        # A generated chunk re-renders while it is populated, lit and its neighbours
        # decorate, so every render within GEN_WINDOW of the chunk's first one counts.
        key = (self.cx.astype(np.int64) + WORLD) * 1000 + (self.cz + WORLD)
        uk, first, inv = np.unique(key, return_index=True, return_inverse=True)
        self.first = (self.t - self.t[first][inv]) <= GEN_WINDOW
        self._key = (np.round(F['R'][f][keep][o] * 1000).astype(np.int64), tx[keep][o], ty[keep][o])
        # Isometric 'surface' map: its own render schedule (co-timed with flat2 only
        # ~10x above chance), so it is a separate, footprint-spread sensor.
        f = F['map'] == 1
        it = F['R'][f] - skew
        keep = np.ones(len(it), bool)
        for a, b in SWEEPS:
            keep &= ~((it >= ts(a)) & (it <= ts(b)))
        o = np.argsort(it[keep], kind='stable')
        self.it, self.itx, self.ity = it[keep][o], F['tx'][f][keep][o], F['ty'][f][keep][o]

    def window(self, a, b):
        i, j = np.searchsorted(self.t, [a, b])
        return self.t[i:j], self.cx[i:j], self.cz[i:j]

    def load_pedit(self, path):
        """editclf.py output: tile_ts, tile URL, P(edit) -> per-render pe."""
        tile = re.compile(r'/flat2/(-?\d+)_(-?\d+)/(-?\d+)_(-?\d+)\.png')
        look = {}
        for r in csv.DictReader(open(path, newline='')):
            m = tile.search(r['tile'])
            if m:
                look[(int(r['tile_ts']), int(m.group(3)), int(m.group(4)))] = float(r['pedit'])
        ms, tx, ty = self._key
        hit = 0
        for i, k in enumerate(zip(ms.tolist(), tx.tolist(), ty.tolist())):
            v = look.get(k)
            if v is not None:
                self.pe[i] = v; hit += 1
        return hit

    def iso_window(self, a, b, ylo=55, yhi=110):
        """t renders in [a, b) -> (time, footprint chunk x, z) samples, 4x4x12 per tile.
        Tile (tx, ty) holds 11.31(x - z) in [128 tx, 128 tx + 128) and
        -5.66(x + z) + 13.86 y in [128 ty, 128 ty + 128) (maps.json 't')."""
        i, j = np.searchsorted(self.it, [a, b])
        t, tx, ty = self.it[i:j], self.itx[i:j].astype(np.float64), self.ity[i:j].astype(np.float64)
        fr = (np.arange(4) + 0.5) / 4
        u = (128 * (tx[:, None] + fr[None])) / 11.31370849898476                  # x - z
        my = 128 * (ty[:, None] + fr[None])
        y = np.linspace(ylo, yhi, 12)
        v = (13.856406460551018 * y[None, None, :] - my[:, :, None]) / 5.6568542494923815   # x + z
        x = (u[:, :, None, None] + v[:, None, :, :]) / 2
        z = (v[:, None, :, :] - u[:, :, None, None]) / 2
        return (np.repeat(t, 192), np.floor(x.reshape(-1) / 16).astype(np.int32),
                np.floor(z.reshape(-1) / 16).astype(np.int32))


class Roster:
    """Change-logged roster. Each state holds until the next: (t, count|None, names)."""

    def __init__(self, path):
        groups, order = defaultdict(list), []
        for r in csv.DictReader(open(path, newline='')):
            t = ts(r['time'])
            if t not in groups:
                order.append(t)
            groups[t].append(r)
        self.states = []
        for t in order:
            rows = groups[t]
            snap = [r for r in rows if r['count'] and not r['event'] and not r['error']]
            if snap:
                self.states.append((t, int(snap[0]['count']), frozenset(r['player'] for r in snap if r['player'])))
            elif any(r['event'] for r in rows):
                self.states.append((t, None, frozenset()))      # stop/start: unknown until next snapshot
            # a bare error row (one failed ping) keeps the previous state

    def clip_to(self, alive):
        """Unknown outside the tracker's alive intervals: a state logged before a crash
        is not still true during the outage, and the feed's silence there is no evidence."""
        out = [(b, None, frozenset()) for a, b in alive]
        for (t, c, n), nxt in zip(self.states, self.states[1:] + [(float('inf'), None, None)]):
            for a, b in alive:
                if a < nxt[0] and t < b:
                    out.append((max(a, t), c, n))
        out.sort(key=lambda s: s[0])
        self.states = out

    def sessions(self):
        """Maximal known stretches with someone online -> (a, b, [(t, count, names)])."""
        out, cur = [], None
        for (t, c, n), nxt in zip(self.states, self.states[1:] + [(None, None, None)]):
            end = nxt[0] if nxt[0] is not None else t
            if c:
                if cur is None:
                    cur = [t, end, []]
                cur[1] = end
                cur[2].append((t, c, n))
            else:
                if cur:
                    out.append(tuple(cur))
                cur = None
        if cur:
            out.append(tuple(cur))
        return out


def alive_intervals(d):
    """When the tracker was running: 'tracker starting' to 'tracker stopped', or, for a
    crash (next start with no stop), to the last row any log wrote before the restart."""
    marks, rows = [], []
    for fn in ('chunks.csv', 'players.csv'):
        for r in csv.DictReader(open(os.path.join(d, fn), newline='')):
            t = ts(r['time'])
            if r.get('event'):
                marks.append((t, r['event']))
            else:
                rows.append(t)
    for fn in ('world.csv', 'feed_polls.csv'):
        p = os.path.join(d, fn)
        if os.path.exists(p):
            rows += [ts(r['time']) for r in csv.DictReader(open(p, newline=''))]
    rows.sort(); marks.sort()
    out, cur = [], None
    for t, e in marks:
        if e.startswith('tracker starting'):
            if cur is not None:
                i = np.searchsorted(rows, t) - 1
                out.append((cur, max(cur, rows[i]) if i >= 0 else cur))
            cur = t
        elif e.startswith('tracker stopped') and cur is not None:
            out.append((cur, t)); cur = None
    if cur is not None:
        out.append((cur, rows[-1]))
    return [(a, b) for a, b in out if b > a]


def players_of(states, b):
    """Online spans in one session: named spans, plus anonymous slots for count - named."""
    spans = defaultdict(list)
    for (t, c, names), nxt in zip(states, states[1:] + [(b, None, None)]):
        named = [n for n in names if n != 'Anonymous Player']
        for n in named:
            spans[n].append([t, nxt[0]])
        for k in range(max(0, c - len(named))):
            spans['?%d' % k].append([t, nxt[0]])
    out = {}
    for n, ss in spans.items():
        ss.sort()
        merged = [ss[0]]
        for s in ss[1:]:
            if s[0] - merged[-1][1] <= 60:        # one missed sample is not a logout
                merged[-1][1] = max(merged[-1][1], s[1])
            else:
                merged.append(s)
        out[n] = merged
    return out


# ------------------------------------------------------------------ sensors

class Sensors:
    """Per-chunk render probability per DT step: q while a player ticks it, b while
    the server runs but no player box covers it (spawn, loaders, farms on tickets).

    b cannot come from empty-server time: the server pauses when empty (0.5 renders/h
    empty vs 140/h online), so b is learned by EM from online time like q:
      q_c = hits while covered / steps covered
      b_c = (all online hits - hits while covered) / (online steps - steps covered)"""

    def __init__(self, q0=0.01, prior=4.0, b0=1e-4, bprior=50.0):
        S = 2 * WORLD
        self.q0, self.prior, self.b0, self.bprior = q0, prior, b0, bprior
        self.qn = np.zeros((S, S)); self.qd = np.zeros((S, S))
        self.hall = np.zeros((S, S)); self.non = 0.0          # every online hit / online steps
        self.acc_n = np.zeros((S, S)); self.acc_d = np.zeros((S, S))   # EM accumulators

    shrink = 0.0         # steps of pseudo-exposure at the 5x5 neighbourhood's pooled rate

    def q(self):
        if self.shrink > 0:
            # A chunk seen covered a few times gets an extreme rate from one or two
            # renders, and its silence then reads as hard evidence. Pool toward the
            # neighbourhood instead: terrain, not single chunks, sets the rate.
            nb = (uniform_filter(self.qn, 5) + self.prior * self.q0 / 25) / (uniform_filter(self.qd, 5) + self.prior / 25)
            return np.clip((self.qn + self.shrink * nb) / (self.qd + self.shrink), 1e-5, 0.9)
        return np.clip((self.qn + self.prior * self.q0) / (self.qd + self.prior), 1e-5, 0.9)

    def b(self):
        # Before any EM pass, flat: the raw online hit rate would read a base its owner
        # sits in for a whole session as an always-on loader. Empty-server logins show
        # no such loaders here (the most common chunk lights after 6 of 129 logins).
        if not self.qd.any():
            return np.full_like(self.hall, self.b0)
        n = np.maximum(self.hall - self.qn, 0) + self.bprior * self.b0
        d = np.maximum(self.non - self.qd, 0) + self.bprior
        return np.clip(n / d, 1e-6, 0.5)

    def add_session(self, S):
        np.add.at(self.hall, (S.hz + S.z0 + WORLD, S.hx + S.x0 + WORLD), S.hw)
        self.non += S.K


# ------------------------------------------------------------------ inference

def box(A, r=R):
    """Sum over the (2r+1)^2 square around each cell, zero outside."""
    return uniform_filter(A, size=2 * r + 1, mode='constant') * (2 * r + 1) ** 2


class Motion:
    def __init__(self, wander=0.25, run=0.08, tele=0.002, out=0.004, back=0.03):
        self.wander, self.run, self.tele, self.out, self.back = wander, run, tele, out, back
        self.stay = 1 - wander - run - tele - out

    def step(self, a, e):
        """Predict: grid probabilities a, ELSEWHERE probability e."""
        s = float(a.sum(dtype=np.float64))
        p = self.stay * a + self.wander * uniform_filter(a, 3, mode='constant') \
            + self.run * uniform_filter(a, 21, mode='constant') + (self.tele * s + self.back * e) / a.size
        return p, e * (1 - self.back) + self.out * s

    def back_step(self, v, ve):
        """Transpose of step, for the backward message."""
        sv = float(v.sum(dtype=np.float64))
        nb = self.stay * v + self.wander * uniform_filter(v, 3, mode='constant') \
            + self.run * uniform_filter(v, 21, mode='constant') + self.tele * sv / v.size + self.out * ve
        return nb, (1 - self.back) * ve + self.back * sv / v.size


class Session:
    """One known-roster stretch: grid, steps, observed renders, players."""

    def __init__(self, feed, a, b, states, lag, soft=None, iso=0.0):
        """soft: [(delay s, weight)] -- spread each render's cause over the steps its
        render delay could put it in, instead of one fixed shift. iso: total hit
        weight of one isometric render, spread over its footprint chunks. hw holds
        P(some render in that chunk was caused in that step)."""
        self.a, self.b, self.lag = a, b, lag
        self.K = max(1, int(math.ceil((b - a) / DT)))
        delays = soft or [(lag, 1.0)]
        dmin, dmax = min(d for d, _ in delays), max(d for d, _ in delays)
        tt, cx, cz = feed.window(a + dmin, a + dmax + self.K * DT)
        if len(cx):
            x0, x1 = max(-WORLD, cx.min() - R - 1), min(WORLD, cx.max() + R + 2)
            z0, z1 = max(-WORLD, cz.min() - R - 1), min(WORLD, cz.max() + R + 2)
        else:
            x0, x1, z0, z1 = 0, 1, 0, 1
        self.x0, self.z0, self.W, self.H = x0, z0, x1 - x0, z1 - z0
        keys, logm, pes, fis = [], [], [], []      # sum of log P(no cause in this step)
        i0, j0 = np.searchsorted(feed.t, [a + dmin, a + dmax + self.K * DT])
        srcs = [(tt, cx, cz, 1.0, feed.pe[i0:j0], feed.first[i0:j0])]
        if iso > 0:
            it, ix, iz = feed.iso_window(a + dmin, a + dmax + self.K * DT)
            ok = (ix >= x0) & (ix < x1) & (iz >= z0) & (iz < z1)
            srcs.append((it[ok], ix[ok], iz[ok], iso / 192, np.full(ok.sum(), -1.0, np.float32),
                         np.zeros(ok.sum(), bool)))
        for t_, x_, z_, w0, pe_, fi_ in srcs:
            for d, w in delays:
                st = np.floor((t_ - a - d) / DT).astype(np.int64)
                ok = (st >= 0) & (st < self.K)
                keys.append(st[ok] * 1000000 + (z_[ok] - z0) * 1000 + (x_[ok] - x0))
                logm.append(np.full(ok.sum(), math.log(max(1e-9, 1 - w * w0))))
                pes.append(pe_[ok])
                fis.append(fi_[ok])
        keys, logm, pes = np.concatenate(keys), np.concatenate(logm), np.concatenate(pes)
        key, inv = np.unique(keys, return_inverse=True)
        lm = np.zeros(len(key)); np.add.at(lm, inv, logm)
        self.hw = (1 - np.exp(lm)).astype(np.float32)
        self.he = np.full(len(key), -1.0, np.float32)   # P(edit) of the hit's renders, -1 unknown
        np.maximum.at(self.he, inv, pes.astype(np.float32))
        self.hf = np.zeros(len(key), bool)              # holds a chunk's first render in the log
        np.logical_or.at(self.hf, inv, np.concatenate(fis))
        self.hk = (key // 1000000).astype(np.int32)
        self.hz = ((key % 1000000) // 1000).astype(np.int32)
        self.hx = (key % 1000).astype(np.int32)
        self.hstart = np.searchsorted(self.hk, np.arange(self.K + 1))
        self.players = players_of(states, b)
        self.alive = {}
        for n, spans in self.players.items():
            m = np.zeros(self.K, bool)
            for s, e in spans:
                m[max(0, int((s - a) // DT)):min(self.K, int(math.ceil((e - a) / DT)))] = True
            self.alive[n] = m
        self.cov = {n: np.zeros(len(self.hk)) for n in self.players}   # P(hit chunk inside n's box)
        self.post, self.track, self.logout = {}, {}, {}
        self.slc = (slice(z0 + WORLD, z0 + WORLD + self.H), slice(x0 + WORLD, x0 + WORLD + self.W))

    def crop(self, A):
        return A[self.slc]


LOGIN_STAY = 0.6     # a login starts where that name logged out, with this weight


def to_grid(S, prior):
    """World-coordinate sparse posterior (cx, cz, w, pe) -> this session's grid."""
    cx, cz, w, pe = prior
    a = np.zeros((S.H, S.W), np.float32)
    i, j = cx - S.x0, cz - S.z0
    ok = (i >= 0) & (i < S.W) & (j >= 0) & (j < S.H)
    np.add.at(a, (j[ok], i[ok]), w[ok])
    return a, pe


def sparse(S, a, e, floor=1e-5):
    j, i = np.nonzero(a > floor)
    return (i + S.x0).astype(np.int32), (j + S.z0).astype(np.int32), a[j, i].astype(np.float32), float(e)


def run_player(S, n, q, b, motion, acc=None, keep=(), prior=None):
    """Forward-backward for player n, the other players acting as background.
    Sets S.cov[n]. acc=(acc_n, acc_d): add n's EM statistics for q. keep: steps whose
    posterior is stored in S.post[n]. prior: n's last logout before this session.
    Also stores n's MAP track in S.track[n] and the final logout in S.logout[n]."""
    S0 = box(np.log1p(-q)).astype(np.float32)
    qh, bh = q[S.hz, S.hx], b[S.hz, S.hx]
    other = np.ones(len(S.hk)); allc = np.zeros(len(S.hk))
    for m, c in S.cov.items():
        if m != n:
            other *= 1 - qh * c
            allc += c
    bp = 1 - (1 - bh) * other
    gain = (np.log1p(qh * (1 - bp) / bp) - np.log1p(-qh)).astype(np.float32)
    alive = S.alive[n]
    K, H, W = S.K, S.H, S.W
    G = H * W
    uni = np.full((H, W), 1.0 / (G + 1), np.float32)

    def lik(k):
        L = S0.copy()
        for h in range(S.hstart[k], S.hstart[k + 1]):
            z, x = S.hz[h], S.hx[h]
            L[max(0, z - R):z + R + 1, max(0, x - R):x + R + 1] += gain[h]
        m = max(float(L.max()), 0.0)
        return np.exp(L - m), math.exp(-m), m

    alpha = np.zeros((K, H, W), np.float32)
    ealpha = np.zeros(K)
    logZ = 0.0
    last = None if prior is None else to_grid(S, prior)
    for k in range(K):
        if not alive[k]:
            continue
        if k > 0 and alive[k - 1]:
            a, e = motion.step(alpha[k - 1], ealpha[k - 1])
        elif last is None:                      # a login with no known logout: anywhere
            a, e = uni.copy(), 1.0 / (G + 1)
        else:                                   # a login: where this name logged out
            a = LOGIN_STAY * last[0] + (1 - LOGIN_STAY) * uni
            e = LOGIN_STAY * last[1] + (1 - LOGIN_STAY) / (G + 1)
        l, le, m = lik(k)
        a = a * l; e = e * le
        s = float(a.sum(dtype=np.float64)) + e
        logZ += math.log(s) + m
        alpha[k] = a / s; ealpha[k] = e / s
        if k + 1 >= K or not alive[k + 1]:      # a logout: filtered == smoothed here
            last = (alpha[k], ealpha[k])
    S.logout[n] = sparse(S, *last) if last is not None and alive.any() else prior
    cov = np.zeros(len(S.hk))
    post, track = {}, []
    beta = eb = None
    for k in range(K - 1, -1, -1):
        if not alive[k]:
            beta = None
            continue
        if beta is None:                        # last step of a run
            beta, eb = np.ones((H, W), np.float32), 1.0
        g = alpha[k] * beta
        ge = ealpha[k] * eb
        s = float(g.sum(dtype=np.float64)) + ge
        g /= s; ge /= s
        if k in keep:
            post[k] = (g.copy(), ge)
        j, i = np.unravel_index(int(g.argmax()), g.shape)
        track.append((k, S.x0 + i, S.z0 + j, float(g[j, i]), ge))
        lo, hi = S.hstart[k], S.hstart[k + 1]
        if lo < hi or acc is not None:
            C = np.clip(box(g), 0, 1)
            cov[lo:hi] = C[S.hz[lo:hi], S.hx[lo:hi]]
            if acc is not None:
                acc[1] += C
                if lo < hi:
                    w = cov[lo:hi] / np.maximum(1, allc[lo:hi] + cov[lo:hi])
                    np.add.at(acc[0], (S.hz[lo:hi], S.hx[lo:hi]), w)
        if k > 0 and alive[k - 1]:              # beta_{k-1} = T^T (lik_k * beta_k)
            l, le, m = lik(k)
            nb, ne = motion.back_step(l * beta, le * eb)
            z = max(float(nb.max()), ne)
            beta, eb = nb / z, ne / z
        else:
            beta = None
    S.cov[n] = cov
    S.post[n] = post
    S.track[n] = np.array(track[::-1]).reshape(-1, 5)
    return logZ


def joint_filter(S, q, b, motion, priors):
    """All players filtered forward in lockstep; sets S.cov from the filtered boxes.

    This is the initialisation that identity needs. Sweeping one player's whole
    trajectory at a time lets whoever goes first take the strongest cluster at every
    moment, and the sweeps then lock in that swap. Stepping everyone together, a
    player already pinned keeps their box by continuity (they claim the step's
    renders first), and a player who just logged in is left with the renders nobody
    present explains -- which is what a box born after a join is."""
    S0 = box(np.log1p(-q)).astype(np.float32)
    qh, bh = q[S.hz, S.hx], b[S.hz, S.hx]
    names = list(S.players)
    K, H, W = S.K, S.H, S.W
    G = H * W
    uni = np.full((H, W), 1.0 / (G + 1), np.float32)
    cur = {n: None for n in names}             # filtered (a, e) at the previous step
    last = {n: (None if priors.get(n) is None else to_grid(S, priors[n])) for n in names}
    since = {n: 0 for n in names}              # step the current run began
    cov = {n: np.zeros(len(S.hk)) for n in names}
    for k in range(K):
        lo, hi = S.hstart[k], S.hstart[k + 1]
        pred, ccov = {}, {}
        for n in names:
            if not S.alive[n][k]:
                if cur[n] is not None:
                    last[n] = cur[n]
                cur[n] = None
                continue
            if cur[n] is not None:
                pred[n] = motion.step(*cur[n])
            else:
                since[n] = k
                if last[n] is None:
                    pred[n] = (uni.copy(), 1.0 / (G + 1))
                else:
                    pred[n] = (LOGIN_STAY * last[n][0] + (1 - LOGIN_STAY) * uni,
                               LOGIN_STAY * last[n][1] + (1 - LOGIN_STAY) / (G + 1))
            if hi > lo:
                ccov[n] = np.clip(box(pred[n][0]), 0, 1)[S.hz[lo:hi], S.hx[lo:hi]]
        for n in sorted(pred, key=lambda n: since[n]):      # longest-present first
            a, e = pred[n]
            if hi > lo:
                other = np.ones(hi - lo)
                for m, c in ccov.items():
                    if m != n:
                        other *= 1 - qh[lo:hi] * c
                bp = 1 - (1 - bh[lo:hi]) * other
                gain = (np.log1p(qh[lo:hi] * (1 - bp) / bp) - np.log1p(-qh[lo:hi])).astype(np.float32)
                L = S0.copy()
                for h in range(hi - lo):
                    z, x = S.hz[lo + h], S.hx[lo + h]
                    L[max(0, z - R):z + R + 1, max(0, x - R):x + R + 1] += gain[h]
            else:
                L = S0
            m = max(float(L.max()), 0.0)
            a = a * np.exp(L - m); e = e * math.exp(-m)
            s = float(a.sum(dtype=np.float64)) + e
            cur[n] = (a / s, e / s)
            if hi > lo:
                ccov[n] = np.clip(box(cur[n][0]), 0, 1)[S.hz[lo:hi], S.hx[lo:hi]]
                cov[n][lo:hi] = ccov[n]
    S.cov = cov


def infer(S, q, b, motion, sweeps=2, keep=(), learn=False, priors=None):
    """Joint forward filter to set everyone's coverage, then per-player
    forward-backward sweeps against the others' coverage; the last sweep keeps
    posteriors and/or EM statistics. q, b: this session's crop."""
    order = sorted(S.players, key=lambda n: -S.alive[n].sum())
    acc = [np.zeros((S.H, S.W)), np.zeros((S.H, S.W))] if learn else None
    priors = priors or {}
    if len(S.players) > 1:
        joint_filter(S, q, b, motion, priors)
    tot = 0.0
    for it in range(sweeps):
        fin = it == sweeps - 1
        tot = 0.0
        for n in order:
            tot += run_player(S, n, q, b, motion, acc if fin else None, keep if fin else (), priors.get(n))
    return tot, acc


def work(job):
    """One session in a worker process."""
    S, q, b, motion, sweeps, keep, learn, priors = job
    S.post, S.track, S.logout = {}, {}, {}
    tot, acc = infer(S, q, b, motion, sweeps, keep, learn, priors)
    return tot, acc, S.post, S.track, S.logout, S.cov


# ------------------------------------------------------------------ scoring

def judge(S, P, pe, tx, tz):
    tc = (math.floor(tx / 16), math.floor(tz / 16))
    P = P.astype(np.float64)
    j, i = np.unravel_index(P.argmax(), P.shape)
    mx, mz = (S.x0 + i) * 16 + 8, (S.z0 + j) * 16 + 8
    ti, tj = tc[0] - S.x0, tc[1] - S.z0
    pt = float(P[tj, ti]) if 0 <= ti < S.W and 0 <= tj < S.H else 0.0
    return dict(err=math.hypot(mx - tx, mz - tz), cheb=max(abs(mx - tx), abs(mz - tz)),
                pmax=float(P.max()), ptrue=pt, pelse=float(pe), d=((S.x0 + i) - tc[0], (S.z0 + j) - tc[1]))


def score(sessions, cal, oracle=False):
    """Named track at each truth point; with oracle, the nearest track of ANY name
    (localisation without identity)."""
    rows = []
    for r in cal:
        t = ts(r['time'])
        tx, tz = float(r['x']), float(r['z'])
        S = next((S for S in sessions if S.a <= t < S.b), None)
        k = None if S is None else int((t - S.a) // DT)
        names = [r['player']] if not oracle else (list(S.post) if S else [])
        best = None
        for n in names:
            if S is None or k not in S.post.get(n, {}):
                continue
            s = judge(S, *S.post[n][k], tx, tz)
            s['who'] = n
            if best is None or s['err'] < best['err']:
                best = s
        rows.append((r, best))
    return rows


def report(rows, label):
    print('\n== ' + label)
    got = []
    for r, s in rows:
        if s is None:
            print('  %s %-9s NO TRACK' % (r['time'][5:19], r['activity']))
            continue
        got.append(s)
        print('  %s %-9s err %6.1f cheb %5.1f  dchunk %+4d %+4d  Pmax %.2f  Ptrue %.2f  Pelse %.2f  %s' % (
            r['time'][5:19], r['activity'], s['err'], s['cheb'], s['d'][0], s['d'][1], s['pmax'], s['ptrue'],
            s['pelse'], s.get('who', '')))
    if got:
        e = sorted(x['err'] for x in got)
        print('  tracked %d/%d  mean %.0f median %.0f  cheb<=8 %d  euclid<=8 %d <=16 %d <=32 %d <=64 %d' % (
            len(got), len(rows), sum(e) / len(e), e[len(e) // 2], sum(x['cheb'] <= 8 for x in got),
            sum(x <= 8 for x in e), sum(x <= 16 for x in e), sum(x <= 32 for x in e), sum(x <= 64 for x in e)))
        # A claim is made only when the posterior is sure enough; precision is what the
        # 90% target is about, coverage is what abstaining costs.
        for tau in (0.2, 0.5, 0.8):
            cl = [x for x in got if x['pmax'] >= tau and x['pelse'] < 0.5]
            ok = sum(x['cheb'] <= 8 for x in cl)
            near = sum(x['cheb'] <= 24 for x in cl)
            print('    claim at P>=%.1f: %2d claims, %2d in gate (%s), %2d within 1 chunk, coverage %d/%d' % (
                tau, len(cl), ok, '%.0f%%' % (100 * ok / len(cl)) if cl else '-', near, ok, len(rows)))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('feed'); ap.add_argument('data'); ap.add_argument('cal')
    ap.add_argument('--em', type=int, default=2)
    ap.add_argument('--lag', type=float, default=45.0)
    ap.add_argument('--sweeps', type=int, default=2)
    ap.add_argument('--only-cal', action='store_true', help='EM on calibration sessions only (fast)')
    ap.add_argument('--save', help='write the learned sensor map (npz)')
    ap.add_argument('--load', help='start from a saved sensor map')
    ap.add_argument('--workers', type=int, default=10)
    ap.add_argument('--tracks', help='write every MAP track point (csv)')
    args = ap.parse_args()
    t0 = time.time()
    feed = Feed(args.feed)
    roster = Roster(os.path.join(args.data, 'players.csv'))
    roster.clip_to(alive_intervals(args.data))
    cal = list(csv.DictReader(open(args.cal, newline='')))
    calt = [ts(r['time']) for r in cal]
    sensors = Sensors()
    sessions = []
    for a, b, st in roster.sessions():
        if b - a < DT or (args.only_cal and not any(a <= t < b for t in calt)):
            continue
        sessions.append(Session(feed, a, b, st, args.lag))
        sensors.add_session(sessions[-1])
    print('feed %d renders, online steps %d, %.1fs' % (len(feed.t), sensors.non, time.time() - t0))
    big = max(sessions, key=lambda S: S.K * S.H * S.W)
    print('sessions %d, steps %d, biggest %s K=%d grid %dx%d players %d' % (
        len(sessions), sum(S.K for S in sessions), iso(big.a), big.K, big.H, big.W, len(big.players)))
    if args.load:
        Z = np.load(args.load)
        sensors.qn, sensors.qd = Z['qn'], Z['qd']
    keep = [set(int((t - S.a) // DT) for t in calt if S.a <= t < S.b) for S in sessions]
    motion = Motion()
    order = sorted(range(len(sessions)), key=lambda i: -int(sessions[i].K) * int(sessions[i].H)
                   * int(sessions[i].W) * len(sessions[i].players))
    from multiprocessing import Pool
    with Pool(args.workers) as pool:
        for it in range(args.em + 1):
            learn = it < args.em or bool(args.save)
            q, b = sensors.q(), sensors.b()
            jobs = []
            for i in order:
                S = sessions[i]
                pri = {}
                for n in S.players:
                    if n.startswith('?'):
                        continue
                    for P in reversed(sessions[:i]):         # that name's last logout before
                        if n in P.logout and P.logout[n] is not None:
                            pri[n] = P.logout[n]
                            break
                jobs.append((S, S.crop(q), S.crop(b), motion, args.sweeps, keep[i], learn, pri))
            tot = 0.0
            acc_n, acc_d = np.zeros_like(sensors.qn), np.zeros_like(sensors.qd)
            for i, (lz, acc, post, track, logout, cov) in zip(order, pool.imap(work, jobs)):
                S = sessions[i]
                S.post, S.track, S.logout, S.cov = post, track, logout, cov
                tot += lz
                if acc is not None:
                    acc_n[S.slc] += acc[0]; acc_d[S.slc] += acc[1]
            print('pass %d loglik %.1f  %.0fs' % (it, tot, time.time() - t0))
            report(score(sessions, cal), 'pass %d' % it)
            report(score(sessions, cal, oracle=True), 'pass %d, ORACLE identity (nearest track of any name)' % it)
            if learn:
                sensors.qn, sensors.qd = acc_n, acc_d
                print('  q: chunks exposed>1 step %d, q>=0.05 %d' % ((sensors.qd > 1).sum(), (sensors.q() >= 0.05).sum()))
                if args.save:
                    np.savez_compressed(args.save, qn=sensors.qn, qd=sensors.qd)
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
