#!/usr/bin/env node
/* ============================================================================
   check_dashboard.js -- the "Player probabilities" display on real captures.
   ----------------------------------------------------------------------------
   For each capture: occupancy.js builds, then at five cursors the display
   path the viewer uses -- view() with an area ranked, history() for the
   trails, the real tiles.js drawing into a canvas that records its calls, and
   the real panels.js "Who is where" HTML. It reports problems a person would
   see: an online name with no labelled ring on the map or no row in the
   panel, a missing render-delay row, NaN or undefined in the panel, and
   probabilities outside [0, 1]. Timings are per cursor.

     node check_dashboard.js suite/g4_five_apart suite/g8_portals p263/gameplay-20261017-011910
   ========================================================================= */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { loadPipeline, buildModel } = require("./score_occupancy");

const VJ = path.join(__dirname, "..", "viewer", "js");

function viewerScope(DV) {
  const drawings = [];
  const ctx = new Proxy({}, {
    get: (o, k) => o[k] || (k === "measureText" ? () => ({ width: 50 }) : (...a) => drawings.push([k, ...a])),
    set: (o, k, v) => (o[k] = v, true)
  });
  const canvas = { style: {}, getContext: () => ctx, getBoundingClientRect: () => ({ left: 0, top: 0, width: 1200, height: 800 }), addEventListener() {}, setPointerCapture() {} };
  const scope = {
    window: { DV, devicePixelRatio: 1, localStorage: { getItem() {}, setItem() {} } }, console,
    getComputedStyle: () => ({ getPropertyValue: n => n }), requestAnimationFrame: () => 1,
    fetch: () => Promise.reject(new Error("static")),
    document: { createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }) }
  };
  vm.createContext(scope);
  for (const f of ["regions.js", "overrides.js", "image-cache.js", "tiles.js", "panels.js"]) vm.runInContext(fs.readFileSync(path.join(VJ, f), "utf8"), scope);
  return { DVs: scope.window.DV, canvas, drawings };
}

function check(DV, run) {
  const [slot, scen] = run.split("/");
  const dir = path.join(__dirname, "run", slot, "runs", scen);
  const model = buildModel(DV, path.join(dir, "data"));
  let t = Date.now();
  const occ = DV.occupancy.build(model, {});
  const buildSec = (Date.now() - t) / 1000;
  const { DVs, canvas, drawings } = viewerScope(DV);
  const map = DVs.createMap(canvas, {});
  map.setModel(model); map.resize();
  const e = occ.episodes[0], issues = [];
  let viewMs = 0, historyMs = 0;
  for (let i = 1; i <= 5; i++) {
    const cur = e.t0 + Math.floor(e.T * i / 6) * e.stepMs + e.stepMs / 2, names = occ.names(cur);
    const first = names[0] && occ.estimate(names[0], cur);
    t = Date.now();
    const v = DV.occupancy.view(occ, { cursor: cur, area: first ? { x: first.x, z: first.z, r: 64 } : undefined });
    viewMs += Date.now() - t; t = Date.now();
    v.history = occ.history(cur - 1800000, cur + 600000, 120);
    historyMs += Date.now() - t;
    v.now.forEach(n => [n.near32, n.near64, n.hidden].forEach(p => { if (!(p >= 0 && p <= 1.0001)) issues.push(`${n.name} p=${p} @${i}`); }));
    if (v.area) v.area.ranked.forEach(r => { if (!(r.p >= 0 && r.p <= 1.0001)) issues.push(`ranked ${r.name} p=${r.p} @${i}`); });
    if (first) map.centerWorld(first.x, first.z, 3);
    map.set({ showOccupancy: true, mode: "heat" });
    drawings.length = 0;
    try { map.setOccupancy(v); map.flush(); } catch (err) { issues.push(`map: ${err.message} @${i}`); }
    const labels = drawings.filter(d => d[0] === "fillText").map(d => String(d[1]));
    names.forEach(n => { if (!labels.some(l => l.startsWith(n + " "))) issues.push(`no ring label for ${n} @${i}`); });
    const root = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
    try { DVs.panels.renderOccupancy(root, v, { colour: () => "#888", onRadius() {}, onFocus() {}, delaySec: 0, onDelay() {} }); }
    catch (err) { issues.push(`panel: ${err.message} @${i}`); }
    if (/NaN|undefined/.test(root.innerHTML)) issues.push(`NaN/undefined in the panel @${i}`);
    names.forEach(n => { if (root.innerHTML.indexOf(n) < 0) issues.push(`panel lacks ${n} @${i}`); });
    if (!/estimated \d+ s/.test(root.innerHTML)) issues.push(`no render-delay row @${i}`);
  }
  return { buildSec, viewMs: viewMs / 5, historyMs: historyMs / 5, names: e.players.length, issues };
}

function main() {
  const runs = process.argv.slice(2);
  if (!runs.length) { console.error("usage: node check_dashboard.js slot/run [slot/run ...]"); process.exit(2); }
  const DV = loadPipeline();
  let bad = 0;
  for (const run of runs) {
    const r = check(DV, run);
    bad += r.issues.length;
    console.log(`${run.padEnd(36)} build ${r.buildSec.toFixed(1)}s  view ${r.viewMs.toFixed(0)}ms  history ${r.historyMs.toFixed(0)}ms  names ${r.names}  ` +
      (r.issues.length ? `ISSUES ${r.issues.length}: ${r.issues.slice(0, 6).join("; ")}` : "ok"));
  }
  process.exit(bad ? 1 : 0);
}

main();
