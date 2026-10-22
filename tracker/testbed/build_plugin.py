#!/usr/bin/env python3
"""Compile the harness plugin against the server jar it will run inside.

No Gradle on purpose. The plugin needs exactly one thing that a normal Bukkit
API dependency cannot give it -- a player the server treats as a real client,
which only exists below the API -- and Paper's runtime has been Mojang-mapped
since 1.20.5, so the jar the server runs IS the compile classpath. javac plus
jar is the whole build, and the manifest line below is what stops Paper's
plugin remapper from assuming Spigot names and mangling it on load.
"""

import argparse
import os
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
SRC = HERE / "harness" / "src"
OUT = HERE / "harness" / "out"
CACHE = HERE / "cache"


# Per server: the extracted server jar setup.py --server-jar leaves behind, and
# the default output (Purpur 26.3 classes do not run on Paper 1.21.4).
SERVERS = {
    "paper": ("paperclip-out", "paper-*.jar", "PhantomTestbed.jar"),
    "purpur": ("purpurclip-out", "purpur-*.jar", "PhantomTestbed-purpur.jar"),
}


def server_jar(out_name="paperclip-out", pattern="paper-*.jar"):
    jars = list((CACHE / out_name / "versions").glob("*/" + pattern))
    if not jars:
        raise SystemExit("no extracted server jar -- run setup.py --server-jar first")
    return jars[0]


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--jdk", default=os.environ.get("TESTBED_JDK", r"C:\Program Files\Java\jdk-21"))
    ap.add_argument("--server", choices=sorted(SERVERS), default="paper",
                    help="purpur: compile against Purpur 26.3 (needs a JDK 25+ --jdk)")
    ap.add_argument("--out", help="default cache/PhantomTestbed.jar, or cache/PhantomTestbed-purpur.jar")
    args = ap.parse_args()

    out_name, pattern, default_out = SERVERS[args.server]
    jdk = Path(args.jdk)
    javac = jdk / "bin" / "javac"
    jar_tool = jdk / "bin" / "jar"
    jar = server_jar(out_name, pattern)
    libs = ";".join(str(p) for p in (CACHE / out_name / "libraries").rglob("*.jar"))

    if OUT.exists():
        # Do not follow an unexpected junction/symlink outside the named build
        # directory when replacing generated classes on Windows.
        if OUT.resolve() != HERE.resolve() / 'harness' / 'out':
            raise SystemExit('refusing to delete a redirected harness output directory')
        shutil.rmtree(OUT)
    OUT.mkdir(parents=True)
    sources = [str(p) for p in SRC.rglob("*.java")]
    subprocess.run([str(javac), "-nowarn", "-cp", f"{jar};{libs}", "-d", str(OUT), *sources], check=True)
    shutil.copy2(SRC / "plugin.yml", OUT / "plugin.yml")

    manifest = OUT / "manifest.txt"
    manifest.write_text("paperweight-mappings-namespace: mojang\n", encoding="utf-8")
    out_jar = Path(args.out or CACHE / default_out)
    out_jar.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run([str(jar_tool), "cfm", str(out_jar), str(manifest), "-C", str(OUT), "."], check=True)
    print(f"built {out_jar} ({out_jar.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
