#!/usr/bin/env node
/* ============================================================================
   score_occupancy.js -- who-is-where accuracy, against scripted truth.
   ----------------------------------------------------------------------------
   Scores a model that gives each online name a probability over places, which
   is what occupancy.js produces. The old track pipeline is scored the same way
   (a track point is probability 1 at that point) with --model tracks, so the two
   can be compared on one table.

   Every 30 s, for every truth player online in the overworld:

     PRECISION   the model's best point for that name is within 32 blocks
                 (Euclidean, horizontal) of where they really were.
     FOUND       the name's probability of being within 64 blocks of the truth
                 is >= 0.5 ("we correctly track who is in this area").
     MISSED      that probability is below 0.1 (a missed track).
     RANKED      the area within 64 blocks of the player is ranked: every online
                 name by its probability of being there. Of the k names really
                 there, how many are in the top k.
     CALIBRATION every (area, name) probability against whether that name was
                 really there: expected calibration error over 10 bins, Brier.

   For truth players in another world (nether): WORLD -- P(hidden) >= 0.5.

     node score_occupancy.js --run suite                 # every scenario in the slot
     node score_occupancy.js --run suite --scenario g1_solo --model tracks
     node score_occupancy.js --run suite --set tau=0.4 --set sweeps=6
   ========================================================================= */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { readTruth, readEvents, truthAt } = require("./score");

const TESTBED = __dirname;
const VIEWER = path.resolve(TESTBED, "..", "viewer", "js");
const R_AREA = 64, R_POINT = 32;

/* The viewer's scripts, each wrapped in a function of `window` and run in this
   context. Not in a vm.createContext sandbox: there every global lookup (Math,
   Float64Array...) goes through the sandbox's interceptors, which made
   occupancy.js 12x slower than in a browser (1.1 s vs 13.3 s on one build). */
function loadPipeline() {
  const window = {};
  for (const f of ["csv.js", "model.js", "infer.js", "timeline.js", "occupancy.js"]) {
    vm.runInThisContext("(function (window) {" + fs.readFileSync(path.join(VIEWER, f), "utf8") + "\n})", { filename: f })(window);
  }
  return window.DV;
}

function buildModel(DV, dataDir) {
  const read = f => fs.existsSync(path.join(dataDir, f)) ? DV.csv.parse(fs.readFileSync(path.join(dataDir, f), "utf8")).rows : [];
  return DV.model.build(read("chunks.csv"), read("players.csv"),
    { blockChangeRows: read("block_changes.csv"), feedEventRows: read("feed_events.csv") });
}

/* The old pipeline seen through the occupancy interface: a named track point
   within 30 s of the moment puts all of that name's probability there. */
function tracksAsOccupancy(DV, model) {
  const tracks = DV.infer.buildTracks(model, {});
  const pts = new Map();
  for (const tr of tracks) {
    if (!tr.player) continue;
    if (!pts.has(tr.player)) pts.set(tr.player, []);
    for (const p of tr.points) pts.get(tr.player).push(p);
  }
  for (const list of pts.values()) list.sort((a, b) => a.ms - b.ms);
  function at(name, ms) {
    const list = pts.get(name) || [];
    let best = null, bd = 30001;
    for (const p of list) { const d = Math.abs(p.ms - ms); if (d < bd) { bd = d; best = p; } }
    return best;
  }
  return {
    estimate: (name, ms) => { const p = at(name, ms); return p ? { x: p.tx, z: p.tz, hidden: 0 } : null; },
    massNear: (name, ms, x, z, r) => { const p = at(name, ms); return p && Math.hypot(p.tx - x, p.tz - z) <= r ? 1 : 0; },
    hiddenAt: () => null,
    rank: (ms, x, z, r, names) => names.map(n => {
      const p = at(n, ms); return { name: n, p: p && Math.hypot(p.tx - x, p.tz - z) <= r ? 1 : 0 };
    }).sort((a, b) => b.p - a.p)
  };
}

/* Map knowledge a scenario declares, as the viewer gets it from the server:
   `portals: [[x, z], ...]` (overworld blocks) stands in for the public Nelt
   portal list. Read from scenarios/graded/<run>.yml or scenarios/<run>.yml. */
function scenarioPortals(runDir) {
  const name = path.basename(runDir).replace(/_flooded$/, "");
  for (const f of [path.join(__dirname, "scenarios", "graded", name + ".yml"), path.join(__dirname, "scenarios", name + ".yml")]) {
    if (!fs.existsSync(f)) continue;
    const m = fs.readFileSync(f, "utf8").match(/^portals:\s*(\[.*\])\s*$/m);
    return m ? JSON.parse(m[1]) : null;
  }
  return null;
}

