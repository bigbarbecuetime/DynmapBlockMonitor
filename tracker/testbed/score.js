#!/usr/bin/env node
/* ============================================================================
   score.js -- what the tracker got right, measured against players whose
   positions were never in doubt.

   The production scorer (tools/calibrate.js) checks 21 positions a human typed
   in from memory. This checks every second of every scripted player, which is
   four orders of magnitude more evidence and, more importantly, evidence about
   the cases nobody thought to write down: standing still, two players in one
   disc, a join in the middle of somebody else's walk.

   FOUR NUMBERS, because they fail independently and a single score would hide
   which one moved:

     placement   how far the estimated position is from where the player
                 actually was, at every moment a track has an estimate.
     attribution how much of the estimated track-time is labelled with the
                 right name -- scored only where the model committed to a name,
                 and reported alongside how often it committed at all.
     presence    how well the number of live tracks matches the number of
                 players actually online and MOVING (a standing player emits
                 nothing, so counting them as missed would be scoring the
                 signal, not the model).
     crossings   scripted teleports and nether trips found, against invented
                 ones.

   Everything is built through the real pipeline: the same model.js and infer.js
   the viewer runs, on the CSVs the real tracker.py wrote.
   ========================================================================= */

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const TESTBED = __dirname;
const VIEWER = path.resolve(TESTBED, "..", "viewer", "js");

function loadPipeline(inferOverride) {
  const ctx = { window: {}, console: { log() {} } };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const f of ["csv.js", "model.js", "infer.js", "timeline.js"]) {
    const override = process.argv.indexOf('--infer');
    const inferSource = inferOverride || (override >= 0 ? process.argv[override + 1] : null);
    const oldModel = inferSource ? path.join(path.dirname(path.resolve(inferSource)), 'model.js') : null;
    const source = f === 'infer.js' && inferSource ? path.resolve(inferSource)
      : f === 'model.js' && oldModel && fs.existsSync(oldModel) ? oldModel : path.join(VIEWER, f);
    vm.runInContext(fs.readFileSync(source, "utf8"), ctx, { filename: f });
  }
  return ctx.window.DV;
}

/* ---- ground truth -------------------------------------------------------- */

/** truth.csv -> per-player sorted samples, one a second. */
function readTruth(file) {
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(l => l.trim());
  const head = lines.shift().split(",");
  const col = Object.fromEntries(head.map((h, i) => [h.trim(), i]));
  const byPlayer = new Map();
  for (const line of lines) {
    const c = line.split(",");
    const ms = Date.parse(c[col.time]);
    if (!isFinite(ms)) continue;
    const name = c[col.player];
    if (!byPlayer.has(name)) byPlayer.set(name, []);
    byPlayer.get(name).push({
      ms, world: c[col.world],
      x: parseFloat(c[col.x]), y: parseFloat(c[col.y]), z: parseFloat(c[col.z]),
      activity: (c[col.activity] || "").trim()
    });
  }
  for (const list of byPlayer.values()) list.sort((a, b) => a.ms - b.ms);
  return byPlayer;
}

function readEvents(file) {
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(l => l.trim());
  lines.shift();
  return lines.map(l => {
    const c = l.split(",");
    return { ms: Date.parse(c[0]), player: c[1], event: c[2], detail: c[3] || "" };
  }).filter(e => isFinite(e.ms));
}

/** Where a player really was at an instant, interpolated between samples.
    Returns null outside their session, or while they were in another world --
    an overworld estimate cannot be scored against a nether position. */
