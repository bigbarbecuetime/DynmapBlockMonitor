#!/usr/bin/env python3
"""Tiny static server for the tracker viewer. Pure stdlib, like the tracker.

    python viewer/serve.py          # -> http://127.0.0.1:8080/viewer/

Serves the whole tracker folder, so the page is at /viewer/ and the CSVs it reads
are at /data/ -- which is why the viewer's default data path is "../data".

You could point any static file server at this folder instead, but this one adds
the two things the viewer actually benefits from:

  * Range requests. Live mode tails the CSVs by asking for only the bytes
    appended since the last poll. http.server does not implement Range, so
    without this every poll would re-download a growing file (already ~1 MB
    after a day). With it, a poll transfers a few hundred bytes.

  * GET /api/images. Historical tile replay needs to know WHICH tile snapshots
    exist in data/chunks/, and plain HTTP offers no directory listing. This
    returns the filenames as JSON; the viewer falls back to the server's current
    tiles when it is absent.
"""

import argparse
import csv
from datetime import datetime
import gzip
import json
import os
import posixpath
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from functools import partial
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

# The folder served as "/". Defaults to tracker/, so the page is at /viewer/ and
# the CSVs at /data/. main() can point it elsewhere with --root.
ROOT = Path(__file__).resolve().parent.parent
RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")


WORLD_RE = re.compile(r"^[A-Za-z0-9_.\-]{1,64}$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
STAMP_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
NAME_RE = re.compile(r"^[A-Za-z0-9_]{1,32}$")

# Ground truth, typed in by a human: "at this instant this player was standing
# HERE". It is the only thing in the system that knows a real position, so it is
# what any fit or accuracy claim has to be scored against.
#
# Kept in its own directory rather than data/, because the viewer mounts data/
# READ-ONLY on purpose -- it should never be able to corrupt what the tracker
# recorded. Calibration is the one thing the page legitimately writes, so it gets
# a separate writable mount and that guarantee survives.
CAL_DIR = ROOT / "calibration"
CAL_FILE = CAL_DIR / "calibration.csv"
CAL_FIELDS = ["time", "player", "x", "y", "z", "activity", "radius", "note"]
# What the player was doing matters as much as where. Standing still and mining
# produce completely different render signatures -- ambient growth around a
# stationary disc versus blockbreak at the player -- so a fit that ignores the
# activity is averaging two different physical processes.
CAL_ACTIVITIES = ("standing", "walking", "running", "mining", "building",
                  "boat", "horse", "elytra", "portal", "unknown")
CAL_MAX_ROWS = 20000
CAL_MAX_BODY = 4096

# A REVIEWER'S CONCLUSION, which is not the same kind of thing as calibration
# above and is deliberately not stored with it.
#
# Calibration is ground truth: it comes from outside the system (a person who
# was there, reading their own coordinates) and it is what the pipeline is
# SCORED against. An override comes from a person reading the pipeline's own
# output and saying "that one is Steve". Useful, often right, and completely
# useless as a yardstick -- fold the two together and the scorer eventually
# grades the model against conclusions the model itself suggested, which reads
# as accuracy and is circular.
#
# So: its own directory, its own mount, its own file. tools/calibrate.js and the
# roster scoreboard build with overrides switched OFF for the same reason.
OVR_DIR = ROOT / "overrides"
OVR_FILE = OVR_DIR / "overrides.csv"
# bt/bx/bz are the SECOND anchor, and only a crossing has one. A track override
# names one path; a crossing is a claim about two of them -- where the player
# left and where they came back -- so it has to be pinned at both ends or it is
# not saying anything about the same jump after the next rebuild.
OVR_FIELDS = ["id", "kind", "scope", "time", "ax", "az", "player", "x", "z",
              "bt", "bx", "bz", "mech",
              "skew_ms", "delay_ms", "note", "created", "players"]
# player = "this IS them", an assertion that propagates by elimination like any
# other certainty. likely = "I think it is them", which only ever breaks a tie.
# move  = "the disc centre is wrong, they were HERE".
# link  = "these two paths are one player crossing", with how they did it.
# unlink = "these two are not connected" -- the model drew a jump that is two
#          different people, or a coincidence.
OVR_KINDS = ("player", "likely", "move", "link", "unlink", "region")
OVR_SCOPES = ("point", "track", "pair", "region")
# How somebody got from one end to the other. Only mechanisms this map can
# actually distinguish, plus "unknown" for a crossing the reviewer is sure of
# without knowing the means. "portal" and "nether" are different claims: the
# first says they used a specific pair of portals, the second only that the
# distance works out at 8:1.
OVR_MECHS = ("portal", "nether", "pearl", "command", "elytra", "boat", "unknown")
OVR_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,40}$")
OVR_MAX_ROWS = 5000
OVR_MAX_BODY = 4096

