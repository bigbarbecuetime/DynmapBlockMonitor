#!/usr/bin/env python3
"""Run one scenario end to end: server, Dynmap, scripted players, real tracker.

The tracker is not simulated, imported, or given a shortcut. It is started as
the same process the production deployment runs, pointed at this server's
Dynmap and this server's Server List Ping, writing the same two CSVs. Whatever
it can work out here, it can work out there.

    python run.py --scenario scenarios/plains_basic.yml --name plains

Leaves everything behind in run/<name>/: the world, the server log, the
tracker's data/, and truth.csv from the harness. score.js reads the last two.
"""

import argparse
import os
import shutil
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
TRACKER = HERE.parent / "tracker.py"


def wait_for(predicate, timeout, what, poll=2.0):
    end = time.time() + timeout
    while time.time() < end:
        if predicate():
            return True
        time.sleep(poll)
    raise SystemExit(f"timed out waiting for {what} after {timeout:g}s")


def port_in_use(port):
    import socket
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(1.0)
        return s.connect_ex(("127.0.0.1", port)) == 0


def drain(chunks_csv, poll, max_sec):
    """Keep polling until the renders stop arriving.

    A tile is queued by the block event that caused it and rendered whenever
    the server gets round to it -- a minute or more behind on a busy queue, and
    that lag is the render delay the model spends its time estimating. Stopping
    the tracker when the last scripted step finishes therefore throws away the
    tiles that step produced, which reads as the tracker missing the end of
    every route. So: wait for quiet, with a ceiling.
    """
    print("draining the render queue (waiting for the feed to go quiet)")
    quiet_needed = max(3, int(60 / poll))
    last_size, quiet, waited = -1, 0, 0.0
    while waited < max_sec:
        size = chunks_csv.stat().st_size if chunks_csv.exists() else 0
        quiet = quiet + 1 if size == last_size else 0
        last_size = size
        if quiet >= quiet_needed:
            print(f"  quiet for {quiet * poll:.0f}s after {waited:.0f}s")
            return
        time.sleep(poll)
        waited += poll
    print(f"  still arriving after {max_sec:g}s; stopping anyway")


