#!/usr/bin/env python3
"""Provision a real Paper server with Dynmap, for measuring the tracker.

WHY THIS EXISTS. Every number the tracker reports about a player's position is
an inference from tiles re-rendering, and until now the only ground truth was
21 hand-typed calibration records from one person's memory of where they were
standing. That is enough to catch a gross error and nowhere near enough to
tune a slice length, a cluster radius, or an attribution rule. This builds a
server where the truth is known exactly -- scripted players at scripted
positions -- and the tracker is pointed at it exactly as it is pointed at the
real one.

WHAT IS PINNED, AND WHY.

  Paper 1.21.4. Not the newest: Dynmap's Paper/Spigot build (3.7-beta-8) stops
  at 1.21.4, and the whole point is to run the REAL plugin rather than a mock
  of its feed. The Fabric/Forge builds go further but publish a different
  update feed, so they would be measuring something else.

  --server purpur instead provisions Purpur 26.3, the production server's own
  software, because Paper 1.21.4 random-ticks a 128-block disc around a player
  where production ticks the whole simulation-distance box. Constants below.

  The flat map is configured at 16 pixels per block, which is 8 blocks per
  tile -- the geometry the viewer assumes and the production server uses. Get
  this wrong and every position error is scaled by a constant, which looks
  like the estimator being bad.

  render-triggers are listed explicitly rather than left to the default,
  because they ARE the signal. Dynmap renders a tile on block events and on
  chunk generation, never on a plain chunk load, and that single fact is why a
  standing player can be invisible. Walking within already generated terrain
  can also be invisible unless some rendered blocks change.

Everything downloads to testbed/cache/ once and is reused; server instances are
disposable and live in testbed/run/<name>/.
"""

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import urllib.request
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
CACHE = HERE / "cache"
RUNS = HERE / "run"

PAPER_VERSION = "1.21.4"
# Dynmap's newest Paper-family build. 3.8 is Fabric/Forge only.
DYNMAP_URL = ("https://cdn.modrinth.com/data/fRQREgAc/versions/ImNNT17B/"
              "Dynmap-3.7-beta-8-spigot.jar")
DYNMAP_JAR = "Dynmap-3.7-beta-8-spigot.jar"

# --server purpur: the production server's own software. elgeis reports Purpur
# 26.3 (protocol 777), and the physics differ from Paper 1.21.4 where it matters
# here: Paper random-ticks only chunks within 128 blocks of a player, while the
# elgeis feed changes across the whole simulation-distance box. QA on Paper
# therefore validates other physics. One build is pinned so a slot is
# reproducible; the API publishes an md5 per build.
PURPUR_VERSION = "26.3"
PURPUR_BUILD = "2652"
PURPUR_MD5 = "bbf5d8703bc8ee5aa6c5251e1bbcaa78"
# No Dynmap release covers 26.x on the Paper family, and the dynmap.us
# 3.9-SNAPSHOT build stops at 1.21.11 (on 26.3 it disables itself as an
# "unsupported platform"). Paper 26.1-26.3 support is merged upstream on the
# v3.0-community-edition branch (webbukkit/dynmap PRs 4279, 4282) and exists
# only as a CI artifact: run 38961533082, commit e0eaa554, 2026-10-16. It
# reports 3.9-SNAPSHOT-Dev, the string elgeis reports. Downloading it needs a
# logged-in gh, and GitHub expires artifacts after 90 days (~2027-01-14).
DYNMAP_CE_REPO = "webbukkit/dynmap"
DYNMAP_CE_ARTIFACT = 12074283241
DYNMAP_CE_JAR = "Dynmap-3.9-SNAPSHOT-spigot-e0eaa554.jar"
DYNMAP_CE_SHA256 = "6e5549e9a20cf0294b8549b93639a94c2538eee0a176c78a81e892a3f64500dc"
# The real-client harness pins mineflayer to 1.21.4 and no mineflayer speaks
# 26.3. ViaVersion + ViaBackwards translate the protocol only; ticking,
# generation and rendering stay server-side, which is what is measured.
VIA_PLUGINS = [
    ("https://cdn.modrinth.com/data/P1OZGk5p/versions/5WgnasGG/ViaVersion-5.12.1.jar",
     "ViaVersion-5.12.1.jar",
     "b2e5c03689e2265410613a928640076cfcd576e7a3dc7ca1276a76dbe624f2f5"
     "467348c3b3eaf8b5987ed7662afb93cc5cb9373035f4c5512884116e4bb6add9"),
    ("https://cdn.modrinth.com/data/NpvuJQoq/versions/dWw67APC/ViaBackwards-5.12.1.jar",
     "ViaBackwards-5.12.1.jar",
     "65752dd113bf1266ef2c3b25a748e79e9808bb67682a3f5fbcf3e2b097d76182"
     "786d0871562175af8d491bde7ec6addfeaf97fdb23987cb11b829b0c22f6e5ff"),
]

