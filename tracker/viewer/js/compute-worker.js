/* Same production algorithms, isolated from pointer, canvas and transport work. */
self.window = self;
importScripts("csv.js", "model.js", "timeline.js", "infer.js", "occupancy.js", "compute.js", "history.js");
var dataset = null, datasetGeneration = 0;
var LOGS = {chunks:"chunks.csv", players:"players.csv", blocks:"block_changes.csv", feed:"feed_events.csv", collection:"collection.csv"};

async function loadDataset(p, id) {
  var generation = ++datasetGeneration, next = {rows:{}, tailers:{}, version:1, modelVersion:0, cache:{}};
  // Sequential parsing limits transient heap use on long-running servers.
  for (var kind of Object.keys(LOGS)) {
    var name = LOGS[kind], res = await fetch(p.api ? p.api + name : p.base + "/" + name, {cache:"no-store",signal:AbortSignal.timeout(120000)});
    if (!res.ok) {
      if (kind === "chunks" || kind === "players") throw new Error(name + ": HTTP " + res.status);
      next.rows[kind] = []; next.tailers[kind] = new DV.csv.Tailer(p.base + "/" + name); continue;
    }
    var parse = DV.history.parser(), reader = res.body.getReader();
    while (true) {
      var part = await reader.read(); if (part.done) break;
      if (generation !== datasetGeneration) { await reader.cancel(); throw new Error("History load superseded"); }
      parse.consume(part.value);
    }
    var parsed = parse.result(), declared = res.headers.get("X-Log-Bytes");
    if (declared !== null && parsed.bytes !== Number(declared)) throw new Error(name + ": snapshot changed during transfer");
    var tail = new DV.csv.Tailer(p.base + "/" + name);
    tail.fields = parsed.fields; tail.bytes = parsed.bytes; tail.pending = parsed.pending;
    next.rows[kind] = parsed.rows; next.tailers[kind] = tail;
    self.postMessage({id:id, progress:{source:kind, rows:parsed.rows.length}});
  }
  if (generation !== datasetGeneration) throw new Error("History load superseded");
  dataset = next;
  return {rows:Object.fromEntries(Object.keys(LOGS).map(function (k) { return [k,next.rows[k].length]; }))};
}
function fullModel(options) {
  if (!dataset) throw new Error("Full history is not ready");
  var o = Object.assign({}, options);
  delete o.blockChangeRows; delete o.feedEventRows; delete o.collectionRows; delete o.liveEdgeMs;
  var key = dataset.version + ":" + JSON.stringify(o);
  if (dataset.modelKey !== key) {
    o.blockChangeRows = dataset.rows.blocks; o.feedEventRows = dataset.rows.feed; o.collectionRows = dataset.rows.collection;
    o.cache = dataset.cache;
    dataset.model = DV.model.build(dataset.rows.chunks,dataset.rows.players,o);
    dataset.modelKey = key; dataset.modelVersion++; dataset.trackKey = null;
  }
  if (options.liveEdgeMs) dataset.model.extendLive(options.liveEdgeMs);
  return dataset.model;
}
function displayModel(p) {
  var m = fullModel(p.options), out = DV.history.project(m,p.from,p.to,p.timesVersion !== dataset.modelVersion,p.heat);
  out.datasetVersion = dataset.modelVersion;
  out.datasetRows = Object.fromEntries(Object.keys(LOGS).map(function (k) { return [k,dataset.rows[k].length]; }));
  out.globalPlayerNames = Array.from(new Set(m.snapshots.flatMap(function (s) { return s.roster; }))).sort();
  return out;
}
function pollDataset() {
  var current = dataset;
  if (current.pollFlight) return current.pollFlight;
  current.pollFlight = (async function () {
    var added = 0, errors = [];
    await Promise.all(Object.keys(current.tailers).map(async function (kind) {
      try {
        var r = await current.tailers[kind].poll();
        if (r.reset) { current.rows[kind] = r.rows; added++; }
        else { r.rows.forEach(function (row) { current.rows[kind].push(row); }); added += r.rows.length; }
      } catch (e) { if (kind === "chunks" || kind === "players" || String(e.message).indexOf("404") < 0) errors.push(kind + ": " + e.message); }
    }));
    if (dataset !== current) throw new Error("History poll superseded");
    if (added) current.version++;
    return {added:added,errors:errors};
  })().finally(function () { current.pollFlight = null; });
  return current.pollFlight;
}
self.onmessage = async function (ev) {
  var msg = ev.data, p = msg.payload;
  try {
    var result;
    if (msg.kind === "historyLoad") {
      result = await loadDataset(p,msg.id);
    } else if (msg.kind === "historyModel") {
      result = displayModel(p);
    } else if (msg.kind === "historyPoll") {
      result = await pollDataset();
    } else if (msg.kind === "historyTracks") {
      var model = fullModel(p.modelOptions), key = dataset.modelVersion + ":" + JSON.stringify(p.options);
      if (dataset.trackKey !== key) {
        dataset.tracks = DV.infer.buildTracks(model,p.options);
        dataset.events = DV.infer.linkEvents(dataset.tracks,model,{portals:p.options.portals,overrides:dataset.tracks.overrides || []});
        dataset.trackKey = key;
      }
      var tracks = DV.infer.tracksInWindow(dataset.tracks,p.from,p.to);
      tracks.overrides = dataset.tracks.overrides || [];
      result = {tracks:tracks, events:dataset.events.filter(function (e) { return e.endMs >= p.from && e.ms <= p.to; }),
        score:DV.infer.scoreTracks(model,dataset.tracks,{from:p.from,to:p.to}), totalTracks:dataset.tracks.length};
    } else if (msg.kind === "historyOccupancy") {
      /* Built for the window's stretches only (a long session in order from its
         start), cached per data version; a cursor move is just a query. */
      var om = fullModel(p.modelOptions);
      if (dataset.occVersion !== dataset.modelVersion) { dataset.occCache = {}; dataset.occVersion = dataset.modelVersion; dataset.occKey = null; dataset.occHistoryKey = null; }
      // occOptions: the reviewer's render-delay choice (automatic, or pinned).
      var okey = p.from + ":" + p.to + ":" + JSON.stringify(p.occOptions || {});
      if (dataset.occKey !== okey) {
        dataset.occ = DV.occupancy.build(om, Object.assign({from: p.from, to: p.to, cache: dataset.occCache}, p.occOptions || {}));
        dataset.occKey = okey; dataset.occHistory = null; dataset.occHistoryKey = null;
      }
      // The trail and strips change with the window, not the cursor: computed once per window.
      var hkey = okey;
      if (p.history && dataset.occHistoryKey !== hkey) { dataset.occHistory = dataset.occ.history(p.from, p.to, p.maxSteps); dataset.occHistoryKey = hkey; }
      result = DV.occupancy.view(dataset.occ, {cursor: p.cursor, area: p.area, minP: p.minP, from: p.from, to: p.to});
      result.history = p.history ? dataset.occHistory : null;
    } else if (msg.kind === "model") {
      result = DV.compute.modelData(DV.model.build(p.chunks, p.players, p.options));
    } else if (msg.kind === "tracks") {
      var m = DV.compute.wireModel(p.model);
      var tracks = DV.infer.buildTracks(m, p.options);
      result = {tracks: tracks, events: DV.infer.linkEvents(tracks, m,
        {portals: p.options.portals, overrides: tracks.overrides || []})};
    } else throw new Error("Unknown computation");
    self.postMessage({id: msg.id, result: result});
  } catch (e) { self.postMessage({id: msg.id, error: e.message || String(e)}); }
};
