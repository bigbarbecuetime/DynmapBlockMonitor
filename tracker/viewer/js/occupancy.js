/* ============================================================================
   occupancy.js -- who is likely where, as probabilities, not as tracks.
   ----------------------------------------------------------------------------
   infer.js stitches renders into tracks and then has to hand each whole track
   to one name. That breaks exactly where it matters: two players near each
   other, joins that land in the same status poll, a nether trip. One wrong
   decision drags a whole history with it.

   This file answers a different question: for every online name and every
   30 s step, a probability distribution over chunks. "Who is in this area at
   this time" is then a ranked list -- each name's probability mass inside the
   area -- and nothing ever has to be assigned.

   TWO LAYERS.

   1. Chains (a factorial HMM, one chain per online name). State: VISIBLE at a
      chunk, or HIDDEN at a chunk (another dimension; the map only shows the
      overworld, as on elgeis -- the hidden layer keeps where they went in,
      spreads at nether speed, and lets them out anywhere, most likely near
      where they went in). Sensor, measured on the Purpur 26.3 test bed
      (renders by Chebyshev distance from the nearest true player): the
      simulation box (distance <= tickR) renders at rate lq per chunk-step, a
      fringe one chunk out at 0.4 lq, a faint tail a few chunks beyond, and the
      player's own building/mining renders the chunk they stand in and the ring
      round it. A chunk ticks once however many boxes cover it (union); edits
      add up. Renders arrive after a log-normal queue delay, so each one is
      spread over the steps its tick could have been in. Motion: stay, shuffle,
      walk, fly, a rare teleport anywhere (pearls into stasis chambers, /home,
      deaths), visible <-> hidden at the same chunk (portals).
      Fitting: a joint forward filter first (every chain steps through time
      together; a joiner gets first claim on the box that appears with it),
      then structured mean-field sweeps (each chain smoothed against the
      others' expected coverage), with the rates fitted by EM.

   2. Identity. A chain is fitted to one name's online time, but inside a group
      the chains are interchangeable: which name is on which chain is not
      something the renders say. So each step carries a probability matrix of
      name -> chain. Two chains that could be in the same place can swap names
      (rate ~ the overlap of their distributions); names joining (or leaving)
      in the same status poll are interchangeable; a leave pins the leaving name
      to the chain that ends. Forward and backward passes over those events,
      combined by Sinkhorn normalisation, give each name's distribution as a
      mixture of chains -- an honest "these five, about equally" for a crowd
      instead of five confident wrong answers.

   SCALE. The world is mostly empty, so each stretch of log is computed on
   separate grids around its clusters of renders (bases are islands; crossing
   between them is a teleport or a nether trip). A long stretch of continuous
   play is cut into fixed segments of the clock (segMs) computed in order,
   each handing its names' distributions and the identity matrix to the next;
   build({from, to}) computes only the stretches a view needs, and a cache
   keeps them. Results depend on the data only, never on what is being viewed.
   ========================================================================= */

window.DV = window.DV || {};

