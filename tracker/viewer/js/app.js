/* ============================================================================
   app.js -- wiring. Loads the CSVs, owns the single source of truth (the model
   plus the transport's cursor/window), and pushes both into the map, the
   timeline and the panels.
   ----------------------------------------------------------------------------
   Render is split into a fast path and a slow path on purpose: during playback
   the transport fires every animation frame, and rebuilding a few hundred DOM
   rows at 60fps would drop the frame rate for no benefit. The canvases take the
   fast path; the HTML panels are throttled.
   ========================================================================= */

(function (DV) {
  "use strict";

  var M = DV.model;
  var P = DV.panels;

  var $ = function (id) { return document.getElementById(id); };

  var state = {
    chunkRows: [], playerRows: [], blockChangeRows: [], feedEventRows: [], collectionRows: [],
    model: null,
    skewOverride: null,      // null = estimate from the data
    blocksPerTile: 8,
    corrWindowMs: 60000,
    dataBase: "../data",
    mapType: null,           // null = let the model pick the most-logged type
    mapConfigs: null,        // per-map projection matrices, for height inference
    // tracks: built from the whole log. trackView: the window's slice of it.
    tracks: null, trackView: null, trackScore: null, trackEvents: null, selectedTrackId: null,
    selectedEvent: null,     // the crossing whose panel is open, if any
    // The reviewer's own answers, parsed. state.overrideStamp changes whenever
    // one is written, which is what makes the track layer rebuild around it.
    overrides: [], overrideStamp: 0, overrideError: "",
    portals: null, highways: null,
    politicalOn: false, politicalDate: '', politicalDates: null, politicalTiles: {},
    parseCache: {},          // memoised row parse, reused across rebuilds
    live: false, livePollMs: 5000, liveTimer: 0,
    tailChunks: null, tailPlayers: null, tailBlocks: null, tailFeed: null, tailCollection: null,
    historical: null,
    loadedFrom: "", auxiliaryFiles: [],
    lastError: ""
  };

  var map, timeline, transport, regionUI;
  var compute = DV.compute.create(), buildRevision = 0, loadRevision = 0;
  var buildRunning = false, queuedBuild = null;
  var historyViewTimer = 0, liveGeneration = 0;
  var applyingModel = false;

  function modelOptions() {
    return {liveEdgeMs:state.live ? Date.now() : 0, skewMs:state.skewOverride,
      blocksPerTile:state.blocksPerTile,mapType:state.mapType,mapConfigs:state.mapConfigs};
  }

  /* Open on recent data. Older history is an explicit, bounded read, so a long
     running collector never turns every Live poll into a whole-history build. */
  var DEFAULT_WINDOW_MS = 6 * 3600 * 1000;
  /* A transfer budget, not a promised duration; the source note reports scope. */
  var FIRST_READ_BYTES = 512 * 1024;

  /* ------------------------------------------------------------- settings -- */

  var SETTINGS_KEY = "dv.settings.v1";

  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({
        mode: map.get("mode"), heatMetric: map.get("heatMetric"), heatScale: map.get("heatScale"),
        halfLifeMs: map.get("halfLifeMs"), imageSource: map.get("imageSource"),
        fillContext: map.get("fillContext"), showGrid: map.get("showGrid"), showRuler: map.get("showRuler"),
        showMarkers: map.get("showMarkers"), tileKinds: map.get("tileKinds"),
        showPortals: map.get("showPortals"), showTracks: map.get("showTracks"), showOccupancy: map.get("showOccupancy"), politicalOn: !!state.politicalOn,
        trackFilter: map.get("trackFilter"),
        skewOverride: state.skewOverride, blocksPerTile: state.blocksPerTile, mapType: state.mapType,
        corrWindowMs: state.corrWindowMs, dataBase: state.dataBase, livePollMs: state.livePollMs,
        theme: document.documentElement.getAttribute("data-theme") || "",
        speedIdx: transport.speedIdx, loop: transport.loop
      }));
    } catch (e) { /* private mode: settings just don't persist */ }
  }

  function loadSettings() {
    try { return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {}; } catch (e) { return {}; }
  }

  /* ---------------------------------------------------------------- theme -- */

  function applyTheme(t) {
    if (t) document.documentElement.setAttribute("data-theme", t);
    else document.documentElement.removeAttribute("data-theme");
    // Canvas can't read CSS variables live, so both renderers re-sample them.
    if (map) map.refreshPalette();
    if (timeline) timeline.refreshPalette();
  }

  function currentTheme() {
    var t = document.documentElement.getAttribute("data-theme");
    if (t) return t;
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  /* ----------------------------------------------------------- data loading */

  function rebuild(keepView) {
    // Coalesce requests while a build is running. Rendering and polling can
    // continue using the last complete model; an obsolete answer is never shown.
    var revision = ++buildRevision;
    return new Promise(function (resolve, reject) {
      if (queuedBuild) queuedBuild.resolve(false);
      queuedBuild = {keepView: keepView, revision: revision, resolve: resolve, reject: reject};
      runBuild();
    });
  }

  function runBuild() {
    if (buildRunning || !queuedBuild) return;
    var job = queuedBuild; queuedBuild = null; buildRunning = true;
    var started = performance.now();
    var options = {
      liveEdgeMs: state.live ? Date.now() : 0, skewMs: state.skewOverride,
      blocksPerTile: state.blocksPerTile, mapType: state.mapType, mapConfigs: state.mapConfigs,
      blockChangeRows: state.blockChangeRows, feedEventRows: state.feedEventRows,
      collectionRows: state.collectionRows
    };
    var w = transport ? transport.window() : {t0:0,t1:Infinity};
    var result = state.historyReady ? compute.run("historyModel", {options:modelOptions(),from:w.t0,
      to:transport.windowFollow ? Infinity : w.t1,timesVersion:state.datasetVersion,
      heat:{cursor:transport.cursor,metric:map.get("heatMetric"),halfLifeMs:map.get("halfLifeMs"),kinds:map.get("tileKinds"),corrWindowMs:state.corrWindowMs}})
      : compute ? compute.run("model", {chunks: state.chunkRows, players: state.playerRows, options: options})
      : Promise.resolve().then(function () { options.cache = state.parseCache; return M.build(state.chunkRows, state.playerRows, options); });
    result.then(function (m) {
      if (job.revision !== buildRevision) { job.resolve(false); return; }
      if (compute) DV.compute.wireModel(m);
      if (m.historyRange) {
        if (!m.timelineTimes && state.model) m.timelineTimes = state.model.timelineTimes;
        state.datasetVersion = m.datasetVersion;
        state.historyLoading = state.historyRangeLoading = false;
      }
      document.body.dataset.modelComputeMs = String(Math.round(performance.now() - started));
      applyModel(m, job.keepView);
      if (m.historyRange) updateSourceNote();
      job.resolve(true);
    }).catch(function (e) {
      state.lastError = e.message || String(e); setStatus("err", state.lastError);
      // Event handlers also rebuild, and do not consume a returned promise.
      console.error("viewer build failed", e); job.resolve(false);
    }).finally(function () { buildRunning = false; runBuild(); });
  }

  function applyModel(model, keepView) {
    var started = performance.now();
    applyingModel = true;
    try {
    var prevWindow = transport ? transport.window() : null;
    var prevBounds = state.model ? state.model.bounds : null;
    var prevView = timeline ? timeline.view() : null;

    state.model = model;
    state.model.stamp = Date.now();

    transport.setModel(state.model);
    map.setModel(state.model);
    timeline.setModel(state.model);

    if (!keepView) {
      var b = state.model.bounds;
      /* OPEN ON THE RECENT PAST, not on everything.
         A log that has been running for weeks opens as a timeline where an
         evening is four pixels wide and every panel is counting a fortnight of
         rows to answer a question about right now. The window is the user's to
         widen -- Home and the range box do it in one action -- but the first
         thing on screen should be the part that is still happening. */
      var from = isFinite(b.maxMs) ? Math.max(b.minMs, b.maxMs - DEFAULT_WINDOW_MS) : b.minMs;
      transport.setWindow(from, b.maxMs);
      transport.setWindowFollow(true);
      timeline.setView(from, b.maxMs);
      map.fit();
    } else if (prevWindow) {
      transport.setWindow(prevWindow.t0, transport.windowFollow ? state.model.bounds.maxMs : prevWindow.t1, true,true);
      if (transport.follow && transport.windowFollow && prevBounds && prevView) slideView(prevBounds, prevView);
    }
    applyMapProjection();
    syncMapTypeUI();
    syncSkewUI();
    } finally { applyingModel = false; }
    renderSlow();
    renderFast();
    updateStatus();
    document.body.dataset.modelApplyMs = String(Math.round(performance.now() - started));
    if (!document.body.dataset.firstModelMs) document.body.dataset.firstModelMs = String(Math.round(performance.now()));
  }

  /* Live appends extend the data past the right edge of the timeline's view. The
     view is the user's to zoom, so only move it when they were already looking at
     the leading edge -- otherwise someone inspecting an outage an hour back would
     be yanked to "now" every poll. */
  function slideView(prevBounds, prevView) {
    var nb = state.model.bounds;
    if (!isFinite(nb.maxMs) || nb.maxMs <= prevBounds.maxMs) return;
    var span = prevView.b - prevView.a;
    var slack = Math.max(2000, span * 0.02);
    if (prevView.a <= prevBounds.minMs + slack && prevView.b >= prevBounds.maxMs - slack) {
      timeline.setView(nb.minMs, nb.maxMs);          // was showing the whole file
    } else if (prevView.b >= prevBounds.maxMs - slack) {
      timeline.setView(nb.maxMs - span, nb.maxMs);   // was pinned to the leading edge
    }
  }

  function loadFromServer() {
    var load = ++loadRevision;
    ++buildRevision; // Reject answers built for the previous source.
    state.wantLive = state.live || state.wantLive;
    state.historyReady = state.historyLoading = state.historyRangeLoading = false;
    state.datasetVersion = null;
    state.loading = true;
    stopLive();
    var base = state.dataBase.replace(/\/+$/, "");
    /* The recent end of chunks.csv first. players.csv is a step function that
       only gets a row when the roster changes -- a hundred kilobytes for weeks
       of history -- so it is read whole and the roster is complete from the
       start, which is what attribution needs. */
    state.tailChunks = new DV.csv.Tailer(base + "/chunks.csv", { tailBytes: FIRST_READ_BYTES });
    state.tailPlayers = new DV.csv.Tailer(base + "/players.csv");
    state.tailBlocks = new DV.csv.Tailer(base + "/block_changes.csv", { tailBytes: FIRST_READ_BYTES });
    state.tailFeed = new DV.csv.Tailer(base + "/feed_events.csv", { tailBytes: FIRST_READ_BYTES });
    state.tailCollection = new DV.csv.Tailer(base + "/collection.csv", { tailBytes: FIRST_READ_BYTES });
    state.blockChangeRows = [];
    state.feedEventRows = [];
    state.collectionRows = [];
    state.backfilled = false;
    state.historyComplete = false;
    $("historyBtn").hidden = true;
    setStatus("loading", "loading…");

    /* Reading the files and rendering them are reported separately on purpose:
       a rendering bug used to surface as "could not read the CSVs", which sends
       you looking at the wrong thing entirely. */
    var HANDLED = {};
    /* Draw what has arrived, while the rest is still arriving. A first read of
       26 MB over a remote link takes minutes, and a blank page for those minutes
       is indistinguishable from a broken one. Throttled to a second: a rebuild
       is not free and the point is to show progress, not to animate it. */
    var lastPaint = 0, seen = 0, partial = [];
    function onRows(rows) {
      if (load !== loadRevision) return;
      if (!rows.length) return;
      push(partial, rows);
      seen += rows.length;
      var now = Date.now();
      if (now - lastPaint < 1500) return;
      lastPaint = now;
      setStatus("loading", "loading… " + seen.toLocaleString() + " rows");
      /* Draw what is in hand. Only once the roster has arrived -- players.csv is
         small and lands first -- because a model built with tiles and no players
         has nobody to attribute anything to and would flash a mapful of
         unexplained activity before correcting itself. */
      if (state.playerRows && state.playerRows.length && partial.length > 200) {
        try {
          state.chunkRows = partial.slice();
          rebuild(false).then(function (ok) { if (ok && load === loadRevision) hideDrop(); });
        } catch (e) { /* a partial log can be anything; never let it kill the load */ }
      }
    }
    /* The roster first, on its own. It is small -- a row only when somebody
       joins or leaves, so weeks fit in a hundred kilobytes -- and every partial
       draw of the tiles below needs it to have somebody to attribute activity
       to. Started before the tiles rather than alongside them so it is already
       in hand when the first tiles stream in. */
    var players = state.tailPlayers.poll().then(function (p) {
      if (load !== loadRevision) throw HANDLED;
      state.playerRows = p.rows;
      return p;
    });
    return players
      .then(function () { return Promise.all([state.tailChunks.poll(onRows), players,
        state.tailBlocks.poll().catch(function () { return { rows: [] }; }),
        state.tailFeed.poll().catch(function () { return { rows: [] }; }),
        state.tailCollection.poll().catch(function () { return {rows: []}; })]); })
      .then(function (r) {
        if (load !== loadRevision) throw HANDLED;
        state.chunkRows = r[0].rows;
        state.playerRows = r[1].rows;
        state.blockChangeRows = r[2].rows;
        state.feedEventRows = r[3].rows;
        state.collectionRows = r[4].rows;
        state.loadedFrom = "server (" + base + ")";
        state.auxiliaryFiles = [];
        state.partialLoad = r.some(function (v) { return !!v.partial; });
        state.lastError = "";
      }, function (e) {
        if (load !== loadRevision) return Promise.reject(HANDLED);
        state.lastError = e.message || String(e);
        setStatus("err", "load failed");
        $("dropErr").textContent = "Could not read the CSVs from " + base + ": " + state.lastError +
          ". If you opened this page directly from disk, use the file pickers instead.";
        showDrop();
        /* Drop the tailers. They were constructed before the first poll, so
           leaving them in place made state.tailChunks read as "this source can go
           live" for a source that never loaded -- Live would latch on and poll a
           dead URL forever. */
        state.tailChunks = state.tailPlayers = null;
        return Promise.reject(HANDLED);
      })
      .then(function () {
        return rebuild(false).then(function (ok) {
          if (!ok || load !== loadRevision) return false;
          hideDrop(); updateSourceNote();
          state.loading = false;
          if (state.wantLive) { state.wantLive = false; startLive(); }
          $("historyBtn").hidden = !state.partialLoad;
          if (compute) beginFullHistory(load,base);
          // Optional services must not gate readiness or Live. Start each one
          // independently; a hung image index cannot delay map configuration.
          [function () { return probeHistorical(base); }, loadMarkers, loadMapConfig,
            loadPoliticalDates, loadNelt].forEach(function (fn) {
              Promise.resolve().then(fn).catch(function (e) { console.warn("viewer overlay unavailable", e); });
            });
          return true;
        });
      })
      .catch(function (e) {
        if (load !== loadRevision) return false;
        state.loading = false;
        if (e === HANDLED) return false;
        console.error("viewer render failed", e);
        state.lastError = e && e.message ? e.message : String(e);
        setStatus("err", "render error");
        $("dropErr").textContent = "The CSVs loaded but the viewer failed to draw them: " +
          state.lastError + " (details in the browser console).";
        showDrop();
        return false;
      });
  }

  function beginFullHistory(load, base) {
    state.historyLoading = true; updateStatus(); updateSourceNote();
    var url = new URL(base,location.href), api = url.pathname.replace(/\/$/, "") === "/data" ? url.origin + "/api/logs/" : null;
    compute.run("historyLoad",{base:url.href.replace(/\/$/, ""),api:api},function () {
      if (load === loadRevision) updateStatus();
    }).then(function () {
      if (load !== loadRevision) return;
      // The worker's tailers start at each exact full snapshot byte offset.
      // Discard outstanding UI-tail replies instead of ingesting history twice.
      liveGeneration++; if (state.liveTimer) clearTimeout(state.liveTimer);
      state.historyReady = state.historyComplete = true;
      $("historyBtn").hidden = true;
      return rebuild(true).then(function () { if (state.live && load === loadRevision) tickLive(); });
    }).catch(function (e) {
      if (load !== loadRevision) return;
      state.historyLoading = false; state.lastError = "full history: " + (e.message || e);
      updateStatus(); updateSourceNote();
    });
  }

  function ensureHistoryRange() {
    if (!state.historyReady || !state.model || !state.model.historyRange || historyViewTimer) return;
    var w = transport.window(), r = state.model.historyRange;
    var m = state.model, s = m.heatSummary, c = transport.cursor, corr = m.correlationRange;
    var summaryOK = !s || s.from === w.t0 && (s.to === Infinity || s.to === w.t1) && Math.floor(s.until/1000) === Math.floor(Math.min(c,w.t1)/1000) &&
      s.metric === map.get("heatMetric") && s.halfLifeMs === map.get("halfLifeMs") && s.kinds === map.get("tileKinds");
    var correlationOK = corr && c-state.corrWindowMs >= corr.from && c <= corr.to;
    if (w.t0 >= r.from && w.t1 <= r.to && summaryOK && correlationOK) return;
    state.historyRangeLoading = true;
    historyViewTimer = setTimeout(function () { historyViewTimer = 0; rebuild(true); },120);
  }

  /* Historical tile images are only usable if we can find out which ones exist:
     a plain static server gives no directory listing, so we look for an index
     (serve.py provides one) and otherwise fall back to live tiles. */
  function probeHistorical(base) {
    var tries = ["/api/images", "/chunks/index.json"];
    var i = 0;
    function next() {
      if (i >= tries.length) { state.historical = null; map.setHistorical(null); updateSourceNote(); return; }
      var url = (tries[i].charAt(0) === "/" && tries[i].indexOf("/api") === 0) ? tries[i] : base + tries[i];
      i++;
      return fetch(url, { cache: "no-store" }).then(function (res) {
        if (!res.ok) throw new Error("no");
        return res.json();
      }).then(function (list) {
        var names = Array.isArray(list) ? list : (list.images || list.files || []);
        state.historical = new Set(names);
        map.setHistorical(state.historical);
        updateSourceNote();
      }).catch(next);
    }
    return next();
  }

  /* Dynmap's marker layer carries the world border (and spawn), in raw world
     coordinates. It has to come through serve.py: the marker JSON is served
     without CORS headers, so a direct cross-origin fetch from the page is
     blocked -- unlike the tile images, which are <img> loads and need none. */
  function loadMarkers() {
    var m = state.model;
    if (!m || !m.tiles.length) return Promise.resolve();
    var world = m.tiles[0].world;
    if (!world) return Promise.resolve();
    return fetch("/api/markers?world=" + encodeURIComponent(world), { cache: "no-store" })
      .then(function (res) { return res.json().then(function (j) { return { ok: res.ok, body: j }; }); })
      .then(function (r) {
        if (!r.ok) throw new Error(r.body && r.body.error ? r.body.error : "unavailable");
        map.setMarkers(r.body);
        state.markerError = "";
      })
      .catch(function (e) {
        // Not fatal: the map simply has no border overlay.
        map.setMarkers(null);
        state.markerError = e.message || String(e);
      })
      .then(updateSourceNote);
  }

  /* Each map type's worldtomap matrix, which is what lets a flat tile and an
     isometric tile together pin down height. Same CORS hop as the markers. */
  function loadMapConfig() {
    var m = state.model;
    if (!m || !m.tiles.length) return Promise.resolve();
    return fetch("/api/config", { cache: "no-store" })
      .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error("unavailable")); })
      .then(function (cfg) {
        var world = (cfg.worlds || []).filter(function (w) { return w.name === m.tiles[0].world; })[0];
        if (!world) throw new Error("world not in configuration");
        var byPrefix = {};
        (world.maps || []).forEach(function (mp) { byPrefix[mp.prefix] = mp; });
        var firstConfigs = !state.mapConfigs;
        state.mapConfigs = byPrefix;
        state.worldCenter = world.center;
        applyMapProjection();
        /* Rebuild, because the model has already been built WITHOUT these and
           it needs them to choose its frame. The load order is rebuild() first,
           then this fetch, so on the first pass mapConfigs was null exactly when
           the model was deciding which projection to work in -- it cannot tell
           an overhead map from an isometric one without the matrices, so it fell
           back to whichever map merely logged the most tiles. On this server
           that is the isometric "t" (47638 tiles against flat2's 27348), so
           every position was being computed in a skewed frame: the calibration
           panel put a player 4740 blocks from where they stood, at (5021,-1052)
           instead of (2174,-4837). */
        if (firstConfigs) rebuild(true);
      })
      .catch(function () { state.mapConfigs = null; })
      .then(function () { renderSlow(); });
  }

  /* The Nelt: public nether portals and the highway, proxied because the source
     sends no CORS headers. Coordinates there are NETHER, so x8 for overworld. */
  function loadNelt() {
    return Promise.all([
      fetch("/api/nelt/map", { cache: "no-store" }).then(function (r) { return r.text(); }),
      fetch("/api/nelt/lines", { cache: "no-store" }).then(function (r) { return r.text(); })
    ]).then(function (r) {
      state.portals = DV.infer.parsePortals(r[0]);
      state.highways = DV.infer.parseHighways(r[1]);
      map.setNelt(state.portals, state.highways);
      renderSlow();
    }).catch(function () { state.portals = null; state.highways = null; });
  }

  /* Historical political maps. One pixel per block and world-aligned, so they sit
     under the tile grid with no projection -- see drawPolitical in tiles.js. */
  function loadPoliticalDates() {
    return fetch("/api/political/dates", { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (dates) {
        state.politicalDates = dates;
        syncPolitical(true);
      })
      .catch(function () { state.politicalDates = null; });
  }

  /* The political map that was current AT THE CURSOR -- the last snapshot taken
     on or before it. Scrubbing the timeline therefore also moves the borders,
     which is the whole point of having 339 of them: activity from 2019 should
     not be drawn over 2026's map. */
  function politicalDateFor(ms) {
    var dates = state.politicalDates;
    if (!dates || !dates.length || !isFinite(ms)) return null;
    var d = new Date(ms);
    var key = d.getUTCFullYear() + "-" +
              String(d.getUTCMonth() + 1).padStart(2, "0") + "-" +
              String(d.getUTCDate()).padStart(2, "0");
    var lo = 0, hi = dates.length;
    while (lo < hi) { var mid = (lo + hi) >> 1; if (dates[mid] <= key) lo = mid + 1; else hi = mid; }
    // Before the first snapshot there is nothing to show; use the earliest.
    return lo > 0 ? dates[lo - 1] : dates[0];
  }

  function syncPolitical(force) {
    var label = $("politicalWhen");
    if (!state.politicalOn) {
      map.setPolitical(null);
      if (label) label.textContent = "";
      state.politicalDate = "";
      return;
    }
    var want = politicalDateFor(transport.cursor);
    if (!want) { if (label) label.textContent = " (loading…)"; return; }
    if (label) label.textContent = " — " + want;
    if (!force && want === state.politicalDate) return;
    setPolitical(want);
  }

  function applyPolitical(date, names) {
    map.setPolitical({
      date: date, tiles: names, opacity: 0.55, maxLod: state.politicalMaxLod || 4,
      // Tiles load straight from the source: an <img> needs no CORS.
      base: "https://craftix.cx/mccivmap/elgeis/political/" + date
    });
  }

  function setPolitical(date) {
    state.politicalDate = date || "";
    if (!date) { map.setPolitical(null); return; }
    // maxLod comes from the snapshot's own metadata rather than being assumed;
    // it is what decides how far the map can zoom out and still draw.
    fetch("/api/political/" + date + "/metadata.json", { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (md) { state.politicalMaxLod = md.maxLod; })
      .catch(function () { state.politicalMaxLod = 4; });
    fetch("/api/political/" + date + "/tile_list.txt", { cache: "no-store" })
      .then(function (r) { return r.text(); })
      .then(function (txt) {
        var names = new Set(txt.split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean));
        applyPolitical(date, names);
      })
      .catch(function () { map.setPolitical(null); });
  }

  function readFile(file) {
    return new Promise(function (res, rej) {
      var fr = new FileReader();
      fr.onload = function () { res(String(fr.result)); };
      fr.onerror = function () { rej(fr.error || new Error("read failed")); };
      fr.readAsText(file);
    });
  }

  /* Files are identified by their header, not their filename, so a renamed or
     drag-dropped export still lands in the right slot. */
  function ingestText(text, hintName) {
    var parsed = DV.csv.parse(text);
    var f = parsed.fields.join(",");
    var kind = DV.csv.kind(parsed.fields);
    if (kind === "truth") throw new Error("QA truth logs are for scoring, not tracking evidence.");
    if (kind === "auxiliary") return kind;
    if (kind === "collection") { state.collectionRows = parsed.rows; return kind; }
    if (kind === "feed") { state.feedEventRows = parsed.rows; return kind; }
    if (kind === "blocks") { state.blockChangeRows = parsed.rows; return kind; }
    if (kind === "chunks") { state.chunkRows = parsed.rows; return kind; }
    if (kind === "players") { state.playerRows = parsed.rows; return kind; }
    throw new Error("Unrecognised CSV header in " + (hintName || "file") + ": " + f);
  }

  function markDropFile(kind, name) {
    if (kind === "blocks" || kind === "feed" || kind === "collection" || kind === "auxiliary") return;
    var box = kind === "chunks" ? $("dropChunks") : $("dropPlayers");
    box.classList.add("is-loaded");
    box.querySelector(".name").textContent = name;
  }

  function handleFiles(files) {
    var jobs = [], auxiliary = [];
    for (var i = 0; i < files.length; i++) {
      (function (file) {
        jobs.push(readFile(file).then(function (text) {
          var kind = ingestText(text, file.name);
          if (kind === "auxiliary") auxiliary.push(file.name);
          markDropFile(kind, file.name);
          return kind;
        }));
      })(files[i]);
    }
    return Promise.all(jobs).then(function (kinds) {
      if (kinds.length && kinds.every(function (kind) { return kind === "auxiliary"; })) {
        $("dropErr").textContent = "These are auxiliary logs. Load chunks.csv and players.csv to view tracking.";
        return;
      }
      stopLive();
      state.loadedFrom = "local files";
      state.auxiliaryFiles = auxiliary;
      state.tailChunks = state.tailPlayers = null;
      state.historical = null;
      map.setHistorical(null);
      rebuild(false);
      if (state.chunkRows.length || state.playerRows.length) hideDrop();
      updateSourceNote();
    }).catch(function (e) {
      $("dropErr").textContent = e.message || String(e);
    });
  }

  /* ------------------------------------------------------------ live mode -- */

  /* Read one earlier batch on request, across every tailed evidence source.
     Preserve the current view and leave model construction to the worker. */
  function startBackfill() {
    if (state.backfilled || !state.tailChunks || !state.partialLoad) return Promise.resolve();
    var load = loadRevision;
    state.backfilled = true;
    $("historyBtn").disabled = true;
    setStatus("loading", "reading the earlier history…");
    var sources = [[state.tailChunks, "chunkRows"], [state.tailBlocks, "blockChangeRows"],
      [state.tailFeed, "feedEventRows"], [state.tailCollection, "collectionRows"]];
    return Promise.all(sources.map(function (pair) {
      if (!pair[0]) return;
      return pair[0].backfill(null, FIRST_READ_BYTES).then(function (out) {
        if (load === loadRevision && out.rows.length) state[pair[1]] = out.rows.concat(state[pair[1]]);
      }).catch(function (e) { if (load === loadRevision) state.lastError = "earlier history: " + (e.message || e); });
    })).then(function () {
      if (load !== loadRevision) return;
      state.historyComplete = sources.every(function (pair) { return !pair[0] || pair[0].startByte <= pair[0].headerBytes; });
      return rebuild(true);
    }).finally(function () {
      if (load !== loadRevision) return;
      state.backfilled = false; $("historyBtn").disabled = false;
      $("historyBtn").hidden = state.historyComplete; updateSourceNote();
    });
  }

  function startLive() {
    if (state.loading) { state.wantLive = true; return true; }
    if (state.live) return true;
    if (!state.tailChunks) {
      // Live follow needs an HTTP source; local file handles are a snapshot.
      $("dropErr").textContent = "Live mode needs the CSVs served over HTTP. Use “Load from server”.";
      showDrop();
      return false;
    }
    state.live = true;
    $("liveBtn").setAttribute("aria-pressed", "true");
    /* Extend BEFORE pinning: setFollow puts the cursor on bounds.maxMs, and the
       whole point of pressing Live is to be taken to now rather than to the last
       row -- which during a quiet stretch can be an hour behind it. */
    if (state.model) state.model.extendLive(Date.now());
    transport.setFollow(true);
    tickLive();
    return true;
  }

  function stopLive() {
    state.live = false;
    $("liveBtn").setAttribute("aria-pressed", "false");
    if (state.liveTimer) clearTimeout(state.liveTimer);
    state.liveTimer = 0;
    updateStatus();
  }

  function tickLive() {
    if (!state.live) return;
    var load = loadRevision, generation = liveGeneration;
    if (state.historyReady) {
      compute.run("historyPoll",{}).then(function (r) {
        if (load !== loadRevision || generation !== liveGeneration) return;
        state.lastError = (r.errors || []).join("; ");
        if (r.added) return rebuild(true);
        advanceLive();
      }).catch(function (e) { state.lastError = e.message || String(e); updateStatus(); })
        .finally(function () { if (state.live && load === loadRevision && generation === liveGeneration) state.liveTimer = setTimeout(tickLive,state.livePollMs); });
      return;
    }
    /* allSettled, NOT all: a Tailer that resolved has ALREADY advanced its byte
       cursor past the rows it handed back, so those rows exist nowhere else. With
       Promise.all, one file's rejection skipped the success handler and dropped
       the other file's rows permanently -- the next poll asks from the advanced
       offset and never sees them again. Each source is applied on its own. */
    Promise.allSettled([state.tailChunks.poll(), state.tailPlayers.poll(),
      state.tailBlocks ? state.tailBlocks.poll() : Promise.resolve({rows: []}),
      state.tailFeed ? state.tailFeed.poll() : Promise.resolve({rows: []}),
      state.tailCollection ? state.tailCollection.poll() : Promise.resolve({rows: []})])
      .then(function (res) {
        if (load !== loadRevision || generation !== liveGeneration) return;
        var added = 0, reset = false, errs = [];

        if (res[0].status === "fulfilled") {
          var c = res[0].value;
          if (c.reset) { state.chunkRows = c.rows; reset = true; }
          else if (c.rows.length) push(state.chunkRows, c.rows);
          added += c.rows.length;
        } else errs.push("chunks: " + reason(res[0]));

        if (res[1].status === "fulfilled") {
          var p = res[1].value;
          if (p.reset) { state.playerRows = p.rows; reset = true; }
          else if (p.rows.length) push(state.playerRows, p.rows);
          added += p.rows.length;
        } else errs.push("players: " + reason(res[1]));
        if (res[2].status === "fulfilled") {
          var b = res[2].value;
          if (b.reset) { state.blockChangeRows = b.rows; reset = true; }
          else if (b.rows.length) push(state.blockChangeRows, b.rows);
          added += b.rows.length;
        }
        if (res[3].status === "fulfilled") {
          var f = res[3].value;
          if (f.reset) { state.feedEventRows = f.rows; reset = true; }
          else if (f.rows.length) push(state.feedEventRows, f.rows);
          added += f.rows.length;
        }
        if (res[4].status === "fulfilled") {
          var q = res[4].value;
          if (q.reset) { state.collectionRows = q.rows; reset = true; }
          else if (q.rows.length) push(state.collectionRows, q.rows);
          added += q.rows.length;
        }

        // A poll failure is not fatal: the tracker may be mid-write or briefly
        // unreachable. Surface it and keep polling -- but still absorb whatever
        // the other source did return.
        state.lastError = errs.join("; ");
        if (added || reset) return rebuild(true);
        else advanceLive();
      })
      .then(function () {
        if (state.live && load === loadRevision && generation === liveGeneration) state.liveTimer = setTimeout(tickLive, state.livePollMs);
      });
  }

  /* A poll that brought nothing back still moved the clock. The tracker writes no
     row when a poll finds nothing changed, so during a quiet stretch -- an hour of
     it, on this server, with a player online the whole time -- the file does not
     grow and there was previously nothing to advance the cursor: live mode froze
     on the last row and read it out as if it were the present. Moving the leading
     edge is cheap and does not touch the model's contents; a full rebuild here
     would cost ~380 ms every poll to change one number. */
  function advanceLive() {
    var m = state.model;
    if (!m) { updateStatus(); return; }
    // Snapshotted first: extendLive moves bounds in place, and slideView decides
    // what to do by comparing the old edge with the new one.
    var prevBounds = { minMs: m.bounds.minMs, maxMs: m.bounds.maxMs };
    var prevView = timeline.view();
    var w = transport.window();
    if (!m.extendLive(Date.now())) { updateStatus(); return; }
    transport.setModel(m);                       // re-pins t1 and the cursor if following
    if (transport.follow && transport.windowFollow) {
      transport.setWindow(w.t0, m.bounds.maxMs, true,true);
      slideView(prevBounds, prevView);
    }
    renderFast();
    updateStatus();
  }

  function reason(r) { return r.reason && r.reason.message ? r.reason.message : String(r.reason); }

  /* In-place append. concat() would allocate a fresh copy of the whole row array
     on every poll, which grows without bound as the tracker runs. */
  function push(target, rows) {
    for (var i = 0; i < rows.length; i += 4096) {
      target.push.apply(target, rows.slice(i, i + 4096));  // chunked: avoids arg-count limits
    }
  }

  /* ------------------------------------------------------------- rendering - */

  var slowTimer = 0;
  function scheduleSlow() {
    if (slowTimer) return;
    slowTimer = setTimeout(function () { slowTimer = 0; renderSlow(); }, 140);
  }

  /* Canvas + a couple of labels: cheap enough to run every frame. */
  function renderFast() {
    if (applyingModel) return;
    ensureHistoryRange();
    var w = transport.window();
    var c = transport.cursor;
    map.setWindow(w.t0, w.t1, c);
    timeline.setWindow(w.t0, w.t1);
    timeline.setCursor(c);

    $("cursorLabel").textContent = M.fmtStamp(c);
    var sp = transport.speed;
    $("speedLabel").textContent = (sp < 0 ? "◀ " : "") + Math.abs(sp) + "×";
    $("playBtn").innerHTML = transport.playing ? "&#9208;" : "&#9205;";
    $("playBtn").classList.toggle("is-on", transport.playing);

    var v = timeline.view();
    $("axisA").textContent = M.fmtStamp(v.a);
    $("axisB").textContent = M.fmtStamp(v.b);
    $("axisMid").textContent = "span " + M.fmtDur(v.b - v.a);

    updateBadge();
    scheduleSlow();
  }

  /* DOM panels: throttled.
     Split by what each panel actually depends on. Rebuilding all eight several
     times a second during playback meant creating and discarding ~4,000 elements
     and the same number of click closures per second -- and three of them cannot
     change unless the model does. */
  var lastModelRendered = null, lastWindowRendered = "";
  var lastTracksBuilt = null;   // data+toggle key the tracks were BUILT for
  var lastTrackWindow = null;   // window key the built tracks were SLICED for

  function renderSlow() {
    if (applyingModel) return;
    ensureHistoryRange();
    var m = state.model;
    if (!m) return;
    var w = transport.window(), c = transport.cursor;

    // --- model-only: lifecycle events and the quality report
    if (m !== lastModelRendered) {
      lastModelRendered = m;
      P.renderQuality($("qualityPanel"), m);
      $("qualityCount").textContent = m.quality.length ? m.quality.length + " notes" : "";
      P.renderEvents($("eventFeed"), m, seek);
    }

    /* THE WINDOW DOES NOT BUILD ANYTHING. Tracks are inferred from the whole
       log every time (infer.js says why: attribution and the linking are both
       whole-log arguments), so the build is keyed on the DATA
       and the toggle, and the window only takes a slice of the result.

       Keyed on the data rather than on m.stamp: the stamp is a fresh Date.now()
       on every model rebuild, so a live poll that added nothing still relinked
       the entire log. The last minute of data plus the model's own settings is
       what the tracks actually depend on. A minute of granularity keeps the
       layer current without rebuilding for a second of new data -- the same
       reasoning the old window key used, applied to the thing that changed.

       Still only built when the layer is on: linking is O(tiles). */
    var wantTracks = map.get("showTracks");
    /* overrideStamp is in the key because an override changes the ANSWER, not
       the view of it: a pin propagates by elimination through every track it
       overlaps, so writing one has to relink the log the same way new data
       does. */
    var trackKey = wantTracks
      ? [m.blocksPerTile, m.mapType, m.renderDelayMs, m.bounds.minMs,
         Math.floor(m.bounds.maxMs / 60000), m.tiles.length, state.blockChangeRows.length, state.feedEventRows.length, state.overrideStamp, m.stamp,
         state.historyReady ? w.t0 : "",state.historyReady ? w.t1 : ""].join("|")
      : "";
    if (trackKey !== lastTracksBuilt) {
      lastTracksBuilt = trackKey;
      lastTrackWindow = null;                 // the slice has to be re-cut
      if (wantTracks) {
        state.fullTrackScore = null;
        var trackOptions = {
          portals: state.portals,
          // Every map type contributes: the isometric maps fire far more often
          // than the flat one and cover moments it misses entirely.
          mapConfigs: state.mapConfigs,
          overrides: state.overrides.filter(function(o){return o.kind !== "region";})
        };
        var work = state.historyReady ? compute.run("historyTracks",{modelOptions:modelOptions(),options:trackOptions,from:w.t0,to:w.t1})
          : compute ? compute.run("tracks", {model: DV.compute.modelData(m), options: trackOptions})
          : Promise.resolve().then(function () {
            var t = DV.infer.buildTracks(m, trackOptions);
            return {tracks: t, events: DV.infer.linkEvents(t, m, {portals: state.portals, overrides: t.overrides || []})};
          });
        work.then(function (result) {
          if (state.model !== m || lastTracksBuilt !== trackKey || !map.get("showTracks")) return;
          state.tracks = result.tracks; state.trackEvents = result.events;
          state.fullTrackScore = result.score || null; state.fullTrackCount = result.totalTracks;
          lastTrackWindow = null; map.setTracks(state.tracks, state.trackEvents); renderSlow();
        }).catch(function (e) { state.lastError = "track build: " + (e.message || e); updateStatus(); });
        state.tracks = null; state.trackEvents = null; map.setTracks(null, null);
        /* The bound overrides, not the raw records: linkEvents needs the ones
           already matched to THIS build's tracks, which is what buildTracks
           hangs on the list it returns. */
      } else {
        state.tracks = null; state.trackEvents = null; map.setTracks(null, null);
      }
    }

    /* The slice: cheap, so it follows the window at the window's own pace.
       state.tracks is everything the log knows; state.trackView is what this
       range of time shows of it, and that is what the panels list. */
    var winKey = wantTracks
      ? (trackKey + "|" + Math.floor(w.t0 / 60000) + "|" + Math.floor(Math.min(c,w.t1) / 1000)) : "";
    if (winKey !== lastTrackWindow) {
      lastTrackWindow = winKey;
      state.trackView = state.tracks ? DV.infer.tracksInWindow(state.tracks, w.t0, Math.min(c,w.t1)) : null;
      // Scored against the whole set: a track that began before the window is
      // still somebody standing there during it, and the roster counts them.
      state.trackScore = state.tracks
        ? state.fullTrackScore || DV.infer.scoreTracks(m, state.tracks, { from: w.t0, to: w.t1 }) : null;
      P.renderTracks($("tracksPanel"), state.trackView, state.trackScore, m, function (tr) {
        // centerWorld, not centerOn: a track point is in world BLOCKS and
        // centerOn takes tile coordinates, so this used to jump to eight times
        // the intended distance from spawn and land nowhere near the track.
        map.centerWorld(tr.points[0].tx, tr.points[0].tz, Math.max(map.view().scale, 4));
        seek(tr.startMs);
      }, (state.tracks && state.tracks.overrides) || []);
      $("trackCount").textContent = state.trackView
        ? state.trackView.length + " here / " + (state.fullTrackCount || state.tracks.length) + " total" : "";
    }

    renderOccupancy(m, w, c);

    /* --- cursor-dependent.
       Both feeds run up to the cursor rather than to the end of the window, so
       they have to re-render as it moves; gating them on the window alone left
       them frozen while scrubbing. Coarsened to the nearest second so playback
       does not rebuild them dozens of times inside one second of data. */
    var ckey = m.stamp + "|" + w.t0 + "|" + Math.floor(c / 1000);
    if (ckey !== lastWindowRendered) {
      lastWindowRendered = ckey;
      P.renderSnapshotTable($("snapTable"), m, w.t0, w.t1, c, seek);
      var n = P.renderTransitions($("transFeed"), m, w.t0, w.t1, c, seek);
      $("transCount").textContent = n ? n + " so far" : "";
    }

    P.renderNow($("nowPanel"), m, c);
    P.renderCorrelation($("corrPanel"), m, c, state.corrWindowMs);
    P.renderTopTiles($("topTiles"), map.topCells(14), m, function (r) {
      map.centerOn(r.tx, r.tz, Math.max(map.view().scale, 14));
      selectTile(map.describe(r.tx, r.tz));
    });
    if (selected) {
      var info = map.describe(selected.tx, selected.tz);
      attachHeight(info, m);
      P.renderTileDetail($("tilePanel"), info, m, c, seek);
    }

    if (map.get("showTracks")) {
      $("trackFilterRow").hidden = false;
      var names = {};
      // Names offered for filtering are the ones in view: a datalist of every
      // player in four days of log is not a filter, it is a phone book.
      (state.trackView || []).forEach(function (t) { if (t.player) names[t.player] = 1; });
      var dl = $("trackPlayers"), want = Object.keys(names).sort().join("|");
      if (dl.dataset.names !== want) {
        dl.dataset.names = want;
        dl.innerHTML = "";
        Object.keys(names).sort().forEach(function (n) {
          var o = document.createElement("option"); o.value = n; dl.appendChild(o);
        });
      }
      // Resolved against the whole set, not the slice: scrubbing the window past
      // a selected track should not make the thing you are reading vanish.
      var sel = (state.tracks || []).filter(function (t) { return t.id === state.selectedTrackId; })[0];
      showTrackDetail(sel);
      /* The open crossing is re-found the same way, by its two instants: a live
         poll relinks the log and every event object is new, so holding the old
         one would leave the panel describing a build that no longer exists. */
      if (state.selectedEvent) {
        var want = state.selectedEvent;
        var again = (state.trackEvents || []).filter(function (e) {
          return e.ms === want.ms && e.endMs === want.endMs;
        })[0];
        if (again !== want) showEventDetail(again || null);
      }
    } else {
      $("trackFilterRow").hidden = true;
      $("trackPanel").innerHTML = '<div class="empty">Turn on &ldquo;Player tracks &amp; events&rdquo; to inspect tracks.</div>';
    }

    /* Outside the track branch on purpose: recording where you were is useful
       whether or not the track layer happens to be switched on, and hiding the
       cursor stamp behind that toggle left the panel reading "--". */
    renderCalibration();

    renderHeatLegend();
    syncPolitical(false);
    syncRangeInputs();
  }

  /* ------------------------------------------------- who is where ------ */

  /* Occupancy (occupancy.js) answers "who was likely where" as probabilities.
     It is built from the data, for the stretches of log the window touches,
     and cached; the window's trail is fetched when the window changes and the
     cursor's beliefs (and the picked area's ranking) when the cursor moves.
     In history mode the worker holds the model and does the work. */
  var LIVE_OCC_MS = 30000;
  var occ = { key: "", windowKey: "", inflight: false, again: false, history: null, view: null, cache: null, cacheModel: null, built: null, builtKey: "", builtOpt: "", builtAt: 0, timer: null };
  function renderOccupancy(m, w, c) {
    if (!map.get("showOccupancy")) {
      if (occ.view || occ.key) { occ.key = ""; occ.windowKey = ""; occ.view = null; map.setOccupancy(null); }
      P.renderOccupancy($("occPanel"), null, occUi());
      $("occCount").textContent = "";
      return;
    }
    /* The render delay is estimated by the model per two minutes of render
       time; the reviewer can pin it instead (state.occDelay, seconds). */
    var occOptions = state.occDelay ? { delayEM: false, delayMedianMs: state.occDelay * 1000, delaySigma: 0.35 } : {};
    // The public portals (Nelt, nether coordinates): the only places "elsewhere" is entered and left.
    if (state.portals && state.portals.length) occOptions.portals = state.portals.map(function (p) { return [p.x * 8, p.z * 8]; });
    var dataKey = [m.tiles.length, m.snapshots.length, Math.floor(m.bounds.maxMs / 60000), state.historyReady ? "h" : "m", state.occDelay || "auto"].join("|");
    var windowKey = dataKey + "|" + w.t0 + "|" + w.t1;
    /* Live mode builds on the main thread and every poll brings new data, so
       a build there (about a second on a fresh tail, growing through a
       session) is redone at most once per LIVE_OCC_MS; in between the last
       build answers the cursor and the picked area. A different render-delay
       choice still rebuilds at once. */
    var mainThread = !(state.historyReady && compute), optKey = JSON.stringify(occOptions);
    if (mainThread && occ.built && occ.builtKey !== windowKey && occ.builtOpt === optKey && Date.now() - occ.builtAt < LIVE_OCC_MS) {
      if (!occ.timer) occ.timer = setTimeout(function () { occ.timer = null; occ.key = ""; renderSlow(); }, LIVE_OCC_MS - (Date.now() - occ.builtAt));
      windowKey = occ.builtKey;
    }
    var key = windowKey + "|" + Math.floor(c / 10000) + "|" + JSON.stringify(state.occArea || null);
    if (key === occ.key) return;
    occ.key = key;
    if (occ.inflight) { occ.again = true; return; }
    var wantHistory = windowKey !== occ.windowKey, q = { from: w.t0, to: w.t1, cursor: c, area: state.occArea || null, history: wantHistory, maxSteps: 240, occOptions: occOptions };
    occ.inflight = true;
    $("occCount").textContent = "computing…";
    var work = state.historyReady && compute
      ? compute.run("historyOccupancy", Object.assign({ modelOptions: modelOptions() }, q))
      : new Promise(function (resolve) {
          // Main thread (no worker, or not in history mode): yield a frame first.
          setTimeout(function () {
            if (occ.builtKey !== windowKey) {
              if (occ.cacheModel !== m) { occ.cacheModel = m; occ.cache = {}; }
              occ.built = DV.occupancy.build(m, Object.assign({ from: w.t0, to: w.t1, cache: occ.cache }, occOptions));
              occ.builtKey = windowKey; occ.builtOpt = optKey; occ.builtAt = Date.now();
            }
            var v = DV.occupancy.view(occ.built, { cursor: c, area: q.area, from: w.t0, to: w.t1 });
            v.history = wantHistory ? occ.built.history(w.t0, w.t1, 240) : null;
            resolve(v);
          }, 0);
        });
    work.then(function (v) {
      if (wantHistory) { occ.history = v.history; occ.windowKey = windowKey; }
      v.history = occ.history;
      occ.view = v;
      map.setOccupancy(v);
      P.renderOccupancy($("occPanel"), v, occUi());
      $("occCount").textContent = v.now.length ? v.now.length + " online" : "";
    }).catch(function (e) {
      state.lastError = "occupancy: " + (e.message || e); updateStatus();
      $("occCount").textContent = "";
    }).then(function () {
      occ.inflight = false;
      if (occ.again) { occ.again = false; occ.key = ""; renderSlow(); }
    });
  }
  function occUi() {
    return {
      colour: function (name) { return map.playerColour(name); },
      onRadius: function (r) {
        state.occRadius = r;
        if (state.occArea) state.occArea = { x: state.occArea.x, z: state.occArea.z, r: r };
        renderSlow();
      },
      onFocus: function (x, z) { map.centerWorld(x, z, Math.max(map.view().scale, 4)); },
      delaySec: state.occDelay || 0,
      onDelay: function (sec) { state.occDelay = sec || 0; renderSlow(); }
    };
  }

  /* Force the panels that are otherwise change-gated to redraw (theme switch,
     tab switch, anything that replaces their DOM out from under us). */
  /* A read-only window into what the page actually built, so a disagreement
     between the viewer and tools/calibrate.js can be settled by comparing the
     two directly instead of inferring it from rendered text. */
  DV.debugState = function () {
    var m = state.model, w = transport.window();
    return {
      tiles: m ? m.tiles.length : 0,
      allTiles: m && m.allTiles ? m.allTiles.length : 0,
      mapType: m ? m.mapType : null,
      mapTypes: m ? m.mapTypes : null,
      renderDelayMs: m ? m.renderDelayMs : null,
      blocksPerTile: m ? m.blocksPerTile : null,
      firstTileMs: m && m.tiles.length ? m.tiles[0].tileMs : null,
      lastTileMs: m && m.tiles.length ? m.tiles[m.tiles.length - 1].tileMs : null,
      windowT0: w.t0, windowT1: w.t1,
      mapConfigKeys: state.mapConfigs ? Object.keys(state.mapConfigs) : null,
      tracks: state.tracks ? state.tracks.length : 0,
      tracksInWindow: state.trackView ? state.trackView.length : 0
    };
  };

  function invalidatePanels() {
    lastModelRendered = null; lastWindowRendered = ""; lastTracksBuilt = null; lastTrackWindow = null;
  }

  function renderHeatLegend() {
    var lg = map.heatLegend();
    var root = $("heatLegend");
    root.innerHTML = "";
    if (!lg.max) {
      /* Two very different reasons the ramp has no range, and saying "no changes"
         for the second one is a lie: with a short half-life and the cursor well
         after the last change, every cell has simply decayed to zero. */
      if (lg.cells && lg.metric === "recency") {
        root.innerHTML = '<span style="color:var(--text-3)">All decayed to zero.</span>';
        $("heatLegendNote").textContent =
          lg.cells.toLocaleString() + " tiles changed in this window, but the newest is far enough " +
          "before the cursor that a " + M.fmtDur(map.get("halfLifeMs")) +
          " half-life leaves nothing to show. Raise the half-life, or move the cursor to where the activity is.";
      } else {
        root.innerHTML = '<span style="color:var(--text-3)">No tile changes in this window.</span>';
        $("heatLegendNote").textContent = "";
      }
      return;
    }
    var ramp = document.createElement("div");
    ramp.className = "legend__ramp";
    lg.bins.forEach(function (b) {
      var i2 = document.createElement("i");
      i2.style.background = "var(--" + (lg.metric === "recency" ? "decay" : "heat") + "-" + b.bin + ")";
      i2.title = fmtBin(b, lg.metric);
      ramp.appendChild(i2);
    });
    root.appendChild(ramp);
    var lo = document.createElement("span");
    lo.textContent = "low";
    var hi = document.createElement("span");
    hi.textContent = lg.metric === "count" ? Math.round(lg.max) + " changes" : "hottest";
    root.insertBefore(lo, ramp);
    root.appendChild(hi);

    $("heatLegendNote").textContent =
      lg.cells.toLocaleString() + " tiles changed in this window" +
      (lg.metric === "count" ? "; darkest step is " + Math.round(lg.max) + " change(s) on one tile."
       : "; each change fades with a " + M.fmtDur(map.get("halfLifeMs")) + " half-life from the cursor; repeated changes add up.");
  }

  function fmtBin(b, metric) {
    if (metric === "count") return Math.ceil(b.lo) + "–" + Math.round(b.hi) + " changes";
    return b.lo.toFixed(2) + "–" + b.hi.toFixed(2);
  }

  function updateBadge() {
    var m = state.model;
    if (!m) { $("mapBadge").textContent = "no data"; return; }
    if (state.historyLoading || state.historyRangeLoading) {
      $("mapBadge").textContent = state.historyRangeLoading ? "Loading selected historical changes…" : "Recent data ready · loading full history…";
      return;
    }
    var s = map.status();
    var w = transport.window();
    /* Off-time is quoted for the WINDOW, because the lit count next to it is a
       window figure. Flagging the cursor instant instead put "tracker off"
       beside a map full of tiles from the rest of the window. */
    var offWin = m.uncoveredMs(w.t0, w.t1);
    $("mapBadge").innerHTML =
      "<b>" + s.cells.toLocaleString() + "</b> tiles lit &middot; window <b>" + M.fmtDur(w.t1 - w.t0) + "</b>" +
      (s.loading ? " &middot; loading " + s.loading + " image(s)" : "") +
      (offWin > 1000 ? ' &middot; <span style="color:var(--status-serious)">tracker off ' + M.fmtDur(offWin) + " of it</span>" : "");

    var warn = $("mapWarn");
    if (s.suppressedImages) {
      warn.hidden = false;
      warn.innerHTML = "Zoom in to load tile images &mdash; too many tiles on screen to fetch.";
    } else { warn.hidden = true; }
  }

  function updateStatus() {
    var m = state.model;
    if (!m) { setStatus("", "no data"); return; }
    var rows = m.datasetRows ? m.datasetRows.chunks + m.datasetRows.players : state.chunkRows.length + state.playerRows.length;
    if (state.lastError) { setStatus("err", "poll error: " + state.lastError); return; }
    if (state.historyLoading || state.historyRangeLoading) { setStatus("loading", "loading historical changes…"); return; }
    if (state.live) {
      /* Against the newest ROW, never the leading edge -- in live mode the edge
         is now, and "to <now>" would read as a promise that we have data up to
         it. Saying how long the file has been silent is the honest version, and
         it is the thing you want to know when the map has gone quiet. */
      var quiet = m.bounds.maxMs - m.bounds.dataMaxMs;
      setStatus("live", "live · " + m.tiles.length.toLocaleString() + " tiles · " +
        (quiet > Math.max(30000, m.pollMs * 3)
          ? "nothing new for " + M.fmtDur(quiet)
          : "to " + M.fmtTime(m.bounds.dataMaxMs)));
    } else {
      setStatus("", rows.toLocaleString() + " rows · " + (m.globalTileCount || m.tiles.length).toLocaleString() + " tiles · " +
        m.snapshots.length + " samples");
    }
  }

  function setStatus(kind, text) {
    var pill = $("statusPill");
    pill.className = "pill" + (kind === "live" ? " pill--live" : kind === "err" ? " pill--err" : "");
    $("statusText").textContent = text;
  }

  function updateSourceNote() {
    var bits = [];
    bits.push("Loaded from " + (state.loadedFrom || "nothing yet") + ".");
    if (state.auxiliaryFiles.length) bits.push("Ignored " + state.auxiliaryFiles.length + " auxiliary log file(s).");
    /* Which part of the log is in memory. A viewer showing the last few hours
       of a month-long file looks exactly like one showing the whole thing --
       same map, same panels, no gaps -- so it has to say which it is, or every
       "nothing happened here" is unfalsifiable. */
    if (state.partialLoad && !state.historyComplete) {
      bits.push(state.historyLoading ? "Recent data is ready; complete tile history and correlations are loading in the background." :
        "Showing the recent end of the logs. Use Load earlier to retry older history.");
    } else if (state.partialLoad && state.historyComplete) {
      bits.push("Full history is loaded for correlations. The window and cursor only filter what is displayed.");
    }
    /* Three states, because the first poll deliberately sends no Range header and
       so cannot tell us anything: null = not yet probed. */
    if (state.tailChunks) {
      if (state.tailChunks.ranged === false) {
        bits.push("This server ignores Range requests, so live mode re-reads the whole file each poll.");
      } else if (state.tailChunks.ranged === true) {
        bits.push("Live mode tails only the newly appended bytes.");
      } else {
        bits.push("Whether this server supports byte-range tailing is determined on the first live poll.");
      }
    }
    // An empty Set is truthy, so test the size: "0 saved tile images available"
    // reads as though replay were possible when it isn't.
    var mk = map.markerSummary();
    if (mk) {
      var bits2 = [];
      if (mk.border) {
        var bx = mk.border.x, bz = mk.border.z;
        bits2.push("world border " + Math.round(Math.min.apply(null, bx)) + ".." + Math.round(Math.max.apply(null, bx)) +
          " x " + Math.round(Math.min.apply(null, bz)) + ".." + Math.round(Math.max.apply(null, bz)));
      }
      if (mk.points) bits2.push(mk.points + " marker" + (mk.points > 1 ? "s" : ""));
      bits.push("Marker layer: " + (bits2.length ? bits2.join(", ") : "empty") + ".");
    } else if (state.markerError) {
      bits.push("Marker layer unavailable (" + state.markerError + "), so no world border is drawn.");
    }

    if (state.historical && state.historical.size) {
      bits.push(state.historical.size.toLocaleString() + " saved tile images available for historical replay.");
    } else {
      bits.push("No saved tile images found — tile art comes from the server's current render, which shows the world now rather than at the cursor. Run the tracker with SAVE_IMAGES=true for true historical tiles.");
    }
    $("sourceNote").textContent = bits.join(" ");
  }

  /* --------------------------------------------------------------- seeking - */

  /* ------------------------------------------------------- calibration ---- */
  /* Ground truth: "at this instant this player was exactly HERE". Everything
     else in the viewer is inferred, so this is the only input that can say
     whether the inference is any good, and the error column is the point of the
     panel -- it is the same measure tools/calibrate.js optimises against.

     The instant comes from the CURSOR, never a typed timestamp. You scrub to
     the moment you remember and type the coordinates off F3; asking for both a
     time and a position doubles the chance of recording a wrong one, and a
     calibration record that is wrong is worse than one that is missing because
     every fit downstream trusts it. */

  var calRecords = [];

  /* ---- picking X/Z off the map ----------------------------------------
     Typing coordinates off F3 is exact but needs you to have been there with
     the game open; picking off the map covers the far commoner case of
     remembering WHERE something happened while looking at it. The two are not
     equally precise and the UI must not pretend they are: a click is only as
     good as the zoom, so the blocks-per-pixel is measured at the moment of the
     click and reported, and anything coarser than a few blocks says so.

     Y is deliberately not filled in. An overhead tile is a top-down projection
     -- a change at y=8 and one at y=200 land on the same pixel -- so there is
     nothing on this map to read a height off, and quietly writing 64 would put
     a fabricated number into the one file everything downstream trusts. */

  function calArmPick() {
    var on = map.setPickMode(!map.pickMode());
    $("calPick").classList.toggle("is-armed", on);
    $("calPickHint").textContent = on ? "click the map" : "";
    $("calPickHint").className = "cal__status";
  }

  /* One armed pick, two things that can be waiting for it. A pending track move
     takes it: that mode was armed from the track panel and the calibration form
     was never involved, so filling its X/Z boxes instead would be answering a
     question nobody asked. */
  function calPicked(pt, blocksPerPixel) {
    if (state.reattachPending) { finishReattach(pt); return; }
    if (state.movePending) {
      var pend = state.movePending;
      state.movePending = null;
      var existing = movesFor(pend.track).filter(function (b) { return b.point === pend.point; })[0];
      writeOverride({
        id: existing ? existing.id : null, kind: "move", scope: "point",
        ms: pend.point.ms,
        // The anchor stays the MEASURED centroid even when re-moving an already
        // moved point -- otherwise each correction re-anchors to the last
        // correction and the record slowly walks away from the data it names.
        ax: pend.point.ex === undefined ? pend.point.tx : pend.point.ex,
        az: pend.point.ez === undefined ? pend.point.tz : pend.point.ez,
        x: Math.round(pt.x), z: Math.round(pt.z),
        skewMs: state.model ? state.model.skew.ms : 0,
        delayMs: state.model ? state.model.renderDelayMs : 0
      }, function () {});
      return;
    }
    $("calPick").classList.remove("is-armed");
    $("calX").value = String(Math.round(pt.x));
    $("calZ").value = String(Math.round(pt.z));
    var hint = $("calPickHint");
    /* A pixel is the best a click can be, and the grid underneath it is 8 blocks
       wide -- so at high zoom the honest floor is half a tile, not the pixel.
       The number shown is what the record is worth.

       The "zoom in" line is at 12 blocks and not higher because the map clamps
       at scale 0.4, which is 20 blocks per pixel: a threshold above that could
       never fire, and a warning that cannot fire is worse than none. Even the
       worst pick here is well inside the model's own ~100-block error, so this
       is advice, not a veto. */
    var bpt = state.model ? state.model.blocksPerTile : 8;
    var precision = Math.max(bpt / 2, blocksPerPixel);
    var coarse = precision > 12;
    hint.textContent = "+/- " + Math.round(precision) + " blocks" + (coarse ? " -- zoom in for a tighter one" : "");
    hint.className = "cal__status" + (coarse ? " is-bad" : "");
    if (!$("calY").value) $("calY").focus();
  }

  function calLoad() {
    return fetch("/api/calibration", { cache: "no-store" })
      .then(function (r) { return r.ok ? r.json() : { records: [] }; })
      .then(function (j) {
        calRecords = (j.records || []).map(function (r) {
          return { ms: M.parseMs(r.time), player: r.player, x: +r.x, y: +r.y, z: +r.z,
                   activity: r.activity, note: r.note };
        }).filter(function (r) { return isFinite(r.ms); })
          .sort(function (a, b) { return a.ms - b.ms; });
        renderCalibration();
      })
      .catch(function () { /* server without the endpoint: panel just stays empty */ });
  }

  /* How far the model's track for that player sits from where they actually
     were, interpolated along the track because a record almost never lands on a
     slice boundary. */
  /* Matches tools/calibrate.js exactly, so the panel and the harness cannot
     disagree about the same record. Two details carry that:

     Interpolate along the segment the record falls in -- points are 60s apart
     and a record almost never lands on a boundary, so snapping to the nearest
     node would charge the model for up to half a slice of the player's own
     movement.

     Then fall back to the nearest END of the track. A record can sit inside a
     track's span but outside its point range (the span is padded by a slice),
     and treating that as a total miss reported "no track" for a track that was
     right there. Prefer the CLOSEST track in time rather than the first one
     that happens to match the name -- the first-match version picked up an
     unrelated track and reported a 5270 block error. */
  function calModelPos(rec) {
    var tracks = state.tracks || [];
    var fallback = null, fallbackGap = Infinity, fallbackId = null;
    for (var i = 0; i < tracks.length; i++) {
      var tr = tracks[i];
      if (tr.player !== rec.player) continue;
      if (rec.ms < tr.startMs - 60000 || rec.ms > tr.lastMs + 60000) continue;
      var pts = tr.points || [];
      if (!pts.length) continue;
      for (var j = 1; j < pts.length; j++) {
        if (pts[j - 1].ms <= rec.ms && rec.ms <= pts[j].ms) {
          var a = pts[j - 1], b = pts[j];
          var t = (rec.ms - a.ms) / Math.max(1, b.ms - a.ms);
          return { x: a.tx + t * (b.tx - a.tx), z: a.tz + t * (b.tz - a.tz),
                   id: tr.id, how: "interpolated" };
        }
      }
      var end = rec.ms < pts[0].ms ? pts[0] : pts[pts.length - 1];
      var gap = Math.abs(end.ms - rec.ms);
      if (gap < fallbackGap) { fallbackGap = gap; fallback = end; fallbackId = tr.id; }
    }
    return fallback ? { x: fallback.tx, z: fallback.tz, id: fallbackId, how: "track end" } : null;
  }

  function renderCalibration() {
    var when = $("calWhen");
    if (!when) return;
    /* transport.cursor, NOT state.cursor -- the latter does not exist, and
       reading it left the stamp permanently "--" while the submit below built
       an Invalid Date and could never have recorded anything. */
    when.textContent = M.fmtStamp(transport.cursor);
    $("calCount").textContent = calRecords.length ? String(calRecords.length) : "";

    // Offer the names we have actually seen, so a typo cannot invent a player.
    var dl = $("calPlayers");
    if (dl && state.model) {
      var names = {};
      (state.model.snapshots || []).forEach(function (s) {
        (s.roster || []).forEach(function (n) { names[n] = 1; });
      });
      var want = Object.keys(names).sort().join("|");
      if (dl.dataset.names !== want) {
        dl.dataset.names = want;
        dl.innerHTML = "";
        Object.keys(names).sort().forEach(function (n) {
          var o = document.createElement("option"); o.value = n; dl.appendChild(o);
        });
      }
    }

    var list = $("calList");
    if (!list) return;
    if (!calRecords.length) {
      list.innerHTML = '<div class="empty">No ground truth yet. Scrub to a moment you ' +
        'remember, then record where you were.</div>';
      return;
    }
    var tracksReady = !!(state.tracks && state.tracks.length);
    /* EVERY record is scored, wherever the window happens to be sitting. This
       used to skip anything outside the visible range, because that was the only
       range tracks existed for; now they are built from the whole log, so a
       record from Tuesday has the Tuesday track to be compared against and
       "outside window" would be hiding an answer we have. Scrolling the timeline
       is not supposed to change the model's marks. */
    var html = "";
    for (var i = 0; i < calRecords.length; i++) {
      var r = calRecords[i];
      var mp = calModelPos(r);
      var e = mp ? Math.hypot(mp.x - r.x, mp.z - r.z) : NaN;
      /* "tracks off" and "no track" mean different things: one is a view
         setting, the other is the model failing to place a player it should
         have. Reporting both as "no track" made a switched-off layer look like
         a modelling failure. */
      var cls = !isFinite(e) ? "is-none" : (e < 32 ? "is-near" : (e < 96 ? "is-mid" : "is-far"));
      var txt = isFinite(e) ? Math.round(e) + "b off"
              : (tracksReady ? "no track" : "tracks off");
      html += '<div class="cal__rec">' +
        '<span class="t">' + P.esc(M.fmtTime(r.ms)) + "</span>" +
        '<span class="who">' + P.esc(r.player) + "</span>" +
        '<span class="act">' + P.esc(r.activity) + "</span>" +
        '<span class="err ' + cls + '" title="' + P.esc(
            mp ? "you (" + Math.round(r.x) + ", " + Math.round(r.z) + ")  model (" +
                 Math.round(mp.x) + ", " + Math.round(mp.z) + ")  track #" + mp.id + ", " + mp.how
               : "no model position for this moment") + '">' + txt + "</span>" +
        "</div>";
    }
    list.innerHTML = html;
  }

  function calSubmit() {
    var status = $("calStatus");
    // Checked BEFORE the body is built: new Date(NaN).toISOString() throws, so
    // a guard placed after it would never be reached.
    if (!isFinite(transport.cursor)) {
      status.textContent = "no cursor time yet -- load data first";
      status.className = "cal__status is-bad";
      return;
    }
    var body = {
      time: new Date(transport.cursor).toISOString().replace(/\.\d+Z$/, "Z"),
      player: ($("calPlayer").value || "").trim(),
      x: parseFloat($("calX").value),
      y: parseFloat($("calY").value),
      z: parseFloat($("calZ").value),
      activity: $("calActivity").value,
      note: ($("calNote").value || "").trim()
    };
    if (!body.player || !isFinite(body.x) || !isFinite(body.y) || !isFinite(body.z)) {
      status.textContent = "need a player and all three coordinates";
      status.className = "cal__status is-bad";
      return;
    }
    status.textContent = "saving...";
    status.className = "cal__status";
    fetch("/api/calibration", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    }).then(function (r) {
      return r.json().then(function (j) { return { ok: r.ok, j: j }; });
    }).then(function (res) {
      if (!res.ok) {
        status.textContent = res.j.error || "rejected";
        status.className = "cal__status is-bad";
        return;
      }
      status.textContent = "recorded";
      status.className = "cal__status is-good";
      $("calNote").value = "";
      // The crosshair belongs to the record being entered, not to the map.
      // Leaving it up makes the next pick ambiguous about which one it marks.
      map.clearPicked();
      $("calPickHint").textContent = "";
      return calLoad();
    }).catch(function (e) {
      status.textContent = "could not reach the server";
      status.className = "cal__status is-bad";
    });
  }

  function seek(ms) {
    var w = transport.window();
    if (ms < w.t0 || ms > w.t1) {
      // Seeking outside the window would silently clamp; widen instead so the
      // click actually takes you where you clicked.
      var pad = Math.max(30000, (w.t1 - w.t0) * 0.1);
      transport.setWindow(Math.min(w.t0, ms - pad), Math.max(w.t1, ms + pad), true);
    }
    transport.setCursor(ms);
  }

  var selected = null;

  /* Cross this tile's changes against isometric tiles logged at the same moment
     to recover a height band. Only possible when more than one map type is being
     logged; the panel says so when it is not. */
  function attachHeight(info, m) {
    if (!info || !m) return;
    info.heightUnavailable = !state.mapConfigs || m.mapTypes.length < 2;
    if (info.heightUnavailable || !info.events.length) return;
    var res = DV.infer.inferHeights(
      { allTiles: m.allTiles, tiles: info.events, mapType: m.mapType, blocksPerTile: m.blocksPerTile },
      state.mapConfigs, { tolMs: 2000 });
    var best = null;
    res.bands.forEach(function (b) {
      if (!best || b.yMax - b.yMin < best.yMax - best.yMin) best = b;
    });
    info.height = best;
  }
  function selectTile(info) {
    selected = info ? { tx: info.tx, tz: info.tz } : null;
    // With probabilities on, a click also asks "who was likely here".
    if (info && map.get("showOccupancy")) {
      state.occArea = { x: (info.world.x0 + info.world.x1) / 2, z: (info.world.z0 + info.world.z1) / 2, r: state.occRadius || 64 };
      $("occGroup").open = true;
      renderSlow();
    }
    $("tileGroup").open = true;
    attachHeight(info, state.model);
    P.renderTileDetail($("tilePanel"), info, state.model, transport.cursor, seek);
  }

  /* ------------------------------------------------------------- tooltips -- */

  function showTip(tipEl, host, html, clientX, clientY) {
    if (!html) { tipEl.hidden = true; return; }
    tipEl.innerHTML = html;
    tipEl.hidden = false;
    var hr = host.getBoundingClientRect();
    var tw = tipEl.offsetWidth, th = tipEl.offsetHeight;
    var x = clientX - hr.left + 12, y = clientY - hr.top + 12;
    if (x + tw > hr.width - 4) x = clientX - hr.left - tw - 12;
    if (y + th > hr.height - 4) y = clientY - hr.top - th - 12;
    tipEl.style.left = Math.max(4, x) + "px";
    tipEl.style.top = Math.max(4, y) + "px";
  }

  function tileTipHtml(info) {
    var m = state.model;
    var w = info.world;
    var rows = [
      ["World X", w.x0 + " … " + (w.x1 - 1)],
      ["World Z", w.z0 + " … " + (w.z1 - 1)],
      ["Chunk", info.chunk.cx + ", " + info.chunk.cz],
      ["Changes (window)", String(info.inWindow)],
      ["Changes (all)", String(info.total)]
    ];
    if (isFinite(info.lastMs)) rows.push(["Last change", M.fmtTime(info.lastMs)]);
    if (info.last) rows.push(["Observed lag", M.fmtDur(info.last.lagMs)]);
    if (info.last && info.last.online !== null) {
      rows.push(["Online then", info.last.online + (info.last.roster.length ? " (" + P.esc(info.last.roster.join(", ")) + ")" : "")]);
    }
    var html = '<div class="tip__h">tile ' + info.tx + ", " + info.tz + "</div>";
    rows.forEach(function (r) {
      html += '<div class="tip__r"><span>' + r[0] + "</span><b>" + r[1] + "</b></div>";
    });
    if (info.image) {
      html += '<img src="' + P.esc(info.image.url) + '" alt="">';
      html += '<div class="tip__r" style="margin-top:2px"><span>' +
        (info.image.historical ? "saved snapshot" : "live tile (now)") + "</span></div>";
    }
    return html;
  }

  function timeTipHtml(p) {
    if (!p) return "";
    var html = '<div class="tip__h">' + M.fmtStamp(p.ms) + "</div>";
    html += '<div class="tip__r"><span>Tile changes</span><b>' + p.tiles + " / " + M.fmtDur(p.bucketMs) + "</b></div>";
    if (p.snapshot) {
      html += '<div class="tip__r"><span>Players</span><b>' + p.snapshot.count + "</b></div>";
      if (p.snapshot.roster.length) {
        html += '<div class="tip__r"><span>' + P.esc(p.snapshot.roster.join(", ")) + "</span></div>";
      }
      html += '<div class="tip__r"><span>Sampled</span><b>' + M.fmtTime(p.snapshot.ms) + "</b></div>";
    }
    /* Say which of the three it is. "Not running" is a claim that nothing here
       was recorded, so it may only be made about a bucket that is unrecorded
       end to end -- a bucket the tracker was up for part of gets the partial
       line, and its bar is real for that part. */
    if (p.gap) {
      html += '<div class="tip__r" style="color:var(--status-serious)"><span>▲ tracker not running</span></div>';
      if (p.tiles) html += '<div class="tip__r" style="color:var(--status-warning)"><span>⚠ changes here were logged outside any run</span></div>';
    } else if (p.offMs > 0) {
      html += '<div class="tip__r" style="color:var(--status-warning)"><span>▲ partly recorded</span><b>' +
        M.fmtDur(p.offMs) + " off</b></div>";
    }
    if (p.outage) {
      html += '<div class="tip__r" style="color:' + (p.outage.lossy ? "var(--status-critical)" : "var(--status-warning)") +
        '"><span>' + (p.outage.lossy ? "✖ tiles lost" : "⚠ poll outage, recovered") +
        "</span><b>" + M.fmtDur(p.outage.spanMs) + "</b></div>";
    }
    return html;
  }

  /* ------------------------------------------------------------------ init - */

  function init() {
    var s = loadSettings();
    if (s.theme) applyTheme(s.theme);
    if (s.dataBase) state.dataBase = s.dataBase;
    if (s.blocksPerTile) state.blocksPerTile = s.blocksPerTile;
    if (s.corrWindowMs) state.corrWindowMs = s.corrWindowMs;
    if (s.livePollMs) state.livePollMs = s.livePollMs;
    if (s.skewOverride !== undefined) state.skewOverride = s.skewOverride;
    if (s.mapType) state.mapType = s.mapType;
    state.politicalOn = !!s.politicalOn;

    map = DV.createMap($("mapCanvas"), {
      dataBase: state.dataBase,
      onHover: function (info, cx, cy) {
        if (!info) { $("mapTip").hidden = true; return; }
        showTip($("mapTip"), $("stage"), tileTipHtml(info), cx, cy);
      },
      onSelect: selectTile,
      onTrackSelect: function (tr) {
        state.selectedTrackId = tr.id;
        $("trackGroup").open = true;
        showTrackDetail(tr);
      },
      onEventSelect: showEventDetail,
      onPickPoint: calPicked,
      onRegionSelect: function(r){regionUI.selected(r);},
      onRegionCancel: function(){regionUI.cancelDraw();},
      onView: function () { updateBadge(); }
    });

    timeline = DV.createTimeline($("timeCanvas"), {
      onCursor: function (ms) { transport.setCursor(ms); },
      onWindow: function (a, b) { transport.setWindow(a, b, true); },
      onInteraction: function (kind) {
        transport.pause();
        if (kind !== "cursor") transport.setFollow(false);
      },
      onViewChange: function () { renderFast(); },
      onResetView: function () {
        var b = state.model ? state.model.bounds : null;
        if (b) { timeline.setView(b.minMs, b.maxMs); transport.setWindow(b.minMs, b.maxMs, true); }
      },
      onHover: function (ms, cx, cy) {
        if (ms === null) { $("timeTip").hidden = true; return; }
        showTip($("timeTip"), $("dock"), timeTipHtml(timeline.probe(ms)), cx, cy);
      }
    });

    transport = DV.createTransport({
      onChange: renderFast,
      /* Playback ran off the end of the window. If we were playing toward the
         newest data and a live source is available, catch up and start following
         it instead of looping or stopping -- that is almost always what
         fast-forwarding to the end was for. Returning true means "handled". */
      onEnd: function () {
        var m = state.model;
        if (state.live || !state.tailChunks || !m || !isFinite(m.bounds.maxMs)) return false;
        // Only when the window actually reaches the newest data. Playing to the
        // end of a deliberately-chosen earlier window should still loop/stop.
        var w = transport.window();
        if (w.t1 < m.bounds.maxMs - Math.max(2000, m.pollMs)) return false;
        transport.pause();
        transport.toEnd();
        return startLive();
      }
    });

    // Apply stored view settings now that the renderers exist.
    map.set({
      mode: s.mode || "hybrid",
      heatMetric: s.heatMetric || "count",
      heatScale: s.heatScale || "sqrt",
      halfLifeMs: s.halfLifeMs || 300000,
      imageSource: s.imageSource || "auto",
      fillContext: !!s.fillContext,
      showGrid: s.showGrid !== false,
      showRuler: s.showRuler !== false,
      showMarkers: s.showMarkers !== false,
      tileKinds: s.tileKinds || "all",
      showPortals: !!s.showPortals,
      showTracks: !!s.showTracks,
      showOccupancy: !!s.showOccupancy,
      trackFilter: s.trackFilter || ""
    });
    if (typeof s.speedIdx === "number") transport.setSpeedIndex(s.speedIdx);
    if (s.loop === false) transport.setLoop(false);

    try { M.setTimeMode(localStorage.getItem("dv.timeMode") || "local"); } catch (e) {}

    bindControls();
    bindKeys();
    bindDrop();
    bindMobile();
    bindTimeToggle();
    function regionRecords(list) { state.overrides=list;regionUI.refresh(list);return list; }
    regionUI=DV.regions.create($("regionPanel"),{
      map:map,window:function(){return transport.window();},cursor:function(){return transport.cursor;},
      showMap:function(){ $("mtabs").querySelector('[data-view="map"]').click(); },
      showControls:function(){ $("regionGroup").open=true;$("mtabs").querySelector('[data-view="side"]').click(); },
      show:function(r){transport.setWindow(r.ms,r.bMs,true);transport.setCursor(r.bMs);map.fitRegion(r);},
      save:function(r){return DV.overrides.save(r).then(regionRecords);},
      remove:function(id){return DV.overrides.remove(id).then(regionRecords);}
    });
    applyTimeModeHints();

    applyCompact();
    window.addEventListener("resize", function () {
      applyCompact();
      map.resize();
      timeline.redraw();
    });
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", function () {
      if (!document.documentElement.getAttribute("data-theme")) applyTheme("");
    });

    /* Coming back to a backgrounded tab: requestAnimationFrame was not being
       serviced, so both canvases may hold a stale frame (and their coalescing
       flags a dropped callback). Force a real draw rather than trusting the
       queue to have survived. */
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState !== "visible") return;
      map.resize();
      map.flush();
      timeline.flush();
      invalidatePanels();
      renderFast();
      renderSlow();
    });

    $("dropPath").textContent = state.dataBase;
    $("dataBase").value = state.dataBase;
    $("livePoll").value = Math.round(state.livePollMs / 1000);
    $("blocksPerTile").value = state.blocksPerTile;
    $("corrWindow").value = Math.round(state.corrWindowMs / 1000);
    syncViewUI(s);

    /* Console handle. This is a diagnostic tool, so being able to poke the
       model and force a redraw from devtools is a feature, not a leak. */
    DV.app = {
      map: map, timeline: timeline, transport: transport, state: state,
      renderFast: renderFast, renderSlow: renderSlow, rebuild: rebuild,
      // Open a track's panel without hunting for it on the map. Clicking a
      // 60s-slice path at low zoom is fiddly, and the panel is where the
      // override controls live.
      showTrack: function (tr) { state.selectedTrackId = tr.id; $("trackGroup").open = true; showTrackDetail(tr); },
      flush: function () { map.resize(); map.flush(); timeline.flush(); renderFast(); renderSlow(); }
    };

    /* Before the data, deliberately. An override is an input to the build, so
       arriving after it would show the reviewer their own log with their own
       answers missing and then rewrite it under them a moment later. This
       resolves to the empty list on any failure -- the page reads fine without
       a store, it just cannot remember a new answer. */
    DV.overrides.load().then(function (list) {
      state.overrides = list;
      if(regionUI)regionUI.refresh(list);
      state.overrideStamp++;
      if (state.tracks) rebuild();          // data beat us here; relink with them
    }).catch(function (e) {
      state.overrideError = e && e.message ? e.message : String(e);
    });

    // Try the server first; the picker only appears if that fails.
    if (location.protocol === "http:" || location.protocol === "https:") loadFromServer();
    else { showDrop(); updateSourceNote(); }
  }

  /* ------------------------------------------------------ track overrides -- */

  /* Write one, then relink. The rebuild is not cosmetic: assign() strips the
     pinned name from every track that overlaps in time, so one answer can
     resolve its neighbours, and that only happens by running the attribution
     again. */
  function writeOverride(rec, done) {
    DV.overrides.save(rec).then(function (list) {
      state.overrides = list;
      if(regionUI)regionUI.refresh(list);
      state.overrideError = "";
      state.overrideStamp++;
      rebuild();
      reselectAt(rec.ms, rec.ax, rec.az);
      if (done) done(null);
    }).catch(function (e) {
      state.overrideError = e && e.message ? e.message : String(e);
      if (done) done(state.overrideError);
      renderSlow();
    });
  }

  function clearOverride(id, done) {
    // Where it was, before it stops existing -- so the panel can stay on the
    // track the answer was removed from rather than jumping elsewhere.
    var gone = (state.overrides || []).filter(function (o) { return o.id === id; })[0];
    DV.overrides.remove(id).then(function (list) {
      state.overrides = list;
      if(regionUI)regionUI.refresh(list);
      state.overrideError = "";
      state.overrideStamp++;
      rebuild();
      if (gone) reselectAt(gone.ms, gone.ax, gone.az);
      if (done) done(null);
    }).catch(function (e) {
      state.overrideError = e && e.message ? e.message : String(e);
      if (done) done(state.overrideError);
      renderSlow();
    });
  }

  /* The override attached to a track right now, by kind. The bound list is
     rebuilt every relink, so this is always asked of the current build rather
     than remembered on the side. */
  function overrideFor(tr, kind) {
    var bound = (state.tracks && state.tracks.overrides) || [];
    for (var i = 0; i < bound.length; i++) {
      if (bound[i].track === tr && bound[i].kind === kind) return bound[i];
    }
    return null;
  }

  /* A relink renumbers tracks, so a selection held as an id can land on a
     different path -- the same trap the store itself is built to avoid. Re-find
     it the way an override is re-found: by the moment and the place. */
  function reselectAt(ms, ax, az) {
    var best = null, bd = Infinity;
    (state.tracks || []).forEach(function (tr) {
      tr.points.forEach(function (p) {
        if (p.ms !== ms) return;
        var d = Math.hypot((p.ex === undefined ? p.tx : p.ex) - ax,
                           (p.ez === undefined ? p.tz : p.ez) - az);
        if (d < bd) { bd = d; best = tr; }
      });
    });
    if (!best) return;
    state.selectedTrackId = best.id;
    showTrackDetail(best);
  }

  function movesFor(tr) {
    return ((state.tracks && state.tracks.overrides) || [])
      .filter(function (b) { return b.track === tr && b.kind === "move"; });
  }

  /* Which position a "move" would correct: the one the cursor is nearest, so
     the answer follows the timeline the reviewer is already scrubbing rather
     than making them pick out of a list of twenty-two identical rows. */
  function pointNearCursor(tr) {
    if (!tr || !tr.points.length) return null;
    var c = transport ? transport.cursor : tr.points[0].ms, best = null, bd = Infinity;
    tr.points.forEach(function (p) {
      var d = Math.abs(p.ms - c);
      if (d < bd) { bd = d; best = p; }
    });
    return best;
  }

  /* One place builds the track panel, because it needs six things wired to it
     and two call sites used to build it with two of them. */
  function showTrackDetail(tr) {
    if (!tr) {
      P.renderTrackDetail($("trackPanel"), null, null, state.model, null, seek);
      return;
    }
    var anchor = function (rec) {
      /* Anchored on the point, not on the track: tr.id is a build-local
         counter. What is stored is a moment and a place, and infer.js re-finds
         the track from them on every relink. */
      var p = rec.point;
      return {
        id: rec.id, kind: rec.kind, scope: rec.scope,
        ms: p.ms, ax: p.ex === undefined ? p.tx : p.ex, az: p.ez === undefined ? p.tz : p.ez,
        player: rec.player || "", note: rec.note || "", x: rec.x, z: rec.z,
        skewMs: state.model ? state.model.skew.ms : 0,
        delayMs: state.model ? state.model.renderDelayMs : 0
      };
    };
    var firstPoint = tr.points[0];
    var pin = overrideFor(tr, "player"), bias = overrideFor(tr, "likely");
    P.renderTrackDetail($("trackPanel"), tr, state.trackEvents, state.model, map.trackHue(tr), seek, {
      pin: pin, bias: bias, moves: movesFor(tr),
      backend: DV.overrides.backend(), error: state.overrideError,
      movePoint: pointNearCursor(tr),
      onSet: function (name, done, note) {
        writeOverride(anchor({ id: pin ? pin.id : null, kind: "player", scope: "track",
                               point: firstPoint, player: name,note:note }), done);
      },
      onLikely: function (name, done, note) {
        writeOverride(anchor({ id: bias ? bias.id : null, kind: "likely", scope: "track",
                               point: firstPoint, player: name,note:note }), done);
      },
      onClear: function (id, done) { clearOverride(id, done); },
      onMove: function (point) { armMove(tr, point); },
      onOpenEvent: showEventDetail
    });
  }

  /* ------------------------------------------------------ crossings -------- */

  /* A crossing is anchored at both ends, on the two POINTS the jump runs
     between -- the same moment-and-place anchoring a track override uses, twice.
     The measured centroid is used even where a point has been moved by hand, so
     one correction does not re-anchor another. */
  function crossingAnchor(ev, extra) {
    var from = pointOfTrack(ev.fromTrack, ev.ms), to = pointOfTrack(ev.toTrack, ev.endMs);
    if (!from || !to) return null;
    var rec = {
      scope: "pair",
      ms: from.ms, ax: from.ex === undefined ? from.tx : from.ex,
      az: from.ez === undefined ? from.tz : from.ez,
      bMs: to.ms, bx: to.ex === undefined ? to.tx : to.ex,
      bz: to.ez === undefined ? to.tz : to.ez,
      player: ev.player || "",
      skewMs: state.model ? state.model.skew.ms : 0,
      delayMs: state.model ? state.model.renderDelayMs : 0
    };
    for (var k in extra) rec[k] = extra[k];
    return rec;
  }

  function pointOfTrack(id, ms) {
    var tr = (state.tracks || []).filter(function (t) { return t.id === id; })[0];
    if (!tr) return null;
    for (var i = 0; i < tr.points.length; i++) if (tr.points[i].ms === ms) return tr.points[i];
    return null;
  }

  function showEventDetail(ev) {
    state.selectedEvent = ev || null;
    if (ev) { map.selectEvent(ev); $("eventGroup").open = true; }
    P.renderEventDetail($("eventPanel"), ev, state.model, {
      backend: DV.overrides.backend(),
      onGo: function (ms, wx, wz) {
        seek(ms);
        map.centerWorld(wx, wz, Math.max(map.view().scale, 4));
      },
      onFit: function (e) {
        map.fitWorld(e.fromTx, e.fromTz, e.toTx, e.toTz);
        // The cursor has to clear the ARRIVAL or the far end is not drawn yet:
        // the map only draws a crossing once the cursor is past its start, and
        // fitting to something invisible is the complaint, not the fix.
        if (transport.cursor < e.endMs) seek(e.endMs + 1000);
      },
      onOpenTrack: function (id) {
        var tr = (state.tracks || []).filter(function (t) { return t.id === id; })[0];
        if (tr) { state.selectedTrackId = tr.id; $("trackGroup").open = true; showTrackDetail(tr); }
      },
      onLink: function (e, mech, done) {
        var rec = crossingAnchor(e, { id: e.overrideId || null, kind: "link", mech: mech });
        if (!rec) { done("could not anchor this crossing"); return; }
        writeOverride(rec, function (err) { if (!err) reopenEvent(rec); done(err); });
      },
      onUnlink: function (e, done) {
        var rec = crossingAnchor(e, { id: e.overrideId || null, kind: "unlink" });
        if (!rec) { done("could not anchor this crossing"); return; }
        writeOverride(rec, function (err) { if (!err) reopenEvent(rec); done(err); });
      },
      onClear: function (id, done) {
        var e = state.selectedEvent;
        clearOverride(id, function (err) { if (!err) reopenEvent(e && crossingAnchor(e, {})); done(err); });
      },
      onMoveEnd: function (e, which) {
        var pt = which === "from" ? pointOfTrack(e.fromTrack, e.ms) : pointOfTrack(e.toTrack, e.endMs);
        var tr = (state.tracks || []).filter(function (t) {
          return t.id === (which === "from" ? e.fromTrack : e.toTrack); })[0];
        if (!pt || !tr) return;
        armMove(tr, pt);
      },
      onReattach: function (e, which) { armReattach(e, which); }
    });
  }

  /* Re-attaching an end: the next click picks a PATH, and the end moves to that
     path's near edge -- its last point when you are re-pointing the departure,
     its first when you are re-pointing the arrival, because that is where a
     crossing meets a path. The other end stays exactly where it was, so this
     says "it went there instead", not "here is a different jump". */
  function armReattach(ev, which) {
    state.reattachPending = { ev: ev, which: which };
    map.setPickMode(true);
  }

  function finishReattach(pt) {
    var pend = state.reattachPending;
    state.reattachPending = null;
    var tr = map.trackAt(pt.x, pt.z);
    if (!tr) {
      state.overrideError = "no path under that click -- pick the line you mean";
      showEventDetail(state.selectedEvent);
      return;
    }
    var ev = pend.ev;
    var keepFrom = pend.which === "to";
    var fromPoint = keepFrom ? pointOfTrack(ev.fromTrack, ev.ms) : tr.points[tr.points.length - 1];
    var toPoint = keepFrom ? tr.points[0] : pointOfTrack(ev.toTrack, ev.endMs);
    if (!fromPoint || !toPoint) { state.overrideError = "could not anchor that end"; renderSlow(); return; }
    if (toPoint.ms <= fromPoint.ms) {
      /* A crossing goes forward. Picking a path that ENDS before the other end
         starts is a real mistake worth naming -- silently swapping the ends
         would record a journey the reviewer did not describe. */
      state.overrideError = "that path is on the wrong side in time -- the arrival has to come after the departure";
      showEventDetail(ev);
      return;
    }
    var anchor = function (p) { return {
      ms: p.ms, x: p.ex === undefined ? p.tx : p.ex, z: p.ez === undefined ? p.tz : p.ez }; };
    var A = anchor(fromPoint), B = anchor(toPoint);
    writeOverride({
      id: ev.overrideId || null, kind: "link", scope: "pair",
      ms: A.ms, ax: A.x, az: A.z, bMs: B.ms, bx: B.x, bz: B.z,
      mech: ev.byHand ? ev.kind : "unknown",
      player: ev.player || "",
      note: ev.byHand ? "" : "re-attached",
      skewMs: state.model ? state.model.skew.ms : 0,
      delayMs: state.model ? state.model.renderDelayMs : 0
    }, function (err) {
      if (!err) reopenEvent({ ms: A.ms, bMs: B.ms });
    });
  }

  /* After a relink the event objects are new, so the open panel has to be
     re-found the way everything else is: by when it left and when it arrived. */
  function reopenEvent(rec) {
    if (!rec) { showEventDetail(null); return; }
    var found = (state.trackEvents || []).filter(function (e) {
      return e.ms === rec.ms && e.endMs === rec.bMs;
    })[0];
    showEventDetail(found || null);
  }

  /* Repositioning reuses the armed pick the calibration entry already uses: a
     deliberate mode with a crosshair, rather than a drag -- the canvas owns
     dragging for panning, and a mode you have to arm cannot be entered by
     accident on a map you were only trying to move. */
  function armMove(tr, point) {
    state.movePending = { track: tr, point: point };
    map.setPickMode(true);
  }

  /* Layout density follows the same breakpoints the stylesheet uses. Landscape
     phones get the tightest treatment: with ~375px of height for the whole page,
     chrome that is merely snug in portrait leaves the map with almost nothing. */
  function applyCompact() {
    var mobile = window.matchMedia("(max-width: 900px)").matches;
    var landscape = mobile && window.matchMedia("(orientation: landscape)").matches;
    timeline.setDensity(landscape ? "tight" : mobile ? "compact" : "normal");
    relocateRangeBar(mobile);
  }

  /* The date inputs are unusable squeezed into the dock on a phone -- as flex
     children they collapse to a couple of characters wide and wrap one letter per
     line. Move the whole group into the Controls panel instead, where it can be
     full width. Moved rather than duplicated so there is only ever one #rangeFrom
     and the handlers bound in bindControls() stay attached. */
  function relocateRangeBar(mobile) {
    var bar = $("rangeBar"), group = $("rangeGroup"), host = $("rangeHost");
    if (!bar) return;
    if (mobile && bar.parentNode !== host) {
      host.appendChild(bar);
      group.hidden = false;
    } else if (!mobile && bar.parentNode === host) {
      $("dockBar").appendChild(bar);
      group.hidden = true;
    }
  }

  function syncViewUI(s) {
    Array.prototype.forEach.call(document.querySelectorAll("#modeSeg .btn"), function (b) {
      b.setAttribute("aria-pressed", b.dataset.mode === map.get("mode") ? "true" : "false");
    });
    $("heatMetric").value = map.get("heatMetric");
    $("heatScale").value = map.get("heatScale");
    $("imageSource").value = map.get("imageSource");
    $("fillContext").checked = map.get("fillContext");
    $("showGrid").checked = map.get("showGrid");
    $("showRuler").checked = map.get("showRuler");
    $("showMarkers").checked = map.get("showMarkers");
    $("tileKinds").value = map.get("tileKinds");
    $("showPortals").checked = map.get("showPortals");
    $("showPolitical").checked = !!state.politicalOn;
    $("showTracks").checked = map.get("showTracks");
    $("showOccupancy").checked = map.get("showOccupancy");
    $("trackFilter").value = map.get("trackFilter") || "";
    $("halfLife").value = Math.round(map.get("halfLifeMs") / 1000);
    $("halfLifeVal").textContent = M.fmtDur(map.get("halfLifeMs"));
    $("halfLifeRow").hidden = map.get("heatMetric") !== "recency";
    $("loopChk").checked = transport.loop;
  }

  function syncSkewUI() {
    var m = state.model;
    if (!m) return;
    $("skewInput").value = Math.round(m.skew.ms / 1000);
    var note = "Estimated " + M.fmtDur(m.skew.estimatedMs) + " from " + m.skew.samples.toLocaleString() +
      " tiles. Raw capture-minus-render ran " + M.fmtSigned(m.skew.rawMinMs) + " to " + M.fmtSigned(m.skew.rawMaxMs) +
      " (median " + M.fmtSigned(m.skew.rawMedianMs) + ").";
    if (m.lag.samples) {
      note += " After correction, render lag is median " + M.fmtDur(m.lag.medianMs) + ", 95th " +
        M.fmtDur(m.lag.p95Ms) + ", max " + M.fmtDur(m.lag.maxMs) +
        (m.lag.negative ? ", with " + m.lag.negative + " still negative." : ", none negative — consistent.");
    }
    $("skewNote").textContent = note;
  }

  /* The map builds saved-snapshot URLs from this, so it has to be told when the
     folder changes -- and any image cached under the old folder is now wrong. */
  function applyDataBase() {
    map.set({ dataBase: state.dataBase });
    map.clearImageCache();
    $("dropPath").textContent = state.dataBase;
  }

  /* Tell the renderer which projection the selected map uses. A flat map is a
     plain scale; an isometric one rotates, shears and folds height in, so markers
     and the world grid have to go through its matrix or they land in the wrong
     place entirely. */
  function applyMapProjection() {
    var m = state.model;
    var cfg = (m && state.mapConfigs) ? state.mapConfigs[m.mapType] : null;
    map.setMapConfig(cfg || null);
  }

  /* The map-type picker only earns its space when the log actually holds more
     than one, which happens when the tracker ran with MAP_TYPE="". */
  function syncMapTypeUI() {
    var m = state.model, row = $("mapTypeRow"), sel = $("mapTypeSel");
    if (!m || m.mapTypes.length < 2) { row.hidden = true; return; }
    row.hidden = false;
    if (sel.options.length !== m.mapTypes.length ||
        sel.options[0].value !== m.mapTypes[0].map) {
      sel.innerHTML = "";
      m.mapTypes.forEach(function (t) {
        var o = document.createElement("option");
        o.value = t.map;
        o.textContent = t.map + " (" + t.count.toLocaleString() + " tiles)";
        sel.appendChild(o);
      });
    }
    sel.value = m.mapType;
  }

  var rangeSyncing = false;
  function syncRangeInputs() {
    var w = transport.window();
    rangeSyncing = true;
    $("rangeFrom").value = M.toLocalInput(w.t0);
    $("rangeTo").value = M.toLocalInput(w.t1);
    rangeSyncing = false;
  }

  /* ------------------------------------------------------------- controls -- */

  function bindControls() {
    $("themeBtn").addEventListener("click", function () {
      applyTheme(currentTheme() === "dark" ? "light" : "dark");
      saveSettings();
    });

    $("loadBtn").addEventListener("click", showDrop);
    $("historyBtn").addEventListener("click", startBackfill);
    $("reloadBtn").addEventListener("click", function () {
      state.dataBase = $("dataBase").value.trim() || "../data";
      applyDataBase();
      loadFromServer();
      saveSettings();
    });

    $("mapTypeSel").addEventListener("change", function () {
      state.mapType = this.value || null;
      rebuild(false);          // a different projection needs a fresh fit
      saveSettings();
    });

    $("liveBtn").addEventListener("click", function () {
      if (state.live) stopLive();
      else if (!state.tailChunks) {
        state.dataBase = $("dataBase").value.trim() || "../data";
        // Gate on the load's own verdict, not on a Tailer object that exists
        // regardless of whether the fetch ever succeeded.
        loadFromServer().then(function (ok) { if (ok) startLive(); });
      } else startLive();
    });

    $("livePoll").addEventListener("change", function () {
      state.livePollMs = Math.max(1, parseFloat(this.value) || 5) * 1000;
      saveSettings();
    });
    $("dataBase").addEventListener("change", function () {
      state.dataBase = this.value.trim() || "../data";
      $("dropPath").textContent = state.dataBase;
      applyDataBase();
      saveSettings();
    });

    // --- map controls
    Array.prototype.forEach.call(document.querySelectorAll("#modeSeg .btn"), function (b) {
      b.addEventListener("click", function () {
        map.set({ mode: b.dataset.mode });
        syncViewUI(); saveSettings(); updateBadge();
      });
    });
    $("tileKinds").addEventListener("change", function () {
      map.set({ tileKinds: this.value });
      renderHeatLegend(); renderSlow(); saveSettings();
    });
    $("heatMetric").addEventListener("change", function () {
      map.set({ heatMetric: this.value });
      $("halfLifeRow").hidden = this.value !== "recency";
      renderHeatLegend(); saveSettings();
    });
    $("heatScale").addEventListener("change", function () {
      map.set({ heatScale: this.value }); renderHeatLegend(); saveSettings();
    });
    $("halfLife").addEventListener("input", function () {
      map.set({ halfLifeMs: (parseFloat(this.value) || 300) * 1000 });
      $("halfLifeVal").textContent = M.fmtDur(map.get("halfLifeMs"));
      renderHeatLegend();
    });
    $("halfLife").addEventListener("change", saveSettings);
    $("imageSource").addEventListener("change", function () {
      map.set({ imageSource: this.value }); map.clearImageCache(); saveSettings();
    });
    $("fillContext").addEventListener("change", function () {
      map.set({ fillContext: this.checked }); saveSettings();
    });
    $("showGrid").addEventListener("change", function () { map.set({ showGrid: this.checked }); saveSettings(); });
    $("showRuler").addEventListener("change", function () { map.set({ showRuler: this.checked }); saveSettings(); });
    $("showMarkers").addEventListener("change", function () { map.set({ showMarkers: this.checked }); saveSettings(); });
    $("showTracks").addEventListener("change", function () {
      map.set({ showTracks: this.checked });
      invalidatePanels(); renderSlow(); saveSettings();
    });
    $("showOccupancy").addEventListener("change", function () {
      map.set({ showOccupancy: this.checked });
      renderSlow(); saveSettings();
    });
    $("trackFilter").addEventListener("input", function () {
      map.set({ trackFilter: this.value.trim() });
      saveSettings();
    });
    $("showPortals").addEventListener("change", function () {
      map.set({ showPortals: this.checked });
      saveSettings();
    });
    $("showPolitical").addEventListener("change", function () {
      state.politicalOn = this.checked;
      syncPolitical(true);
      saveSettings();
    });

    $("calAdd").addEventListener("click", calSubmit);
    $("calPick").addEventListener("click", calArmPick);
    // Escape disarms. An armed map eats the next click, and the way out of that
    // has to be the key everyone already tries.
    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape" && map.pickMode()) {
        map.setPickMode(false);
        state.movePending = null;
        state.reattachPending = null;
        $("calPick").classList.remove("is-armed");
        $("calPickHint").textContent = "";
      }
    });
    // Enter anywhere in the form records, so a session can be logged without
    // reaching for the mouse between points.
    ["calPlayer", "calX", "calY", "calZ", "calNote"].forEach(function (id) {
      $(id).addEventListener("keydown", function (ev) {
        if (ev.key === "Enter") { ev.preventDefault(); calSubmit(); }
      });
    });
    calLoad();

    $("fitBtn").addEventListener("click", function () { map.fit(); });
    $("fitBtn2").addEventListener("click", function () { map.fit(); });
    $("zoomIn").addEventListener("click", function () { map.zoomBy(1.5); });
    $("zoomOut").addEventListener("click", function () { map.zoomBy(1 / 1.5); });
    $("zoomIn2").addEventListener("click", function () { map.zoomBy(1.5); });
    $("zoomOut2").addEventListener("click", function () { map.zoomBy(1 / 1.5); });

    // --- time base
    $("skewInput").addEventListener("change", function () {
      state.skewOverride = (parseFloat(this.value) || 0) * 1000;
      rebuild(true); saveSettings();
    });
    $("skewAuto").addEventListener("click", function () {
      state.skewOverride = null; rebuild(true); saveSettings();
    });
    $("skewZero").addEventListener("click", function () {
      state.skewOverride = 0; rebuild(true); saveSettings();
    });
    $("corrWindow").addEventListener("change", function () {
      state.corrWindowMs = Math.max(1, parseFloat(this.value) || 60) * 1000;
      renderSlow(); saveSettings();
    });
    $("blocksPerTile").addEventListener("change", function () {
      state.blocksPerTile = Math.max(1, parseInt(this.value, 10) || 8);
      rebuild(true); saveSettings();
    });

    // --- transport
    $("playBtn").addEventListener("click", function () { transport.toggle(); });
    $("stepFwd").addEventListener("click", function () { transport.pause(); transport.step(1, 1); });
    $("stepBack").addEventListener("click", function () { transport.pause(); transport.step(-1, 1); });
    $("toStart").addEventListener("click", function () { transport.toStart(); });
    $("toEnd").addEventListener("click", function () { transport.toEnd(); });
    $("faster").addEventListener("click", function () { transport.faster(); saveSettings(); });
    $("slower").addEventListener("click", function () { transport.slower(); saveSettings(); });
    $("revBtn").addEventListener("click", function () { transport.reverse(); saveSettings(); });
    $("loopChk").addEventListener("change", function () { transport.setLoop(this.checked); saveSettings(); });

    function applyRange() {
      if (rangeSyncing) return;
      var a = M.fromLocalInput($("rangeFrom").value), b = M.fromLocalInput($("rangeTo").value);
      if (!isFinite(a) || !isFinite(b) || b <= a) return;
      transport.setWindow(a, b, true);
      timeline.setView(a, b);
    }
    $("rangeFrom").addEventListener("change", applyRange);
    $("rangeTo").addEventListener("change", applyRange);

    $("rangeAll").addEventListener("click", function () {
      var b = state.model && state.model.bounds;
      if (!b) return;
      transport.setWindow(b.minMs, b.maxMs, true);
      timeline.setView(b.minMs, b.maxMs);
    });

    $("rangePreset").addEventListener("change", function () {
      var secs = parseFloat(this.value);
      this.value = "";
      if (!secs) return;
      var end = transport.cursor;
      transport.setWindow(end - secs * 1000, end, true);
      var v = transport.window();
      timeline.setView(v.t0, v.t1);
    });
  }

  /* Arrow-key stepping is the fine control the whole viewer is built around, so
     it stays live everywhere except while typing into a field. */
  function bindKeys() {
    document.addEventListener("keydown", function (ev) {
      var t = ev.target;
      if (t && (/^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName) || t.isContentEditable)) return;
      if (ev.ctrlKey || ev.metaKey) return;

      var big = ev.shiftKey ? 25 : 1;
      var kinds = ev.altKey ? ["join", "leave", "resume"] : null;

      switch (ev.key) {
        case "ArrowRight": transport.pause(); transport.step(1, big, kinds); break;
        case "ArrowLeft": transport.pause(); transport.step(-1, big, kinds); break;
        case "ArrowUp": transport.faster(); saveSettings(); break;
        case "ArrowDown": transport.slower(); saveSettings(); break;
        case " ": transport.toggle(); break;
        case "Home": transport.toStart(); break;
        case "End": transport.toEnd(); break;
        case "r": case "R": transport.reverse(); saveSettings(); break;
        case "l": case "L": state.live ? stopLive() : startLive(); break;
        case "h": case "H": {
          var order = ["heat", "hybrid", "images"];
          map.set({ mode: order[(order.indexOf(map.get("mode")) + 1) % order.length] });
          syncViewUI(); saveSettings(); updateBadge();
          break;
        }
        case "0": map.fit(); break;
        case "+": case "=": map.zoomBy(1.5); break;
        case "-": case "_": map.zoomBy(1 / 1.5); break;
        case "[": {
          var w = transport.window();
          transport.setWindow(transport.cursor, w.t1, true);
          break;
        }
        case "]": {
          var w2 = transport.window();
          transport.setWindow(w2.t0, transport.cursor, true);
          break;
        }
        default: return;
      }
      ev.preventDefault();
    });
  }

  /* --------------------------------------------------------------- loader UI */

  function showDrop() { $("drop").hidden = false; }
  function hideDrop() { $("drop").hidden = true; $("dropErr").textContent = ""; }

  function bindDrop() {
    $("dropClose").addEventListener("click", function () {
      if (state.model) hideDrop();
      else $("dropErr").textContent = "Load a CSV first — there is nothing to show yet.";
    });
    $("serverLoad").addEventListener("click", function () {
      state.dataBase = $("dataBase").value.trim() || "../data";
      loadFromServer();
    });
    $("fileChunks").addEventListener("change", function () { if (this.files.length) handleFiles(this.files); });
    $("filePlayers").addEventListener("change", function () { if (this.files.length) handleFiles(this.files); });

    // Page-wide drop, so you can drag both files in at once from anywhere.
    ["dragenter", "dragover"].forEach(function (t) {
      document.addEventListener(t, function (ev) {
        ev.preventDefault();
        showDrop();
        $("drop").classList.add("is-hot");
      });
    });
    document.addEventListener("dragleave", function (ev) {
      if (ev.relatedTarget) return;
      $("drop").classList.remove("is-hot");
    });
    document.addEventListener("drop", function (ev) {
      ev.preventDefault();
      $("drop").classList.remove("is-hot");
      if (ev.dataTransfer && ev.dataTransfer.files.length) handleFiles(ev.dataTransfer.files);
    });
  }

  /* ------------------------------------------------------------ mobile tabs */

  /* Clicking any timestamp flips the whole UI between local time and the exact
     UTC string the CSV holds. Delegated from the document because timestamps are
     re-rendered constantly -- per-element handlers would have to be re-attached
     on every panel rebuild. The model is rebuilt too, because assess() bakes
     formatted times into its report strings; with the parse cache that costs
     about 10ms, which is imperceptible on a click. */
  function bindTimeToggle() {
    document.addEventListener("click", function (ev) {
      var el = ev.target.closest(".ts");
      if (!el) return;
      ev.stopPropagation();          // don't also seek when a feed row is clicked
      M.toggleTimeMode();
      try { localStorage.setItem("dv.timeMode", M.getTimeMode()); } catch (e) {}
      applyTimeModeHints();
      rebuild(true);
    }, true);                        // capture: beat the row's own seek handler
  }

  function applyTimeModeHints() {
    var raw = M.getTimeMode() === "raw";
    var hint = raw
      ? "showing the raw UTC timestamp from the CSV — click for " + M.timeZoneName() + " local time"
      : "showing " + M.timeZoneName() + " local time — click for the raw UTC timestamp";
    $("cursorLabel").title = hint;
    Array.prototype.forEach.call(document.querySelectorAll("#axisA, #axisB"), function (e) { e.title = hint; });
  }

  function bindMobile() {
    var tabs = $("mtabs");
    tabs.addEventListener("click", function (ev) {
      var b = ev.target.closest("button[data-view]");
      if (!b) return;
      var v = b.dataset.view;
      Array.prototype.forEach.call(tabs.querySelectorAll("button"), function (x) {
        x.setAttribute("aria-selected", x === b ? "true" : "false");
      });
      $("stage").dataset.active = v === "map" ? "true" : "false";
      $("panelRight").dataset.active = v === "right" ? "true" : "false";
      $("panelSide").dataset.active = v === "side" ? "true" : "false";
      if (v === "map") { map.resize(); }
      // The panel was display:none, so the change-gated ones must be rebuilt.
      if (v === "right") { invalidatePanels(); renderSlow(); }
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})(window.DV);
