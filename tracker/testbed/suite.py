#!/usr/bin/env python3
"""Run every scenario across every world, then score them together.

One command, one comparable set of numbers, so a change to the tracker can be
judged on more than the landscape it happened to be tried on. Worlds differ in
the thing that actually matters to the signal -- how much terrain a moving
player pulls into existence -- so a rule tuned on rolling plains is checked
against amplified peaks and a superflat where every chunk looks the same.

    python suite.py                     # everything, sequentially
    python suite.py --only plains_basic # one scenario, still across worlds
    python suite.py --worlds plains     # one world, every scenario

Runs are sequential on purpose: two servers would fight over the ports, the
disk, and the CPU, and a render queue starved by a neighbour would be measured
as a slow tracker.
"""

import argparse
import json
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent

# The world types, chosen for how much they make the ground move rather than
# for how they look: amplified generates far more distinct terrain per step,
# superflat almost none, and large_biomes stretches the distance between the
# features that trigger ambient renders.
WORLDS = {
    "plains":  {"seed": "1337", "level_type": "minecraft:normal"},
    "peaks":   {"seed": "4242", "level_type": "minecraft:amplified"},
    "wide":    {"seed": "99",   "level_type": "minecraft:large_biomes"},
    "flatland": {"seed": "7",   "level_type": "minecraft:flat"},
}

SCENARIOS = ["plains_basic", "crossings", "crowd", "quiet"]

MC_PORT = 25566
WEB_PORT = 8124


def run(cmd, **kw):
    print("+", " ".join(str(c) for c in cmd), flush=True)
    return subprocess.run(cmd, check=True, **kw)


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--worlds", nargs="*", default=list(WORLDS))
    ap.add_argument("--only", nargs="*", default=SCENARIOS)
    ap.add_argument("--fresh-world", action="store_true",
                    help="regenerate each world first: the overloaded-queue case, not the "
                         "one a long-lived server presents")
    args = ap.parse_args()

    results = []
    for world in args.worlds:
        spec = WORLDS[world]
        run([sys.executable, str(HERE / "setup.py"), "--name", world,
             "--seed", spec["seed"], "--level-type", spec["level_type"],
             "--mc-port", str(MC_PORT), "--web-port", str(WEB_PORT)])
        for scenario in args.only:
            path = HERE / "scenarios" / f"{scenario}.yml"
            if not path.exists():
                print(f"  no scenario {scenario}, skipping")
                continue
            name = f"{world}_{scenario}"
            started = time.time()
            cmd = [sys.executable, "-u", str(HERE / "run.py"), "--name", world,
                   "--scenario", str(path), "--mc-port", str(MC_PORT),
                   "--web-port", str(WEB_PORT)]
            if args.fresh_world:
                cmd.append("--fresh-world")
            try:
                run(cmd)
            except subprocess.CalledProcessError as e:
                print(f"  {name} FAILED ({e.returncode})")
                results.append({"run": name, "error": e.returncode})
                continue
            # Score straight away and keep the report next to the run, so a
            # suite that dies halfway still leaves finished measurements behind.
            score = HERE / "run" / world / "runs" / scenario / "score.json"
            subprocess.run(["node", str(HERE / "score.js"), "--run", world,
                            "--scenario", scenario], check=False)
            if score.exists():
                data = json.loads(score.read_text())
                data["run"] = name
                data["scenario"] = scenario
                data["world"] = world
                data["wallSec"] = round(time.time() - started)
                score.write_text(json.dumps(data, indent=2))
                results.append(data)

    summary = HERE / "suite.json"
    summary.write_text(json.dumps(results, indent=2))
    print(f"\n=== suite: {len(results)} runs -> {summary}")
    for r in results:
        if "error" in r:
            print(f"  {r['run']:28s} FAILED")
            continue
        p, a = r["placement"], r["attribution"]
        print(f"  {r['run']:28s} p50 {str(p['p50']) + 'b':>6}  p90 {str(p['p90']) + 'b':>6}  "
              f"named {a['namedShare'] * 100:3.0f}%  correct {a['correct'] * 100:3.0f}%  "
              f"tracks {r['tracks']:3d}")


if __name__ == "__main__":
    main()