function truthAt(samples, ms, world) {
  if (!samples.length) return null;
  if (ms < samples[0].ms - 2000 || ms > samples[samples.length - 1].ms + 2000) return null;
  let lo = 0, hi = samples.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].ms < ms) lo = mid + 1; else hi = mid;
  }
  const b = samples[lo], a = samples[Math.max(0, lo - 1)];
  if (b.ms - a.ms > 2500) {
    if (Math.abs(ms - a.ms) <= 1500 && (!world || a.world === world)) return a;
    if (Math.abs(ms - b.ms) <= 1500 && (!world || b.world === world)) return b;
    return null; // a disconnected player is not moving between their sessions
  }
  if (world && b.world !== world && a.world !== world) return null;
  if (b.ms === a.ms) return b;
  const f = Math.max(0, Math.min(1, (ms - a.ms) / (b.ms - a.ms)));
  if (a.world !== b.world) {
    const s = f < 0.5 ? a : b;
    return !world || s.world === world ? s : null;
  }
  return { ms, world: b.world, activity: f < 0.5 ? a.activity : b.activity,
           x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f };
}

/* ---- the four measures --------------------------------------------------- */

function percentile(sorted, p) {
  if (!sorted.length) return NaN;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * p)));
  return sorted[i];
}

/** Placement: for every track point, the distance to the nearest player who
    was actually online then. Nearest rather than the attributed one on purpose
    -- this measures the POSITION estimate, and blaming it for an attribution
    mistake would conflate two separate failures. */
function scorePlacement(tracks, truth, opts) {
  const errs = [];
  const perActivity = new Map();
  for (const tr of tracks) {
    for (const p of tr.points) {
      let best = null, bestD = Infinity, bestWho = null;
      for (const [name, samples] of truth) {
        const t = truthAt(samples, p.ms, "world");
        if (!t) continue;
        const d = Math.hypot(t.x - p.tx, t.z - p.tz);
        if (d < bestD) { bestD = d; best = t; bestWho = name; }
      }
      if (!best) continue;
      errs.push(bestD);
      const key = best.activity || "unknown";
      if (!perActivity.has(key)) perActivity.set(key, []);
      perActivity.get(key).push(bestD);
    }
  }
  errs.sort((a, b) => a - b);
  const byActivity = {};
  for (const [k, v] of perActivity) {
    v.sort((a, b) => a - b);
    byActivity[k] = { n: v.length, p50: Math.round(percentile(v, 0.5)), p90: Math.round(percentile(v, 0.9)) };
  }
  return {
    points: errs.length,
    p50: Math.round(percentile(errs, 0.5)),
    p90: Math.round(percentile(errs, 0.9)),
    worst: Math.round(errs[errs.length - 1] || NaN),
    byActivity
  };
}

/** Attribution: of the track points the model put a name on, how many carry
    the name of the player who was actually nearest. Reported with the share it
    was willing to name at all, because a model that names nothing scores 100%
    on the first number and is useless. */
function scoreAttribution(tracks, truth) {
  let named = 0, right = 0, total = 0, confident = 0, confidentRight = 0;
  for (const tr of tracks) {
    for (const p of tr.points) {
      let bestWho = null, bestD = Infinity;
      for (const [name, samples] of truth) {
        const t = truthAt(samples, p.ms, "world");
        if (!t) continue;
        const d = Math.hypot(t.x - p.tx, t.z - p.tz);
        if (d < bestD) { bestD = d; bestWho = name; }
      }
      if (!bestWho) continue;
      total++;
      if (!tr.player) continue;
      named++;
      if (tr.player === bestWho) right++;
      if (tr.confident) { confident++; if (tr.player === bestWho) confidentRight++; }
    }
  }
  return {
    scored: total, named,
    namedShare: total ? +(named / total).toFixed(3) : 0,
    correct: named ? +(right / named).toFixed(3) : 0,
    confident, confidentCorrect: confident ? +(confidentRight / confident).toFixed(3) : 0
  };
}

/** Presence: live tracks against players who were actually online and moving.
    Sampled every 30s across the scripted window. */