def dynmap_up(web_port):
    def check():
        try:
            with urllib.request.urlopen(
                    f"http://127.0.0.1:{web_port}/up/configuration", timeout=4) as r:
                return r.status == 200
        except Exception:
            return False
    return check


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--name", default="plains")
    ap.add_argument("--scenario", required=True)
    ap.add_argument("--mc-port", type=int, default=25566)
    ap.add_argument("--web-port", type=int, default=8124)
    ap.add_argument("--java", default=os.environ.get("TESTBED_JAVA", r"C:\Program Files\Java\jdk-21\bin\java"))
    ap.add_argument("--heap", default="2G")
    ap.add_argument("--poll", default="10", help="tracker poll interval, seconds")
    ap.add_argument("--drain", type=float, default=420,
                    help="seconds to keep polling after the scenario, waiting for the render queue")
    # SETTLED GROUND IS THE DEFAULT, because it is the case that matters: the
    # server this tracker watches has been up for years and nearly all of its
    # terrain already exists. Walking players through virgin chunks generates
    # about thirty times more map work than Dynmap can render, which buries the
    # measurement under a queue that no configuration fixes -- a fine stress
    # test, and the wrong thing to tune against.
    ap.add_argument("--fresh-world", dest="fresh_world", action="store_true", default=False,
                    help="delete the world first: every chunk generates as players walk into it, "
                         "which saturates the render queue and measures the overloaded case")
    ap.add_argument("--keep-data", action="store_true",
                    help="append to an existing tracker data dir instead of starting clean")
    args = ap.parse_args()

    run = HERE / "run" / args.name
    if not (run / "paper.jar").exists():
        raise SystemExit(f"{run} is not provisioned -- run setup.py --name {args.name} first")

    # Checked before anything is deleted, and before a second server is asked to
    # bind a port a first one already holds. That failure mode is not loud: the
    # new server dies, the tracker happily polls the OLD server's Dynmap, and the
    # run produces a full set of numbers about the wrong world.
    for port, what in ((args.mc_port, "the game server"), (args.web_port, "dynmap")):
        if port_in_use(port):
            raise SystemExit(
                f"port {port} is already in use, so {what} would not start -- and the run would "
                f"then measure the OTHER server that is listening on it. Stop it first.")

    scenario = Path(args.scenario).resolve()
    plugin_data = run / "plugins" / "PhantomTestbed"
    plugin_data.mkdir(parents=True, exist_ok=True)
    shutil.copy2(scenario, plugin_data / "scenario.yml")

    # A SLOT PER SCENARIO. The first version wrote every run into run/<world>/data
    # and run/<world>/harness, so a second scenario on the same world silently
    # deleted the first one's measurements -- the numbers were still on screen
    # while the file behind them was being overwritten by a different run.
    slot = run / "runs" / scenario.stem
    slot.mkdir(parents=True, exist_ok=True)
    out = slot / "harness"
    out.mkdir(exist_ok=True)
    for stale in ("done.marker", "truth.csv", "truth_events.csv"):
        (out / stale).unlink(missing_ok=True)

    data = slot / "data"
    if data.exists() and not args.keep_data:
        shutil.rmtree(data)
    data.mkdir(parents=True, exist_ok=True)

    # A CHUNK GENERATES ONCE, EVER, so a scenario re-run over its own footprints
    # sees a different signal from the same scenario on fresh ground: block
    # events and re-renders rather than a flood of chunkgenerate. That weaker
    # signal is the realistic one and is what runs measure by default. Fresh
    # ground is the overload case and has to be asked for.
    if args.fresh_world:
        for w in ("world", "world_nether", "world_the_end"):
            shutil.rmtree(run / w, ignore_errors=True)

    # The harness is compiled against one server's mappings, so a Purpur slot
    # needs the Purpur build (build_plugin.py --server purpur).
    server_info = run / "testbed-server.json"
    purpur = server_info.exists() and '"purpur"' in server_info.read_text(encoding="utf-8")
    jar = HERE / "cache" / ("PhantomTestbed-purpur.jar" if purpur else "PhantomTestbed.jar")
    if not jar.exists():
        raise SystemExit(f"build the harness first: python build_plugin.py{' --server purpur' if purpur else ''}")
    shutil.copy2(jar, run / "plugins" / "PhantomTestbed.jar")

    log = (run / "server.log").open("w", encoding="utf-8", errors="replace")
    print(f"starting server in {run}")
    server = subprocess.Popen(
        [args.java, f"-Xms{args.heap}", f"-Xmx{args.heap}", "-XX:+UseG1GC",
         f"-Dphantom.testbed.scenario={plugin_data / 'scenario.yml'}",
         f"-Dphantom.testbed.out={out}",
         "-jar", "paper.jar", "--nogui"],
        cwd=run, stdin=subprocess.PIPE, stdout=log, stderr=subprocess.STDOUT, text=True)

    tracker = None
    try:
        def up_or_dead():
            if server.poll() is not None:
                raise SystemExit(f"the server exited with {server.returncode} -- see {run / 'server.log'}")
            return dynmap_up(args.web_port)()
        wait_for(up_or_dead, 300, "dynmap web server")
        print("dynmap up; starting the tracker")

        env = dict(os.environ)
        env.update({
            "DYNMAP_URL": f"http://127.0.0.1:{args.web_port}",
            "WORLD_NAME": "world",
            # The overhead map, same as production. The isometric one is logged
            # too when MAP_TYPE is empty, but the flat map is what positions are
            # read off, and mixing frames is a separate question from accuracy.
            "MAP_TYPE": "flat2",
            "MC_HOST": "127.0.0.1",
            "MC_PORT": str(args.mc_port),
            "POLL_INTERVAL": args.poll,
            "OUT_DIR": str(data),
            "SAVE_IMAGES": "false",
            "DIFF_MAP": "flat2",
        })
        tlog = (run / "tracker.log").open("w", encoding="utf-8", errors="replace")
        # Its own process group on Windows, so the CTRL_BREAK that stops it
        # cleanly at the end goes to the tracker and not to this console -- the
        # first version killed the shell that launched the run.
        flags = subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0
        tracker = subprocess.Popen([sys.executable, str(TRACKER)], env=env,
                                   stdout=tlog, stderr=subprocess.STDOUT, text=True,
                                   creationflags=flags)

        print("waiting for the scenario to finish (harness writes done.marker)")
        started = time.time()
        wait_for(lambda: (out / "done.marker").exists(), 4 * 3600, "the scenario", poll=5)
        print(f"scenario done in {time.time() - started:.0f}s")
        drain(data / "chunks.csv", float(args.poll), args.drain)
    finally:
        if tracker and tracker.poll() is None:
            # CTRL_BREAK rather than kill: the tracker writes "tracker stopped"
            # in its finally block, and a log that ends without it is read by
            # the model as an unclean shutdown -- which would put a fake outage
            # into every scored run.
            try:
                tracker.send_signal(signal.CTRL_BREAK_EVENT if os.name == "nt" else signal.SIGTERM)
                tracker.wait(timeout=30)
            except Exception:
                tracker.terminate()
        if server.poll() is None:
            try:
                server.stdin.write("stop\n")
                server.stdin.flush()
                server.wait(timeout=180)
            except Exception:
                pass
        # Belt and braces: an orphaned server keeps the ports, and the NEXT run
        # then either refuses to start or -- worse, before the port check --
        # measures the old world through the old Dynmap.
        if server.poll() is None:
            print("server did not stop on its own; killing it")
            server.kill()
            try:
                server.wait(timeout=30)
            except Exception:
                pass
        log.close()

    print(f"\ntracker data: {data}")
    print(f"ground truth: {out / 'truth.csv'}")
    print(f"score it:     node {HERE / 'score.js'} --run {args.name} --scenario {scenario.stem}")


if __name__ == "__main__":
    main()
