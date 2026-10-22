/* Keep model construction and identity association off the UI thread. The
   worker runs the existing model.js/infer.js algorithms without changing them. */
(function (DV) {
  "use strict";
  function wireModel(m) {
    // The three closures exported by model.build, expressed over its cloned data.
    // Keep equivalent to model.js: covered, uncoveredMs and extendLive.
    m.covered = function (ms) {
      var lo = 0, hi = m.dataCoverage.length;
      while (lo < hi) { var mid = (lo + hi) >> 1; if (m.dataCoverage[mid].startMs <= ms) lo = mid + 1; else hi = mid; }
      var c = m.dataCoverage[lo - 1];
      return !!c && ms <= c.endMs;
    };
    m.uncoveredMs = function (a, b) {
      if (!(b > a)) return 0;
      var on = 0;
      m.dataCoverage.forEach(function (c) { var s = Math.max(a, c.startMs), e = Math.min(b, c.endMs); if (e > s) on += e - s; });
      return Math.max(0, b - a - on);
    };
    m.extendLive = function (ms) {
      if (!isFinite(ms) || !(ms > m.bounds.maxMs)) return false;
      var last = m.coverage[m.coverage.length - 1];
      if (!last || !last.open) return false;
      m.bounds.maxMs = ms; last.endMs = ms;
      var tail = m.dataCoverage[m.dataCoverage.length - 1];
      if (tail) tail.endMs = ms;
      return true;
    };
    return m;
  }
  function modelData(m) {
    var out = {};
    Object.keys(m).forEach(function (k) { if (typeof m[k] !== "function") out[k] = m[k]; });
    return out;
  }
  function create() {
    // file:// remains usable without worker permissions.
    if (typeof Worker === "undefined" || location.protocol === "file:") return null;
    var worker = new Worker("js/compute-worker.js"), pending = new Map(), serial = 0, failed = null;
    function fail(e) {
      failed = e;
      pending.forEach(function (p) { p.reject(e); }); pending.clear();
      worker.terminate();
    }
    worker.onerror = function () { fail(new Error("Background computation failed; reload to retry.")); };
    worker.onmessage = function (ev) {
      var p = pending.get(ev.data.id);
      if (!p) return;
      if (ev.data.progress) { if (p.progress) p.progress(ev.data.progress); return; }
      pending.delete(ev.data.id);
      if (ev.data.error) p.reject(new Error(ev.data.error)); else p.resolve(ev.data.result);
    };
    return { run: function (kind, payload, progress) {
      if (failed) return Promise.reject(failed);
      return new Promise(function (resolve, reject) {
        var id = ++serial; pending.set(id, {resolve: resolve, reject: reject, progress:progress});
        try { worker.postMessage({id: id, kind: kind, payload: payload}); }
        catch (e) { pending.delete(id); reject(e); }
      });
    }};
  }
  DV.compute = {create: create, wireModel: wireModel, modelData: modelData};
})(window.DV);