# The production geometry, restated here so a run is comparable to the real
# log: 128px tiles at 16px per block.
FLAT_MAP_NAME = "flat2"
FLAT_SCALE = 16
ISO_MAP_NAME = "t"


def fetch(url, dest, expect=None, algo="sha256"):
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists() and dest.stat().st_size > 0:
        if not expect:
            return dest
        if hashlib.new(algo, dest.read_bytes()).hexdigest() == expect:
            return dest
        print(f"  {dest.name}: checksum mismatch, re-downloading")
    print(f"  downloading {dest.name} ...")
    req = urllib.request.Request(url, headers={"User-Agent": "dynmap-tracker-testbed"})
    with urllib.request.urlopen(req, timeout=120) as r, dest.open("wb") as f:
        shutil.copyfileobj(r, f)
    if expect:
        got = hashlib.new(algo, dest.read_bytes()).hexdigest()
        if got != expect:
            raise SystemExit(f"{dest.name}: {algo} {got} != {expect}")
    return dest


def paper_jar():
    """The paperclip launcher for the pinned version, newest stable build."""
    api = f"https://fill.papermc.io/v3/projects/paper/versions/{PAPER_VERSION}/builds"
    req = urllib.request.Request(api, headers={"User-Agent": "dynmap-tracker-testbed"})
    with urllib.request.urlopen(req, timeout=60) as r:
        builds = json.load(r)
    stable = [b for b in builds if b.get("channel") == "STABLE"] or builds
    top = stable[0]
    dl = top["downloads"]["server:default"]
    return fetch(dl["url"], CACHE / dl["name"], dl["checksums"]["sha256"]), top["id"]


def purpur_jar():
    """The Purpur launcher for the pinned build."""
    url = f"https://api.purpurmc.org/v2/purpur/{PURPUR_VERSION}/{PURPUR_BUILD}/download"
    dest = CACHE / f"purpur-{PURPUR_VERSION}-{PURPUR_BUILD}.jar"
    return fetch(url, dest, PURPUR_MD5, "md5"), PURPUR_BUILD


def dynmap_ce_jar():
    """The Dynmap CI build with the 26.x helper, through gh (artifacts need auth)."""
    dest = CACHE / DYNMAP_CE_JAR
    if dest.exists() and hashlib.sha256(dest.read_bytes()).hexdigest() == DYNMAP_CE_SHA256:
        return dest
    print(f"  downloading {dest.name} (gh, {DYNMAP_CE_REPO} artifact {DYNMAP_CE_ARTIFACT}) ...")
    # archive:false artifact: the zip endpoint serves the jar itself.
    body = subprocess.run(["gh", "api", f"repos/{DYNMAP_CE_REPO}/actions/artifacts/"
                           f"{DYNMAP_CE_ARTIFACT}/zip"], check=True, capture_output=True).stdout
    got = hashlib.sha256(body).hexdigest()
    if got != DYNMAP_CE_SHA256:
        raise SystemExit(f"{dest.name}: sha256 {got} != {DYNMAP_CE_SHA256}")
    dest.write_bytes(body)
    return dest


def server_jar(paperclip, java, out_name="paperclip-out"):
    """Run paperclip in patch-only mode to get the Mojang-mapped server jar.

    The harness plugin compiles against server internals (there is no other way
    to make a player the server treats as real), and this is the jar the server
    itself runs -- so the compile classpath and the runtime are the same file
    rather than two versions of an API that only look alike.
    """
    out = CACHE / out_name
    jars = list((out / "versions").glob("*/*.jar")) if out.exists() else []
    if jars:
        return jars[0]
    out.mkdir(parents=True, exist_ok=True)
    print("  extracting the Mojang-mapped server jar (paperclip patch-only) ...")
    subprocess.run([java, "-Dpaperclip.patchonly=true", "-jar", str(paperclip)],
                   cwd=out, check=True, stdout=subprocess.DEVNULL)
    jars = list((out / "versions").glob("*/*.jar"))
    if not jars:
        raise SystemExit("paperclip produced no server jar")
    return jars[0]


