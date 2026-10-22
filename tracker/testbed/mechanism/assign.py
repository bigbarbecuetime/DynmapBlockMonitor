"""Who-was-there accuracy from a boxhmm run log (named + ORACLE tables) and its truth CSV.

usage: python assign.py RUN_LOG TRUTH_CSV
"""
import csv, re, sys
from collections import Counter

PAT = re.compile(r'  (\S+) (\S+)\s+err\s+([\d.]+).*?(\S+)$', re.M)


def main(log, truth):
    txt = open(log).read()
    # the last pass's two tables: '== pass N' (named) then '== pass N, ORACLE ...'
    blocks = re.split(r'^== pass \d+', txt, flags=re.M)
    named, oracle = blocks[-2], blocks[-1]
    N = [(float(m.group(3)), m.group(4)) for m in PAT.finditer(named)]
    O = [(float(m.group(3)), m.group(4)) for m in PAT.finditer(oracle)]
    who = [r['player'] for r in csv.DictReader(open(truth, newline=''))]
    n = len(O)
    pos = sum(e <= 32 for e, _ in O)
    name = sum(w == p for (_, w), p in zip(O, who))
    both = sum(e <= 32 for e, _ in N)
    print('points %d: a track of some name within 32: %d%%   nearest track has the right name: %d%%   '
          'named track within 32: %d%%' % (n, 100 * pos / n, 100 * name / n, 100 * both / n))
    print('  wrong-name pairs:', Counter((p, w) for (_, w), p in zip(O, who) if w != p).most_common(5))


if __name__ == '__main__':
    main(*sys.argv[1:])