function scorePresence(tracks, truth, fromMs, toMs) {
  let n = 0, exact = 0, sumErr = 0, over = 0, under = 0;
  for (let t = fromMs; t <= toMs; t += 30000) {
    let moving = 0;
    for (const [, samples] of truth) {
      const s = truthAt(samples, t, "world");
      if (!s) continue;
      // Standing still emits nothing a tracker could see, so it is not counted
      // as somebody the model failed to find.
      if (s.activity === "standing" || s.activity === "idle" || s.activity === "offline") continue;
      moving++;
    }
    let live = 0;
    for (const tr of tracks) if (tr.startMs <= t && tr.lastMs >= t) live++;
    n++;
    sumErr += Math.abs(live - moving);
    if (live === moving) exact++;
    else if (live > moving) over++; else under++;
  }
  return n ? {
    samples: n, exact: +(exact / n).toFixed(3), meanAbsErr: +(sumErr / n).toFixed(2),
    over: +(over / n).toFixed(3), under: +(under / n).toFixed(3)
  } : null;
}

/**
 * Crossing detection with exact identity and one-to-one maximum matching.
 * The legacy 180s timing tolerance remains explicit. This is not a test of
 * mechanism or portal endpoint accuracy; scripted nether legs can span worlds.
 * Protocol: docs/research/2026-10-19-tracker-accuracy.md.
 */
function scoreCrossings(events, truthEvents) {
  const jumps = truthEvents.filter(e => e.event === "teleport" || e.event === "nether");
  const toleranceMs = 180000;
  function match(requirePlayer) {
    const owner = new Array(events.length).fill(-1);
    function augment(i, seen) {
      for (let j = 0; j < events.length; j++) {
        const e = events[j], actual = jumps[i];
        if (seen.has(j) || !Number.isFinite(e.ms) || !Number.isFinite(actual.ms) ||
            Math.abs(e.ms - actual.ms) > toleranceMs ||
            (requirePlayer && (!actual.player || e.player !== actual.player))) continue;
        seen.add(j);
        if (owner[j] < 0 || augment(owner[j], seen)) {
          owner[j] = i; return true;
        }
      }
      return false;
    }
    let count = 0;
    for (let i = 0; i < jumps.length; i++) if (augment(i, new Set())) count++;
    return count;
  }
  const found = match(true);
  return {
    scripted:jumps.length, found,
    recall:jumps.length ? found / jumps.length : null,
    precision:events.length ? found / events.length : null,
    reported:events.length, spurious:events.length-found,
    missed:jumps.length-found, timeOnlyFound:match(false), toleranceMs,
    scope:"Exact player and timing only; mechanism and endpoint accuracy not established"
  };
}

/* ---- run ------------------------------------------------------------------ */

