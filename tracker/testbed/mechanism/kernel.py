"""Measure evidence->player distance kernels and render delay on QA captures.

Read-only over capture folders. Prints aggregate tables only.
usage: python -I kernel.py RUNROOT [RUNROOT...]
"""
import csv, sys, os, math, bisect, re, glob
from datetime import datetime, timezone
from collections import defaultdict

def ts(s):
    s = s.strip()
    if not s:
        return None
    if s.endswith('Z'):
        s = s[:-1]
    if '.' in s:
        a, b = s.split('.')
        s = a + '.' + b[:6]
        f = '%Y-%m-%dT%H:%M:%S.%f'
    else:
        f = '%Y-%m-%dT%H:%M:%S'
    return datetime.strptime(s, f).replace(tzinfo=timezone.utc).timestamp()

TILE = re.compile(r'/flat2/(-?\d+)_(-?\d+)/(-?\d+)_(-?\d+)\.png')

def load_capture(c):
    pos = defaultdict(list)          # player -> [(t, x, z)] overworld only
    for r in csv.DictReader(open(os.path.join(c, 'harness/truth.csv'))):
        if r['world'] != 'world':
            continue
        pos[r['player']].append((ts(r['time']), float(r['x']), float(r['z'])))
    for p in pos:
        pos[p].sort()
    edits = []
    for r in csv.DictReader(open(os.path.join(c, 'harness/truth_events.csv'))):
        if r['event'] in ('mine', 'build'):
            x, y, z = r['detail'].split()
            edits.append((ts(r['time']), r['event'], r['player'], int(x), int(z)))
    env = []
    pe = os.path.join(c, 'harness/truth_environment.csv')
    if os.path.exists(pe):
        for r in csv.DictReader(open(pe)):
            try:
                env.append((ts(r['time']), r['event'] + ':' + r['source'], int(r['x']), int(r['z'])))
            except ValueError:
                pass
    gen = []
    pc = os.path.join(c, 'harness/truth_chunks.csv')
    if os.path.exists(pc):
        for r in csv.DictReader(open(pc)):
            if r['event'] == 'load' and r['new_chunk'] == 'true' and r['world'] == 'world':
                gen.append((ts(r['time']), int(r['x']), int(r['z'])))
    tiles = []
    for r in csv.DictReader(open(os.path.join(c, 'data/chunks.csv'))):
        m = TILE.search(r.get('tile') or '')
        if not m or not r.get('tile_ts'):
            continue
        tx, tz = int(m.group(3)), int(m.group(4))
        tiles.append((int(r['tile_ts']) / 1000.0, tx * 8, -(tz + 1) * 8))
    return pos, edits, env, gen, tiles

def at(track, t, tol=1.5):
    i = bisect.bisect_left(track, (t,))
    best = None
    for j in (i - 1, i):
        if 0 <= j < len(track) and abs(track[j][0] - t) <= tol:
            if best is None or abs(track[j][0] - t) < abs(best[0] - t):
                best = track[j]
    return best

def nearest(pos, t, x, z):
    d = None
    for p, tr in pos.items():
        s = at(tr, t)
        if s is None:
            continue
        e = math.hypot(s[1] - x, s[2] - z)
        if d is None or e < d[0]:
            d = (e, p, s)
    return d

def q(v, ps=(0.1, 0.5, 0.9, 0.99)):
    if not v:
        return '-'
    v = sorted(v)
    return ' '.join('%g' % round(v[min(len(v) - 1, int(p * len(v)))], 1) for p in ps)

def frac(v, lim):
    return '%.3f' % (sum(1 for a in v if a <= lim) / len(v)) if v else '-'

