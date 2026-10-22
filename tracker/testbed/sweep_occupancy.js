#!/usr/bin/env node
/* ============================================================================
   sweep_occupancy.js -- try occupancy.js settings across many captures at once.
   ----------------------------------------------------------------------------
   A change that helps one level often costs another (the crowd wants weak
   coupling between chains, players apart want strong). So every candidate is
   scored on every capture and reported per capture plus the mean, never on one.

     node sweep_occupancy.js --runs suite,p263 --try '{}' --try '{"teleport":0.001}'
     node sweep_occupancy.js --runs suite --only g2_two_apart,g3_three_apart --try '{"couple":0.6}'
   ========================================================================= */
const fs = require("fs");
const path = require("path");
const { loadPipeline, scoreRun } = require("./score_occupancy");

function main() {
  const args = process.argv.slice(2);
  const arg = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
  const slots = arg("--runs", "suite").split(",");
  const only = arg("--only", null);
  const tries = args.map((a, i) => a === "--try" ? JSON.parse(args[i + 1]) : null).filter(Boolean);
  if (!tries.length) tries.push({});
  const DV = loadPipeline();
  const runs = [];
  for (const slot of slots) {
    const dir = path.join(__dirname, "run", slot, "runs");
    for (const s of fs.readdirSync(dir)) {
      if (only && !only.split(",").includes(s)) continue;
      const d = path.join(dir, s);
      if (fs.existsSync(path.join(d, "harness", "done.marker")) && fs.existsSync(path.join(d, "data", "chunks.csv"))) runs.push([slot + "/" + s, d]);
    }
  }
  for (const t of tries) {
    const rows = runs.map(([name, d]) => [name, scoreRun(DV, d, { model: "occupancy", set: t })]);
    const mean = k => (rows.reduce((s, r) => s + (r[1][k] || 0), 0) / rows.length).toFixed(1);
    console.log(`\n${JSON.stringify(t)}  MEAN prec32 ${mean("precision32")}%  found64 ${mean("found64")}%  missed ${mean("missed64")}%  ranked ${mean("rankedRecall")}%  ECE ${(rows.reduce((s, r) => s + r[1].ece, 0) / rows.length).toFixed(3)}`);
    for (const [name, r] of rows) {
      console.log(`  ${name.padEnd(40)} prec32 ${String(r.precision32).padStart(5)}  found64 ${String(r.found64).padStart(5)}  missed ${String(r.missed64).padStart(5)}  ranked ${String(r.rankedRecall).padStart(5)}  ECE ${r.ece}  nether ${r.netherAsHidden === null ? "-" : r.netherAsHidden}` +
        (r.afterJump ? `  afterJump ${r.afterJump.found64}/${r.afterJump.precision32}` : "") +
        `  still ${r.still.prec}/${r.still.found} (n ${r.still.n})  moving ${r.moving.n ? r.moving.prec + "/" + r.moving.found : "-"} (n ${r.moving.n})`);
    }
  }
}

main();