# Outside data the viewer overlays, each pinned to one host and one shape of path.
# Nothing here takes a caller-supplied host: these are proxied only because the
# upstreams send no Access-Control-Allow-Origin, not to be a general fetcher.
CRAFTIX = "https://craftix.cx"            # historical political maps, 1px = 1 block
NELT = "https://nelt.chipthrasher.com"    # nether highway + public portals


def _truthy(value):
    return str(value).strip().lower() in ("1", "true", "yes", "on")


def _now_stamp():
    """UTC, second resolution, same shape as every timestamp the tracker writes."""
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def dynmap_url():
    """The Dynmap base URL, from the environment or the tracker's own .env.

    Deliberately NOT taken from the request: /api/markers builds a server-side
    request out of this, and accepting a caller-supplied host would turn the
    viewer into an open relay that can be pointed at anything the host can reach.
    """
    url = os.environ.get("DYNMAP_URL", "").strip()
    if not url:
        envf = ROOT / ".env"
        try:
            for line in envf.read_text(encoding="utf-8").splitlines():
                line = line.strip()
                if line.startswith("DYNMAP_URL="):
                    url = line.split("=", 1)[1].strip()
                    break
        except OSError:
            pass
    return url.rstrip("/")


class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"                  # keep-alive; Range needs it to be worth it

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path.startswith("/api/logs/"):
            return self.api_log(path[len("/api/logs/"):])
        if path == "/api/images":
            return self.api_images()
        if path == "/api/markers":
            return self.api_markers()
        if path.startswith("/api/political/"):
            return self.api_political(path[len("/api/political/"):])
        if path.startswith("/api/nelt/"):
            return self.api_nelt(path[len("/api/nelt/"):])
        if path == "/api/calibration":
            return self.api_calibration_list()
        if path == "/api/overrides":
            return self.api_overrides_list()
        if path == "/api/config":
            # Same CORS problem as the markers, same fixed-host mitigation. This
            # carries each map type's worldtomap matrix, which is what lets the
            # viewer combine a flat tile with an isometric one to recover height.
            return self.api_proxy("/up/configuration")
        if path == "/":
            self.send_response(HTTPStatus.FOUND)
            self.send_header("Location", "/viewer/")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if self.headers.get("Range"):
            return self.send_range()
        return super().do_GET()

    # ---- Range support ---------------------------------------------------

    def api_log(self, name):
        """Stream a fixed-size public log snapshot, compressed for remote viewers.

        Browser workers own the full dataset; the UI receives only display slices.
        No caller-supplied directory and no private/QA files are exposed here.
        """
        if name not in {"chunks.csv", "players.csv", "block_changes.csv", "feed_events.csv", "collection.csv"}:
            return self._json_error(HTTPStatus.NOT_FOUND, "no such public log")
        try:
            source = (ROOT / "data" / name).open("rb")
        except FileNotFoundError:
            return self._json_error(HTTPStatus.NOT_FOUND, "log unavailable")
        with source:
            size = os.fstat(source.fileno()).st_size
            zipped = "gzip" in self.headers.get("Accept-Encoding", "")
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/csv; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Log-Bytes", str(size))
            self.send_header("Vary", "Accept-Encoding")
            if zipped:
                self.send_header("Content-Encoding", "gzip")
            else:
                self.send_header("Content-Length", str(size))
            # gzip's encoded length is unknown until it finishes. Closing delimits
            # the body without buffering a large file or blocking other requests.
            self.send_header("Connection", "close")
            self.close_connection = True
            self.end_headers()
            output = gzip.GzipFile(fileobj=self.wfile, mode="wb", compresslevel=1, mtime=0) if zipped else self.wfile
            try:
                remaining = size
                while remaining:
                    block = source.read(min(65536, remaining))
                    if not block:
                        break  # client rejects a decoded length != X-Log-Bytes
                    output.write(block)
                    remaining -= len(block)
            finally:
                if zipped:
                    output.close()

    def send_range(self):
        """Serve a byte range so live mode can tail an appending CSV cheaply."""
        local = Path(self.translate_path(self.path))
        if not local.is_file():
            return super().do_GET()                # let the base class 404/list it

        match = RANGE_RE.match(self.headers["Range"].strip())
        if not match:
            return super().do_GET()                # unsatisfiable syntax: just send it all

        size = local.stat().st_size
        start_s, end_s = match.group(1), match.group(2)
        if start_s == "":
            # "bytes=-N" means the LAST n bytes.
            if end_s == "":
                return super().do_GET()
            length = min(int(end_s), size)
            start, end = size - length, size - 1
        else:
            start = int(start_s)
            end = int(end_s) if end_s else size - 1
        end = min(end, size - 1)

        if start > end or start >= size:
            # The viewer treats this as "nothing new", and uses the total to spot
            # a file that was truncated or rotated out from under it.
            self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
            self.send_header("Content-Range", "bytes */%d" % size)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        length = end - start + 1
        self.send_response(HTTPStatus.PARTIAL_CONTENT)
        self.send_header("Content-Type", self.guess_type(str(local)))
        self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
        self.send_header("Content-Length", str(length))
        self.send_header("Accept-Ranges", "bytes")
        self.end_headers()
        with local.open("rb") as f:
            f.seek(start)
            remaining = length
            while remaining > 0:
                chunk = f.read(min(65536, remaining))
                if not chunk:
                    # The file shrank after we stat()ed it (rotation, truncation, a
                    # fresh CSV copied over it) so we cannot deliver the
                    # Content-Length we already promised. On a keep-alive
                    # connection a short body desyncs the stream and the client
                    # reads the next response's status line as this body. Force the
                    # connection shut so the client sees a clean transport error it
                    # can retry instead of silently corrupt data.
                    self.close_connection = True
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)

    # ---- saved tile images ----------------------------------------------

    def api_images(self):
        """Filenames in data/chunks/, so the viewer can prefer real snapshots.

        tracker.py names them "<tile_ts>_<map>_<regX>_<regZ>_<tileX>_<tileZ>.png";
        the viewer rebuilds that name from a CSV row and checks membership.
        """
        out = []
        chunks = ROOT / "data" / "chunks"
        try:
            with os.scandir(chunks) as it:
                for entry in it:
                    if entry.is_file() and entry.name.lower().endswith(".png"):
                        out.append(entry.name)
        except FileNotFoundError:
            pass                                   # SAVE_IMAGES was never on: empty list
        body = json.dumps(out).encode("utf-8")
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    # ---- marker layer ----------------------------------------------------

    def api_markers(self):
        """Proxy Dynmap's marker layer, which carries the world border.

        Dynmap serves /tiles/_markers_/marker_<world>.json with no
        Access-Control-Allow-Origin, so the page cannot fetch() it directly from
        a different origin -- tile <img> loads work because images need no CORS,
        but JSON does. Hence this hop.

        The world name is the only caller-supplied part, and it is pattern-checked
        before being pasted into a path; the host comes from DYNMAP_URL.
        """
        from urllib.parse import parse_qs, urlparse as _urlparse
        world = (parse_qs(_urlparse(self.path).query).get("world") or [""])[0]
        if not WORLD_RE.match(world):
            return self._json_error(HTTPStatus.BAD_REQUEST, "bad or missing 'world'")

        return self.api_proxy("/tiles/_markers_/marker_%s.json" % world)

    def api_proxy(self, suffix):
        """Fetch a fixed path from the configured Dynmap and pass it through.

        The caller never supplies the host -- only whatever the calling method has
        already validated goes into `suffix` -- so this cannot be aimed elsewhere.
        """
        base = dynmap_url()
        if not base:
            return self._json_error(HTTPStatus.SERVICE_UNAVAILABLE,
                                    "DYNMAP_URL is not set (env or tracker/.env)")
        url = base + suffix
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "dynmap-viewer"})
            with urllib.request.urlopen(req, timeout=8) as r:
                body = r.read()
        except urllib.error.HTTPError as e:
            return self._json_error(HTTPStatus.BAD_GATEWAY, "dynmap returned %d for %s" % (e.code, url))
        except Exception as e:
            return self._json_error(HTTPStatus.BAD_GATEWAY, "could not reach dynmap: %s" % e)

        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    # ---- calibration: the only thing the page is allowed to write ---------

    def do_POST(self):
        path = getattr(self, "path", "").split("?", 1)[0]
        if path == "/api/calibration":
            return self.api_calibration_add()
        if path == "/api/overrides":
            return self.api_overrides_put()
        return self._json_error(HTTPStatus.NOT_FOUND, "no such endpoint")

    def do_DELETE(self):
        raw = getattr(self, "path", "")
        path = raw.split("?", 1)[0]
        if path == "/api/overrides":
            query = raw.split("?", 1)[1] if "?" in raw else ""
            ident = urllib.parse.parse_qs(query).get("id", [""])[0]
            return self.api_overrides_delete(ident)
        return self._json_error(HTTPStatus.NOT_FOUND, "no such endpoint")

    @staticmethod
    def _roster_at(stamp):
        """Who the game server reported online at `stamp`, or None if unknown.

        players.csv is a step function -- a row is written only when the roster
        CHANGES -- so the answer is the last snapshot at or before the instant,
        and every row sharing that timestamp is one name in it. Returns None
        rather than an empty list when the log cannot be read or the instant
        predates it, so "we do not know" never reads as "nobody was on".
        """
        path = ROOT / "data" / "players.csv"
        try:
            best_time, names, seen_any = None, [], False
            with path.open("r", encoding="utf-8", newline="") as f:
                for row in csv.DictReader(f):
                    t = (row.get("time") or "").strip()
                    if not t or not (row.get("count") or "").strip():
                        continue
                    seen_any = True
                    if t > stamp:
                        break
                    if t != best_time:
                        best_time, names = t, []
                    who = (row.get("player") or "").strip()
                    if who:
                        names.append(who)
            return names if (seen_any and best_time is not None) else None
        except OSError:
            return None

    def api_calibration_list(self):
        rows = []
        try:
            with CAL_FILE.open("r", encoding="utf-8", newline="") as f:
                for row in csv.DictReader(f):
                    rows.append({k: row.get(k, "") for k in CAL_FIELDS})
        except FileNotFoundError:
            pass
        except OSError as e:
            return self._json_error(HTTPStatus.INTERNAL_SERVER_ERROR, "could not read calibration: %s" % e)
        return self._send_json({"records": rows})

    def api_calibration_add(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return self._json_error(HTTPStatus.BAD_REQUEST, "bad Content-Length")
        if length <= 0 or length > CAL_MAX_BODY:
            return self._json_error(HTTPStatus.BAD_REQUEST,
                                    "body must be 1..%d bytes" % CAL_MAX_BODY)
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception as e:
            return self._json_error(HTTPStatus.BAD_REQUEST, "body is not JSON: %s" % e)
        if not isinstance(payload, dict):
            return self._json_error(HTTPStatus.BAD_REQUEST, "expected a JSON object")

        # Validate every field before touching the file: a calibration record is
        # ground truth, and a malformed one is worse than a missing one because
        # everything downstream trusts it.
        stamp = str(payload.get("time", "")).strip()
        if not STAMP_RE.match(stamp):
            return self._json_error(HTTPStatus.BAD_REQUEST, "time must be YYYY-MM-DDTHH:MM:SSZ")
        player = str(payload.get("player", "")).strip()
        if not NAME_RE.match(player):
            return self._json_error(HTTPStatus.BAD_REQUEST, "player must be 1-32 chars of [A-Za-z0-9_]")
        coords = {}
        for axis in ("x", "y", "z"):
            try:
                coords[axis] = float(payload.get(axis))
            except (TypeError, ValueError):
                return self._json_error(HTTPStatus.BAD_REQUEST, "%s must be a number" % axis)
            if not -30e6 <= coords[axis] <= 30e6:
                return self._json_error(HTTPStatus.BAD_REQUEST, "%s is outside the world border" % axis)
        activity = str(payload.get("activity", "unknown")).strip().lower() or "unknown"
        if activity not in CAL_ACTIVITIES:
            return self._json_error(HTTPStatus.BAD_REQUEST,
                                    "activity must be one of: %s" % ", ".join(CAL_ACTIVITIES))
        try:
            radius = float(payload.get("radius", 0) or 0)
        except (TypeError, ValueError):
            return self._json_error(HTTPStatus.BAD_REQUEST, "radius must be a number")
        if not 0 <= radius <= 4096:
            return self._json_error(HTTPStatus.BAD_REQUEST, "radius must be 0..4096 blocks")
        note = str(payload.get("note", ""))[:200].replace("\n", " ").replace("\r", " ")

        # A player who was not online cannot have been standing anywhere, so a
        # record saying otherwise is a mistake worth refusing rather than
        # storing. This is not hypothetical: a break was once timed from the
        # render burst alone and landed in a window where the player was offline
        # and the tiles belonged to somebody else walking past. Ground truth is
        # trusted absolutely downstream, so it is the one place to be strict.
        online = self._roster_at(stamp)
        if online is not None and player not in online:
            return self._json_error(
                HTTPStatus.CONFLICT,
                "%s was not online at %s (roster: %s). Check the time -- renders lag "
                "the event by the render delay, so a burst is later than the act."
                % (player, stamp, ", ".join(online) or "nobody"))

        try:
            CAL_DIR.mkdir(parents=True, exist_ok=True)
            is_new = not CAL_FILE.exists() or CAL_FILE.stat().st_size == 0
            if not is_new:
                with CAL_FILE.open("r", encoding="utf-8", newline="") as f:
                    if sum(1 for _ in f) - 1 >= CAL_MAX_ROWS:
                        return self._json_error(HTTPStatus.INSUFFICIENT_STORAGE,
                                                "calibration file is at its %d row cap" % CAL_MAX_ROWS)
            with CAL_FILE.open("a", encoding="utf-8", newline="") as f:
                w = csv.DictWriter(f, fieldnames=CAL_FIELDS)
                if is_new:
                    w.writeheader()
                w.writerow({"time": stamp, "player": player,
                            "x": coords["x"], "y": coords["y"], "z": coords["z"],
                            "activity": activity, "radius": radius, "note": note})
        except OSError as e:
            return self._json_error(HTTPStatus.INTERNAL_SERVER_ERROR,
                                    "could not write calibration: %s" % e)
        return self._send_json({"ok": True})

    # ---- overrides: the reviewer's own answers -----------------------------

    def api_overrides_list(self):
        return self._send_json({"records": self._read_overrides()})

    @staticmethod
    def _read_overrides():
        rows = []
        try:
            with OVR_FILE.open("r", encoding="utf-8", newline="") as f:
                for row in csv.DictReader(f):
                    if (row.get("id") or "").strip():
                        rows.append({k: row.get(k, "") for k in OVR_FIELDS})
        except FileNotFoundError:
            pass
        return rows

    @staticmethod
    def _write_overrides(rows):
        """Rewrite the file whole, through a temp file and one rename.

        Calibration appends because a calibration record is never edited -- it
        is what somebody saw. An override IS edited: you change your mind about
        who a track belongs to, or you clear it. Rewriting keeps one row per
        override instead of a history the reader has to replay, and the rename
        means a crash mid-write leaves the old file rather than half of a new
        one. os.replace is atomic on both platforms this runs on.
        """
        OVR_DIR.mkdir(parents=True, exist_ok=True)
        tmp = OVR_FILE.with_suffix(".csv.tmp")
        with tmp.open("w", encoding="utf-8", newline="") as f:
            w = csv.DictWriter(f, fieldnames=OVR_FIELDS)
            w.writeheader()
            for r in rows:
                w.writerow({k: r.get(k, "") for k in OVR_FIELDS})
        os.replace(str(tmp), str(OVR_FILE))

    def api_overrides_put(self):
        """Create or replace one override, keyed on its id.

        DELIBERATELY NOT CHECKED HERE: whether the player was online, and
        whether they could physically have got there. Both need the model --
        the roster staleness rule (a sample stops describing the server when
        the tracker stops watching) and the reachability check live in the
        viewer's JS, and reimplementing either in Python would be two copies of
        one rule, free to drift. Drift is exactly how a fifteen-day-old roster
        came to be attached to this afternoon's tiles. So the page does the
        semantic refusing, where the model is, and this end does what a storage
        end can defend on its own: the shape of every field.
        """
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return self._json_error(HTTPStatus.BAD_REQUEST, "bad Content-Length")
        if length <= 0 or length > OVR_MAX_BODY:
            return self._json_error(HTTPStatus.BAD_REQUEST,
                                    "body must be 1..%d bytes" % OVR_MAX_BODY)
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception as e:
            return self._json_error(HTTPStatus.BAD_REQUEST, "body is not JSON: %s" % e)
        if not isinstance(payload, dict):
            return self._json_error(HTTPStatus.BAD_REQUEST, "expected a JSON object")

        ident = str(payload.get("id", "")).strip()
        if not OVR_ID_RE.match(ident):
            return self._json_error(HTTPStatus.BAD_REQUEST, "id must be 6-40 chars of [A-Za-z0-9_-]")
        kind = str(payload.get("kind", "")).strip().lower()
        if kind not in OVR_KINDS:
            return self._json_error(HTTPStatus.BAD_REQUEST,
                                    "kind must be one of: %s" % ", ".join(OVR_KINDS))
        scope = str(payload.get("scope", "")).strip().lower()
        if scope not in OVR_SCOPES:
            return self._json_error(HTTPStatus.BAD_REQUEST,
                                    "scope must be one of: %s" % ", ".join(OVR_SCOPES))
        # A move is a correction to ONE position estimate. Applied to a whole
        # track it would translate every point by the same amount, which claims
        # the error is a constant offset -- it is not, the estimate is a
        # centroid of whatever was loaded and each one is wrong its own way.
        if kind == "move" and scope != "point":
            return self._json_error(HTTPStatus.BAD_REQUEST, "a move applies to one point")
        if kind in ("link", "unlink") and scope != "pair":
            return self._json_error(HTTPStatus.BAD_REQUEST, "a crossing applies to a pair of ends")
        if (kind == "region") != (scope == "region"):
            return self._json_error(HTTPStatus.BAD_REQUEST, "a region requires region scope and kind")
        stamp = str(payload.get("time", "")).strip()
        if not STAMP_RE.match(stamp):
            return self._json_error(HTTPStatus.BAD_REQUEST, "time must be YYYY-MM-DDTHH:MM:SSZ")

        pair = kind in ("link", "unlink", "region")
        bstamp = str(payload.get("bt", "")).strip()
        if pair:
            if not STAMP_RE.match(bstamp):
                return self._json_error(HTTPStatus.BAD_REQUEST, "bt must be YYYY-MM-DDTHH:MM:SSZ")
            # A crossing goes somewhere. Both ends at the same instant is not a
            # jump, it is one moment named twice.
            if bstamp <= stamp:
                return self._json_error(HTTPStatus.BAD_REQUEST, "bt must be after time")
        else:
            bstamp = ""

        vals = {}
        # ax/az anchor the override to the data instead of to a track id, which
        # is a build-local counter and means nothing across a rebuild.
        needed = ["ax", "az"] + (["x", "z"] if kind == "move" else []) + \
                 (["bx", "bz"] if pair else [])
        for axis in needed:
            try:
                vals[axis] = float(payload.get(axis))
            except (TypeError, ValueError):
                return self._json_error(HTTPStatus.BAD_REQUEST, "%s must be a number" % axis)
            if not -30e6 <= vals[axis] <= 30e6:
                return self._json_error(HTTPStatus.BAD_REQUEST, "%s is outside the world border" % axis)

        players = []
        if kind == "region":
            try:
                datetime.strptime(stamp, "%Y-%m-%dT%H:%M:%SZ")
                datetime.strptime(bstamp, "%Y-%m-%dT%H:%M:%SZ")
            except ValueError:
                return self._json_error(HTTPStatus.BAD_REQUEST, "region times must be valid UTC dates")
            supplied = payload.get("players")
            if not isinstance(supplied, list) or not 2 <= len(supplied) <= 16 or any(not isinstance(p, str) or not NAME_RE.fullmatch(p) for p in supplied):
                return self._json_error(HTTPStatus.BAD_REQUEST, "region requires 2-16 player names")
            if len({p.lower() for p in supplied}) != len(supplied):
                return self._json_error(HTTPStatus.BAD_REQUEST, "region player names must be different")
            players = supplied
            if vals["ax"] >= vals["bx"] or vals["az"] >= vals["bz"]:
                return self._json_error(HTTPStatus.BAD_REQUEST, "region must have positive width and height")
        player = str(payload.get("player", "")).strip()
        if kind in ("player", "likely"):
            if not NAME_RE.match(player):
                return self._json_error(HTTPStatus.BAD_REQUEST, "player must be 1-32 chars of [A-Za-z0-9_]")
        elif kind == "link" and player:
            # Optional on a link: naming a crossing is also naming who made it,
            # but a reviewer can be sure two paths join without being sure whose.
            if not NAME_RE.match(player):
                return self._json_error(HTTPStatus.BAD_REQUEST, "player must be 1-32 chars of [A-Za-z0-9_]")
        else:
            player = ""

        mech = str(payload.get("mech", "")).strip().lower()
        if kind == "link":
            if not mech:
                mech = "unknown"
            if mech not in OVR_MECHS:
                return self._json_error(HTTPStatus.BAD_REQUEST,
                                        "mech must be one of: %s" % ", ".join(OVR_MECHS))
        else:
            mech = ""

        # Provenance, so a stale anchor can be recognised rather than silently
        # binding to the wrong point: both of these shift every slice midpoint
        # and every position in the build.
        nums = {}
        for key in ("skew_ms", "delay_ms"):
            try:
                nums[key] = int(float(payload.get(key, 0) or 0))
            except (TypeError, ValueError):
                return self._json_error(HTTPStatus.BAD_REQUEST, "%s must be a number" % key)
        note = str(payload.get("note", ""))[:200].replace("\n", " ").replace("\r", " ")

        rows = [r for r in self._read_overrides() if r.get("id") != ident]
        if len(rows) >= OVR_MAX_ROWS:
            return self._json_error(HTTPStatus.INSUFFICIENT_STORAGE,
                                    "overrides file is at its %d row cap" % OVR_MAX_ROWS)
        record = {"id": ident, "kind": kind, "scope": scope, "time": stamp,
                  "ax": vals["ax"], "az": vals["az"], "player": player,
                  "x": vals.get("x", ""), "z": vals.get("z", ""),
                  "bt": bstamp, "bx": vals.get("bx", ""), "bz": vals.get("bz", ""),
                  "mech": mech,
                  "skew_ms": nums["skew_ms"], "delay_ms": nums["delay_ms"],
                  "note": note, "created": _now_stamp(),
                  "players": json.dumps(players) if kind == "region" else ""}
        rows.append(record)
        rows.sort(key=lambda r: (str(r.get("time")), str(r.get("id"))))
        try:
            self._write_overrides(rows)
        except OSError as e:
            return self._json_error(HTTPStatus.INTERNAL_SERVER_ERROR,
                                    "could not write overrides: %s" % e)
        return self._send_json({"ok": True, "record": record})

    def api_overrides_delete(self, ident):
        ident = (ident or "").strip()
        if not OVR_ID_RE.match(ident):
            return self._json_error(HTTPStatus.BAD_REQUEST, "id must be 6-40 chars of [A-Za-z0-9_-]")
        rows = self._read_overrides()
        keep = [r for r in rows if r.get("id") != ident]
        if len(keep) == len(rows):
            return self._json_error(HTTPStatus.NOT_FOUND, "no override with id %s" % ident)
        try:
            self._write_overrides(keep)
        except OSError as e:
            return self._json_error(HTTPStatus.INTERNAL_SERVER_ERROR,
                                    "could not write overrides: %s" % e)
        return self._send_json({"ok": True, "removed": ident})

    def _send_json(self, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store, must-revalidate")
        self.end_headers()
        self.wfile.write(body)

    def _json_error(self, status, message):
        body = json.dumps({"error": message}).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    # ---- outside map data -------------------------------------------------

    def api_political(self, rest):
        """Historical political maps from craftix (mccivmap).

        metadata.json reports topLeft {-5504,-5504}, 11008x11008, scale 1 -- one
        pixel per block -- so these overlay the tile grid directly with no
        projection. Only the two small index files come through here; the PNG
        tiles are loaded straight by the page, which needs no CORS for an <img>.
        """
        if rest == "dates":
            return self.remote_json(CRAFTIX + "/elgeis/political/config.js", extract_dates=True)
        parts = rest.split("/")
        if len(parts) != 2 or not DATE_RE.match(parts[0]) or parts[1] not in ("metadata.json", "tile_list.txt"):
            return self._json_error(HTTPStatus.BAD_REQUEST, "expected /api/political/<YYYY-MM-DD>/<metadata.json|tile_list.txt>")
        return self.remote_json("%s/mccivmap/elgeis/political/%s/%s" % (CRAFTIX, parts[0], parts[1]), raw=True)

    def api_nelt(self, rest):
        """The Nelt: the server's nether highway and its public portals.

        Coordinates in these tables are NETHER coordinates, so overworld = x8.
        """
        if rest not in ("map", "lines", "colors"):
            return self._json_error(HTTPStatus.BAD_REQUEST, "expected /api/nelt/<map|lines|colors>")
        return self.remote_json("%s/data/%s.tsv" % (NELT, rest), raw=True)

    def remote_json(self, url, raw=False, extract_dates=False):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "phantom-viewer"})
            with urllib.request.urlopen(req, timeout=15) as r:
                body = r.read()
        except Exception as e:
            return self._json_error(HTTPStatus.BAD_GATEWAY, "could not reach %s: %s" % (url, e))
        ctype = "application/json"
        if extract_dates:
            found = re.findall(rb"'/mccivmap/elgeis/political/(\d{4}-\d{2}-\d{2})'", body)
            body = json.dumps(sorted(set(d.decode() for d in found))).encode("utf-8")
        elif raw:
            ctype = "text/plain; charset=utf-8"
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    # ---- headers ---------------------------------------------------------

    def end_headers(self):
        # Nothing here is worth caching. The CSVs are appended to while the page
        # is open, so a cached copy is always the wrong answer; and the viewer's
        # own JS/CSS are edited in place, where a stale cached copy silently
        # serves you the previous version and makes you debug code you already
        # fixed. This is a localhost tool -- caching buys nothing.
        self.send_header("Cache-Control", "no-store, must-revalidate")
        self.send_header("Accept-Ranges", "bytes")
        super().end_headers()

    def log_message(self, fmt, *args):
        # One tidy line, and skip the live-mode poll spam.
        #
        # getattr, not self.path: BaseHTTPRequestHandler has no class-level "path"
        # and does not set one when a request fails to parse, yet it logs through
        # here from send_error() on exactly that path. Touching self.path directly
        # raised AttributeError out of the handler, so a malformed request line got
        # no response at all instead of the intended 400.
        path = getattr(self, "path", "")
        if "/data/" in path and "206" in str(args):
            return
        sys.stderr.write("[serve] %s\n" % (fmt % args))


