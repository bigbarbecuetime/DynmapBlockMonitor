/* ============================================================================
   csv.js -- CSV reading, and the incremental tailer that live mode runs on.
   ----------------------------------------------------------------------------
   Classic script (not an ES module) on purpose: modules are blocked by the
   file:// origin rules, and dropping the two CSVs onto a page opened straight
   from disk is the zero-setup path we want to keep working.
   ========================================================================= */

window.DV = window.DV || {};

(function (DV) {
  "use strict";

  /* Full RFC4180-ish parse: quoted fields, "" escapes, embedded newlines, CRLF,
     and a UTF-8 BOM. Player names are server-supplied, so we never assume a row
     is comma-safe. */
  function parse(text) {
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    var rows = parseRows(text);
    if (!rows.length) return { fields: [], rows: [] };
    var fields = rows[0];
    return { fields: fields, rows: toObjects(fields, rows.slice(1)) };
  }

  /* Same, for a chunk appended after the header was already read. */
  function parseBody(text, fields) {
    return toObjects(fields, parseRows(text));
  }

  function toObjects(fields, arrays) {
    var out = [];
    for (var i = 0; i < arrays.length; i++) {
      var a = arrays[i];
      // A row that is just the header again means the tracker restarted onto an
      // empty file, or we tailed across a rotation -- skip it, don't parse it as
      // data (it would otherwise show up as a player literally named "player").
      if (a.length === fields.length && a[0] === fields[0] && a[1] === fields[1]) continue;
      var o = {};
      for (var j = 0; j < fields.length; j++) o[fields[j]] = j < a.length ? a[j] : "";
      out.push(o);
    }
    return out;
  }

  function parseRows(text) {
    var rows = [], row = [], field = "", i = 0, quoted = false, n = text.length;
    while (i < n) {
      var c = text[i];
      if (quoted) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
          quoted = false; i++; continue;
        }
        field += c; i++; continue;
      }
      if (c === '"') { quoted = true; i++; continue; }
      if (c === ",") { row.push(field); field = ""; i++; continue; }
      if (c === "\r") { i++; continue; }
      if (c === "\n") { row.push(field); field = ""; pushRow(rows, row); row = []; i++; continue; }
      field += c; i++;
    }
    if (field !== "" || row.length) { row.push(field); pushRow(rows, row); }
    return rows;
  }

  function pushRow(rows, row) {
    if (row.length === 1 && row[0] === "") return; // blank line
    rows.push(row);
  }

  /* ------------------------------------------------------------------ tailer */

  /* A Tailer follows one growing CSV over HTTP. The tracker only ever appends,
     so we ask for the bytes past what we already hold with a Range request and
     parse just those -- a 1 MB chunks.csv is not re-downloaded every few
     seconds. Servers that ignore Range answer 200 with the whole body, which we
     detect and fall back to a full re-parse, so this degrades instead of
     breaking. */
  function Tailer(url, opts) {
    this.url = url;
    this.opts = opts || {};
    /* ONE POLL AT A TIME. The byte cursor only advances when a poll RESOLVES, so
       a second poll started while the first is still in flight sees bytes === 0,
       sends no Range header, and downloads the entire file again. That is not
       hypothetical: opening the viewer from another machine over Tailscale, the
       first read of a 26 MB chunks.csv took three minutes, live mode ticked
       every five seconds throughout, and the network panel showed FIVE
       overlapping full-file downloads racing each other -- each one making the
       others slower. */
    this.inFlight = null;
    /* Where our window into the file begins. Zero means we hold the whole file;
       anything else means we started from the tail and the earlier bytes are
       still out there (see backfill). */
    this.startByte = 0;
    this.headerBytes = 0;
    /* Whether the server honours Range (null = not yet known). This describes the
       SERVER, not our read position, so reset() must not clear it -- doing so made
       the "false" state unreachable, because every re-read path runs through
       reset() and the next poll then looks like a first poll. */
    this.ranged = null;
    this.reset();
  }

  Tailer.prototype.reset = function () {
    this.bytes = 0;        // total bytes consumed from the file so far
    this.fields = null;
    this.pending = new Uint8Array(0); // trailing partial line, held for next poll
    this.startByte = 0;
    this.headerBytes = 0;
    this.trimFirstLine = false;
    this.generation = (this.generation || 0) + 1;
  };

  /* Resolves to {rows, fields, reset, total} -- reset:true means the caller
     should throw away previously parsed rows because the file was replaced.

     onRows, when given, is called with each batch of complete rows AS THEY
     ARRIVE off the socket rather than once at the end. On a fast local disk
     that is a detail; over a link where the first read takes minutes it is the
     difference between a blank page and a map that fills in. */
  Tailer.prototype.poll = function (onRows) {
    var self = this;
    if (this.inFlight) return this.inFlight;
    this.controller = new AbortController();
    var timer = setTimeout(function () { self.controller.abort(); }, this.opts.timeoutMs || 20000);
    var p = this._poll(onRows);
    this.inFlight = p;
    var clear = function (v) { clearTimeout(timer); self.inFlight = null; return v; };
    return p.then(clear, function (e) { clear(); throw e; });
  };

  Tailer.prototype._poll = function (onRows) {
    var self = this;
    // First read, and the caller asked for the recent end only.
    if (this.bytes === 0 && this.opts.tailBytes) return this._pollTail(onRows);
    var headers = {};
    var first = this.bytes === 0;
    if (!first) headers.Range = "bytes=" + this.bytes + "-";

    return fetch(this.url, { headers: headers, cache: "no-store", signal: this.controller.signal }).then(function (res) {
      // 416 = we asked past EOF. Either nothing new (common) or the file shrank
      // (rotated/truncated), which Content-Range's total tells us apart.
      if (res.status === 416) {
        var total = totalFromRange(res.headers.get("Content-Range"));
        if (total !== null && total < self.bytes) { self.reset(); return self._poll(onRows); }
        return { rows: [], fields: self.fields, reset: false, total: self.bytes };
      }
      if (!res.ok) throw new Error("HTTP " + res.status + " " + res.statusText);

      var isPartial = res.status === 206;
      if (!first && !isPartial) {
        // Server ignored Range and sent everything: re-parse from scratch, and
        // remember that this server cannot be tailed so the UI can say so.
        self.reset();
        self.ranged = false;
        return res.arrayBuffer().then(function (buf) { return self._consume(buf, true); });
      }
      if (!first && isPartial) {
        var total = totalFromRange(res.headers.get("Content-Range"));
        if (total !== null && total < self.bytes) { self.reset(); return self._poll(onRows); }
      }
      // Only a poll that actually SENT a Range header tells us anything about
      // support; the first poll deliberately sends none, so it stays "unknown".
      if (!first) self.ranged = isPartial;
      return self._stream(res, first, onRows);
    });
  };

  /* THE RECENT END FIRST.

     A log that has been running for weeks opens with tens of megabytes of
     history, and none of it is what somebody loading the page wants to look at
     first -- they want now. So the first read takes the header (which is at the
     front and holds the field names) and then the last few megabytes, and the
     page is usable in a second or two. backfill() then walks the middle in the
     background, so nothing is lost: the model still ends up built from the whole
     log, it just stops being a prerequisite for seeing anything. */
  Tailer.prototype._pollTail = function (onRows) {
    var self = this;
    var want = this.opts.tailBytes;
    return fetch(this.url, { headers: { Range: "bytes=0-4095" }, cache: "no-store", signal: this.controller.signal })
      .then(function (res) {
        if (res.status !== 206) {
          // No Range support: there is no tail to ask for. Read it all.
          self.opts.tailBytes = 0;
          return self._stream(res, true, onRows);
        }
        var total = totalFromRange(res.headers.get("Content-Range"));
        return res.arrayBuffer().then(function (head) {
          var text = new TextDecoder("utf-8").decode(new Uint8Array(head));
          var nl = text.indexOf("\n");
          if (nl < 0 || total === null) { self.opts.tailBytes = 0; return self._poll(onRows); }
          self.fields = parse(text.slice(0, nl + 1)).fields;
          self.headerBytes = new TextEncoder().encode(text.slice(0, nl + 1)).length;
          if (total <= want + self.headerBytes) {      // small file: just read it
            self.opts.tailBytes = 0;
            return self._poll(onRows);
          }
          var from = total - want;
          return fetch(self.url, { headers: { Range: "bytes=" + from + "-" }, cache: "no-store", signal: self.controller.signal })
            .then(function (r2) {
              if (!r2.ok) throw new Error("HTTP " + r2.status + " " + r2.statusText);
              self.ranged = r2.status === 206;
              if (!self.ranged) {
                self.reset(); self.opts.tailBytes = 0;
                return self._stream(r2, true, onRows);
              }
              self.bytes = from;
              self.startByte = from;
              // The window opens mid-row; the first partial line is dropped by
              // _consume's "no fields yet" path only if we say so explicitly.
              self.trimFirstLine = true;
              return self._stream(r2, false, onRows).then(function (out) {
                out.partial = true;
                out.startByte = self.startByte;
                out.totalBytes = total;
                return out;
              });
            });
        });
      });
  };

  /* Everything before our window, fetched once the recent end is on screen.
     Resolves to rows to PREPEND; the caller rebuilds from the joined list. */
  Tailer.prototype.backfill = function (onRows, maxBytes) {
    var self = this;
    if (this.backfillFlight) return this.backfillFlight;
    if (!this.startByte || this.startByte <= this.headerBytes) return Promise.resolve({ rows: [] });
    var generation = this.generation;
    var from = Math.max(this.headerBytes, this.startByte - (maxBytes || 512 * 1024)), to = this.startByte - 1;
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, this.opts.timeoutMs || 20000);
    var work = fetch(this.url, { headers: { Range: "bytes=" + from + "-" + to }, cache: "no-store", signal: controller.signal })
      .then(function (res) {
        if (res.status !== 206) throw new Error("Earlier history needs byte-range support; reload after file rotation.");
        return res.arrayBuffer();
      })
      .then(function (buf) {
        if (generation !== self.generation) throw new Error("Log rotated while reading history; retry.");
        var bytes = new Uint8Array(buf), offset = 0;
        if (from > self.headerBytes) {
          offset = bytes.indexOf(10) + 1;
          if (!offset || offset === bytes.length) throw new Error("History row exceeds batch size; use a larger batch.");
        }
        // startByte is always a row boundary, including the row originally
        // discarded by the first tail read. No row is lost between batches.
        var rows = parseBody(new TextDecoder("utf-8").decode(bytes.subarray(offset)), self.fields);
        self.startByte = from + offset;
        if (onRows && rows.length) onRows(rows);
        return { rows: rows, fields: self.fields };
      });
    this.backfillFlight = work.finally(function () { clearTimeout(timer); self.backfillFlight = null; });
    return this.backfillFlight;
  };

  /* Read the body as it arrives, parsing every complete line on the way. */
  Tailer.prototype._stream = function (res, isFull, onRows) {
    var self = this;
    if (!res.body || !res.body.getReader || !onRows) {
      return res.arrayBuffer().then(function (buf) { return self._consume(buf, isFull); });
    }
    var reader = res.body.getReader();
    var all = [], fields = null, first = true;
    return (function next() {
      return reader.read().then(function (step) {
        if (step.done) return { rows: all, fields: self.fields, reset: isFull, total: self.bytes };
        var out = self._consume(step.value.buffer.slice(
          step.value.byteOffset, step.value.byteOffset + step.value.byteLength), isFull && first);
        first = false;
        if (out.rows.length) {
          push(all, out.rows);
          onRows(out.rows, self.bytes);
        }
        return next();
      });
    })();
  };

  function push(dst, src) {
    for (var i = 0; i < src.length; i++) dst.push(src[i]);
  }

  Tailer.prototype._consume = function (buf, isFull) {
    var incoming = new Uint8Array(buf);
    this.bytes += incoming.length;

    // Stitch the partial line held back last time onto the front.
    var joined;
    if (this.pending.length) {
      joined = new Uint8Array(this.pending.length + incoming.length);
      joined.set(this.pending, 0);
      joined.set(incoming, this.pending.length);
    } else {
      joined = incoming;
    }

    // Only parse up to the last newline; a half-written final row is normal when
    // we poll while the tracker is mid-append.
    var cut = lastNewline(joined);
    if (cut < 0) { this.pending = joined; return { rows: [], fields: this.fields, reset: isFull, total: this.bytes }; }
    this.pending = joined.slice(cut + 1);

    var text = new TextDecoder("utf-8").decode(joined.subarray(0, cut + 1));
    /* A tail read opens in the middle of a row. That fragment is not a row and
       must not be parsed as one -- its first field would be whatever half of a
       timestamp the window happened to start on. Dropped once, on the first
       chunk of the first tail read only. */
    if (this.trimFirstLine) {
      var brk = joined.indexOf(10);
      this.startByte += brk + 1;
      text = new TextDecoder("utf-8").decode(joined.subarray(brk + 1, cut + 1));
      this.trimFirstLine = false;
    }
    var rows;
    if (isFull || !this.fields) {
      var p = parse(text);
      this.fields = p.fields;
      rows = p.rows;
    } else {
      rows = parseBody(text, this.fields);
    }
    return { rows: rows, fields: this.fields, reset: isFull, total: this.bytes };
  };

  function lastNewline(u8) {
    for (var i = u8.length - 1; i >= 0; i--) if (u8[i] === 10) return i;
    return -1;
  }

  function totalFromRange(h) {
    if (!h) return null;
    var m = /\/(\d+)\s*$/.exec(h);
    return m ? parseInt(m[1], 10) : null;
  }

  function kind(fields) {
    var names = new Set(fields);
    function has() { return Array.prototype.every.call(arguments, function (name) { return names.has(name); }); }
    if (has("time", "player", "world", "x", "z", "activity") ||
        has("time", "player", "event", "detail") || has("time", "world", "new_chunk")) return "truth";
    if (has("time", "source", "reason")) return "collection";
    if (has("time", "source_time", "type", "account")) return "feed";
    if (has("time", "tile", "tile_ts", "x", "z", "changed_pixels")) return "blocks";
    if (has("time", "tile", "tile_ts", "sha256") || has("time", "tile", "tile_ts", "kind") ||
        has("time", "cursor", "server_ts", "updates") || has("time", "servertime", "confighash") ||
        has("time", "account", "world", "x", "y", "z")) return "auxiliary";
    if (has("time", "tile_time", "tile_ts", "tile")) return "chunks";
    if (has("time", "count", "player")) return "players";
    return null;
  }

  DV.csv = { parse: parse, parseBody: parseBody, Tailer: Tailer, kind: kind };
})(window.DV);