function scoreRun(DV, runDir, opts) {
  const model = buildModel(DV, path.join(runDir, "data"));
  const truth = readTruth(path.join(runDir, "harness", "truth.csv"));
  const started = Date.now();
  const set = Object.assign({}, opts.set);
  if (!("portals" in set)) set.portals = scenarioPortals(runDir);
  const occ = opts.model === "tracks" ? tracksAsOccupancy(DV, model) : DV.occupancy.build(model, set);
  const buildSec = (Date.now() - started) / 1000;
  const all = [...truth.values()].flat();
  const from = Math.min(...all.map(s => s.ms)), to = Math.max(...all.map(s => s.ms));
  const names = [...truth.keys()];

  const c = { n: 0, prec: 0, est: 0, found: 0, missed: 0, rankHit: 0, rankN: 0, errs: [],
              hidN: 0, hidRight: 0, visN: 0, visRight: 0, byAct: {}, pairs: [], perPlayer: {},
              jumpN: 0, jumpFound: 0, jumpPrec: 0 };
  /* Jumps: scripted teleports (pearls, stasis pulls) and returns from the
     nether. Samples 30-180 s after one, in the overworld, score how fast the
     name is picked up again where it landed. */
  const jumps = readEvents(path.join(runDir, "harness", "truth_events.csv"))
    .filter(e => e.event === "teleport" || (e.event === "nether" && /^world /.test(e.detail)));
  const afterJump = (name, t) => jumps.some(e => e.player === name && t - e.ms >= 30000 && t - e.ms <= 180000);
  for (let t = from + 15000; t <= to; t += 30000) {
    const here = [];
    for (const name of names) {
      const s = truthAt(truth.get(name), t, null);
      if (s) here.push({ name, s });
    }
    for (const { name, s } of here) {
      if (s.world !== "world") {
        const h = occ.hiddenAt(name, t);
        c.hidN++; if (h !== null && h >= 0.5) c.hidRight++;
        continue;
      }
      const h = occ.hiddenAt(name, t);
      if (h !== null) { c.visN++; if (h < 0.5) c.visRight++; }
      c.n++;
      const act = s.activity || "?";
      const a = c.byAct[act] || (c.byAct[act] = { n: 0, prec: 0, found: 0 });
      const pp = c.perPlayer[name] || (c.perPlayer[name] = { n: 0, prec: 0, found: 0, missed: 0 });
      a.n++; pp.n++;
      const e = occ.estimate(name, t);
      if (e) {
        c.est++;
        const d = Math.hypot(e.x - s.x, e.z - s.z);
        c.errs.push(d);
        if (d < R_POINT) { c.prec++; a.prec++; pp.prec++; }
      }
      const m = occ.massNear(name, t, s.x, s.z, R_AREA) || 0;
      if (afterJump(name, t)) {
        c.jumpN++; if (m >= 0.5) c.jumpFound++;
        if (e && Math.hypot(e.x - s.x, e.z - s.z) < R_POINT) c.jumpPrec++;
      }
      if (m >= 0.5) { c.found++; a.found++; pp.found++; }
      if (m < 0.1) { c.missed++; pp.missed++; }
      // Who else is really within the area, and how the model ranks the area.
      const occupants = new Set(here.filter(o => o.s.world === "world" &&
        Math.hypot(o.s.x - s.x, o.s.z - s.z) <= R_AREA).map(o => o.name));
      const ranked = occ.rank(t, s.x, s.z, R_AREA, names);
      // A name tied at (near) zero is not ranked, whatever order the sort left it in.
      const top = ranked.slice(0, occupants.size).filter(r => r.p >= 0.05).map(r => r.name);
      c.rankHit += top.filter(n => occupants.has(n)).length; c.rankN += occupants.size;
      for (const r of ranked) c.pairs.push([r.p, occupants.has(r.name) ? 1 : 0]);
    }
  }
  c.errs.sort((a, b) => a - b);
  // Calibration over 10 equal-width bins.
  const bins = Array.from({ length: 10 }, () => [0, 0, 0]);
  let brier = 0;
  for (const [p, y] of c.pairs) {
    const b = bins[Math.min(9, Math.floor(p * 10))]; b[0]++; b[1] += p; b[2] += y;
    brier += (p - y) * (p - y);
  }
  const ece = c.pairs.length ? bins.reduce((s, b) => s + (b[0] ? Math.abs(b[1] - b[2]) : 0), 0) / c.pairs.length : NaN;
  const pct = (a, b) => b ? +(100 * a / b).toFixed(1) : null;
  return {
    samples: c.n,
    precision32: pct(c.prec, c.n),
    estimated: pct(c.est, c.n),
    errP50: c.errs.length ? Math.round(c.errs[Math.floor(c.errs.length / 2)]) : null,
    found64: pct(c.found, c.n), missed64: pct(c.missed, c.n),
    rankedRecall: pct(c.rankHit, c.rankN),
    ece: +ece.toFixed(3), brier: c.pairs.length ? +(brier / c.pairs.length).toFixed(3) : null,
    reliability: bins.map(b => b[0] ? [b[0], +(b[1] / b[0]).toFixed(2), +(b[2] / b[0]).toFixed(2)] : [0]),
    overworldAsVisible: pct(c.visRight, c.visN),
    netherAsHidden: c.hidN ? pct(c.hidRight, c.hidN) : null, netherSamples: c.hidN,
    afterJump: c.jumpN ? { samples: c.jumpN, found64: pct(c.jumpFound, c.jumpN), precision32: pct(c.jumpPrec, c.jumpN) } : null,
    byActivity: Object.fromEntries(Object.entries(c.byAct).map(([k, v]) => [k, { n: v.n, prec: pct(v.prec, v.n), found: pct(v.found, v.n) }])),
    /* Moving players are a different regime: walking covers 130 blocks per
       30 s step and a render lands 0-60 s after its tick, so the same render
       is consistent with places 100+ blocks apart. Reported apart so a change
       to either regime is visible. */
    still: (() => { const s = Object.entries(c.byAct).filter(([k]) => !/walk|sprint|run|teleport|nether/.test(k)).map(([, v]) => v);
      const n = s.reduce((a, v) => a + v.n, 0); return { n, prec: pct(s.reduce((a, v) => a + v.prec, 0), n), found: pct(s.reduce((a, v) => a + v.found, 0), n) }; })(),
    moving: (() => { const s = Object.entries(c.byAct).filter(([k]) => /walk|sprint|run/.test(k)).map(([, v]) => v);
      const n = s.reduce((a, v) => a + v.n, 0); return { n, prec: pct(s.reduce((a, v) => a + v.prec, 0), n), found: pct(s.reduce((a, v) => a + v.found, 0), n) }; })(),
    perPlayer: Object.fromEntries(Object.entries(c.perPlayer).map(([k, v]) => [k, { n: v.n, prec: pct(v.prec, v.n), found: pct(v.found, v.n), missed: pct(v.missed, v.n) }])),
    rates: occ.episodes ? occ.episodes.map(e => e.rates) : undefined,
    buildSec
  };
}