def main():
    global ROOT

    ap = argparse.ArgumentParser(description="Serve the tracker folder for the viewer.")
    ap.add_argument("-p", "--port", type=int, default=int(os.environ.get("VIEWER_PORT", "8080")))
    ap.add_argument("--host", default=os.environ.get("VIEWER_HOST", "127.0.0.1"),
                    help="bind address (default 127.0.0.1; use 0.0.0.0 to expose on your LAN)")
    ap.add_argument("--root", default=os.environ.get("VIEWER_ROOT", ""),
                    help="folder to serve as '/' (default: the tracker folder next to this script)")
    ap.add_argument("--no-browser", action="store_true", help="do not open a browser window")
    ap.add_argument("--headless", action="store_true",
                    help="do not serve anything and exit 0; also set by HEADLESS=true")
    args = ap.parse_args()

    # Headless: exit cleanly WITHOUT binding a port. This is how docker-compose
    # turns the viewer off -- the container starts, sees the flag, exits 0, and its
    # on-failure restart policy leaves it stopped. Exiting 0 (not 1) is the point:
    # a non-zero exit would be restarted forever.
    if args.headless or _truthy(os.environ.get("HEADLESS", "")):
        print("[serve] headless: not serving the viewer (set HEADLESS=false to enable it). "
              "The tracker is unaffected.")
        return

    if args.root:
        ROOT = Path(args.root).resolve()

    handler = partial(Handler, directory=str(ROOT))
    server = ThreadingHTTPServer((args.host, args.port), handler)
    url = "http://%s:%d/viewer/" % ("127.0.0.1" if args.host in ("0.0.0.0", "") else args.host, args.port)

    data = ROOT / "data"
    print("[serve] root   %s" % ROOT)
    print("[serve] data   %s" % ("found" if data.is_dir() else "MISSING -- run tracker.py first"))
    print("[serve] viewer %s" % url)
    if not args.no_browser:
        try:
            webbrowser.open(url)
        except Exception:
            pass
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[serve] stopped")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