def main(roots):
    caps = []
    for r in roots:
        caps += sorted(glob.glob(os.path.join(r, '*/runs/*')))
    caps = [c for c in caps if os.path.exists(os.path.join(c, 'harness/truth.csv'))
            and os.path.exists(os.path.join(c, 'data/chunks.csv'))]
    k_env = defaultdict(list)       # kind -> block distance to nearest player
    k_envc = defaultdict(list)      # kind -> chunk-centre distance
    k_envk = defaultdict(list)      # kind -> (chebyshev chunk distance, chunk-centre euclid) to nearest-by-chebyshev player
    k_gen = []                      # chebyshev chunk distance to nearest player chunk
    delay = defaultdict(list)
    tile_d = defaultdict(list)      # cause class -> tile-centre distance to nearest player at cause time
    counts = defaultdict(int)
    for c in caps:
        pos, edits, env, gen, tiles = load_capture(c)
        if not pos:
            continue
        counts['captures'] += 1
        for t, k, x, z in env:
            n = nearest(pos, t, x + .5, z + .5)
            if n is None:
                k_env[k + ' (no-player)'].append(-1)
                continue
            k_env[k].append(n[0])
            cx, cz = (x // 16) * 16 + 8, (z // 16) * 16 + 8
            k_envc[k].append(math.hypot(n[2][1] - cx, n[2][2] - cz))
            # Box vs disc: a sim-distance box reaches chunk-centre distances
            # past 128 in its corners, a 128 disc never does.
            best = None
            for p, tr in pos.items():
                s = at(tr, t)
                if s is None:
                    continue
                d = (max(abs(int(s[1] // 16) - x // 16), abs(int(s[2] // 16) - z // 16)),
                     math.hypot(s[1] - cx, s[2] - cz))
                best = d if best is None else min(best, d)
            k_envk[k].append(best)
        for t, cx, cz in gen:
            best = None
            for p, tr in pos.items():
                s = at(tr, t, 2.5)
                if s is None:
                    continue
                d = max(abs(int(s[1] // 16) - cx), abs(int(s[2] // 16) - cz))
                best = d if best is None else min(best, d)
            if best is not None:
                k_gen.append(best)
        # index causes by 8x8 cell
        cells = defaultdict(list)
        for t, ev, p, x, z in edits:
            cells[(x // 8 * 8, z // 8 * 8)].append((t, 'edit', x, z))
        for t, k, x, z in env:
            cells[(x // 8 * 8, z // 8 * 8)].append((t, 'env:' + k, x, z))
        for t, cx, cz in gen:
            for dx in (0, 8):
                for dz in (0, 8):
                    cells[(cx * 16 + dx, cz * 16 + dz)].append((t, 'generate', cx * 16 + 8, cz * 16 + 8))
        for k in cells:
            cells[k].sort()
        for R, x0, z0 in tiles:
            counts['tiles'] += 1
            cand = [e for e in cells.get((x0, z0), []) if R - 240 <= e[0] <= R]
            if not cand:
                counts['tile-unexplained'] += 1
                n = nearest(pos, R - 50, x0 + 4, z0 + 4)
                if n:
                    tile_d['unexplained(@R-50)'].append(n[0])
                continue
            t, cls, x, z = cand[-1]
            cls = cls if not cls.startswith('env:') else 'env:' + cls.split(':')[1]
            counts['tile-' + cls] += 1
            delay[cls].append(R - t)
            n = nearest(pos, t, x0 + 4, z0 + 4)
            if n:
                tile_d[cls].append(n[0])
    print('counts', dict(counts))
    print('\n# K1 server environment events: distance block->nearest player (p10 p50 p90 p99), frac<=32, frac<=128(chunk-centre)')
    for k in sorted(k_env, key=lambda k: -len(k_env[k])):
        v = k_env[k]
        print('%-34s n=%5d  %-24s  <=32:%s  cc<=128:%s' % (k, len(v), q(v), frac(v, 32), frac(k_envc.get(k, []), 128)))
    print('\n# K1b box vs disc: chebyshev chunk distance to nearest player chunk (p50 p90 p99 max),'
          ' frac cheb<=8, cheb<=10, and frac outside the 128 disc (cc>128) of each player')
    for k in sorted(k_envk, key=lambda k: -len(k_envk[k])):
        v = k_envk[k]
        ch = [a for a, _ in v]
        out = sum(1 for a, e in v if e > 128) / len(v)
        print('%-34s n=%5d  cheb %-16s max %2d  <=8:%s <=10:%s  cc>128:%.3f' % (
            k, len(v), q(ch, (0.5, 0.9, 0.99)), max(ch), frac(ch, 8), frac(ch, 10), out))
    print('\n# K2 chunk generation: chebyshev chunk distance to nearest player chunk')
    hist = defaultdict(int)
    for d in k_gen:
        hist[d] += 1
    print(' '.join('%d:%d' % (d, hist[d]) for d in sorted(hist)))
    print('\n# K3 public flat2 tile notifications by most-recent cause in cell (240s lookback)')
    print('delay R - cause (p10 p50 p90 p99)')
    for k in sorted(delay, key=lambda k: -len(delay[k])):
        print('%-34s n=%5d delay %-24s  tile->player %-24s <=8:%s <=16:%s' % (
            k, len(delay[k]), q(delay[k]), q(tile_d[k]), frac(tile_d[k], 8), frac(tile_d[k], 16)))
    v = tile_d['unexplained(@R-50)']
    print('%-34s n=%5d tile->player %s' % ('unexplained(@R-50)', len(v), q(v)))

if __name__ == '__main__':
    main(sys.argv[1:])