function parseSet(args) {
  const set = {};
  args.forEach((a, i) => {
    if (a !== "--set") return;
    const [k, v] = args[i + 1].split("=");
    set[k] = v.startsWith("[") ? JSON.parse(v) : isNaN(Number(v)) ? v : Number(v);
  });
  return set;
}

function main() {
  const args = process.argv.slice(2);
  const arg = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
  const slot = arg("--run", "suite");
  const only = arg("--scenario", null);
  const opts = { model: arg("--model", "occupancy"), set: parseSet(args) };
  const runsDir = path.join(TESTBED, "run", slot, "runs");
  const scenarios = (only ? [only] : fs.readdirSync(runsDir)).filter(s =>
    fs.existsSync(path.join(runsDir, s, "harness", "truth.csv")) && fs.existsSync(path.join(runsDir, s, "data", "chunks.csv")));
  const DV = loadPipeline();
  const report = {};
  for (const s of scenarios) {
    report[s] = scoreRun(DV, path.join(runsDir, s), opts);
    const r = report[s];
    console.log(`${s.padEnd(18)} n=${String(r.samples).padStart(4)}  prec32 ${String(r.precision32).padStart(5)}%  ` +
      `p50 ${String(r.errP50).padStart(5)}b  found64 ${String(r.found64).padStart(5)}%  missed ${String(r.missed64).padStart(5)}%  ` +
      `ranked ${String(r.rankedRecall).padStart(5)}%  ECE ${r.ece}  nether ${r.netherAsHidden === null ? "-" : r.netherAsHidden + "%"}` +
      `${r.afterJump ? `  afterJump found ${r.afterJump.found64}% prec ${r.afterJump.precision32}%` : ""}  ${r.buildSec.toFixed(1)}s`);
  }
  if (args.includes("--json")) console.log(JSON.stringify(report, null, 2));
  const out = arg("--out", null);
  if (out) fs.writeFileSync(out, JSON.stringify({ slot, opts, report }, null, 2));
}

if (require.main === module) main();
module.exports = { loadPipeline, buildModel, scoreRun };