function main() {
  const args = process.argv.slice(2);
  const nameIdx = args.indexOf("--run");
  const runName = nameIdx >= 0 ? args[nameIdx + 1] : "plains";
  const sIdx = args.indexOf("--scenario");
  const scenario = sIdx >= 0 ? args[sIdx + 1] : null;
  // run/<world>/runs/<scenario>/ when a scenario is named, so two runs on
  // one world cannot overwrite each other's measurements.
  const runDir = scenario ? path.join(TESTBED, "run", runName, "runs", scenario)
                          : path.join(TESTBED, "run", runName);
  const dataDir = path.join(runDir, "data");
  const truthFile = path.join(runDir, "harness", "truth.csv");
  if (!fs.existsSync(truthFile)) throw new Error("no truth.csv -- run the scenario first");

  const DV = loadPipeline();
  /* --delay <ms> forces the render-delay correction instead of letting the
     model estimate it. That is how the estimate gets held to account: the
     testbed can measure the true delay (analyze_delay.js), so scoring at the
     truth says how much of the error is the estimator's fault and how much is
     everything else. */
  const dIdx = args.indexOf("--delay");
  const buildOpts = dIdx >= 0 ? { renderDelayMs: Number(args[dIdx + 1]) } : {};
  const blockFile = path.join(dataDir, 'block_changes.csv');
  buildOpts.blockChangeRows = fs.existsSync(blockFile) ? DV.csv.parse(fs.readFileSync(blockFile, 'utf8')).rows : [];
  const feedFile = path.join(dataDir, 'feed_events.csv');
  buildOpts.feedEventRows = fs.existsSync(feedFile) ? DV.csv.parse(fs.readFileSync(feedFile, 'utf8')).rows : [];
  const model = DV.model.build(
    DV.csv.parse(fs.readFileSync(path.join(dataDir, "chunks.csv"), "utf8")).rows,
    DV.csv.parse(fs.readFileSync(path.join(dataDir, "players.csv"), "utf8")).rows,
    buildOpts);
  const tracks = DV.infer.buildTracks(model, {});
  if (args.includes('--details')) console.log(JSON.stringify(tracks.map(t => ({id: t.id, player: t.player,
    candidates: t.candidates, viable: t.viable, why: t.attribution, start: new Date(t.startMs).toISOString(),
    end: new Date(t.lastMs).toISOString(), points: t.points.map(p => [new Date(p.ms).toISOString().slice(11,19),Math.round(p.tx),Math.round(p.tz),p.roster])})), null, 2));
  const events = DV.infer.linkEvents(tracks, model, {});

  const truth = readTruth(truthFile);
  const truthEvents = readEvents(path.join(runDir, "harness", "truth_events.csv"));
  const spans = [...truth.values()].flat();
  const fromMs = Math.min(...spans.map(s => s.ms));
  const toMs = Math.max(...spans.map(s => s.ms));

  const report = {
    run: runName,
    window: new Date(fromMs).toISOString() + " .. " + new Date(toMs).toISOString(),
    minutes: +((toMs - fromMs) / 60000).toFixed(1),
    players: [...truth.keys()],
    tiles: model.tiles.length,
    renderDelaySec: Math.round(model.renderDelayMs / 1000),
    skewSec: Math.round(model.skew.ms / 1000),
    tracks: tracks.length,
    placement: scorePlacement(tracks, truth, {}),
    attribution: scoreAttribution(tracks, truth),
    presence: scorePresence(tracks, truth, fromMs, toMs),
    crossings: scoreCrossings(events, truthEvents)
  };

  const out = path.join(runDir, "score.json");
  fs.writeFileSync(out, JSON.stringify(report, null, 2));
  print(report);
  console.log("\nwritten to " + out);
}

function print(r) {
  console.log(`run ${r.run}  ${r.minutes} min  ${r.players.length} players  ${r.tiles} tiles`);
  console.log(`  render delay ${r.renderDelaySec}s   clock skew ${r.skewSec}s   tracks ${r.tracks}`);
  const p = r.placement;
  console.log(`  PLACEMENT   n=${p.points}  p50 ${p.p50}b  p90 ${p.p90}b  worst ${p.worst}b`);
  for (const [k, v] of Object.entries(p.byActivity)) {
    console.log(`                ${k.padEnd(10)} n=${String(v.n).padStart(4)}  p50 ${v.p50}b  p90 ${v.p90}b`);
  }
  const a = r.attribution;
  console.log(`  ATTRIBUTION named ${(a.namedShare * 100).toFixed(0)}% of ${a.scored} points, ` +
              `${(a.correct * 100).toFixed(0)}% of those correct ` +
              `(confident: ${a.confident}, ${(a.confidentCorrect * 100).toFixed(0)}% correct)`);
  const pr = r.presence;
  if (pr) console.log(`  PRESENCE    exact ${(pr.exact * 100).toFixed(0)}%  meanAbsErr ${pr.meanAbsErr}  ` +
                      `over ${(pr.over * 100).toFixed(0)}%  under ${(pr.under * 100).toFixed(0)}%`);
  const c = r.crossings;
  console.log(`  CROSSINGS   ${c.found}/${c.scripted} scripted found, ${c.reported} reported, ${c.spurious} unexplained`);
}

if (require.main === module) main();
module.exports = {loadPipeline, readTruth, readEvents, truthAt, scorePlacement, scoreAttribution, scorePresence, scoreCrossings};