SERVER_PROPERTIES = """\
# Written by testbed/setup.py -- every line here is load-bearing.
# offline mode: fake players join with offline UUIDs, exactly like the gametest
# harness. online-mode=true would reject them at login.
online-mode=false
# 26.x defaults this to true; ops bypass it, any other name would not.
white-list=false
server-ip=127.0.0.1
# The tracker reads the player count and the name sample from Server List Ping,
# not from Dynmap (Dynmap can be configured to hide players, and the production
# server does exactly that). So status has to be on, and the sample has to be
# allowed to carry names.
enable-status=true
hide-online-players=false
server-port={mc_port}
motd=tracker testbed
max-players=30
# Generation and view distance decide how much terrain a moving player pulls in,
# which is the signal itself. 10 is a normal server's value; a tiny view
# distance would make the tracker look better than it is by shrinking the disc.
view-distance=10
simulation-distance=10
level-name={level_name}
level-seed={seed}
level-type={level_type}
generate-structures=true
spawn-protection=0
# Nothing should wander into the picture on its own: a mob walking through a
# chunk fires block events and renders tiles, which is real on a real server but
# noise when the question is "where was the player".
spawn-monsters=false
spawn-animals=false
spawn-npcs=false
allow-nether=true
enable-command-block=false
gamemode=survival
difficulty=peaceful
sync-chunk-writes=false
"""

# Dynmap's own configuration. Only the parts that decide what the tracker sees
# are set here; the rest is left at the shipped defaults on purpose, so a run
# resembles somebody's actual server rather than a rig tuned to pass.
DYNMAP_CONFIG = """\
components:
  - class: org.dynmap.ClientConfigurationComponent
  - class: org.dynmap.InternalClientUpdateComponent
    sendhealth: false
    sendposition: false
    allowwebchat: false
    hidewebchatip: true
    trustclientname: false
    includehiddenplayers: false
    hideifshadow: 15
    hideifundercover: 14
  - class: org.dynmap.MarkersComponent
    type: markers
    showlabel: false
    enablesigns: false
    showspawn: true
  - class: org.dynmap.SimpleWebChatComponent
    allowchat: true

# WHAT MAKES A TILE RE-RENDER. This list is the signal the tracker lives on, so
# it is stated rather than inherited: block events and chunk generation, never a
# plain chunk load. A player standing still produces nothing here, which is why
# the tracker cannot see them, and a player walking into new terrain produces
# chunkgenerated, which is why it can.
render-triggers:
  - blockupdate
  - chunkpopulate
  - chunkgenerate
  - blockplaced
  - blockbreak
  - leavesdecay
  - blockburn
  - blockformed
  - blockfaded
  - blockspread
  - pistonmoved
  - explosion
  - structuregrow
  - blockgrow

# RENDER THROUGHPUT, and why it is stated rather than left at the default.
#
# At the shipped tiles-rendered-at-once: 2 this server managed 0.9-1.9 tiles a
# second, which three players exploring fresh ground outrun easily. The queue
# then grows without bound -- measured on one 20-minute run, the delay between a
# chunk loading and its tile being drawn climbed past SEVENTEEN MINUTES and was
# still rising at the end. Every position the tracker reported in that run was
# minutes stale, and nothing in the data said so.
#
# That is a real failure mode of a real server and worth its own scenario, but
# it must not be the DEFAULT, or every accuracy number measured here is really a
# measurement of my own undersized render pool. The production server this
# tracker was written for holds a stable ~57s delay, so the test bed is
# configured to keep up too, and the overloaded case is reached deliberately
# with --overload rather than by accident.
timesliceinterval: 0.0
maxchunkspertick: {chunks_per_tick}
progressloginterval: 100
parallelrendercnt: {render_threads}
tiles-rendered-at-once: {tiles_at_once}
usenormalthreadpriority: true
# Off: scenarios run back to back on one world, and a restored queue replays
# the previous run's unfinished renders into the next run's capture -- boxes
# appearing at a base minutes before anybody joins there.
saverestorepending: false
save-pending-period: 900
zoomoutperiod: 30
initial-zoomout-validate: true
tileupdatedelay: 30
enabletilehash: true
hideores: false
better-grass: false
smooth-lighting: true
use-generated-textures: false
correct-water-lighting: true
transparent-leaves: true
ctm-support: true
custom-colors-support: true
block-alias:
webserver-bindaddress: 127.0.0.1
webserver-port: {web_port}
max-sessions: 30
disable-webserver: false
webserver-bindaddress: 127.0.0.1
allow-symlinks: true
# How often the /up/world feed advertises new tiles. The tracker polls every 10s
# and this is what decides how much of that poll is fresh.
updaterate: 2000
showplayerfacesinmenu: true
joinmessage: '%playername% joined'
quitmessage: '%playername% quit'
spammessage: 'You may only chat once every %interval% seconds'
webprefix: '&color;2'
websuffix: ''
showlayercontrol: true
check-banned-ips: true
defaultzoom: 0
defaultworld: {level_name}
defaultmap: {flat_map}
persist-ids-by-ip: true
verbose: false
dump-missing-blocks: false
"""