(function (DV) {
  "use strict";

  var DEFAULTS = {
    stepMs: 30000,
    tickR: 10,          // chunks: the simulation box (Purpur 26.3, simulation-distance 10)
    kernel: "box",      // "box": Purpur/26.x; "disc": Paper 1.21 random ticks (128-block disc, tickR 8)
    margin: 6,          // chunks of grid beyond the furthest render's box
    tau: 0.3,           // evidence temper: renders are bursty, not independent
    delayMedianMs: 50000, // render delay prior: log-normal median...
    delaySigma: 0.45,     // ... and log spread (p10/p90 ~ 28/89 s, as measured at clean logins)
    delayEM: true,        // re-estimate the delay per block of render time (see RENDERS AND THE QUEUE)
    delayCands: [5000, 15000, 30000, 50000, 80000, 120000, 180000, 270000, 400000, 600000, 900000],
    delayBlockMs: 120000, // render time per delay estimate
    delayJitter: 0.3,     // log spread of the delay around a candidate
    delayDrift: 0.03,     // chance per block the queue moves one candidate up or down
    delayFromJoins: false, // centre the delay prior on the run's join lags (see joinLagMs; off: a join's first render
                           // also waits for the first random tick, so it read 68 s where edits measured 20-47 s)
    lb: 2e-5, lq: 0.004, lr: 0.002, lt: 0.0002, le: 0.8, le1: 0.1,
    tailRings: 3,       // rings beyond the fringe that still render a little (lt): chunk loads past the box, neighbour tiles
    lrRatio: 0.4,       // fringe rate as a fraction of lq (0: fit freely)
    ltRatio: 0.04,      // tail rate as a fraction of lq (0: fit freely)
    working: 0.3,       // share of steps a player spends building/mining
    couple: 0.8,        // how much of the other chains' coverage counts as explaining a render
                        // (lower keeps groups together but pulls quiet players onto busy bases)
    sensorMap: true,    // learn a per-chunk render rate (see SENSOR MAP)
    sensorPrior: 3,     // expected renders of evidence before a chunk's own rate counts
    sensorPool: 0.25,   // weight of the 8 neighbouring chunks in a chunk's rate
    // motion mixture per step: [radius in chunks, share of the visible mass]
    move: [[0, 0.50], [1, 0.30], [5, 0.15], [24, 0.05]],
    teleport: 0.001,    // visible -> anywhere visible
    firstTeleport: 1e-9, // ... in the first (joint) sweep
    enter: 0.004,       // visible -> hidden at the same chunk
    exit: 0.06,         // hidden -> visible near the hidden position
    hiddenSpread: 24,   // chunks per step the hidden layer diffuses (nether walking is 8x)
    portals: null,      // [[x, z], ...] known portals, overworld blocks (see PORTALS)
    portalReach: 2,     // chunks round a portal counted as "at" it
    enterPortal: 0.2, enterAway: 0.0005, exitPortal: 0.5, exitAway: 0.005, portalHiddenCost: 0,
    hiddenLoginShare: 0.05,
    hiddenCost: 0.6,    // nats per step charged for being hidden rather than visible somewhere explained
    solo: {             // settings for a stretch with one name online (see runSegment)
      velocity: true, delayJitter: 0.15,
      delayCands: [5000, 15000, 25000, 35000, 45000, 55000, 65000, 75000, 90000, 110000, 135000, 180000, 270000, 400000, 600000, 900000]
    },
    velocity: false,    // carry a walking heading (see HEADINGS); ~1.6x the work
    velStep: 8,         // chunks per step while walking (4.3 blocks/s x 30 s)
    velBlur: 2,         // speed and angle spread of a heading, chunks
    velGo: 0.05,        // still -> walking, per step
    velStop: 0.15,      // walking -> still, per step
    velTurn: 0.1,       // walking -> a neighbouring heading, per step
    relogin: 0.15,      // share of a returning login prior that is uniform
    tailSteps: 1,       // steps a name's box may still render after a logout
    headSteps: 1,       // ...and before its login: the status poll and the delay's spread can put a joiner's first ticks a step early
    sweeps: 5,
    reverseStart: "auto", // time-reversed first sweep: "auto" (joins more crowded than leaves), true (fit both, keep the better score), false
    closeJoinMs: 90000,   // joins this close are ones the render delay cannot separate
    emSweeps: 3,
    swap: 0.5,          // identity swap rate between two fully overlapping chains, per step
    joinWindowSteps: 1, // joins (leaves) this close are interchangeable
    joinGraceSteps: 3,  // steps after a join (about the render delay) a joiner keeps first claim on new boxes
    gapMs: 600000,      // nobody online this long splits the log into episodes
    segMs: 7200000,     // long episodes are computed in fixed 2 h segments of the clock...
    ctxMs: 1800000,     // ... each smoothed with 30 min of what comes after it
    supportMass: 1e-4,  // cells of a belief below this are left out of its coverage footprint
    keepFiltered: false // debugging: keep the joint forward filter's beliefs
  };

  /* ---- grid helpers ---------------------------------------------------- */

  // Summed-area table of f (W x H) into s ((W+1) x (H+1)).
  function sat(f, W, H, s) {
    var W1 = W + 1, x, z, row;
    for (x = 0; x <= W; x++) s[x] = 0;
    for (z = 0; z < H; z++) {
      row = 0;
      s[(z + 1) * W1] = 0;
      for (x = 0; x < W; x++) {
        row += f[z * W + x];
        s[(z + 1) * W1 + x + 1] = s[z * W1 + x + 1] + row;
      }
    }
  }

  // out[c] = sum of f over the (2r+1)^2 window around c, clipped to the grid.
  function boxQuery(s, W, H, r, out) {
    var W1 = W + 1, x, z, x0, x1, z0, z1;
    for (z = 0; z < H; z++) {
      z0 = z - r < 0 ? 0 : z - r; z1 = z + r + 1 > H ? H : z + r + 1;
      for (x = 0; x < W; x++) {
        x0 = x - r < 0 ? 0 : x - r; x1 = x + r + 1 > W ? W : x + r + 1;
        out[z * W + x] = s[z1 * W1 + x1] - s[z0 * W1 + x1] - s[z1 * W1 + x0] + s[z0 * W1 + x0];
      }
    }
  }
  function boxSum(f, W, H, r, s, out) { sat(f, W, H, s); boxQuery(s, W, H, r, out); }

  /* out[c] = sum of f over chunks whose centre is within r chunks of c's centre
     (Paper 1.21.x random ticks: a 128-block disc = r 8). Row prefix sums, one
     span per row of the disc. */
  function discSum(f, W, H, r, rows, out) {
    var W1 = W + 1, x, z, dz;
    for (z = 0; z < H; z++) {
      rows[z * W1] = 0;
      for (x = 0; x < W; x++) rows[z * W1 + x + 1] = rows[z * W1 + x] + f[z * W + x];
    }
    var half = [];
    for (dz = -r; dz <= r; dz++) half.push(Math.floor(Math.sqrt(r * r - dz * dz)));
    for (z = 0; z < H; z++) {
      for (x = 0; x < W; x++) {
        var t = 0;
        for (dz = -r; dz <= r; dz++) {
          var zz = z + dz;
          if (zz < 0 || zz >= H) continue;
          var w = half[dz + r], x0 = x - w < 0 ? 0 : x - w, x1 = x + w + 1 > W ? W : x + w + 1;
          t += rows[zz * W1 + x1] - rows[zz * W1 + x0];
        }
        out[z * W + x] = t;
      }
    }
  }
  function discArea(r) { var a = 0; for (var dz = -r; dz <= r; dz++) a += 2 * Math.floor(Math.sqrt(r * r - dz * dz)) + 1; return a; }

  function sum(a) { var t = 0; for (var i = 0; i < a.length; i++) t += a[i]; return t; }
  function hitProb(r) { return 1 - Math.exp(-r); }
  function normCdf(x) {
    var t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
    var y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x / 2);
    return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
  }

  /* ---- space: one or more rectangular grids of chunks --------------------- */

  /* The chunks a stretch of log can say anything about: the boxes round its
     renders. Renders are grouped into clusters (anything within `link` chunks
     of each other), each cluster gets its own grid padded by `pad`, and grids
     that come close are merged. Every array in the model is indexed over the
     union, block after block; neighbourhood sums run inside each block. */
  function makeSpace(chunks, pad, link) {
    var cells = new Map();
    for (var i = 0; i < chunks.length; i += 2) {
      var cx = Math.floor(chunks[i] / link), cz = Math.floor(chunks[i + 1] / link), key = cx + "," + cz;
      var b = cells.get(key);
      if (!b) cells.set(key, { cx: cx, cz: cz, x0: chunks[i], x1: chunks[i], z0: chunks[i + 1], z1: chunks[i + 1], id: -1 });
      else { b.x0 = Math.min(b.x0, chunks[i]); b.x1 = Math.max(b.x1, chunks[i]); b.z0 = Math.min(b.z0, chunks[i + 1]); b.z1 = Math.max(b.z1, chunks[i + 1]); }
    }
    // Connected coarse cells (8-neighbourhood) -> clusters.
    var clusters = [];
    cells.forEach(function (c) {
      if (c.id >= 0) return;
      var stack = [c], box = { x0: c.x0, x1: c.x1, z0: c.z0, z1: c.z1 };
      c.id = clusters.length;
      while (stack.length) {
        var q = stack.pop();
        box.x0 = Math.min(box.x0, q.x0); box.x1 = Math.max(box.x1, q.x1); box.z0 = Math.min(box.z0, q.z0); box.z1 = Math.max(box.z1, q.z1);
        for (var dx = -1; dx <= 1; dx++) for (var dz = -1; dz <= 1; dz++) {
          var n = cells.get((q.cx + dx) + "," + (q.cz + dz));
          if (n && n.id < 0) { n.id = c.id; stack.push(n); }
        }
      }
      clusters.push(box);
    });
    if (!clusters.length) clusters.push({ x0: 0, x1: 0, z0: 0, z1: 0 });
    var rects = clusters.map(function (b) { return { x0: b.x0 - pad, z0: b.z0 - pad, x1: b.x1 + pad, z1: b.z1 + pad }; });
    // Merge rectangles that overlap or nearly touch, until none do.
    for (var merged = true; merged;) {
      merged = false;
      for (var a = 0; a < rects.length && !merged; a++) for (var c2 = a + 1; c2 < rects.length && !merged; c2++) {
        var A = rects[a], B = rects[c2];
        if (A.x0 <= B.x1 + 2 && B.x0 <= A.x1 + 2 && A.z0 <= B.z1 + 2 && B.z0 <= A.z1 + 2) {
          rects[a] = { x0: Math.min(A.x0, B.x0), z0: Math.min(A.z0, B.z0), x1: Math.max(A.x1, B.x1), z1: Math.max(A.z1, B.z1) };
          rects.splice(c2, 1); merged = true;
        }
      }
    }
    var blocks = [], off = 0, maxW1H1 = 0;
    rects.forEach(function (r) {
      var W = r.x1 - r.x0 + 1, H = r.z1 - r.z0 + 1;
      blocks.push({ x0: r.x0, z0: r.z0, W: W, H: H, off: off, n: W * H });
      off += W * H;
      maxW1H1 = Math.max(maxW1H1, (W + 1) * (H + 1));
    });
    var N = off, cellX = new Int32Array(N), cellZ = new Int32Array(N);
    blocks.forEach(function (b) {
      for (var z = 0; z < b.H; z++) for (var x = 0; x < b.W; x++) { cellX[b.off + z * b.W + x] = b.x0 + x; cellZ[b.off + z * b.W + x] = b.z0 + z; }
    });
    var scratch = new Float64Array(maxW1H1), tmp = new Float64Array(N);
    function index(cx, cz) {
      for (var i = 0; i < blocks.length; i++) {
        var b = blocks[i];
        if (cx >= b.x0 && cz >= b.z0 && cx < b.x0 + b.W && cz < b.z0 + b.H) return b.off + (cz - b.z0) * b.W + (cx - b.x0);
      }
      return -1;
    }
    function each(f, out, fn) {
      for (var i = 0; i < blocks.length; i++) {
        var b = blocks[i];
        fn(f.subarray(b.off, b.off + b.n), b, out.subarray(b.off, b.off + b.n));
      }
    }
    var sp = {
      blocks: blocks, N: N, cellX: cellX, cellZ: cellZ, index: index,
      box: function (f, r, out) { each(f, out, function (fb, b, ob) { boxSum(fb, b.W, b.H, r, scratch, ob); }); },
      disc: function (f, r, out) { each(f, out, function (fb, b, ob) { discSum(fb, b.W, b.H, r, scratch, ob); }); },
      /* Box blur that is its own transpose: window sum over the full window
         area. Mass leaking off a grid edge is lost and renormalised away; grids
         are padded beyond every render, so nothing real sits at an edge. */
      blurAdd: function (f, r, w, out) {
        if (r === 0) { for (var i = 0; i < N; i++) out[i] += w * f[i]; return; }
        sp.box(f, r, tmp);
        var k = w / ((2 * r + 1) * (2 * r + 1));
        for (var j = 0; j < N; j++) out[j] += k * tmp[j];
      }
    };
    return sp;
  }

  /* ---- episodes, segments, sessions -------------------------------------- */

  function sessionsOf(model) {
    var spans = DV.infer.onlineSpans(model.snapshots, model.feedEvents);
    var out = [];
    spans.forEach(function (list, name) {
      list.forEach(function (sp) {
        var end = isFinite(sp[1]) ? sp[1] : model.bounds.maxMs;
        if (end > sp[0]) out.push({ name: name, startMs: sp[0], endMs: end });
      });
    });
    return out.sort(function (a, b) { return a.startMs - b.startMs; });
  }

  function episodesOf(sessions, gapMs) {
    var eps = [], cur = null;
    sessions.forEach(function (s) {
      if (cur && s.startMs <= cur.endMs + gapMs) {
        cur.sessions.push(s);
        if (s.endMs > cur.endMs) cur.endMs = s.endMs;
      } else {
        cur = { startMs: s.startMs, endMs: s.endMs, sessions: [s] };
        eps.push(cur);
      }
    });
    return eps;
  }

  /* An episode's segments: whole, if it is short; otherwise the fixed segMs
     blocks of the clock it overlaps. Each segment is computed from its start
     to its end plus ctxMs of what follows (for smoothing), starting from the
     previous segment's beliefs at its start. */
  function segmentsOf(ep, o) {
    if (ep.endMs - ep.startMs <= o.segMs + o.ctxMs) return [{ coreStart: ep.startMs - o.stepMs * 2, coreEnd: ep.endMs + o.stepMs * 4, runStart: ep.startMs, runEnd: ep.endMs }];
    var out = [], first = Math.floor(ep.startMs / o.segMs) * o.segMs;
    for (var a = first; a < ep.endMs; a += o.segMs) {
      out.push({
        coreStart: a === first ? ep.startMs - o.stepMs * 2 : a, coreEnd: a + o.segMs >= ep.endMs ? ep.endMs + o.stepMs * 4 : a + o.segMs,
        runStart: Math.max(a, ep.startMs), runEnd: Math.min(a + o.segMs + o.ctxMs, ep.endMs)
      });
    }
    return out;
  }

  /* ---- identity: doubly-stochastic name -> chain matrices ----------------- */

  function sinkhorn(Mx, idx, iters) {
    for (var it = 0; it < iters; it++) {
      idx.forEach(function (i) {
        var s = 0; idx.forEach(function (j) { s += Mx[i][j]; });
        if (s > 0) idx.forEach(function (j) { Mx[i][j] /= s; });
      });
      idx.forEach(function (j) {
        var s = 0; idx.forEach(function (i) { s += Mx[i][j]; });
        if (s > 0) idx.forEach(function (i) { Mx[i][j] /= s; });
      });
    }
  }
  function zeros(P) { var m = []; for (var i = 0; i < P; i++) m.push(new Float64Array(P)); return m; }
  function copyM(M) { return M.map(function (r) { return Float64Array.from(r); }); }

  /* Applies "these slots are interchangeable": every name's weight on any of
     the slots in g is spread evenly over g. */
  function mixGroup(F, g, P) {
    if (g.length < 2) return;
    for (var i = 0; i < P; i++) {
      var s = 0; g.forEach(function (j) { s += F[i][j]; });
      g.forEach(function (j) { F[i][j] = s / g.length; });
    }
  }
  /* Conditions on "the names in g are on the slots in g" (a join or leave
     observed together): weight crossing the group boundary is impossible. */
  function pinGroup(F, g, alive, P) {
    var inG = new Uint8Array(P);
    g.forEach(function (j) { inG[j] = 1; });
    for (var i = 0; i < P; i++) for (var j = 0; j < P; j++) if (alive[i] && alive[j] && inG[i] !== inG[j]) F[i][j] = 0;
    g.forEach(function (i) {
      var s = 0; g.forEach(function (j) { s += F[i][j]; });
      if (!(s > 0)) g.forEach(function (j) { F[i][j] = 1 / g.length; });
    });
  }

  /* initial: the previous segment's name -> chain matrix for names carried
     over (their chains continue, so the uncertainty about who is who does too). */
  function identityLayer(names, T, overlap, o, initial) {
    var P = names.length, st, i, j;
    function alive(t) { var a = new Uint8Array(P); for (var k = 0; k < P; k++) a[k] = t >= 0 && t < T && names[k].emit[t] ? 1 : 0; return a; }
    function starts(t) { return names.map(function (p, k) { return p.emit[t] && (t === 0 || !p.emit[t - 1]) && !(t === 0 && p.carried) ? k : -1; }).filter(function (k) { return k >= 0; }); }
    function ends(t) { return names.map(function (p, k) { return p.emit[t] && (t === T - 1 ? !p.runsOn : !p.emit[t + 1]) ? k : -1; }).filter(function (k) { return k >= 0; }); }
    // Groups of starts (ends) within the window of each other.
    function groupsNear(fn, t, dir) {
      var here = fn(t), near = here.slice();
      for (var d = 1; d <= o.joinWindowSteps; d++) fn(t - d * dir).forEach(function (k) { if (near.indexOf(k) < 0) near.push(k); });
      return { here: here, group: near };
    }
    function swapMatrix(t, a) {
      var M = zeros(P), rowOut = new Float64Array(P);
      for (i = 0; i < P; i++) M[i][i] = 1;
      for (i = 0; i < P; i++) for (j = i + 1; j < P; j++) {
        if (!a[i] || !a[j]) continue;
        var mu = o.swap * overlap(i, j, t);
        M[i][j] = mu; M[j][i] = mu; rowOut[i] += mu; rowOut[j] += mu;
      }
      var mx = 0; for (i = 0; i < P; i++) if (rowOut[i] > mx) mx = rowOut[i];
      var scale = mx > 0.75 ? 0.75 / mx : 1;
      for (i = 0; i < P; i++) for (j = 0; j < P; j++) if (i !== j) M[i][j] *= scale;
      for (i = 0; i < P; i++) M[i][i] = 1 - rowOut[i] * scale;
      return M;
    }
    function mul(F, M) {   // F <- F M
      var out = zeros(P);
      for (i = 0; i < P; i++) for (var k = 0; k < P; k++) {
        if (!F[i][k]) continue;
        for (j = 0; j < P; j++) if (M[k][j]) out[i][j] += F[i][k] * M[k][j];
      }
      return out;
    }
    function aliveIdx(a) { var l = []; for (var k = 0; k < P; k++) if (a[k]) l.push(k); return l; }
    var swaps = new Array(T);
    for (st = 0; st < T; st++) swaps[st] = swapMatrix(st, alive(st));

    // Forward: a fresh slot is its own name; joins together mix; leaves pin.
    var Fw = new Array(T), F = initial ? copyM(initial) : zeros(P);
    // A chain carried over from the previous segment with no matrix row is its own name.
    names.forEach(function (p, k) { if (p.carried && !F[k].some(function (x) { return x > 0; })) F[k][k] = 1; });
    for (st = 0; st < T; st++) {
      var a = alive(st);
      if (st > 0) F = mul(F, swaps[st]);
      var js = groupsNear(starts, st, 1);
      js.here.forEach(function (k) { for (var q = 0; q < P; q++) { F[k][q] = 0; F[q][k] = 0; } F[k][k] = 1; });
      if (js.here.length) mixGroup(F, js.group.filter(function (k) { return a[k]; }), P);
      if (ends(st).length) pinGroup(F, groupsNear(ends, st, -1).group.filter(function (q) { return a[q]; }), a, P);
      for (i = 0; i < P; i++) if (!a[i]) for (j = 0; j < P; j++) { F[i][j] = 0; F[j][i] = 0; }
      sinkhorn(F, aliveIdx(a), 4);
      Fw[st] = copyM(F);
    }
    // Backward: the same, with time reversed (leaves create, joins pin).
    var B = zeros(P), G = new Array(T);
    for (st = T - 1; st >= 0; st--) {
      var a2 = alive(st);
      if (st < T - 1) B = mul(B, swaps[st + 1]);
      if (st === T - 1) for (i = 0; i < P; i++) if (a2[i]) for (j = 0; j < P; j++) if (a2[j]) B[i][j] = 1;
      var es = groupsNear(ends, st, -1);
      es.here.forEach(function (k) { for (var q = 0; q < P; q++) { B[k][q] = 0; B[q][k] = 0; } B[k][k] = 1; });
      if (es.here.length) mixGroup(B, es.group.filter(function (k) { return a2[k]; }), P);
      if (starts(st).length) pinGroup(B, groupsNear(starts, st, 1).group.filter(function (q) { return a2[q]; }), a2, P);
      for (i = 0; i < P; i++) if (!a2[i]) for (j = 0; j < P; j++) { B[i][j] = 0; B[j][i] = 0; }
      var idx = aliveIdx(a2);
      sinkhorn(B, idx, 4);
      var Gm = zeros(P);
      idx.forEach(function (r) { idx.forEach(function (c) { Gm[r][c] = Fw[st][r][c] * B[r][c] + 1e-12; }); });
      sinkhorn(Gm, idx, 30);
      G[st] = Gm;
    }
    return G;
  }

  /* ---- one run (an episode, or one segment of a long one) ----------------- */

  function runSegment(model, sessions, seg, o, carry) {
    /* One name: nobody to mistake them for, so the finer delay grid and the
       walking headings only add (g1 58 -> 79% within 32 blocks). With several
       names they made identities swap around joins and sprints, and cost 1.6x. */
    var who = new Set();
    sessions.forEach(function (ss) { if (ss.endMs >= seg.runStart && ss.startMs <= seg.runEnd) who.add(ss.name); });
    if (o.solo && who.size <= 1) o = Object.assign({}, o, o.solo);
    var step = o.stepMs, R = o.tickR, RT = R + 1 + o.tailRings;
    var t0 = Math.floor(seg.runStart / step) * step - (carry ? 0 : step);
    var T = Math.ceil((seg.runEnd - t0) / step) + o.tailSteps + 2;

    /* RENDERS AND THE QUEUE. A render happens a queue delay after the tick
       that caused it, and that delay is not one number: an idle Dynmap draws a
       tile in seconds, and one busy area (on the test bed, a base rendering
       60-90 tiles a minute) backs the queue up so that everyone else's renders
       arrive minutes late -- one player's area was still rendering four minutes
       after they left. So the delay is part of the model: for each block of
       render time (delayBlockMs), a distribution over candidate delays
       (delayCands), started from a log-normal around delayMedianMs and
       re-estimated by EM -- each candidate scored by how well it lines the
       block's renders up with the chains' coverage, smoothed from block to
       block because a queue fills and drains gradually. Each render is spread
       over the steps its tick could have been in under that mixture. */
    var cands = o.delayCands, nC = cands.length, blockMs = o.delayBlockMs, maxD = cands[nC - 1] * 1.8;
    var tiles = model.tiles, lo = 0, hi = tiles.length, toRender = model.renderDelayMs;   // renderMs = tileMs + model delay
    while (lo < hi) { var mid = (lo + hi) >> 1; if (tiles[mid].tileMs + toRender < t0) lo = mid + 1; else hi = mid; }
    var picked = [], chunks = [], hitsByStep = [], s, i;
    for (s = 0; s < T; s++) hitsByStep.push([]);
    for (i = lo; i < tiles.length && tiles[i].tileMs + toRender < t0 + T * step + maxD; i++) {
      var tl = tiles[i];
      picked.push(tl);
      chunks.push(tl.cx, tl.cz);
      s = Math.floor((tl.renderMs - o.delayMedianMs - t0) / step);
      if (s >= 0 && s < T) hitsByStep[s].push(tl.cx, tl.cz);
    }
    // Where a carried-over belief sits counts as a place too, render or not.
    if (carry) carry.forEach(function (c) { for (var k = 0; k < c.cells.length; k += 3) if (c.cells[k + 2] > 1e-3) chunks.push(c.cells[k], c.cells[k + 1]); });
    var pad = RT + o.margin, sp = makeSpace(chunks, pad, 2 * pad), N = sp.N;

    /* Where the queue starts from. A join into quiet ground is a clean
       measurement of the delay: the first render that appears in an area
       nothing rendered in for the last five minutes, after somebody joined,
       is that player's first tick plus the queue. The median over the run's
       joins becomes the prior's centre (the test bed measured ~33 s on one run
       and ~62 s on others, and a fixed centre suited neither); without any,
       delayMedianMs. The per-block EM then follows the queue from there. */
    function joinLagMs() {
      var lags = [], cell = 2 * R;
      sessions.forEach(function (ss) {
        if (ss.startMs < seg.runStart - step || ss.startMs > seg.runEnd) return;
        var before = new Set(), j;
        for (j = 0; j < picked.length; j++) {
          var tb = picked[j];
          if (tb.renderMs >= ss.startMs - 300000 && tb.renderMs < ss.startMs) before.add(Math.floor(tb.cx / cell) + "," + Math.floor(tb.cz / cell));
        }
        for (j = 0; j < picked.length; j++) {
          var ta = picked[j];
          if (ta.renderMs < ss.startMs) continue;
          if (ta.renderMs > ss.startMs + 180000) break;
          var gx = Math.floor(ta.cx / cell), gz = Math.floor(ta.cz / cell), seen = false;
          for (var dx = -1; dx <= 1 && !seen; dx++) for (var dz = -1; dz <= 1; dz++) if (before.has((gx + dx) + "," + (gz + dz))) { seen = true; break; }
          if (!seen) { lags.push(ta.renderMs - ss.startMs); break; }
        }
      });
      if (!lags.length) return o.delayMedianMs;
      lags.sort(function (a, b) { return a - b; });
      return Math.max(15000, Math.min(120000, lags[lags.length >> 1]));
    }
    var priorMedian = o.delayFromJoins && o.delayEM ? joinLagMs() : o.delayMedianMs;
    var nB = Math.ceil((T * step + maxD) / blockMs) + 1, Wd = [], prior = new Float64Array(nC);
    for (var j0 = 0; j0 < nC; j0++) {
      var lw = Math.log(cands[j0] / priorMedian) / o.delaySigma;
      prior[j0] = Math.exp(-lw * lw / 2);
    }
    (function () { var z = 0; for (var j1 = 0; j1 < nC; j1++) z += prior[j1]; for (j1 = 0; j1 < nC; j1++) prior[j1] /= z; })();
    function resetDelay() {
      Wd = []; for (var b = 0; b < nB; b++) Wd.push(Float64Array.from(prior));
      // Diagnostics (testbed/oracle_delay.js): o.delayFixed = [[blockStartMs, delayMs], ...]
      // pins each block's delay, e.g. to the one measured from a capture's truth.
      if (o.delayFixed) for (var b2 = 0; b2 < nB; b2++) {
        var bs = t0 + b2 * blockMs, best = null;
        o.delayFixed.forEach(function (d) { if (!best || Math.abs(d[0] - bs) < Math.abs(best[0] - bs)) best = d; });
        var jb = 0; for (var j8 = 0; j8 < nC; j8++) if (Math.abs(Math.log(cands[j8] / best[1])) < Math.abs(Math.log(cands[jb] / best[1]))) jb = j8;
        Wd[b2].fill(0); Wd[b2][jb] = 1;
      }
    }
    resetDelay();
    var rk = picked.map(function (tt) { return sp.index(tt.cx, tt.cz); });
    var rb = picked.map(function (tt) { return Math.max(0, Math.min(nB - 1, Math.floor((tt.renderMs - t0) / blockMs))); });

    var hit = [];
    for (s = 0; s < T; s++) hit.push(new Float32Array(N));
    // P(tick in [a0, a0 + step)) for a render at rMs under candidate delay d (log spread delayJitter).
    function tickIn(rMs, d, a0) {
      var hiD = rMs - a0, loD = rMs - a0 - step;
      if (hiD <= 0) return 0;
      var phi = normCdf(Math.log(hiD / d) / o.delayJitter);
      return loD <= 0 ? phi : phi - normCdf(Math.log(loD / d) / o.delayJitter);
    }
    var acc = new Float64Array(T), hitIdx = new Array(T);
    function buildHits() {
      for (var s2 = 0; s2 < T; s2++) hit[s2].fill(0);
      picked.forEach(function (tt, ti) {
        var kk = rk[ti];
        if (kk < 0) return;
        var w = Wd[rb[ti]], sLo = T, sHi = -1;
        for (var j = 0; j < nC; j++) {
          if (w[j] < 1e-3) continue;
          var c0 = Math.floor((tt.renderMs - cands[j] - t0) / step);
          for (var ss = Math.max(0, c0 - 3); ss <= Math.min(T - 1, c0 + 2); ss++) {
            var p = w[j] * tickIn(tt.renderMs, cands[j], t0 + ss * step);
            if (p > 0) { acc[ss] += p; if (ss < sLo) sLo = ss; if (ss > sHi) sHi = ss; }
          }
        }
        for (ss = sLo; ss <= sHi; ss++) { if (acc[ss] > hit[ss][kk]) hit[ss][kk] = Math.min(1, acc[ss]); acc[ss] = 0; }
      });
      // Which chunks rendered at each step, as a list: the evidence works through only those.
      for (s2 = 0; s2 < T; s2++) {
        var l2 = [], hs2 = hit[s2];
        for (var k2 = 0; k2 < N; k2++) if (hs2[k2] > 0) l2.push(k2);
        hitIdx[s2] = Int32Array.from(l2);
      }
    }
    buildHits();

    // Names and their online steps (a step counts if the name was online at its
    // midpoint; tailSteps more may still carry their renders after a logout).
    var names = [], byName = new Map();
    sessions.forEach(function (ss) {
      if (ss.endMs < seg.runStart || ss.startMs > seg.runEnd) return;
      if (!byName.has(ss.name)) { byName.set(ss.name, names.length); names.push({ name: ss.name, sessions: [] }); }
      names[byName.get(ss.name)].sessions.push(ss);
    });
    names.forEach(function (p) {
      p.online = new Uint8Array(T); p.emit = new Uint8Array(T);
      p.sessions.forEach(function (ss) {
        var a = Math.max(0, Math.round((ss.startMs - t0) / step - 0.5));
        var b = Math.min(T - 1, Math.floor((ss.endMs - t0) / step - 0.5));
        for (var k = a; k <= b; k++) p.online[k] = 1;
        /* headSteps: a joiner's first ticks can land a step before its login
           (the status poll lags up to 10 s and the delay has a spread). Lost,
           they leave its own box thinly explained and go to whoever else is
           online -- on g4, five joins a minute apart, every name ended up one
           base along. So the chain starts that much early. */
        for (k = Math.max(0, a - o.headSteps); k <= Math.min(T - 1, b + o.tailSteps); k++) p.emit[k] = 1;
        if (ss.endMs > seg.runEnd) p.runsOn = true;
      });
      p.post = new Array(T); p.hidden = new Float32Array(T);
      p.carried = !!(carry && carry.has(p.name) && p.emit[0]);
    });
    var P = names.length;

    var tmpA = new Float64Array(N), tmpB = new Float64Array(N);
    var uIn = new Float64Array(N), uAll = new Float64Array(N), v0 = new Float64Array(N), v1 = new Float64Array(N), vt = new Float64Array(N);
    var Fin = new Float64Array(N), Fring = new Float64Array(N), Ftail = new Float64Array(N), G0 = new Float64Array(N), G1 = new Float64Array(N);
    var rates = { lb: o.lb, lq: o.lq, lr: o.lr, lt: o.lt, le: o.le, le1: o.le1 };
    function tickSum(f, r, out) { if (o.kernel === "disc") sp.disc(f, r, out); else sp.box(f, r, out); }
    function area(r) { return o.kernel === "disc" ? discArea(r) : (2 * r + 1) * (2 * r + 1); }

    /* Chunks of a box that fall outside every grid are chunks nobody rendered
       in, so they count as silence. Without this a cell at a grid edge looked
       better than one in the middle of quiet ground. */
    var ones = new Float64Array(N).fill(1), missIn = new Float32Array(N), missRing = new Float32Array(N), missTail = new Float32Array(N);
    tickSum(ones, R, tmpA); for (i = 0; i < N; i++) missIn[i] = area(R) - tmpA[i];
    tickSum(ones, R + 1, tmpB); for (i = 0; i < N; i++) missRing[i] = (area(R + 1) - tmpB[i]) - missIn[i];
    tickSum(ones, RT, tmpA); for (i = 0; i < N; i++) missTail[i] = (area(RT) - tmpA[i]) - (area(R + 1) - tmpB[i]);

    /* SENSOR MAP. How much a ticked chunk renders depends on what is in it --
       grass spreading, vines, kelp, crops, a farm -- and on the test bed the
       renders inside one box ran three to one between its two halves. A
       uniform rate reads that as the player standing toward the busy side. So
       the ambient rates are scaled per chunk by `ratio`, learned by EM: renders
       explained by ticking over renders expected at ratio 1, pooled over 3x3
       chunks and shrunk toward 1 by `sensorPrior` expected renders. The map
       carries over between runs (and captures of one world) through o.sensor. */
    var ratio = new Float64Array(N).fill(1), pGot = new Float64Array(N), pExp = new Float64Array(N);
    var aGot = new Float64Array(N), aExp = new Float64Array(N);
    if (o.sensor) for (i = 0; i < N; i++) {
      var cell = o.sensor.cells.get(sp.cellX[i] + "," + sp.cellZ[i]);
      if (cell) { pGot[i] = cell[0]; pExp[i] = cell[1]; }
    }
    function updateRatio() {
      var G = new Float64Array(N), E = new Float64Array(N), k;
      for (k = 0; k < N; k++) { G[k] = aGot[k] + pGot[k]; E[k] = aExp[k] + pExp[k]; }
      sp.box(G, 1, tmpA); sp.box(E, 1, tmpB);
      for (k = 0; k < N; k++) {
        var g = G[k] + o.sensorPool * (tmpA[k] - G[k]), e = E[k] + o.sensorPool * (tmpB[k] - E[k]);
        ratio[k] = (g + o.sensorPrior) / (e + o.sensorPrior);
      }
    }
    if (o.sensor) updateRatio();

    /* COVERAGE. What every chain together puts on the map at each step, as the
       log of the probability that NO chain's box ticks a chunk (union) and the
       summed edit kernels (additive). A chain sees "the others" as the total
       less its own share, so nothing is stored per chain but its posterior. */
    var CI = new Array(T), CA = new Array(T), C0 = new Array(T), C1 = new Array(T), CT = new Array(T), DR = new Array(T);
    function clearCoverage(st) {
      CI[st] = new Float32Array(N); CA[st] = new Float32Array(N); C0[st] = new Float32Array(N); C1[st] = new Float32Array(N); CT[st] = new Float32Array(N);
      DR[st] = sp.blocks.map(function () { return null; });
    }
    /* A belief is almost always concentrated, so its footprint is computed only
       in a window round the cells that hold any of it (above supportMass),
       widened by the reach of the box. Mass below that, spread anywhere (the
       teleport floor), would add under a thousandth of coverage in total. DR
       remembers, per step and grid, the rectangle any footprint touched, so
       "the others' coverage" is only ever read there. */
    function windows(post) {
      var out = [];
      sp.blocks.forEach(function (b, bi) {
        var x0 = Infinity, x1 = -1, z0 = Infinity, z1 = -1, k = b.off, thr = o.supportMass;
        for (var z = 0; z < b.H; z++) for (var x = 0; x < b.W; x++, k++) {
          if (post[k] > thr) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (z < z0) z0 = z; if (z > z1) z1 = z; }
        }
        if (x1 >= 0) out.push({ b: b, bi: bi, x0: Math.max(0, x0 - RT), z0: Math.max(0, z0 - RT), x1: Math.min(b.W - 1, x1 + RT), z1: Math.min(b.H - 1, z1 + RT) });
      });
      return out;
    }
    var pool = { n: 0 };
    function ensure(n) {
      if (pool.n >= n) return pool;
      pool = { n: n, p: new Float64Array(n), s: new Float64Array(n + 2 * Math.ceil(Math.sqrt(n)) + 2 + n), a: new Float64Array(n), bb: new Float64Array(n), c: new Float64Array(n), d: new Float64Array(n) };
      return pool;
    }
    function addCoverage(st, post, sign) {
      if (!post) return;
      if (!CI[st]) clearCoverage(st);
      var ci = CI[st], ca = CA[st], c0 = C0[st], c1 = C1[st], ct = CT[st], dr = DR[st];
      if (o.kernel === "disc") {
        // Paper's disc kernel keeps the whole-grid path (test-bed captures only).
        tickSum(post, R, tmpA); tickSum(post, R + 1, tmpB);
        var tc = new Float64Array(N), e1 = new Float64Array(N);
        tickSum(post, RT, tc); sp.box(post, 1, e1);
        for (var k0 = 0; k0 < N; k0++) {
          var cin0 = Math.min(0.999, tmpA[k0]), cr0 = Math.max(0, Math.min(0.999, tmpB[k0]) - cin0);
          ci[k0] += sign * Math.log(1 - cin0); ca[k0] += sign * Math.log(Math.max(1e-3, 1 - cin0 - cr0));
          c0[k0] += sign * post[k0]; c1[k0] += sign * Math.max(0, e1[k0] - post[k0]); ct[k0] += sign * Math.max(0, Math.min(1, tc[k0]) - Math.min(1, tmpB[k0]));
        }
        sp.blocks.forEach(function (b, bi) { dr[bi] = { x0: 0, z0: 0, x1: b.W - 1, z1: b.H - 1 }; });
        return;
      }
      windows(post).forEach(function (wd) {
        var b = wd.b, w = wd.x1 - wd.x0 + 1, h = wd.z1 - wd.z0 + 1, P0 = ensure(w * h), x, z, l, k;
        for (z = 0; z < h; z++) for (x = 0; x < w; x++) P0.p[z * w + x] = post[b.off + (wd.z0 + z) * b.W + wd.x0 + x];
        sat(P0.p, w, h, P0.s);
        boxQuery(P0.s, w, h, R, P0.a); boxQuery(P0.s, w, h, R + 1, P0.bb); boxQuery(P0.s, w, h, RT, P0.c); boxQuery(P0.s, w, h, 1, P0.d);
        for (z = 0; z < h; z++) for (x = 0; x < w; x++) {
          l = z * w + x; k = b.off + (wd.z0 + z) * b.W + wd.x0 + x;
          // Nothing under 1e-30 is added, so the Float32 sums never hold subnormals (see f32).
          if (P0.c[l] < 1e-30) continue;
          var cin = Math.min(0.999, P0.a[l]), crg = Math.max(0, Math.min(0.999, P0.bb[l]) - cin);
          if (cin > 1e-30) ci[k] += sign * log1m(cin);
          if (cin + crg > 1e-30) ca[k] += sign * Math.max(-6.907755, log1m(cin + crg));   // log(1e-3)
          if (P0.p[l] > 1e-30) c0[k] += sign * P0.p[l];
          var e1v = P0.d[l] - P0.p[l], tv = Math.min(1, P0.c[l]) - Math.min(1, P0.bb[l]);
          if (e1v > 1e-30) c1[k] += sign * e1v;
          if (tv > 1e-30) ct[k] += sign * tv;
        }
        var r = dr[wd.bi];
        if (!r) dr[wd.bi] = { x0: wd.x0, z0: wd.z0, x1: wd.x1, z1: wd.z1 };
        else { r.x0 = Math.min(r.x0, wd.x0); r.z0 = Math.min(r.z0, wd.z0); r.x1 = Math.max(r.x1, wd.x1); r.z1 = Math.max(r.z1, wd.z1); }
      });
    }

    /* log(1 - x) and 1 - exp(c). A diffuse belief's footprint covers whole
       grids with tiny values, where the series is exact to 1e-12 and the
       library calls were most of the time spent on coverage. */
    function log1m(x) { return x < 1e-4 ? -x * (1 + x * (0.5 + x / 3)) : Math.log(1 - x); }
    function oneMinusExp(c) { return c > -1e-4 ? -c * (1 + c * (0.5 + c / 6)) : 1 - Math.exp(c); }

    // The other chains' combined footprint at step st, into uIn/uAll/v0/v1/vt.
    function others(st, discount) {
      disc = discount;
      uIn.fill(0); uAll.fill(0); v0.fill(0); v1.fill(0); vt.fill(0);
      if (!CI[st]) return;
      var ci = CI[st], ca = CA[st], c0 = C0[st], c1 = C1[st], ct = CT[st];
      DR[st].forEach(function (r, bi) {
        if (!r) return;
        var b = sp.blocks[bi];
        for (var z = r.z0; z <= r.z1; z++) for (var x = r.x0, k = b.off + z * b.W + r.x0; x <= r.x1; x++, k++) {
          var a = ci[k] < 0 ? oneMinusExp(ci[k]) : 0;
          uIn[k] = a; uAll[k] = ca[k] < 0 ? Math.max(0, oneMinusExp(ca[k]) - a) : 0;
          v0[k] = c0[k] > 0 ? c0[k] : 0; v1[k] = c1[k] > 0 ? c1[k] : 0; vt[k] = ct[k] > 0 ? ct[k] : 0;
        }
      });
      /* Partial explaining-away, for RENDERS only. With the full union a chain
         gains nothing by standing in a box another chain already explains, so
         mean field spreads the chains of a group out to whatever stray renders
         lie around it, each one confident and wrong. Discounting the others'
         coverage when a chunk renders keeps a shared box worth something to
         everyone in it, while a box nobody else covers is still worth more -- so
         players apart still separate. SILENCE keeps the full union: a second
         player in a box that already ticks adds no expected renders, and
         charging it for the box's quiet chunks sent every second player of a
         group into the hidden state. Not in the joint first sweep: there a
         joiner must find an established player's box fully explained, or it
         claims that box before its own starts rendering. */
      disc = discount;
    }
    var disc = 1;
    function rateOf(uin, uring, e0, e1, k, tail) {
      return rates.lb + (rates.lq * uin + rates.lr * uring + rates.lt * tail) * ratio[k] + rates.le * e0 + rates.le1 * e1;
    }

    /* Prior for a name's first step: the previous segment's belief if it was
       online then, else anywhere in this stretch's grids. */
    function loginPrior(name) {
      var v = new Float64Array(NV), h = new Float64Array(N), k, placed = 0, hid = 0;
      var c = carry && carry.get(name);
      if (c) {
        for (k = 0; k < c.cells.length; k += 3) {
          var ix = sp.index(c.cells[k], c.cells[k + 1]);
          if (ix >= 0) { v[ix] += c.cells[k + 2] * (1 - c.hidden); placed += c.cells[k + 2] * (1 - c.hidden); }
        }
        for (k = 0; k < c.hcells.length; k += 3) {
          var jx = sp.index(c.hcells[k], c.hcells[k + 1]);
          if (jx >= 0) { h[jx] += c.hcells[k + 2] * c.hidden; hid += c.hcells[k + 2] * c.hidden; }
        }
        var rest = Math.max(0, 1 - placed - hid) / N;
        for (k = 0; k < N; k++) { v[k] += rest * (1 - o.hiddenLoginShare); h[k] += rest * o.hiddenLoginShare; }
        return { v: v, h: h };
      }
      // A fresh login starts still (the heading layers fill in from there).
      var uni = 1 / N;
      for (k = 0; k < N; k++) { v[k] = uni * (1 - o.hiddenLoginShare); h[k] = uni * o.hiddenLoginShare; }
      return { v: v, h: h };
    }

    var teleport = o.teleport, tauNow = o.tau, coupleNow = o.couple;
    /* With known portals the hidden state can only be reached at one, which
       does the job hiddenCost does without them (keeping a group's spare
       chains from draining into it), so it is not charged twice: g9's trips
       went from P(elsewhere) 0.00 to 0.18 against 0.01 at home. */
    var hiddenCost = o.portals && o.portals.length ? o.portalHiddenCost : o.hiddenCost;

    // Log-likelihood ratio, visible-at-cell vs hidden, for a chain at step st,
    // against the others' coverage already in uIn/uAll/v0/v1/vt.
    /* Silence terms in closed form: with ambient rates q, r, t per chunk (lq,
       lr, lt times the sensor ratio) and the others' union coverage u (box) and
       w (fringe), being here instead of hidden costs q(1 - u) - r w for the box,
       r(1 - u - w) for the fringe and t for the tail. Where nobody else reaches
       that is just -q, -r, -t, so those are copied in bulk and only covered
       chunks and chunks that rendered are worked out one by one. */
    var negQ = new Float64Array(N), negR = new Float64Array(N), negT = new Float64Array(N);
    function refreshRates() {
      for (var k = 0; k < N; k++) { negQ[k] = -rates.lq * ratio[k]; negR[k] = -rates.lr * ratio[k]; negT[k] = -rates.lt * ratio[k]; }
    }
    function evidence(st) {
      var h = hit[st], k, i;
      var we = rates.le / o.working, we1 = rates.le1 / o.working;   // edit rates while working
      Fin.set(negQ); Fring.set(negR); Ftail.set(negT); G0.fill(-we); G1.fill(-we1);
      if (DR[st]) DR[st].forEach(function (r, bi) {
        if (!r) return;
        var b = sp.blocks[bi];
        for (var z = r.z0; z <= r.z1; z++) for (var x = r.x0, kk = b.off + z * b.W + r.x0; x <= r.x1; x++, kk++) {
          var u = uIn[kk], wv = uAll[kk];
          if (u === 0 && wv === 0) continue;
          Fin[kk] = negQ[kk] * (1 - u) - negR[kk] * wv;
          Fring[kk] = negR[kk] * (1 - u - wv);
        }
      });
      var hl = hitIdx[st];
      for (i = 0; i < hl.length; i++) {
        k = hl[i];
        // A render: mix the silence terms toward the hit terms by how sure the hit is.
        var ob = h[k], nb = 1 - ob;
        var dI = disc * uIn[k], dA = disc * uAll[k], d0 = disc * v0[k], d1 = disc * v1[k], dt = disc * vt[k];
        var hOth = rateOf(dI, dA, d0, d1, k, dt), hIn = rateOf(1, 0, d0, d1, k, dt);
        var pIn = hitProb(hIn), pOth = hitProb(hOth);
        Fin[k] = ob * Math.log(pIn / pOth) + nb * Fin[k];
        Fring[k] = ob * Math.log(hitProb(rateOf(dI, 1 - dI, d0, d1, k, dt)) / pOth) + nb * Fring[k];
        Ftail[k] = ob * Math.log(hitProb(hOth + rates.lt * ratio[k]) / pOth) + nb * Ftail[k];
        G0[k] = ob * Math.log(hitProb(hIn + we) / pIn) + nb * G0[k];
        G1[k] = ob * Math.log(hitProb(hIn + we1) / pIn) + nb * G1[k];
      }
      var out = llrBuf;   // used at once by update(), so one buffer serves every call
      // box(Fin, R) + ring(Fring, R+1) + rings(Ftail, R+2..RT), regrouped as
      // three box sums: box(Fin - Fring, R) + box(Fring - Ftail, R+1) + box(Ftail, RT).
      for (k = 0; k < N; k++) { Fin[k] -= Fring[k]; Fring[k] -= Ftail[k]; }
      tickSum(Fin, R, tmpA);
      for (k = 0; k < N; k++) out[k] = tmpA[k] - rates.lq * missIn[k] - rates.lr * missRing[k] - rates.lt * missTail[k];
      tickSum(Fring, R + 1, tmpA); tickSum(Ftail, RT, tmpB);
      for (k = 0; k < N; k++) out[k] += tmpA[k] + tmpB[k];
      /* Building and mining are something a player does some of the time, and a
         player who is not doing it looks exactly like one who is elsewhere. So
         edits are one-sided: renders at a chain's own chunks are strong evidence
         for it, their absence costs almost nothing. This is the working/idle
         mixture with the idle baseline shared with every other state. */
      sp.box(G1, 1, tmpA);
      var odds = o.working / (1 - o.working), gBase = -we - 8 * we1, base = Math.log(1 + odds * Math.exp(gBase));
      /* hiddenCost: being in another dimension is something players do a small
         part of the time. Without a price on it, a player standing in a box
         another player already explains -- where staying and being in the
         nether fit the renders equally -- drained into the hidden state as soon
         as a lagging walk put their belief somewhere quiet, and the group then
         listed them at ~0 when they were there two times in three. */
      for (k = 0; k < N; k++) {
        // Away from renders g is the idle baseline and the mixture term is zero.
        var g = G0[k] + tmpA[k] - G1[k], mix = Math.abs(g - gBase) < 1e-9 ? 0 : (g > 30 ? g + Math.log(odds) : Math.log(1 + odds * Math.exp(g))) - base;
        out[k] = tauNow * (out[k] + mix) + hiddenCost;
      }
      return out;
    }
    /* Likelihood factors for one step are scaled by the best LLR among states
       the prior can actually be in (hidden has LLR 0). Scaling by the global
       best instead underflows everything when the evidence peaks somewhere the
       chain cannot reach. Exponents are capped so unreachable cells cannot
       overflow. */
    var llrBuf = new Float32Array(N);
    function shiftFor(l, v) {
      var vmax = 0, k;
      for (k = 0; k < N; k++) if (v[k] > vmax) vmax = v[k];
      var thr = vmax * 1e-12, s = 0;
      for (k = 0; k < N; k++) if (v[k] > thr && l[k] > s) s = l[k];
      return s;
    }

    /* HEADINGS. Without momentum a walker's belief either stays put or
       diffuses each step, so it sits at the old spot until the renders force
       a jump: estimates trail (or, with a long delay, lead) by a step or two,
       100+ blocks at walking pace. With o.velocity the visible belief carries
       a heading: layer 0 is still, layers 1..8 are walking in one of eight
       directions at o.velStep chunks per step. A heading persists (keep),
       turns to a neighbouring heading, or stops; a still player starts off in
       any heading. Each moving layer is shifted along its heading and blurred
       by o.velBlur, so a walk between two places is carried along the line
       instead of waiting for evidence at every step. */
    var L = o.velocity ? 9 : 1, NV = N * L;
    var DIRS = [[1, 0], [0.75, 0.75], [0, 1], [-0.75, 0.75], [-1, 0], [-0.75, -0.75], [0, -1], [0.75, -0.75]].map(function (d) {
      return [Math.round(d[0] * o.velStep), Math.round(d[1] * o.velStep)];
    });
    function layer(v, l) { return v.subarray(l * N, (l + 1) * N); }
    // Sum of the visible layers per chunk, into out (length N).
    function collapse(v, out) {
      out = out || new Float64Array(N);
      if (L === 1) { out.set(v); return out; }
      for (var k = 0; k < N; k++) { var s = 0; for (var l = 0; l < L; l++) s += v[l * N + k]; out[k] = s; }
      return out;
    }
    // out += w * (x moved by (dx, dz) chunks), inside each grid; mass leaving a grid is dropped.
    function shiftAdd(x, dx, dz, w, out) {
      sp.blocks.forEach(function (b) {
        for (var z = 0; z < b.H; z++) {
          var z2 = z + dz;
          if (z2 < 0 || z2 >= b.H) continue;
          for (var xx = 0; xx < b.W; xx++) {
            var x2 = xx + dx;
            if (x2 < 0 || x2 >= b.W) continue;
            out[b.off + z2 * b.W + x2] += w * x[b.off + z * b.W + xx];
          }
        }
      });
    }
    var velA = L > 1 ? new Float64Array(N) : null, velB = L > 1 ? new Float64Array(N) : null;

    /* PORTALS. The nether is entered and left only through portals. With a
       list of known ones (o.portals, overworld block coordinates -- on elgeis
       the public Nelt list), going "elsewhere" is likely within portalReach
       chunks of one (enterPortal) and unlikely away from them (enterAway:
       private base portals are not listed), and the hidden layer comes back
       out at portals (exitPortal) far more than elsewhere (exitAway). Without
       a list both are the flat o.enter / o.exit. */
    var enterK = new Float64Array(N).fill(o.enter), exitK = new Float64Array(N).fill(o.exit), stayK = new Float64Array(N);
    if (o.portals && o.portals.length) {
      enterK.fill(o.enterAway); exitK.fill(o.exitAway);
      o.portals.forEach(function (pt) {
        var pcx = Math.floor(pt[0] / 16), pcz = Math.floor(pt[1] / 16), rr = o.portalReach;
        for (var dz = -rr; dz <= rr; dz++) for (var dx = -rr; dx <= rr; dx++) {
          var kp = sp.index(pcx + dx, pcz + dz);
          if (kp >= 0) { enterK[kp] = o.enterPortal; exitK[kp] = o.exitPortal; }
        }
      });
    }
    function refreshStay() { for (var k = 0; k < N; k++) stayK[k] = 1 - enterK[k] - teleport; }
    var stayFor = -1;   // teleport changes between sweeps; stayK follows it
    function stay() { if (stayFor !== teleport) { refreshStay(); stayFor = teleport; } return stayK; }
    var preV = new Float64Array(NV), hx = new Float64Array(N);

    // One transition, forward, and its transpose (the blurs are symmetric).
    function transition(v0, h, outV, outH) {
      // Staying visible is per chunk (portals), so it is applied up front.
      var k, l, tot = sum(v0), stayVis = 1, sk = stay(), v = preV;
      for (l = 0; l < L; l++) for (k = 0; k < N; k++) v[l * N + k] = v0[l * N + k] * sk[k];
      outV.fill(0); outH.fill(0);
      var S = layer(v, 0), oS = layer(outV, 0), vis;
      var stillShare = L > 1 ? 1 - o.velGo : 1;
      for (var j = 0; j < o.move.length; j++) sp.blurAdd(S, o.move[j][0], stayVis * stillShare * o.move[j][1], oS);
      if (L > 1) {
        var keep = 1 - o.velStop - o.velTurn, D = L - 1;
        for (var d = 1; d <= D; d++) {
          // Mix into heading d, then move the mix along it.
          velB.fill(0);
          var M = layer(v, d), Ml = layer(v, d === 1 ? D : d - 1), Mr = layer(v, d === D ? 1 : d + 1);
          for (k = 0; k < N; k++) velB[k] = keep * M[k] + o.velTurn / 2 * (Ml[k] + Mr[k]) + o.velGo / D * S[k];
          velA.fill(0); sp.blurAdd(velB, o.velBlur, 1, velA);
          shiftAdd(velA, DIRS[d - 1][0], DIRS[d - 1][1], stayVis, layer(outV, d));
          for (k = 0; k < N; k++) oS[k] += stayVis * o.velStop * M[k];
        }
      }
      vis = L > 1 ? collapse(v0, velA) : v0;
      var tp = teleport * tot / N;
      for (k = 0; k < N; k++) { oS[k] += tp; outH[k] += enterK[k] * vis[k]; }
      for (k = 0; k < N; k++) hx[k] = h[k] * (1 - exitK[k]);
      sp.blurAdd(hx, 0, 0.5, outH);
      sp.blurAdd(hx, o.hiddenSpread, 0.5, outH);
      for (k = 0; k < N; k++) hx[k] = h[k] * exitK[k];
      sp.blurAdd(hx, 2, 1, oS);
    }
    function transitionT(v, h, outV, outH) {
      var k, stayVis = 1, sk = stay();
      outV.fill(0); outH.fill(0);
      var S = layer(v, 0), oS = layer(outV, 0), stillShare = L > 1 ? 1 - o.velGo : 1;
      for (var j = 0; j < o.move.length; j++) sp.blurAdd(S, o.move[j][0], stayVis * stillShare * o.move[j][1], oS);
      var tp = teleport * sum(S) / N, eh = h;
      if (L > 1) {
        var keep = 1 - o.velStop - o.velTurn, D = L - 1;
        for (var d = 1; d <= D; d++) {
          // Pull heading d's message back along its heading, then blur.
          velB.fill(0);
          shiftAdd(layer(v, d), -DIRS[d - 1][0], -DIRS[d - 1][1], 1, velB);
          velA.fill(0); sp.blurAdd(velB, o.velBlur, stayVis, velA);
          var Md = layer(outV, d), Ml = layer(outV, d === 1 ? D : d - 1), Mr = layer(outV, d === D ? 1 : d + 1);
          for (k = 0; k < N; k++) {
            Md[k] += keep * velA[k]; Ml[k] += o.velTurn / 2 * velA[k]; Mr[k] += o.velTurn / 2 * velA[k];
            oS[k] += o.velGo / D * velA[k];
          }
        }
        for (d = 1; d <= D; d++) { var Mo = layer(outV, d); for (k = 0; k < N; k++) Mo[k] += stayVis * o.velStop * S[k]; }
      }
      // Staying (scaled up front in transition), teleport and nether entry, for every visible layer.
      for (var l = 0; l < L; l++) { var Ol = layer(outV, l); for (k = 0; k < N; k++) Ol[k] = Ol[k] * sk[k] + tp + enterK[k] * eh[k]; }
      hx.fill(0);
      sp.blurAdd(h, 0, 0.5, hx);
      sp.blurAdd(h, o.hiddenSpread, 0.5, hx);
      for (k = 0; k < N; k++) outH[k] = hx[k] * (1 - exitK[k]);
      hx.fill(0);
      sp.blurAdd(S, 2, 1, hx);
      for (k = 0; k < N; k++) outH[k] += hx[k] * exitK[k];
    }

    /* What happens between step st-1 and st: "move" while the name is on,
       "relogin" at the first step back after a logout inside the run (they
       come back mostly where they left), "hold" while they are off. */
    function opAt(p, st) {
      if (!p.emit[st]) return "hold";
      return p.emit[st - 1] ? "move" : "relogin";
    }
    // Back from a logout: mostly where they left, the rest anywhere (still).
    function relogin(v, h, outV, outH) {
      var tot = sum(v) + sum(h), uni = o.relogin * tot / N, hs = o.hiddenLoginShare, k;
      for (k = 0; k < NV; k++) outV[k] = v[k] * (1 - o.relogin);
      for (k = 0; k < N; k++) { outV[k] += uni * (1 - hs); outH[k] = h[k] * (1 - o.relogin) + uni * hs; }
    }
    function reloginT(v, h, outV, outH) {
      var hs = o.hiddenLoginShare, m = o.relogin * ((1 - hs) * sum(layer(v, 0)) + hs * sum(h)) / N, k;
      for (k = 0; k < NV; k++) outV[k] = v[k] * (1 - o.relogin) + m;
      for (k = 0; k < N; k++) outH[k] = h[k] * (1 - o.relogin) + m;
    }

    function span(p) {
      var first = -1, last = -1;
      for (var st = 0; st < T; st++) if (p.emit[st]) { if (first < 0) first = st; last = st; }
      return { first: first, last: last };
    }
    // Prediction for step st from the chain's belief at st-1 (or its first prior).
    function predict(p, st, first, v, h) {
      if (st === first) { var pr = loginPrior(p.name); return { v: pr.v, h: pr.h }; }
      var op = opAt(p, st), nv = new Float64Array(NV), nh = new Float64Array(N);
      if (op === "move") transition(v, h, nv, nh);
      else if (op === "relogin") relogin(v, h, nv, nh);
      else { nv.set(v); nh.set(h); }
      return { v: nv, h: nh };
    }
    // Multiply in step st's evidence (others already in uIn..vt) and normalise.
    // Returns the step's log-likelihood (log of the predicted probability of
    // the evidence), which scores a whole fit.
    function update(p, st, v, h, ev) {
      var k, z0 = sum(v) + sum(h), sh = 0;
      if (p.emit[st]) {
        var l = evidence(st), eh;
        sh = shiftFor(l, L > 1 ? collapse(v, velB) : v); eh = Math.exp(-sh);
        // The factors are kept for the backward pass rather than recomputed
        // there (Float32: exponents capped at 80).
        var f32f = new Float32Array(N);
        for (k = 0; k < N; k++) { var a = l[k] - sh; f32f[k] = Math.exp(a > 80 ? 80 : a); }
        ev[st] = { fac: f32f, shift: sh };
        for (k = 0; k < NV; k++) v[k] *= f32f[k % N];
        for (k = 0; k < N; k++) h[k] *= eh;
      }
      var z = sum(v) + sum(h);
      for (k = 0; k < NV; k++) v[k] /= z;
      for (k = 0; k < N; k++) h[k] /= z;
      return p.emit[st] ? Math.log(z / z0) + sh : 0;
    }
    /* Stored beliefs are Float32. Below ~1e-38 a float32 is subnormal, and
       every read of one costs the CPU ~100 cycles: a live build spent 80% of
       its time reading the far tails of beliefs. Probabilities under 1e-30
       are stored as zero. */
    function f32(a) {
      var out = new Float32Array(a.length);
      for (var k = 0; k < a.length; k++) out[k] = a[k] < 1e-30 ? 0 : a[k];
      return out;
    }

    /* JOINT FORWARD FILTER, the first sweep. Every chain steps through time
       together; at each step the evidence a chain sees is explained by the
       others' beliefs AT THAT STEP (already updated, or predicted). Names that
       joined in the last few steps go first, against the established chains'
       predictions, so a box that appears with a join goes to the joiner; then
       the established chains, most confident first. This is the causal form of
       "a new box after a join is the joiner's", which smoothing one whole chain
       before the next exists cannot express. */
    function jointForward() {
      var F = names.map(function (p) { var s = span(p); return { first: s.first, last: s.last, v: null, h: null, aV: new Array(T), aH: new Array(T), ev: new Array(T) }; });
      var st, i;
      for (st = 0; st < T; st++) {
        var act = [];
        CI[st] = null;
        for (i = 0; i < P; i++) {
          var f = F[i];
          if (f.first < 0 || st < f.first || st > f.last) continue;
          var pr = predict(names[i], st, f.first, f.v, f.h);
          f.v = pr.v; f.h = pr.h;
          var z = sum(f.v) + sum(f.h), mx = 0;
          f.vis = collapse(f.v);
          for (var k = 0; k < N; k++) { f.vis[k] /= z; if (f.vis[k] > mx) mx = f.vis[k]; }
          if (names[i].emit[st]) addCoverage(st, f.vis, 1);
          // A joiner's own box renders only after the render delay, so it keeps
          // first claim for a few steps, not just the step it joined at.
          var since = names[i].carried ? Infinity : st - f.first;
          for (var bk = st; bk > f.first && since > 0 && isFinite(since); bk--) if (opAt(names[i], bk) === "relogin") { since = st - bk; break; }
          act.push({ i: i, fresh: since <= o.joinGraceSteps ? 1 : 0, conf: mx });
        }
        act.sort(function (a, b) { return (b.fresh - a.fresh) || (b.conf - a.conf); });
        act.forEach(function (a) {
          var f = F[a.i], p = names[a.i];
          if (p.emit[st]) { addCoverage(st, f.vis, -1); others(st, 1); }
          update(p, st, f.v, f.h, f.ev);
          f.aV[st] = f32(f.v); f.aH[st] = f32(f.h);
          var fvis = L > 1 ? collapse(f.v) : f.v;
          if (o.keepFiltered) (p.filtered || (p.filtered = []))[st] = f32(fvis);
          if (p.emit[st]) addCoverage(st, fvis, 1);
        });
      }
      for (i = 0; i < P; i++) if (F[i].first >= 0) backward(i, F[i]);
      rebuildCoverage();
    }

    /* JOINT REVERSE FILTER, the other first sweep. The same, with time run
       backwards: a leave is then a join, and the box that goes dark when a name
       leaves is the one that "appears" for it. When several names join inside
       one status poll their joins cannot tell them apart, but their leaves can
       (and the other way round), so both starts are refined and the one that
       explains the renders better is kept. */
    function jointReverse() {
      var F = names.map(function (p) { var s = span(p); return { first: s.first, last: s.last, v: null, h: null, ev: new Array(T) }; });
      var st, i;
      for (st = T - 1; st >= 0; st--) {
        var act = [];
        CI[st] = null;
        for (i = 0; i < P; i++) {
          var f = F[i], p = names[i];
          if (f.first < 0 || st < f.first || st > f.last) continue;
          if (st === f.last) {
            f.v = new Float64Array(NV); f.v.fill((1 - o.hiddenLoginShare) / NV); f.h = new Float64Array(N).fill(o.hiddenLoginShare / N);
          } else {
            var op = opAt(p, st + 1), nv = new Float64Array(NV), nh = new Float64Array(N);
            if (op === "move") transitionT(f.v, f.h, nv, nh);
            else if (op === "relogin") reloginT(f.v, f.h, nv, nh);
            else { nv.set(f.v); nh.set(f.h); }
            f.v = nv; f.h = nh;
          }
          var z = sum(f.v) + sum(f.h), mx = 0;
          f.vis = collapse(f.v);
          for (var k = 0; k < N; k++) { f.vis[k] /= z; if (f.vis[k] > mx) mx = f.vis[k]; }
          if (p.emit[st]) addCoverage(st, f.vis, 1);
          var since = p.runsOn ? Infinity : f.last - st;
          for (var bk = st + 1; bk <= f.last && isFinite(since); bk++) if (!p.emit[bk]) { since = bk - 1 - st; break; }
          act.push({ i: i, fresh: since <= o.joinGraceSteps ? 1 : 0, conf: mx });
        }
        act.sort(function (a, b) { return (b.fresh - a.fresh) || (b.conf - a.conf); });
        act.forEach(function (a) {
          var f = F[a.i], p = names[a.i];
          if (p.emit[st]) { addCoverage(st, f.vis, -1); others(st, 1); }
          update(p, st, f.v, f.h, f.ev);
          if (st === f.first && p.carried) {
            // The previous segment's belief is this chain's start, whichever way time runs.
            var cp = loginPrior(p.name), cpos = collapse(cp.v), zz = 0, k2;
            for (k2 = 0; k2 < NV; k2++) { f.v[k2] *= cpos[k2 % N]; zz += f.v[k2]; }
            for (k2 = 0; k2 < N; k2++) { f.h[k2] *= cp.h[k2]; zz += f.h[k2]; }
            for (k2 = 0; k2 < NV; k2++) f.v[k2] /= zz;
            for (k2 = 0; k2 < N; k2++) f.h[k2] /= zz;
          }
          var hs = sum(f.h), rvis = L > 1 ? collapse(f.v) : f.v;
          p.post[st] = f32(rvis); p.hidden[st] = hs;
          if (p.emit[st]) addCoverage(st, rvis, 1);
        });
      }
      rebuildCoverage();
    }

    function rebuildCoverage() {
      for (var st = 0; st < T; st++) {
        CI[st] = null;
        for (var i = 0; i < P; i++) if (names[i].emit[st] && names[i].post[st]) addCoverage(st, names[i].post[st], 1);
      }
    }

    function smooth(pi) {
      var p = names[pi], st, s = span(p);
      if (s.first < 0) return;
      for (st = s.first; st <= s.last; st++) if (p.emit[st]) addCoverage(st, p.post[st], -1);
      var f = { first: s.first, last: s.last, aV: new Array(T), aH: new Array(T), ev: new Array(T) }, v = null, h = null;
      p.ll = 0;
      for (st = s.first; st <= s.last; st++) {
        var pr = predict(p, st, s.first, v, h);
        v = pr.v; h = pr.h;
        if (p.emit[st]) others(st, coupleNow);
        p.ll += update(p, st, v, h, f.ev);
        f.aV[st] = f32(v); f.aH[st] = f32(h);
      }
      backward(pi, f);
      for (st = s.first; st <= s.last; st++) if (p.emit[st]) addCoverage(st, p.post[st], 1);
    }

    function backward(pi, f) {
      var p = names[pi], st, k, first = f.first, last = f.last, aV = f.aV, aH = f.aH, ev = f.ev;
      var bV = new Float64Array(NV).fill(1), bH = new Float64Array(N).fill(1);
      var wv = new Float64Array(NV), wh = new Float64Array(N), sV = new Float64Array(NV), sH = new Float64Array(N);
      for (st = last; st >= first; st--) {
        var gv = new Float32Array(N), gtot = 0, ghid = 0, av = aV[st], ah = aH[st];
        for (k = 0; k < N; k++) { var b = ah[k] * bH[k]; gtot += b; ghid += b; }
        for (var l = 0; l < L; l++) for (k = 0; k < N; k++) { var a = av[l * N + k] * bV[l * N + k]; gv[k] += a; gtot += a; }
        for (k = 0; k < N; k++) { var g1 = gv[k] / gtot; gv[k] = g1 < 1e-30 ? 0 : g1; }   // no float32 subnormals (see f32)
        p.post[st] = gv; p.hidden[st] = ghid / gtot;
        // The hidden layer's spread, kept for handing to the next segment.
        if (st === last || p.keepHiddenAt === st) {
          var hv = new Float32Array(N);
          for (k = 0; k < N; k++) hv[k] = aH[st][k] * bH[k] / Math.max(ghid, 1e-300);
          (p.hiddenPost || (p.hiddenPost = []))[st] = hv;
        }
        if (st === first) break;
        var e2 = ev[st];
        if (e2) {
          var ff = e2.fac, fh = Math.exp(-e2.shift);
          for (k = 0; k < NV; k++) wv[k] = bV[k] * ff[k % N];
          for (k = 0; k < N; k++) wh[k] = bH[k] * fh;
        } else { wv.set(bV); wh.set(bH); }
        // Ping-pong the two message buffers instead of allocating per step.
        var ov = sV, oh = sH, op2 = opAt(p, st);
        if (op2 === "move") transitionT(wv, wh, ov, oh);
        else if (op2 === "relogin") reloginT(wv, wh, ov, oh);
        else { ov.set(wv); oh.set(wh); }
        var zb = sum(ov) + sum(oh);
        for (k = 0; k < NV; k++) ov[k] /= zb;
        for (k = 0; k < N; k++) oh[k] /= zb;
        sV = bV; sH = bH; bV = ov; bH = oh;
      }
    }

    // Poisson EM for the rates (a hit is at least one render).
    function refit() {
      var keys = ["lb", "lq", "lr", "lt", "le", "le1"], expo = [0, 0, 0, 0, 0, 0], got = [0, 0, 0, 0, 0, 0], k, st, j, x = [0, 0, 0, 0, 0, 0];
      aGot.fill(0); aExp.fill(0);
      for (st = 0; st < T; st++) {
        others(st, 1);
        var h = hit[st];
        for (k = 0; k < N; k++) {
          x[0] = 1; x[1] = uIn[k] * ratio[k]; x[2] = uAll[k] * ratio[k]; x[3] = vt[k] * ratio[k]; x[4] = v0[k]; x[5] = v1[k];
          for (j = 0; j < 6; j++) expo[j] += x[j];
          var amb = rates.lq * uIn[k] + rates.lr * uAll[k] + rates.lt * vt[k];
          aExp[k] += amb;
          if (h[k] > 0) {
            var r = rateOf(uIn[k], uAll[k], v0[k], v1[k], k, vt[k]);
            for (j = 0; j < 6; j++) got[j] += h[k] * rates[keys[j]] * x[j] / r;
            aGot[k] += h[k] * amb * ratio[k] / r;
          }
        }
      }
      for (j = 0; j < 6; j++) rates[keys[j]] = Math.max(1e-7, got[j] / Math.max(expo[j], 1e-9));
      rates.le = Math.min(rates.le, 5); rates.le1 = Math.min(rates.le1, 5);
      /* The fringe and tail are fixed fractions of the box rate (measured on the
         Purpur test bed by distance from the nearest true player: 0.4 one chunk
         out, ~0.04 beyond). Fitting them freely is circular: a spare chain moves
         to cover the few renders out there, and EM then reads the tail as empty,
         which makes the next stray render worth even more. */
      if (o.lrRatio) rates.lr = o.lrRatio * rates.lq;
      if (o.ltRatio) rates.lt = o.ltRatio * rates.lq;
      if (o.sensorMap) updateRatio();
    }

    /* EM for the queue delay. Each candidate delay puts a block's renders at
       some ticks; score it by how probable those renders are under the
       chains' current coverage there (a render landing where nobody's box is
       counts as background, which is what rules out a wrong delay). Then
       forward-backward over blocks: the queue moves one candidate up or down
       between blocks with probability delayDrift each. */
    function refitDelay() {
      var logL = [], b, j;
      for (b = 0; b < nB; b++) logL.push(new Float64Array(nC));
      var buckets = new Array(T), bg = Math.log(hitProb(rates.lb));
      picked.forEach(function (tt, ti) {
        if (rk[ti] < 0) return;
        for (var j3 = 0; j3 < nC; j3++) {
          var s3 = Math.floor((tt.renderMs - cands[j3] - t0) / step);
          if (s3 < 0 || s3 >= T) logL[rb[ti]][j3] += bg;
          else (buckets[s3] || (buckets[s3] = [])).push(ti, j3);
        }
      });
      for (var s4 = 0; s4 < T; s4++) {
        var bk = buckets[s4];
        if (!bk) continue;
        others(s4, 1);
        for (var q = 0; q < bk.length; q += 2) {
          var k4 = rk[bk[q]];
          logL[rb[bk[q]]][bk[q + 1]] += Math.log(hitProb(rateOf(uIn[k4], uAll[k4], v0[k4], v1[k4], k4, vt[k4])));
        }
      }
      var drift = o.delayDrift, fw = [], prev = null;
      function emit(bb) {
        var mx = -Infinity, e = new Float64Array(nC), j5;
        for (j5 = 0; j5 < nC; j5++) if (logL[bb][j5] > mx) mx = logL[bb][j5];
        for (j5 = 0; j5 < nC; j5++) e[j5] = Math.exp(logL[bb][j5] - mx);
        return e;
      }
      function move(v) {
        var out = new Float64Array(nC);
        for (var j6 = 0; j6 < nC; j6++) {
          var up = j6 + 1 < nC ? drift : 0, down = j6 > 0 ? drift : 0;
          out[j6] += v[j6] * (1 - up - down);
          if (up) out[j6 + 1] += v[j6] * up;
          if (down) out[j6 - 1] += v[j6] * down;
        }
        return out;
      }
      function norm(v) { var z = 0, j7; for (j7 = 0; j7 < nC; j7++) z += v[j7]; for (j7 = 0; j7 < nC; j7++) v[j7] /= z; return v; }
      for (b = 0; b < nB; b++) {
        var a = b === 0 ? Float64Array.from(prior) : move(prev), e = emit(b);
        for (j = 0; j < nC; j++) a[j] *= e[j];
        fw.push(norm(a)); prev = fw[b];
      }
      var beta = new Float64Array(nC).fill(1);
      for (b = nB - 1; b >= 0; b--) {
        var w = new Float64Array(nC);
        for (j = 0; j < nC; j++) w[j] = fw[b][j] * beta[j];
        norm(w);
        // A little of the prior always stays, so no delay is ever ruled out for good.
        for (j = 0; j < nC; j++) Wd[b][j] = 0.97 * w[j] + 0.03 * prior[j];
        var e2 = emit(b), nb2 = new Float64Array(nC);
        for (j = 0; j < nC; j++) nb2[j] = beta[j] * e2[j];
        // beta_{b-1} = M (e_b beta_b), M symmetric
        beta = norm(move(nb2));
      }
    }

    // Where the next segment starts, so its handover can be read off.
    var handStep = seg.handMs !== undefined ? Math.floor((seg.handMs - t0) / step) : -1;
    names.forEach(function (p) { p.keepHiddenAt = handStep; });

    /* The evidence can be annealed in, as a share of tau per sweep (default
       all 1: the joint first sweep made weakening unnecessary). Teleports are
       always off in the first sweep, so continuity places everyone first. */
    var order = names.map(function (_, j) { return j; });
    order.sort(function (a, b) { return names[a].sessions[0].startMs - names[b].sessions[0].startMs; });
    var rates0 = Object.assign({}, rates), ratio0 = Float64Array.from(ratio);
    function fit(start) {
      Object.assign(rates, rates0); ratio.set(ratio0); aGot.fill(0); aExp.fill(0);
      resetDelay(); buildHits(); refreshRates();
      names.forEach(function (p) { p.post = new Array(T); p.hidden = new Float32Array(T); p.hiddenPost = null; p.ll = 0; });
      for (var sw = 0; sw < o.sweeps; sw++) {
        teleport = sw === 0 ? o.firstTeleport : o.teleport;
        tauNow = o.tau * (o.anneal && o.anneal[sw] !== undefined ? o.anneal[sw] : 1);
        coupleNow = sw === 0 ? 1 : o.couple;
        if (sw === 0) start(); else { order.forEach(smooth); rebuildCoverage(); }
        if (sw < o.emSweeps) { refit(); refreshRates(); if (o.delayEM) { refitDelay(); buildHits(); } }
      }
      return starts.length > 1 ? evaluate() : 0;
    }
    /* How well a finished fit explains the renders: each chain's forward
       log-likelihood (its path prior included) against the others' final
       beliefs with FULL union coupling. The partial coupling the sweeps use is
       a device for keeping groups together, not a likelihood, and comparing fits
       on it picked a swapped one. */
    function evaluate() {
      var total = 0, saveC = coupleNow, saveT = teleport, saveTau = tauNow;
      coupleNow = 1; teleport = o.teleport; tauNow = o.tau;
      names.forEach(function (p) {
        var s = span(p), st, v = null, h = null, ev = new Array(T);
        if (s.first < 0) return;
        for (st = s.first; st <= s.last; st++) if (p.emit[st]) addCoverage(st, p.post[st], -1);
        for (st = s.first; st <= s.last; st++) {
          var pr = predict(p, st, s.first, v, h);
          v = pr.v; h = pr.h;
          if (p.emit[st]) others(st, 1);
          total += update(p, st, v, h, ev);
          ev[st] = null;
        }
        for (st = s.first; st <= s.last; st++) if (p.emit[st]) addCoverage(st, p.post[st], 1);
      });
      coupleNow = saveC; teleport = saveT; tauNow = saveTau;
      return total;
    }
    /* Which way to start. Joins and leaves are the only things that say which
       name is which box, and the first sweep can only use the ones at its own
       start: forward reads joins, reverse reads leaves. So start from whichever
       end is less crowded -- reverse when two names joined closer together
       (under ~90 s, inside the render delay) than any two left. Scoring both
       fits instead was tried: the per-chain likelihoods it can afford rank
       whole configurations badly and picked a cyclically swapped one. */
    function closestGap(edges) {
      edges.sort(function (a, b) { return a - b; });
      var g = Infinity;
      for (var e = 1; e < edges.length; e++) g = Math.min(g, edges[e] - edges[e - 1]);
      return g;
    }
    var joinMs = [], leaveMs = [];
    names.forEach(function (p) {
      p.sessions.forEach(function (ss) {
        // A carried name's session "starts" at the segment boundary; that is not a join.
        if (!(p.carried && ss.startMs <= seg.runStart + step)) joinMs.push(ss.startMs);
        if (ss.endMs < seg.runEnd) leaveMs.push(ss.endMs);
      });
    });
    var joinGap = closestGap(joinMs), leaveGap = closestGap(leaveMs);
    var useReverse = o.reverseStart === "auto" ? (joinGap < o.closeJoinMs && joinGap < leaveGap) : !!o.reverseStart;
    var starts = P > 1 && useReverse ? (o.reverseStart === "auto" ? [["reverse", jointReverse]] : [["forward", jointForward], ["reverse", jointReverse]]) : [["forward", jointForward]], best = null;
    if (o.forceStart) starts = [o.forceStart === "reverse" ? ["reverse", jointReverse] : ["forward", jointForward]];
    var scores = {};
    starts.forEach(function (sf) {
      var score = fit(sf[1]);
      scores[sf[0]] = score;
      if (!best || score > best.score) {
        best = { score: score, start: sf[0], rates: Object.assign({}, rates), ratio: Float64Array.from(ratio), aGot: Float64Array.from(aGot), aExp: Float64Array.from(aExp),
                 chains: names.map(function (p) { return { post: p.post, hidden: p.hidden, hiddenPost: p.hiddenPost, filtered: p.filtered }; }) };
      }
    });
    if (starts.length > 1) {
      Object.assign(rates, best.rates); ratio.set(best.ratio); aGot.set(best.aGot); aExp.set(best.aExp);
      names.forEach(function (p, j) { var c = best.chains[j]; p.post = c.post; p.hidden = c.hidden; p.hiddenPost = c.hiddenPost; p.filtered = c.filtered; });
    }

    /* Overlap of two chains at a step: Bhattacharyya coefficient of their
       distributions, visible blurred over 3x3 chunks plus hidden. */
    var bx = new Float64Array(N), by = new Float64Array(N), cacheSt = -1, cacheBlur = [], cacheMode = [];
    // A chain's most probable chunk and how much of its belief is within reach of it.
    function mode(a, st) {
      if (!cacheMode[a]) {
        var post = names[a].post[st], best = -1, bi = 0;
        for (var k = 0; k < N; k++) if (post[k] > best) { best = post[k]; bi = k; }
        var near = 0, cx = sp.cellX[bi], cz = sp.cellZ[bi];
        for (k = 0; k < N; k++) if (post[k] > 1e-6 && Math.abs(sp.cellX[k] - cx) <= 12 && Math.abs(sp.cellZ[k] - cz) <= 12) near += post[k];
        cacheMode[a] = { cx: cx, cz: cz, near: near + names[a].hidden[st] };
      }
      return cacheMode[a];
    }
    function overlap(a, b, st) {
      if (!names[a].post[st] || !names[b].post[st]) return 0;
      if (cacheSt !== st) { cacheSt = st; cacheBlur = []; cacheMode = []; }
      // Two beliefs both concentrated far apart cannot be confused: skip the full pass.
      var ma = mode(a, st), mb = mode(b, st);
      if (ma.near > 0.995 && mb.near > 0.995 && Math.max(Math.abs(ma.cx - mb.cx), Math.abs(ma.cz - mb.cz)) > 24 &&
          names[a].hidden[st] < 0.005 && names[b].hidden[st] < 0.005) return 0;
      if (!cacheBlur[a]) { sp.box(names[a].post[st], 1, bx); cacheBlur[a] = Float32Array.from(bx); }
      if (!cacheBlur[b]) { sp.box(names[b].post[st], 1, by); cacheBlur[b] = Float32Array.from(by); }
      var x = cacheBlur[a], y = cacheBlur[b], bc = 0;
      for (var k = 0; k < N; k++) if (x[k] > 1e-8 && y[k] > 1e-8) bc += Math.sqrt(x[k] * y[k]) / 9;
      return Math.min(1, bc + Math.sqrt(names[a].hidden[st] * names[b].hidden[st]));
    }
    var initial = null;
    if (carry && carry.ident && P > 1) {
      initial = zeros(P);
      names.forEach(function (p, i2) {
        if (!p.carried) return;
        names.forEach(function (q, j2) {
          if (!q.carried) return;
          var row = carry.ident.get(p.name);
          initial[i2][j2] = row && row[q.name] !== undefined ? row[q.name] : 0;
        });
      });
    }
    var ident = P > 1 ? identityLayer(names, T, overlap, o, initial) : null;

    // Hand this run's sensor evidence to the shared map (unless it is frozen).
    if (o.sensor && !o.sensor.frozen) {
      for (var kk = 0; kk < N; kk++) {
        if (!(aExp[kk] > 0)) continue;
        var key = sp.cellX[kk] + "," + sp.cellZ[kk], c0 = o.sensor.cells.get(key) || [0, 0];
        c0[0] += aGot[kk]; c0[1] += aExp[kk];
        o.sensor.cells.set(key, c0);
      }
    }

    return {
      t0: t0, stepMs: step, T: T, space: sp, coreStart: seg.coreStart, coreEnd: seg.coreEnd,
      rates: rates, hits: hitsByStep, ident: ident, ratio: ratio, start: best ? best.start : "forward", priorDelayMs: priorMedian,
      // Most probable queue delay per block of render time, for inspection.
      delays: Wd.map(function (w, b) { var bj = 0; for (var j = 1; j < nC; j++) if (w[j] > w[bj]) bj = j; return [t0 + b * blockMs, cands[bj], +w[bj].toFixed(2)]; }),
      players: names.map(function (p) {
        return { name: p.name, online: p.online, emit: p.emit, post: p.post, hidden: p.hidden, hiddenPost: p.hiddenPost, sessions: p.sessions, filtered: p.filtered };
      })
    };
  }

  /* ---- handover between segments ----------------------------------------- */

  // A name's distribution at a step: the identity-weighted mixture of chains.
  function namePost(run, pi, st) {
    var ps = run.players, G = run.ident ? run.ident[st] : null;
    if (!G) return ps[pi].post[st];
    var N = ps[pi].post[st].length, out = new Float32Array(N);
    for (var c = 0; c < ps.length; c++) {
      var w = G[pi][c];
      if (!(w > 1e-6) || !ps[c].post[st] || !ps[c].emit[st]) continue;
      var src = ps[c].post[st];
      for (var k = 0; k < N; k++) out[k] += w * src[k];
    }
    return out;
  }
  function nameHidden(run, pi, st) {
    var ps = run.players, G = run.ident ? run.ident[st] : null;
    if (!G) return ps[pi].hidden[st];
    var h = 0;
    for (var c = 0; c < ps.length; c++) if (ps[c].post[st] && ps[c].emit[st]) h += G[pi][c] * ps[c].hidden[st];
    return h;
  }

  /* What one segment passes on at handMs: each online CHAIN's belief (visible
     and hidden cells) and the name -> chain matrix there. Chains, not names:
     the next segment continues the chains, and the identity uncertainty
     between them continues in the matrix. */
  function handover(run, handMs) {
    var st = Math.floor((handMs - run.t0) / run.stepMs), sp = run.space, out = new Map();
    run.players.forEach(function (p) {
      if (!p.emit[st] || !p.post[st]) return;
      var cells = [], hcells = [], post = p.post[st], vis = 0, k;
      for (k = 0; k < post.length; k++) vis += post[k];
      for (k = 0; k < post.length; k++) if (post[k] > 1e-5 * vis) cells.push(sp.cellX[k], sp.cellZ[k], post[k] / vis);
      var hp = p.hiddenPost && p.hiddenPost[st];
      if (hp) for (k = 0; k < hp.length; k++) if (hp[k] > 1e-5) hcells.push(sp.cellX[k], sp.cellZ[k], hp[k]);
      out.set(p.name, { cells: cells, hcells: hcells, hidden: p.hidden[st] });
    });
    if (run.ident && run.ident[st]) {
      var G = run.ident[st], ident = new Map();
      run.players.forEach(function (p, i) {
        if (!out.has(p.name)) return;
        var row = {};
        run.players.forEach(function (q, j) { if (out.has(q.name)) row[q.name] = G[i][j]; });
        ident.set(p.name, row);
      });
      out.ident = ident;
    }
    return out;
  }

  /* ---- public ----------------------------------------------------------- */

  /* build(model, {from, to, cache}): the runs (episode segments) whose core
     overlaps [from, to] -- all of them without a range. A long episode's
     segments are computed in order from its start, since each starts from the
     previous one's beliefs; `cache` (any object, kept by the caller for one
     model) holds finished segments between calls. */
  function build(model, opts) {
    var o = Object.assign({}, DEFAULTS, opts || {});
    var sessions = sessionsOf(model);
    if (o.onlyNames) sessions = sessions.filter(function (s) { return o.onlyNames.indexOf(s.name) >= 0; });
    var eps = episodesOf(sessions, o.gapMs), out = [];
    var from = o.from === undefined ? -Infinity : o.from, to = o.to === undefined ? Infinity : o.to;
    var cache = o.cache || null, settings = cache ? JSON.stringify(Object.assign({}, o, { from: 0, to: 0, cache: 0, sensor: 0 })) : "";
    if (cache && cache.settings !== settings) { cache.settings = settings; cache.runs = new Map(); }
    eps.forEach(function (ep) {
      var segs = segmentsOf(ep, o), need = -1, i;
      for (i = 0; i < segs.length; i++) if (segs[i].coreEnd > from && segs[i].coreStart < to) need = i;
      if (need < 0) return;
      var carry = null;
      for (i = 0; i <= need; i++) {
        var seg = segs[i];
        if (i + 1 < segs.length) seg.handMs = segs[i + 1].runStart;
        var key = ep.startMs + "|" + seg.runStart + "|" + seg.runEnd;
        var run = cache && cache.runs.get(key);
        if (!run) {
          run = runSegment(model, ep.sessions, seg, o, carry);
          if (cache) cache.runs.set(key, run);
        }
        if (seg.coreEnd > from && seg.coreStart < to) out.push(run);
        carry = i + 1 < segs.length ? handover(run, seg.handMs) : null;
      }
    });
    return wrap(out, o);
  }

  // A name is listed at a step while online (or in its post-logout render tail).
  function live(p, st) { return !!(p.emit[st] && p.post[st]); }

  function wrap(runs, o) {
    var cache = new Map();
    function locate(ms) {
      for (var i = 0; i < runs.length; i++) {
        var e = runs[i];
        if (ms >= e.coreStart && ms < e.coreEnd && ms >= e.t0 && ms < e.t0 + e.T * e.stepMs) return { ep: e, st: Math.floor((ms - e.t0) / e.stepMs), i: i };
      }
      return null;
    }
    function postOf(at, pi) {
      var key = at.i + ":" + pi + ":" + at.st;
      if (!cache.has(key)) {
        if (cache.size > 4000) cache.clear();
        cache.set(key, namePost(at.ep, pi, at.st));
      }
      return cache.get(key);
    }
    function find(at, name) {
      for (var i = 0; i < at.ep.players.length; i++) if (at.ep.players[i].name === name) return live(at.ep.players[i], at.st) ? i : -1;
      return -1;
    }
    // Mass within r blocks (Euclidean) of a point, by chunk centres.
    function massNear(post, sp, x, z, r) {
      var rc = Math.ceil(r / 16) + 1, cx = Math.floor(x / 16), cz = Math.floor(z / 16), m = 0;
      for (var dz = -rc; dz <= rc; dz++) for (var dx = -rc; dx <= rc; dx++) {
        var k = sp.index(cx + dx, cz + dz);
        if (k < 0) continue;
        var wx = (cx + dx) * 16 + 8, wz = (cz + dz) * 16 + 8;
        if ((wx - x) * (wx - x) + (wz - z) * (wz - z) <= r * r) m += post[k];
      }
      return m;
    }
    function massIn(post, sp, x0, z0, x1, z1) {
      var m = 0, cx0 = Math.floor(x0 / 16), cx1 = Math.floor((x1 - 1) / 16), cz0 = Math.floor(z0 / 16), cz1 = Math.floor((z1 - 1) / 16);
      for (var k = 0; k < post.length; k++) {
        var cx = sp.cellX[k], cz = sp.cellZ[k];
        if (cx >= cx0 && cx <= cx1 && cz >= cz0 && cz <= cz1) m += post[k];
      }
      return m;
    }
    function ranked(at, fn) {
      var out = [];
      at.ep.players.forEach(function (p, pi) {
        if (live(p, at.st)) out.push({ name: p.name, p: fn(postOf(at, pi), at.ep.space), hidden: nameHidden(at.ep, pi, at.st) });
      });
      return out.sort(function (a, b) { return b.p - a.p; });
    }
    function estimate(at, pi) {
      var sp = at.ep.space, post = postOf(at, pi), best = -1, bi = 0;
      var win = new Float64Array(post.length);
      sp.box(post, 1, win);
      for (var k = 0; k < win.length; k++) if (win[k] > best) { best = win[k]; bi = k; }
      var cx = sp.cellX[bi], cz = sp.cellZ[bi], sx = 0, sz = 0, sm = 0;
      // Mass-weighted centre inside that window, for sub-chunk placement.
      for (var dz = -1; dz <= 1; dz++) for (var dx = -1; dx <= 1; dx++) {
        var j = sp.index(cx + dx, cz + dz);
        if (j < 0) continue;
        sx += post[j] * (cx + dx); sz += post[j] * (cz + dz); sm += post[j];
      }
      return { x: (sx / sm) * 16 + 8, z: (sz / sm) * 16 + 8, mass: best, hidden: nameHidden(at.ep, pi, at.st) };
    }
    return {
      options: o, episodes: runs, locate: locate,
      /** Names online at ms. */
      names: function (ms) {
        var at = locate(ms);
        return at ? at.ep.players.filter(function (p) { return live(p, at.st); }).map(function (p) { return p.name; }) : [];
      },
      /** Every online name ranked by probability of being within r blocks of (x, z) at ms. */
      rank: function (ms, x, z, r) {
        var at = locate(ms);
        return at ? ranked(at, function (post, sp) { return massNear(post, sp, x, z, r); }) : [];
      },
      /** Same, for a rectangle of blocks [x0,x1) x [z0,z1). */
      rankBox: function (ms, x0, z0, x1, z1) {
        var at = locate(ms);
        return at ? ranked(at, function (post, sp) { return massIn(post, sp, x0, z0, x1, z1); }) : [];
      },
      massNear: function (name, ms, x, z, r) {
        var at = locate(ms), pi = at ? find(at, name) : -1;
        return pi < 0 ? null : massNear(postOf(at, pi), at.ep.space, x, z, r);
      },
      /** A name's distribution at ms, as chunk cells: [cx, cz, p, ...] above minP. */
      cells: function (name, ms, minP) {
        var at = locate(ms), pi = at ? find(at, name) : -1;
        if (pi < 0) return null;
        var post = postOf(at, pi), sp = at.ep.space, out = [], thr = minP || 1e-3;
        for (var k = 0; k < post.length; k++) if (post[k] >= thr) out.push(sp.cellX[k], sp.cellZ[k], post[k]);
        return { cells: out, hidden: nameHidden(at.ep, pi, at.st), stepStart: at.ep.t0 + at.st * at.ep.stepMs, stepMs: at.ep.stepMs };
      },
      /** Best point for a name: centre of the 3x3-chunk window holding the most mass. */
      estimate: function (name, ms) {
        var at = locate(ms), pi = at ? find(at, name) : -1;
        return pi < 0 ? null : estimate(at, pi);
      },
      hiddenAt: function (name, ms) {
        var at = locate(ms), pi = at ? find(at, name) : -1;
        return pi < 0 ? null : nameHidden(at.ep, pi, at.st);
      },
      /** The queue delay the model settled on, per block of render time: [[blockStartMs, delayMs, weight], ...]. */
      delays: function (from, to) {
        var out = [];
        runs.forEach(function (r) {
          (r.delays || []).forEach(function (d) {
            if (d[0] + o.delayBlockMs > from && d[0] < to && d[0] >= r.coreStart - o.delayBlockMs && d[0] < r.coreEnd) out.push(d);
          });
        });
        return out.sort(function (a, b) { return a[0] - b[0]; });
      },
      /* Per name over [from, to]: the time-averaged distribution (the trail the
         map paints -- where they probably were, weighted by how sure we were)
         and, per step, how concentrated the belief was and how much of it was
         in another dimension. At most maxSteps steps are sampled. */
      history: function (from, to, maxSteps) {
        var byName = new Map(), steps = [], ms, stepMs = o.stepMs;
        for (ms = Math.floor(from / stepMs) * stepMs + stepMs / 2; ms < to; ms += stepMs) steps.push(ms);
        var every = Math.max(1, Math.ceil(steps.length / (maxSteps || 240)));
        steps.forEach(function (t, si) {
          var at = locate(t);
          if (!at) return;
          var sample = si % every === 0, sp = at.ep.space;
          at.ep.players.forEach(function (p, pi) {
            if (!live(p, at.st)) return;
            var h = byName.get(p.name);
            if (!h) { h = { name: p.name, acc: new Map(), n: 0, strip: [] }; byName.set(p.name, h); }
            var e = estimate(at, pi);
            h.strip.push([t, +e.mass.toFixed(3), +e.hidden.toFixed(3), Math.round(e.x), Math.round(e.z)]);
            if (!sample) return;
            var post = postOf(at, pi);
            h.n++;
            for (var k = 0; k < post.length; k++) {
              if (post[k] < 2e-4) continue;
              var key = sp.cellX[k] * 65536 + sp.cellZ[k];
              h.acc.set(key, (h.acc.get(key) || 0) + post[k]);
            }
          });
        });
        var out = [];
        byName.forEach(function (h) {
          var cells = [];
          h.acc.forEach(function (v, key) {
            var w = v / Math.max(1, h.n);
            if (w < 1e-3) return;
            var cx = Math.round(key / 65536), cz = key - cx * 65536;
            cells.push(cx, cz, +w.toFixed(4));
          });
          out.push({ name: h.name, cells: cells, strip: h.strip });
        });
        return out;
      }
    };
  }

  /* Everything a display needs about one moment and one window, in plain data
     (it crosses the worker boundary): each online name's distribution at the
     cursor, its best point and confidence, the window's trails and strips,
     and the ranked list for an area if one is given. */
  function view(occ, q) {
    var now = occ.names(q.cursor).map(function (name) {
      var c = occ.cells(name, q.cursor, q.minP || 0.002), e = occ.estimate(name, q.cursor);
      return { name: name, cells: c.cells, hidden: c.hidden, x: e.x, z: e.z,
               near32: occ.massNear(name, q.cursor, e.x, e.z, 32), near64: occ.massNear(name, q.cursor, e.x, e.z, 64) };
    });
    var dFrom = q.from !== undefined ? q.from : q.cursor - 1800000, dTo = q.to !== undefined ? q.to : q.cursor + 1800000;
    var delays = occ.delays(dFrom, dTo), dNow = null;
    delays.forEach(function (d) { if (d[0] <= q.cursor) dNow = d; });
    return {
      cursor: q.cursor, stepMs: occ.options.stepMs, now: now,
      delay: { auto: occ.options.delayEM, nowMs: dNow ? dNow[1] : null, series: delays, fixedMs: occ.options.delayEM ? null : occ.options.delayMedianMs },
      history: q.history ? occ.history(q.from, Math.min(q.to, q.cursor + 1), q.maxSteps) : null,
      area: q.area ? { x: q.area.x, z: q.area.z, r: q.area.r, ranked: occ.rank(q.cursor, q.area.x, q.area.z, q.area.r) } : null
    };
  }

  DV.occupancy = { build: build, view: view, DEFAULTS: DEFAULTS, boxSum: boxSum };
})(window.DV);
