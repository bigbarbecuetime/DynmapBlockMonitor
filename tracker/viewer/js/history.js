/* Full public history lives in the worker; the UI receives a display projection.
   Parsing uses slices/split for ordinary log rows instead of character-by-character
   string concatenation. Quoted records retain the existing CSV semantics. */
(function (DV) {
  "use strict";
  function parser() {
    var fields = null, rows = [], pending = new Uint8Array(0), bytes = 0;
    function record(text) {
      if (!fields) { fields = DV.csv.parse(text).fields; return; }
      if (text.indexOf('"') >= 0) {
        DV.csv.parseBody(text, fields).forEach(function (r) { rows.push(r); }); return;
      }
      text = text.replace(/\r/g, "").replace(/\n$/, "");
      if (!text) return;
      var values = text.split(",");
      if (values.length === fields.length && values[0] === fields[0] && values[1] === fields[1]) return;
      var row = {};
      for (var i = 0; i < fields.length; i++) row[fields[i]] = i < values.length ? values[i] : "";
      rows.push(row);
    }
    return {
      consume: function (incoming) {
        bytes += incoming.length;
        var joined = incoming;
        if (pending.length) { joined = new Uint8Array(pending.length + incoming.length); joined.set(pending); joined.set(incoming, pending.length); }
        var quoted = false, cut = -1;
        for (var i = 0; i < joined.length; i++) {
          if (joined[i] === 34) quoted = !quoted;
          else if (joined[i] === 10 && !quoted) cut = i;
        }
        pending = joined.slice(cut + 1);
        if (cut < 0) return;
        var text = new TextDecoder("utf-8").decode(joined.subarray(0, cut + 1));
        var start = 0; quoted = false;
        for (i = 0; i < text.length; i++) {
          if (text.charCodeAt(i) === 34) quoted = !quoted;
          else if (text.charCodeAt(i) === 10 && !quoted) { record(text.slice(start, i + 1)); start = i + 1; }
        }
      },
      result: function () { return {rows: rows, fields: fields, pending: pending, bytes: bytes}; }
    };
  }
  function range(tiles, a, b) {
    var from = DV.model.lowerBound(tiles, a, "tileMs"), end = DV.model.lowerBound(tiles, b + 0.001, "tileMs");
    return tiles.slice(from, end);
  }
  function project(model, a, b, includeTimes, heat) {
    var m = DV.compute.modelData(model);
    // Correlation/identity were computed from the full model before this cut.
    m.tiles = range(model.tiles, a, b);
    if (m.tiles.length > 50000 && heat) {
      var cells = new Map(), until = Math.min(b,heat.cursor), tau = heat.halfLifeMs / Math.LN2;
      m.tiles.forEach(function (t) {
        if (t.tileMs > until || heat.kinds === "edits" && t.kind === "load" || heat.kinds === "loads" && t.kind !== "load") return;
        var key = DV.model.tileKey(t.tx,t.tz), c = cells.get(key);
        if (!c) { c = {key:key,tx:t.tx,tz:t.tz,n:0,lastMs:t.tileMs,firstMs:t.tileMs,accum:0,accumAt:t.tileMs}; cells.set(key,c); }
        c.accum = c.accum * Math.exp(-(t.tileMs-c.accumAt)/tau) + 1; c.accumAt = t.tileMs;
        c.n++; c.lastMs = t.tileMs; c.last = t;
      });
      m.heatSummary = Object.assign({},heat,{from:a,to:b,until:until,cells:Array.from(cells.values())});
      m.heatSummary.cells.forEach(function (c) { c.v = heat.metric === "count" ? c.n : c.accum * Math.exp(-(until-c.accumAt)/tau); });
      m.tiles = m.heatSummary.cells.map(function (c) { return c.last; }).sort(function (x,y) { return x.tileMs-y.tileMs; });
    }
    m.allTiles = m.tiles;
    m.tileIndex = new Map();
    m.tiles.forEach(function (tile, i) {
      var key = DV.model.tileKey(tile.tx, tile.tz), cell = m.tileIndex.get(key);
      if (!cell) {
        var original = model.tileIndex.get(key);
        cell = Object.assign({}, original, {events: [],globalCount:original.events.length}); m.tileIndex.set(key, cell);
      }
      cell.events.push(i);
    });
    // Timeline stepping keeps every global event timestamp, without cloning all
    // the large tile objects. Binary-search histogramming uses the same times.
    m.steps = model.steps.filter(function (s) { return s.kind !== "tile" || (s.ms >= a && s.ms <= b); });
    m.historyRange = {from: a, to: b};
    m.globalTileCount = model.tiles.length;
    m.timelineTimes = includeTimes ? Float64Array.from(model.tiles, function (t) { return t.tileMs; }) : null;
    if (heat) {
      var span = heat.corrWindowMs || 60000;
      m.correlationRange = {from:heat.cursor-span-300000,to:heat.cursor+300000};
      m.correlationTiles = range(model.tiles,m.correlationRange.from,m.correlationRange.to);
    }
    return m;
  }
  DV.history = {parser: parser, project: project};
})(window.DV);