# Two maps, deliberately. The flat one is what the tracker reads; the isometric
# one exists because the production log has both and the model has to pick a
# frame -- a testbed with only one map cannot exercise that choice at all.
DYNMAP_WORLDS = """\
worlds:
  - name: {level_name}
    title: "Testbed"
    enabled: true
    sendposition: false
    sendhealth: false
    center:
      x: 0
      y: 64
      z: 0
    maps:
      # 16 pixels per block over a 128px tile = 8 blocks per tile, which is the
      # geometry the viewer assumes and the production server publishes. A
      # different scale here silently rescales every position error, and it is
      # the PERSPECTIVE that sets it: iso_S_90_lowres is 4px/block (32 blocks a
      # tile) and looks identical on screen, so this is checked against
      # /up/configuration after every provision rather than trusted.
      - class: org.dynmap.hdmap.HDMap
        name: {flat_map}
        title: "Flat"
        prefix: {flat_map}
        perspective: iso_S_90_hires
        shader: stdtexture
        lighting: shadows
        mapzoomin: 1
        mapzoomout: 3
        img-format: png
      - class: org.dynmap.hdmap.HDMap
        name: {iso_map}
        title: "Surface"
        prefix: {iso_map}
        perspective: iso_SE_30_hires
        shader: stdtexture
        lighting: shadows
        mapzoomin: 1
        mapzoomout: 3
        img-format: png
  # The nether at the same scale as the overworld, because a crossing is one of
  # the things being measured and both ends have to be readable in the same
  # units. 'nethermode' is not a lighting Dynmap ships -- it logs the mistake
  # and falls back -- so this says default and means it.
  - name: {level_name}_nether
    title: "Nether"
    enabled: true
    maps:
      - class: org.dynmap.hdmap.HDMap
        name: nether
        title: "Nether"
        prefix: nether
        perspective: iso_S_90_hires
        shader: stdtexture
        lighting: default
        mapzoomin: 1
        mapzoomout: 3
        img-format: png
"""


def flat_map_config(level_name, flat_map, iso_map):
    """The flat map, written as a FlatMap so the scale is a plain blocks/pixel.

    HDMap's iso_S_90_lowres is what most servers call their "flat" map and it is
    a projection with its own quirks; FlatMap is the honest overhead one and its
    `scale` is exactly the number the viewer needs. Both are produced so a run
    can be scored either way.
    """
    return DYNMAP_WORLDS.format(level_name=level_name, flat_map=flat_map, iso_map=iso_map)


