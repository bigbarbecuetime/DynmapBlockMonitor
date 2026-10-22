/* ============================================================================
   overrides.js -- the reviewer's own answers, and where they are kept.

   An override is one sentence about one moment: "that is Steve", "probably
   Steve", "they were HERE, not there". infer.js decides what each one does to a
   track (see WHAT THE REVIEWER SAID there); this file is only the store.

   TWO THINGS IT IS DELIBERATELY NOT.

   It is not calibration. Calibration is ground truth typed in by somebody who
   was there reading their own coordinates, and it is what the pipeline is
   SCORED against. An override is a conclusion drawn from the pipeline's own
   output. Score the model against those and the number measures agreement with
   itself. Separate file, separate mount, and tools/calibrate.js never loads
   this.

   It is not keyed on a track id. Ids come from a counter in the linker and are
   reassigned on every build. Each record anchors to a time and a world position
   instead -- both facts about the world rather than about this build -- and
   infer.js re-finds the track from them.

   Storage is the server when it is there and localStorage when it is not. The
   page has to work opened straight off the disk, which is how it is usually
   read on a machine that is not the tracker host; a judgement made in that mode
   is still worth keeping, it just cannot follow you to another browser.
   ========================================================================= */

window.DV = window.DV || {};

(function (DV) {
  "use strict";

  var API = "/api/overrides";
  var LS_KEY = "dv.overrides.v1";

  var state = {
    records: [],          // as stored: strings, straight off the wire
    backend: "none",      // "api" | "local" -- resolved by load()
    error: ""
  };

  /* Ids are made here rather than server-side because a record is written
     optimistically: the page applies it to the build immediately and the round
     trip only confirms it. Time plus randomness is enough -- one reviewer, and
     the id is opaque. */
  function newId() {
    return "o" + Date.now().toString(36) + "-" +
           Math.floor(Math.random() * 1e9).toString(36);
  }

  /* Every field arrives as a string (CSV on one side, JSON on the other), so
     the numbers are parsed exactly once, here, and everything downstream reads
     a record that is already the right shape. A record that cannot be parsed is
     dropped rather than half-applied: half of an override is a position with no
     meaning attached to it. */
  function parse(rec) {
    var ms = Date.parse(rec.time);
    if (!isFinite(ms)) return null;
    var kind = String(rec.kind || "").toLowerCase();
    if (["player", "likely", "move", "link", "unlink", "region"].indexOf(kind) < 0) return null;
    var out = {
      id: String(rec.id || ""),
      kind: kind,
      scope: String(rec.scope || "track").toLowerCase() === "point" ? "point" : "track",
      ms: ms,
      ax: parseFloat(rec.ax), az: parseFloat(rec.az),
      player: String(rec.player || ""),
      note: String(rec.note || ""),
      created: String(rec.created || ""),
      skewMs: parseFloat(rec.skew_ms) || 0,
      delayMs: parseFloat(rec.delay_ms) || 0
    };
    if (!out.id || !isFinite(out.ax) || !isFinite(out.az)) return null;
    if (kind === "region") {
      try { out.players = DV.regions.names(typeof rec.players === "string" ? JSON.parse(rec.players) : rec.players); }
      catch (e) { return null; }
      out.scope = "region"; out.bMs = Date.parse(rec.bt);
      out.bx = parseFloat(rec.bx); out.bz = parseFloat(rec.bz);
      if (DV.regions.validate(out)) return null;
    } else if (kind === "move") {
      out.x = parseFloat(rec.x); out.z = parseFloat(rec.z);
      out.scope = "point";
      if (!isFinite(out.x) || !isFinite(out.z)) return null;
    } else if (kind === "link" || kind === "unlink") {
      /* Both ends or nothing. Half a crossing names a departure with nowhere to
         arrive, which is not a weaker version of the claim -- it is a different
         one, and applying it would attach the reviewer's answer to whichever
         track the loose end happened to drift onto. */
      out.scope = "pair";
      out.bMs = Date.parse(rec.bt);
      out.bx = parseFloat(rec.bx); out.bz = parseFloat(rec.bz);
      out.mech = String(rec.mech || "unknown").toLowerCase();
      if (!isFinite(out.bMs) || !isFinite(out.bx) || !isFinite(out.bz)) return null;
      if (!(out.bMs > out.ms)) return null;
    } else if (!out.player) return null;
    return out;
  }

  function parseAll(list) {
    var out = [];
    for (var i = 0; i < (list || []).length; i++) {
      var p = parse(list[i]);
      if (p) out.push(p);
    }
    return out;
  }

  function readLocal() {
    try {
      var raw = window.localStorage.getItem(LS_KEY);
      var arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }

  function writeLocal(records) {
    try { window.localStorage.setItem(LS_KEY, JSON.stringify(records)); return true; }
    catch (e) { state.error = "could not save locally: " + e.message; return false; }
  }

  /* One probe at startup decides the backend for the session. A GET that 404s
     is a static file server (or file://), not a broken store -- fall back
     quietly, because that mode is a supported way to read the page, not an
     error the user needs to act on. */
  function load() {
    return fetch(API, { cache: "no-store" })
      .then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      })
      .then(function (j) {
        state.backend = "api";
        state.records = (j && j.records) || [];
        return parseAll(state.records);
      })
      .catch(function () {
        state.backend = "local";
        state.records = readLocal();
        return parseAll(state.records);
      });
  }

  /* Save is upsert-by-id on both backends, so re-deciding who a track belongs
     to replaces the earlier answer instead of stacking a second one behind it.
     The local copy is updated first and the promise resolves to the new list
     either way: the caller rebuilds from what it has, and a failed write
     reports itself rather than leaving the page showing something that was
     never stored. */
  function save(rec) {
    var pair = rec.kind === "link" || rec.kind === "unlink";
    var body = {
      id: rec.id || newId(),
      kind: rec.kind,
      scope: rec.scope || (pair ? "pair" : rec.kind === "move" ? "point" : "track"),
      time: stamp(rec.ms), ax: round(rec.ax), az: round(rec.az),
      player: rec.player || "", note: rec.note || "",
      skew_ms: Math.round(rec.skewMs || 0), delay_ms: Math.round(rec.delayMs || 0)
    };
    if (rec.kind === "region") {
      var error = DV.regions.validate(rec);
      if (error) return Promise.reject(new Error(error));
      body.scope = "region"; body.players = DV.regions.names(rec.players);
      body.bt = stamp(rec.bMs); body.bx = round(rec.bx); body.bz = round(rec.bz);
    }
    if (rec.kind === "move") { body.x = round(rec.x); body.z = round(rec.z); }
    if (pair) {
      body.bt = stamp(rec.bMs); body.bx = round(rec.bx); body.bz = round(rec.bz);
      if (rec.kind === "link") body.mech = rec.mech || "unknown";
    }

    if (state.backend !== "api") {
      var list = readLocal().filter(function (r) { return r.id !== body.id; });
      body.created = stamp(Date.now());
      list.push(body);
      if (!writeLocal(list)) return Promise.reject(new Error(state.error));
      state.records = list;
      return Promise.resolve(parseAll(list));
    }
    return fetch(API, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    }).then(readOrThrow).then(function () { return refresh(); });
  }

  function remove(id) {
    if (state.backend !== "api") {
      var list = readLocal().filter(function (r) { return r.id !== id; });
      if (!writeLocal(list)) return Promise.reject(new Error(state.error));
      state.records = list;
      return Promise.resolve(parseAll(list));
    }
    return fetch(API + "?id=" + encodeURIComponent(id), { method: "DELETE" })
      .then(readOrThrow).then(function () { return refresh(); });
  }

  function refresh() {
    return fetch(API, { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        state.records = (j && j.records) || [];
        return parseAll(state.records);
      });
  }

  /* The server answers a refusal with {error}, and that message is the useful
     half of the response -- "player must be 1-32 chars", "a move applies to one
     point". Surfacing "HTTP 400" instead would be throwing away the only thing
     that tells the reviewer what to do differently. */
  function readOrThrow(r) {
    return r.json().catch(function () { return {}; }).then(function (j) {
      if (!r.ok) throw new Error((j && j.error) || ("HTTP " + r.status));
      return j;
    });
  }

  function stamp(ms) {
    var d = new Date(ms);
    function two(n) { return n < 10 ? "0" + n : String(n); }
    return d.getUTCFullYear() + "-" + two(d.getUTCMonth() + 1) + "-" + two(d.getUTCDate()) +
      "T" + two(d.getUTCHours()) + ":" + two(d.getUTCMinutes()) + ":" + two(d.getUTCSeconds()) + "Z";
  }

  // Sub-block precision is noise on a signal whose error bar is ~86 blocks, and
  // it makes the stored file unreadable.
  function round(v) { return Math.round(v * 100) / 100; }

  DV.overrides = {
    load: load, save: save, remove: remove, refresh: refresh,
    parse: parse, parseAll: parseAll, newId: newId, stamp: stamp,
    backend: function () { return state.backend; },
    raw: function () { return state.records; },
    lastError: function () { return state.error; }
  };
})(window.DV);
