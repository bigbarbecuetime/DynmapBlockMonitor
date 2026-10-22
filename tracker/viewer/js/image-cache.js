/* Bounded asynchronous image requests, owned by the current viewport. */
(function (DV) {
  "use strict";
  DV.createImageCache = function (changed, opts) {
    opts = opts || {};
    var entries = new Map(), active = new Set(), queue = [], frame = 0;
    var limit = opts.concurrency || 6, timeout = opts.timeoutMs || 8000;
    function pump() {
      while (active.size < limit && queue.length) {
        let e = queue.shift();
        if (entries.get(e.url) !== e || e.frame !== frame) continue;
        let img = new Image(), done = false;
        let finish = function (ok, cancelled) {
          if (done) return; done = true;
          clearTimeout(e.timer); img.onload = img.onerror = null;
          active.delete(e); e.loading = false; e.ok = ok; e.img = ok ? img : null;
          if (cancelled) entries.delete(e.url);
          if (!ok) img.src = "";
          if (!cancelled) { pump(); changed(); }
        };
        e.cancel = function () { finish(false, true); };
        e.timer = setTimeout(function () { finish(false, false); }, timeout);
        active.add(e); img.decoding = "async";
        img.onload = function () { finish(true, false); };
        img.onerror = function () { finish(false, false); };
        img.src = e.url;
      }
    }
    return {
      begin: function () { frame++; },
      get: function (url) {
        var e = entries.get(url);
        if (!e) { e = {url: url, img: null, ok: false, loading: true}; entries.set(url, e); queue.push(e); }
        e.frame = frame; return e;
      },
      end: function () {
        queue = queue.filter(function (e) {
          if (e.frame === frame) return true;
          entries.delete(e.url); return false;
        });
        active.forEach(function (e) { if (e.frame !== frame) e.cancel(); });
        pump();
        if (entries.size > (opts.cacheLimit || 900)) entries.forEach(function (e, key) {
          if (entries.size > (opts.cacheLimit || 900) && !e.loading && e.frame !== frame) entries.delete(key);
        });
      },
      clear: function () { active.forEach(function (e) { e.cancel(); }); queue = []; entries.clear(); },
      loading: function () { return active.size + queue.length; }
    };
  };
})(window.DV);