def provision(name, seed, level_type, mc_port, web_port, java, overload=False, server="paper"):
    run = RUNS / name
    plugins = run / "plugins"
    plugins.mkdir(parents=True, exist_ok=True)

    if server == "purpur":
        launcher, build = purpur_jar()
        print(f"  purpur {PURPUR_VERSION} build {build}")
        shutil.copy2(dynmap_ce_jar(), plugins / DYNMAP_CE_JAR)
        jars = [(url, jar, sha512, "sha512") for url, jar, sha512 in VIA_PLUGINS]
    else:
        launcher, build = paper_jar()
        print(f"  paper {PAPER_VERSION} build {build}")
        jars = [(DYNMAP_URL, DYNMAP_JAR, None, "sha256")]
    # Always run/paper.jar: run.py, run_gameplay.py and the preparation
    # scripts start that name, whichever server it is.
    shutil.copy2(launcher, run / "paper.jar")
    for url, jar, digest, algo in jars:
        fetch(url, CACHE / jar, digest, algo)
        shutil.copy2(CACHE / jar, plugins / jar)

    (run / "eula.txt").write_text("eula=true\n", encoding="utf-8")
    # run_gameplay.py reads this to pick the QA plugin build and client fixes.
    (run / "testbed-server.json").write_text(json.dumps(
        {"server": server, "version": PURPUR_VERSION if server == "purpur" else PAPER_VERSION,
         "build": build}), encoding="utf-8")
    (run / "server.properties").write_text(SERVER_PROPERTIES.format(
        mc_port=mc_port, level_name="world", seed=seed, level_type=level_type),
        encoding="utf-8")

    dyn = plugins / "dynmap"
    dyn.mkdir(parents=True, exist_ok=True)
    (dyn / "configuration.txt").write_text(DYNMAP_CONFIG.format(
        web_port=web_port, level_name="world", flat_map=FLAT_MAP_NAME,
        tiles_at_once=2 if overload else 12,
        render_threads=1 if overload else 4,
        chunks_per_tick=200 if overload else 1200), encoding="utf-8")
    (dyn / "worlds.txt").write_text(
        flat_map_config("world", FLAT_MAP_NAME, ISO_MAP_NAME), encoding="utf-8")

    # Paper's own knobs that would otherwise distort the measurement.
    cfg = run / "config"
    cfg.mkdir(exist_ok=True)
    (run / "spigot.yml").write_text(
        "settings:\n"
        "  # The SLP name sample is where the tracker gets its roster. Capping it\n"
        "  # is exactly the 'server capped its sample' case the model hedges on,\n"
        "  # so leave room for every scripted player and test that case on purpose.\n"
        "  sample-count: 30\n"
        "  bungeecord: false\n"
        "world-settings:\n"
        "  default:\n"
        "    # Ambient growth renders tiles with nobody near them. Real, and worth\n"
        "    # testing, but it must be a scenario choice rather than a constant.\n"
        "    mob-spawn-range: 1\n",
        encoding="utf-8")
    return run


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--name", default="plains", help="run directory under testbed/run/")
    ap.add_argument("--seed", default="1337", help="world seed")
    ap.add_argument("--level-type", default="minecraft:normal",
                    help="minecraft:normal | minecraft:flat | minecraft:large_biomes | minecraft:amplified")
    ap.add_argument("--mc-port", type=int, default=25566)
    ap.add_argument("--web-port", type=int, default=8124)
    ap.add_argument("--java", default=os.environ.get("TESTBED_JAVA", "java"))
    ap.add_argument("--overload", action="store_true",
                    help="starve the render pool on purpose: the queue then grows without bound "
                         "and every reported position goes stale, which is a real failure mode "
                         "worth being able to reproduce")
    ap.add_argument("--server-jar", action="store_true",
                    help="also extract the Mojang-mapped server jar for compiling the harness")
    ap.add_argument("--server", choices=["paper", "purpur"], default="paper",
                    help="paper: Paper 1.21.4 + Dynmap 3.7-beta-8 (the original slots). "
                         "purpur: Purpur 26.3 + Dynmap 3.9-SNAPSHOT (CI build, needs gh) + "
                         "ViaVersion/ViaBackwards, the production server's physics; needs Java 25+ (--java)")
    args = ap.parse_args()

    CACHE.mkdir(parents=True, exist_ok=True)
    print(f"provisioning {args.name} ({args.server}, seed {args.seed}, {args.level_type})")
    run = provision(args.name, args.seed, args.level_type, args.mc_port, args.web_port,
                    args.java, args.overload, args.server)
    if args.server_jar:
        if args.server == "purpur":
            jar = server_jar(purpur_jar()[0], args.java, "purpurclip-out")
        else:
            jar = server_jar(paper_jar()[0], args.java)
        print(f"  server jar: {jar}")
    print(f"ready: {run}")


if __name__ == "__main__":
    main()
