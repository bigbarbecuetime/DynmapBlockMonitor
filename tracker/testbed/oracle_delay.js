#!/usr/bin/env node
/* ============================================================================
   oracle_delay.js -- how good would occupancy.js be if it knew the render delay?
   ----------------------------------------------------------------------------
   From a capture's truth, each render bounds its queue delay: at least the
   time since the box of the player who could have caused it last held that
   chunk, at most the time since that stay began. Per two minutes of render
   time the delay most renders allow is the "true" delay. The capture is then
   scored with the model's own delay estimate and with the true one pinned
   (o.delayFixed), which separates delay error from everything else.

     node oracle_delay.js g1_solo g1b_solo_long g8_portals
   ========================================================================= */
const path = require("path");
const { loadPipeline, buildModel, scoreRun } = require("./score_occupancy");
const { readTruth } = require("./score");

function trueDelays(model, truth) {
  const inBox = (s, cx, cz) => s.world === "world" && Math.max(Math.abs(Math.floor(s.x / 16) - cx), Math.abs(Math.floor(s.z / 16) - cz)) <= 10;
  const blocks = new Map();
  for (const r of model.tiles) {
    const t = r.renderMs, ivs = [];
    for (const [, tr] of truth) {
      let last = null, first = null;
      for (let i = tr.length - 1; i >= 0; i--) {
        const s = tr[i];
        if (s.ms > t) continue;
        if (inBox(s, r.cx, r.cz)) { if (last === null) last = s.ms; first = s.ms; } else if (last !== null) break;
      }
      if (last !== null) ivs.push([t - last, t - first]);
    }
    if (!ivs.length) continue;
    const b = Math.floor(t / 120000) * 120000;
    if (!blocks.has(b)) blocks.set(b, []);
    blocks.get(b).push(ivs);
  }
  return [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([b, v]) => {
    let best = 5000, bestN = -1;
    for (let d = 5000; d <= 900000; d += 5000) {
      const n = v.filter(ivs => ivs.some(([lo, hi]) => lo <= d && d <= hi + 15000)).length;
      if (n > bestN) { bestN = n; best = d; }
    }
    return [b, best];
  });
}

function main() {
  const DV = loadPipeline();
  const slot = process.argv.includes("--slot") ? process.argv[process.argv.indexOf("--slot") + 1] : "suite";
  const runs = process.argv.slice(2).filter((a, i, all) => a !== "--slot" && all[i - 1] !== "--slot");
  for (const run of runs) {
    const dir = path.join(__dirname, "run", slot, "runs", run);
    const model = buildModel(DV, path.join(dir, "data"));
    const series = trueDelays(model, readTruth(path.join(dir, "harness", "truth.csv")));
    const own = scoreRun(DV, dir, { model: "occupancy", set: {} });
    const pinned = scoreRun(DV, dir, { model: "occupancy", set: { delayFixed: series, delayEM: false } });
    const cell = r => `${r.precision32}/${r.found64}/${r.missed64}`;
    console.log(`${run.padEnd(24)} estimated ${cell(own).padEnd(16)} true delay ${cell(pinned).padEnd(16)} ` +
      series.map(s => new Date(s[0]).toISOString().slice(11, 16) + " " + Math.round(s[1] / 1000) + "s").join(", "));
  }
}

main();
