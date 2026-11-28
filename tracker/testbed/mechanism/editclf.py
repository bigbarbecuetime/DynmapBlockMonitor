"""P(edit | pixel diff) from QA truth, applied to elgeis changes.csv (GPU, torch).

Features of one diff record: was/now colour (RGB, HSV value and saturation, deltas),
"now is grey/brick/plank-like" (low saturation), shape (kind, cells, comps, biggest).
Logistic model; evaluated leave-captures-out, then fit on all and applied.
usage: python editclf.py QA_DIFFS.csv [ELGEIS_CHANGES.csv OUT.csv]
"""
import csv, sys
import numpy as np
import torch

KINDS = ['single', 'run', 'patch', 'scattered']


def rgb(h):
    try:
        v = int(h, 16)
    except ValueError:
        return (0.0, 0.0, 0.0)
    return ((v >> 16) & 255) / 255.0, ((v >> 8) & 255) / 255.0, (v & 255) / 255.0


def feats(kind, cells, comps, biggest, was, now):
    a, b = np.array(rgb(was)), np.array(rgb(now))
    f = []
    for c in (a, b):
        mx, mn = c.max(), c.min()
        f += list(c) + [mx, mx - mn, float(c[1] > c[0] and c[1] > c[2])]    # value, chroma, green
    f += list(b - a) + [float(np.abs(b - a).sum())]
    f += [float(kind == k) for k in KINDS]
    for v in (cells, comps, biggest):
        try:
            f.append(np.log1p(float(v)))
        except ValueError:
            f.append(0.0)
    return f


def fit(X, y, steps=1500, l2=1e-3):
    dev = torch.device('cuda')
    X = torch.tensor(X, dtype=torch.float32, device=dev)
    y = torch.tensor(y, dtype=torch.float32, device=dev)
    mu, sd = X.mean(0), X.std(0) + 1e-6
    Xn = (X - mu) / sd
    # small MLP: colour interactions (grass -> stone vs dirt -> grass) are not linear
    net = torch.nn.Sequential(torch.nn.Linear(X.shape[1], 32), torch.nn.ReLU(), torch.nn.Linear(32, 1)).to(dev)
    opt = torch.optim.Adam(net.parameters(), lr=0.01, weight_decay=l2)
    for _ in range(steps):
        opt.zero_grad()
        loss = torch.nn.functional.binary_cross_entropy_with_logits(net(Xn)[:, 0], y)
        loss.backward()
        opt.step()
    return lambda Z: torch.sigmoid(net((torch.tensor(Z, dtype=torch.float32, device=dev) - mu) / sd)[:, 0]).detach().cpu().numpy()


def main(qa, src=None, dst=None):
    torch.set_num_threads(1)
    rows = list(csv.DictReader(open(qa, newline='')))
    X = np.array([feats(r['kind'], r['cells'], r['comps'], r['biggest'], r['was'], r['now']) for r in rows])
    y = np.array([float(r['edit']) for r in rows])
    caps = sorted(set(r['capture'] for r in rows))
    rng = np.random.default_rng(0)
    rng.shuffle(caps)
    folds = [set(caps[i::5]) for i in range(5)]
    pred = np.zeros(len(rows))
    for f in folds:
        te = np.array([r['capture'] in f for r in rows])
        pred[te] = fit(X[~te], y[~te])(X[te])
    base = y.mean()
    ll = -np.mean(y * np.log(np.clip(pred, 1e-6, 1)) + (1 - y) * np.log(np.clip(1 - pred, 1e-6, 1)))
    ll0 = -np.mean(y * np.log(base) + (1 - y) * np.log(1 - base))
    print('held-out by capture: n=%d edit rate %.2f  log-loss %.3f (constant %.3f)' % (len(y), base, ll, ll0))
    for t in (0.5, 0.8, 0.9):
        s = pred >= t
        print('  P>=%.1f: %4d diffs, %.2f are edits (recall %.2f)' % (t, s.sum(), y[s].mean() if s.any() else 0, y[s].sum() / y.sum()))
    s = pred <= 0.3
    print('  P<=0.3: %4d diffs, %.2f are edits' % (s.sum(), y[s].mean() if s.any() else 0))
    if src:
        model = fit(X, y)
        out = csv.writer(open(dst, 'w', newline=''))
        out.writerow(['tile_ts', 'tile', 'pedit'])
        n = 0
        Z, keys = [], []
        for r in csv.DictReader(open(src, newline='')):
            if r['kind'] in ('first-sight', 'sweep', '') or not r.get('was'):
                continue
            Z.append(feats(r['kind'], r['cells'], r['comps'], r['biggest'], r['was'], r['now']))
            keys.append((r['tile_ts'], r['tile']))
        p = model(np.array(Z))
        for (t, tile), v in zip(keys, p):
            out.writerow([t, tile, '%.3f' % v])
        print('elgeis diffs scored %d, P(edit)>=0.8: %d, <=0.3: %d' % (len(p), (p >= 0.8).sum(), (p <= 0.3).sum()))


if __name__ == '__main__':
    main(*sys.argv[1:])
