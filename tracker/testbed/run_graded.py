#!/usr/bin/env python3
"""Run the graded scenarios (scenarios/graded/*.yml) one after another on one slot.

The levels go from easy to hard -- one player, several apart, staggered and
near-simultaneous joins, players sharing one tick box, pearls and portals -- so
a model change can be read level by level instead of as one number.

    python run_graded.py --name suite --java "C:\\Program Files\\Java\\jdk-26.0.1\\bin\\java.exe"
    python run_graded.py --name suite --only g1_solo g6_together --force

A scenario that already has a finished capture (harness/done.marker) is skipped
unless --force, so a batch that dies halfway resumes where it stopped. Runs are
sequential: two servers would fight over ports, disk and CPU.
Score with: node score_occupancy.js --run suite
"""
import argparse
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
GRADED = HERE / "scenarios" / "graded"


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--name", default="suite", help="provisioned slot under run/")
    ap.add_argument("--only", nargs="*", help="scenario stems, default every graded scenario")
    ap.add_argument("--force", action="store_true", help="re-run scenarios that already finished")
    ap.add_argument("--java", default=None)
    ap.add_argument("--heap", default="3G")
    args = ap.parse_args()

    stems = args.only or sorted(p.stem for p in GRADED.glob("*.yml"))
    for stem in stems:
        done = HERE / "run" / args.name / "runs" / stem / "harness" / "done.marker"
        if done.exists() and not args.force:
            print(f"== {stem}: already captured, skipping", flush=True)
            continue
        cmd = [sys.executable, "-u", str(HERE / "run.py"), "--name", args.name,
               "--scenario", str(GRADED / f"{stem}.yml"), "--heap", args.heap]
        if args.java:
            cmd += ["--java", args.java]
        print(f"== {stem}: starting {time.strftime('%H:%M:%S')}", flush=True)
        started = time.time()
        result = subprocess.run(cmd)
        print(f"== {stem}: exit {result.returncode} after {time.time() - started:.0f}s", flush=True)


if __name__ == "__main__":
    main()
