/* ============================================================================
   infer.js -- the two things that go beyond plotting: recovering HEIGHT from the
   isometric maps, and stitching chunk loads into player TRACKS.
   ----------------------------------------------------------------------------
   Both rest on measurements made against this server rather than assumptions;
   the numbers quoted in the comments are reproducible from the logged data.
   ========================================================================= */

window.DV = window.DV || {};

(function (DV) {
  "use strict";

  var M = DV.model;

  /* ==========================================================================
     HEIGHT FROM THE ISOMETRIC MAPS
     --------------------------------------------------------------------------
     A flat overhead tile pins X and Z but says nothing about Y -- it is a
     top-down projection, so a change at y=8 and one at y=200 land on the same
     tile. The isometric maps are shot at inclination 30, which folds height into
     the vertical screen axis, and that is the missing constraint.

     Dynmap gives each map a worldtomap matrix (row-major 3x3):

         mapX = m0*x + m1*y + m2*z
         mapY = m3*x + m4*y + m5*z

     For this server's isometric map "t":
         mapX =  11.3137*x + 0*y - 11.3137*z      <- no y term: fixes x-z only
         mapY =  -5.6569*x + 13.8564*y - 5.6569*z <- y appears HERE

     So once a flat tile has given us x and z to within its 8 blocks, an
     isometric tile confines mapY to its own 128px band, and y is the only
     unknown left:

         y = (mapY + 5.6569*(x + z)) / 13.8564

     Verified against a point whose height is published independently -- the world
     spawn at (-252, 88, 111). Its isometric tile is -33,15; feeding that tile
     plus the flat tile's x/z back through the above yields y in [77.7, 93.5],
     which contains the true 88. Band width ~16 blocks, of which ~9 comes from the
     tile's own 128px height and the rest from the 8-block x/z uncertainty --
     narrowing x/z (by diffing tile images) would tighten it to about 9.

     Requires the tracker to be logging more than one map type (MAP_TYPE="").
     ======================================================================== */

  function tileSizeOf(mapCfg) {
    return 128 << (parseInt(mapCfg.tilescale, 10) || 0);
  }

  /* World point -> tile coordinates on a given map. */
  function worldToTile(mapCfg, x, y, z) {
    var a = mapCfg.worldtomap, s = tileSizeOf(mapCfg);
    var mx = a[0] * x + a[1] * y + a[2] * z;
    var my = a[3] * x + a[4] * y + a[5] * z;
    return { tx: Math.floor(mx / s), tz: Math.floor(my / s) };
  }

  /* The band of heights consistent with an isometric tile, given the x/z box a
     flat tile already established. Returns null when the map carries no height
     information (m4 == 0, i.e. a straight overhead projection). */
  function heightBand(isoCfg, isoTx, isoTz, world) {
    var a = isoCfg.worldtomap, s = tileSizeOf(isoCfg);
    if (!a || Math.abs(a[4]) < 1e-9) return null;
    var lo = Infinity, hi = -Infinity;
    var edges = [isoTz * s, (isoTz + 1) * s];
    // Corners of the flat tile's x/z box, against both edges of the iso band.
    for (var xi = 0; xi < 2; xi++) {
      for (var zi = 0; zi < 2; zi++) {
        var x = xi ? world.x1 : world.x0;
        var z = zi ? world.z1 : world.z0;
        for (var e = 0; e < 2; e++) {
          var y = (edges[e] - a[3] * x - a[5] * z) / a[4];
          if (y < lo) lo = y;
          if (y > hi) hi = y;
        }
      }
    }
    return { yMin: lo, yMax: hi, width: hi - lo };
  }

  /* Pair each flat tile change with isometric changes stamped at nearly the same
     moment, and intersect their height bands. Several isometric maps agreeing
     narrows the answer; one is usually enough to be useful. */
  function inferHeights(model, mapConfigs, opts) {
    opts = opts || {};
    var tolMs = opts.tolMs === undefined ? 2000 : opts.tolMs;
    var flatName = model.mapType;
    var out = { attempted: 0, resolved: 0, rejected: 0, bands: new Map(), medianWidth: NaN };
    if (!model.allTiles || !mapConfigs) return out;

    // Isometric maps only: a second overhead map adds no height information.
    var isoNames = Object.keys(mapConfigs).filter(function (n) {
      var c = mapConfigs[n];
      return n !== flatName && c.worldtomap && Math.abs(c.worldtomap[4]) > 1e-9;
    });
    if (!isoNames.length) return out;

    var byTime = new Map();
    model.allTiles.forEach(function (t) {
      if (isoNames.indexOf(t.map) < 0) return;
      var k = Math.round(t.rawTileMs / 1000);
      if (!byTime.has(k)) byTime.set(k, []);
      byTime.get(k).push(t);
    });

    var widths = [];
    model.tiles.forEach(function (t) {
      out.attempted++;
      var sec = Math.round(t.rawTileMs / 1000);
      var span = Math.ceil(tolMs / 1000);
      var world = M.tileWorld(t.tx, t.tz, model.blocksPerTile);
      var lo = -Infinity, hi = Infinity, used = 0;
      for (var d = -span; d <= span; d++) {
        var bucket = byTime.get(sec + d);
        if (!bucket) continue;
        for (var i = 0; i < bucket.length; i++) {
          var iso = bucket[i];
          var band = heightBand(mapConfigs[iso.map], iso.tx, iso.tz, world);
          if (!band) continue;
          /* Only accept an isometric tile whose x-z constraint is consistent with
             this flat tile; otherwise we would be intersecting bands from two
             unrelated changes that merely happened at the same second. */
          if (!consistentXZ(mapConfigs[iso.map], iso, world)) continue;
          lo = Math.max(lo, band.yMin);
          hi = Math.min(hi, band.yMax);
          used++;
        }
      }
      /* Reject bands that fall outside the world's build range. Two changes can
         coincide in time without being the same change, and the x-z check above
         only constrains one axis -- a wrong pairing shows up as a height no block
         can occupy (a band at y -200 was the tell). Better to say nothing than to
         report a confident impossibility. */
      var yFloor = opts.yMin === undefined ? -64 : opts.yMin;
      var yCeil = opts.yMax === undefined ? 320 : opts.yMax;
      if (used && lo <= hi && hi >= yFloor && lo <= yCeil) {
        out.resolved++;
        widths.push(hi - lo);
        out.bands.set(t.i, { yMin: Math.max(lo, yFloor), yMax: Math.min(hi, yCeil), sources: used });
      } else if (used) {
        out.rejected++;
      }
    });
    widths.sort(function (a, b) { return a - b; });
    out.medianWidth = widths.length ? widths[widths.length >> 1] : NaN;
    return out;
  }

  /* Does this isometric tile's mapX band overlap the flat tile's x-z box at any
     plausible height? mapX has no y term on these projections, so this is a clean
     independent check. */
  function consistentXZ(isoCfg, isoTile, world) {
    var a = isoCfg.worldtomap, s = tileSizeOf(isoCfg);
    var lo = isoTile.tx * s, hi = lo + s;
    var mn = Infinity, mx = -Infinity;
    for (var xi = 0; xi < 2; xi++) {
      for (var zi = 0; zi < 2; zi++) {
        var v = a[0] * (xi ? world.x1 : world.x0) + a[2] * (zi ? world.z1 : world.z0);
        if (v < mn) mn = v;
        if (v > mx) mx = v;
      }
    }
    return mx >= lo && mn <= hi;
  }

  /* ==========================================================================
     PLAYER TRACKS
     --------------------------------------------------------------------------
     Chunk loads are the movement signal. Dynmap redraws a chunk when it is
     loaded, which is what happens as a player walks into new terrain -- and the
     classification in model.js already separates those from likely block edits.

     What does NOT work, and is worth writing down because it looks like it
     should: reading direction out of the emission order. Tiles arrive from the
     feed sorted by ascending x -- within a single second of tile_ts, where time
     cannot explain the ordering, x is perfectly ascending in 92% of polls. That
     is Dynmap's render queue iterating its dirty set in coordinate order, not
     players moving east. Any tracker built on emission order measures the
     server's for-loop.

     What does work is proximity in space and time. A player generates loads in a
     connected chain: successive loads are close together and close in time,
     while two players on opposite sides of the map are not. So link greedily --
     attach each load to the nearest open track within a distance and time gate,
     otherwise start a new one. The player roster then acts as the check: the
     number of concurrent tracks should track the number of people online, and
     that is a falsifiable prediction rather than a picture.
     ======================================================================== */

  /* A loaded tile is NOT where the player is.

     Measured over 42.9h of stretches with exactly one player online: the tiles
     loading in any 30s window sit a median 10.8 tiles (86 blocks, ~5.4 chunks)
     from the centre of the group -- a view-distance disc around the player, not
     a point on their path. And one 8x8 tile stands in for the whole 16x16 chunk
     it belongs to: of the chunks touched, 793 contributed a single tile and only
     12 contributed all four.

     So the player's position is estimated as the CENTROID of the tiles loading in
     a short slice, and the track is the chain of those centroids. Linking raw
     tiles instead makes the path hop back and forth across the disc, which
     inflates the apparent speed -- centroid motion comes out at a median 2.2
     blocks/s (p90 5.8), squarely walking-to-sprinting, whereas tile-to-tile
     linking suggested 3.8-8.5.

     Chunks, not tiles, are counted: two tiles of the same chunk are one load. */
  /* ==========================================================================
     TURNING ANY MAP TYPE'S TILE INTO A WORLD POSITION
     --------------------------------------------------------------------------
     Every map is a linear projection of the world, so each is invertible -- but
     only two of the three world axes are pinned by a 2D tile, and which two
     depends on the projection:

       flat2  mapX = 16x, mapY = -16z          -> x and z directly, y unknown
       t      mapX = 11.31(x-z)                -> pins (x-z) exactly
              mapY = -5.66(x+z) + 13.86y       -> mixes the other axis WITH height

     So an isometric tile fixes one diagonal precisely and leaves the other
     smeared by however wrong the assumed height is. Inverting at a nominal y=64
     still gives a usable position, just a looser one, and the smear is quantified
     here rather than hidden: a height error dy displaces the answer along the
     anti-diagonal by (a4/det)*dy per axis.

     Worth doing because the isometric maps fire far more often than the flat one
     -- 7,388 events to 975 over the same period, since one chunk's projected
     column crosses several isometric tiles -- so they cover moments the flat map
     misses entirely. Flat tiles set position when present; isometric tiles fill
     the gaps, carrying a bigger error bar.
     ======================================================================== */
  function projector(mapCfg, nominalY) {
    var a = mapCfg && mapCfg.worldtomap;
    if (!a) return null;
    var s = tileSizeOf(mapCfg);
    var y = nominalY === undefined ? 64 : nominalY;
    var A = a[0], B = a[2], C = a[3], D = a[5];
    var det = A * D - B * C;
    if (Math.abs(det) < 1e-9) return null;
    // How far a 64-block height error moves the answer, in blocks.
    var smear = Math.abs(a[4] * 64 / det) * Math.max(Math.abs(A), Math.abs(B));
    return {
      smear: smear,
      // Tile centre -> world (x, z) at the nominal height.
      toWorld: function (tx, tz) {
        var mx = (tx + 0.5) * s - a[1] * y;
        var my = (tz + 0.5) * s - a[4] * y;
        return { x: (D * mx - B * my) / det, z: (-C * mx + A * my) / det };
      }
    };
  }

  /* Every logged tile, from every map type, as a world position with an honest
     error bar. Flat tiles are worth ~8 blocks; isometric ones however much the
     height ambiguity smears them. */
  function worldPoints(model, mapConfigs, opts) {
    opts = opts || {};
    var out = [];
    var src = model.allTiles && model.allTiles.length ? model.allTiles : model.tiles;
    var projs = {}, bpt = model.blocksPerTile;
    for (var i = 0; i < src.length; i++) {
      var t = src[i];
      var cfg = mapConfigs ? mapConfigs[t.map] : null;
      /* A tile from a map we cannot project is SKIPPED, never assumed flat.
         Falling through to flat geometry here silently reinterpreted every
         isometric tile as an overhead one -- the coordinates are in a different
         space entirely, so the positions were nonsense and the tracks built on
         them agreed with the player count only 7% of the time, against 36% once
         the projection was applied. Wrong data is worse than less data. */
      if (t.map !== model.mapType && !cfg) continue;
      if (t.map === model.mapType) {
        // The map the model is built on: use the exact tile geometry.
        var w = M.tileWorld(t.tx, t.tz, bpt);
        var bx = (w.x0 + w.x1) / 2, bz = (w.z0 + w.z1) / 2;
        if (t.blockCells && t.blockCells.length) {
          bx = 0; bz = 0;
          t.blockCells.forEach(function (c) { bx += c.x + 0.5; bz += c.z + 0.5; });
          bx /= t.blockCells.length; bz /= t.blockCells.length;
        }
        out.push({ ms: t.tileMs !== undefined ? t.tileMs : t.rawTileMs,
                   x: bx, z: bz,
                   err: bpt, map: t.map, kind: t.kind, online: t.online, roster: t.roster });
        continue;
      }
      if (!(t.map in projs)) projs[t.map] = projector(cfg, opts.nominalY);
      var pr = projs[t.map];
      if (!pr) continue;
      var p = pr.toWorld(t.tx, t.tz);
      out.push({ ms: t.tileMs !== undefined ? t.tileMs : (t.rawTileMs - (model.skew ? model.skew.ms : 0)),
                 x: p.x, z: p.z, err: Math.max(bpt, pr.smear), map: t.map,
                 kind: t.kind, online: t.online, roster: t.roster });
    }
    out.sort(function (a, b) { return a.ms - b.ms; });
    return out;
  }

  /* One-to-one gated association, independently implemented. SORT section 3.3
     motivates the constraint, not this distance model. Research and limits:
     docs/research/2026-10-15-tracking.md. Rows <= columns; each row has its own
     unmatched column, so impossible links are never forced. */
  function minimumAssignment(costs) {
    if (!costs.length) return [];
    var n = costs.length, m = costs[0].length;
    var u = Array(n + 1).fill(0), v = Array(m + 1).fill(0);
    var p = Array(m + 1).fill(0), way = Array(m + 1).fill(0);
    for (var i = 1; i <= n; i++) {
      p[0] = i;
      var j0 = 0, minv = Array(m + 1).fill(Infinity), used = Array(m + 1).fill(false);
      do {
        used[j0] = true;
        var i0 = p[j0], delta = Infinity, j1 = 0;
        for (var j = 1; j <= m; j++) {
          if (used[j]) continue;
          var cur = costs[i0 - 1][j - 1] - u[i0] - v[j];
          if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
          if (minv[j] < delta) { delta = minv[j]; j1 = j; }
        }
        for (j = 0; j <= m; j++) {
          if (used[j]) { u[p[j]] += delta; v[j] -= delta; }
          else minv[j] -= delta;
        }
        j0 = j1;
      } while (p[j0] !== 0);
      do { j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0);
    }
    var result = Array(n).fill(-1);
    for (var c = 1; c <= m; c++) if (p[c]) result[p[c] - 1] = c - 1;
    return result;
  }

  function buildTracks(model, opts) {
    opts = opts || {};
    /* 60s, not 20s. The calibration session showed why: per-20s-slice centroids
       of a STANDING player hop 100-200 blocks between disc fragments (phantom
       "sprinting"), while per-60s centroids wander only 12-36 blocks. Coarser
       time, but the signal has no better native precision anyway -- and the
       session ground truth scores 60s best on every metric (fewest spurious
       tracks, best roster agreement, no phantom modes). */
    var sliceMs = opts.sliceMs === undefined ? 60000 : opts.sliceMs;
    // Extending this to three slices raised the saved fast-run p50 error from
    // 81 to 157 blocks and invented extra crowded-run crossings. Keep geometry
    // conservative; retain identity across nearby fragments separately below.
    var maxGapMs = opts.maxGapMs === undefined ? sliceMs : opts.maxGapMs;
    // A player cannot cross more than this many tiles between slices. 12 tiles
    // over 20s is ~4.8 blocks/s, near sprinting; boats and elytra get the slack
    // from maxDist scaling with the slice length.
    /* 9 blocks/s of allowed travel between slices: above sprint-jumping (7.1)
       and boats (8), below ice boats and elytra -- those are supposed to break
       the track and surface as events. The old 4.8 b/s cap silently broke tracks
       on an ordinary sprint. */
    var maxStep = opts.maxStep === undefined ? Math.max(64, 9 * (sliceMs / 1000)) : opts.maxStep;
    /* Was 176 -- twice the measured load-disc radius, reasoned from the disc
       alone. Measured on the test bed (three scripted players, 1,541 renders,
       positions known to the block) a wider radius is better on every count:

         radius   p50     p90    attribution
            88   123b    408b        64%
           176    62b    396b        65%
           240    59b    192b        67%
           320    59b    192b        95%

       The reasoning behind 176 was not wrong about the disc; it was wrong about
       what splits a disc. A player crossing fresh ground generates chunks in a
       spread wider than the disc they sit in, and cutting at twice the radius
       chopped ONE player's field into fragments that then competed with each
       other for the same name. Merging them costs nothing real: two players
       close enough to fall in one cluster at 240 blocks could not be told apart
       at 176 either -- the estimate simply claimed they could. */
    var clusterRadius = opts.clusterRadius === undefined ? 240 : opts.clusterRadius;
    var minPoints = opts.minPoints === undefined ? 3 : opts.minPoints;
    /* WHICH RENDERS COUNT AS EVIDENCE -- decided by how many there are, not by
       a constant, because the two servers measured disagree and both are right
       about themselves.

       A tile alone on a chunk boundary is what Dynmap draws when somebody walks
       into new ground; a cluster of tiles is usually somebody building. Keeping
       only the first kind filters out a neighbour's construction site, which is
       worth doing WHEN THERE ARE ENOUGH OF THEM:

                          load share   only loads          every render
         production          68.2%     125b, 88% named     125b, 71% named
         test bed (plains)   15.3%      91b, 27% named      37b, 100% named
         test bed (peaks)     7.9%     -- starved --

       On a long-lived server most ground is already generated, so a load tile
       is a rare and meaningful event and two thirds of renders are loads. A
       player exploring fresh terrain inverts that: chunks generate in dense
       clusters, almost nothing is "isolated", and the filter throws away 90% of
       the evidence to keep a handful of samples that are not even the ones it
       thinks they are.

       So the rule is a starvation test. Above the threshold the classifier is
       doing its job and is trusted; below it there are not enough loads to
       build a position out of, and every render is better evidence than a
       filtered few. The gap between the two populations (68% against 8-15%) is
       wide enough that the line can sit anywhere sensible between them. */
    var kinds = opts.kind || "auto";
    if (kinds === "auto") {
      var loadN = 0, totalN = 0;
      for (var ki = 0; ki < model.tiles.length; ki++) {
        if (model.tiles[ki].kind === "load") loadN++;
        totalN++;
      }
      kinds = (totalN && loadN / totalN >= 0.35 && loadN >= minPoints * 3) ? "load" : "all";
    }

    /* EVERY POINT IN THE LOG, ALWAYS. There is deliberately no from/to here.
       Almost nothing in this file is a local decision: attribution resolves by
       elimination across every track in the build, and a track is only a track
       because of what came before and after it. Building inside a view window
       therefore did not show a slice of the answer, it computed a different
       answer -- the same evening named fewer players when looked at through a
       narrower window, and every track was cut at the window edge and its ends
       read as arrivals and departures that never happened.

       The window is a display range. It decides what is drawn, listed and
       scored, never what is inferred. tracksInWindow() is how a caller takes
       its slice, after the fact. */

    /* ---- 1. slice time, and inside each slice group the loads spatially ---
       Two players in different places produce two discs in the same slice, so a
       slice can yield more than one estimate. Single-linkage at roughly twice the
       view radius keeps one player's disc together without merging two players
       who happen to be loading at the same moment. */
    /* Source points: every map type when a projection table is supplied,
       otherwise just the model's own map. Each carries its own error, so a slice
       fed only by isometric tiles is marked as the looser estimate it is. */
    var pts = opts.worldPoints || worldPoints(model, opts.mapConfigs, opts);
    var nodes = [];
    var slice = [], sliceStart = null;

    function flushSlice() {
      if (!slice.length) return;
      /* PRECISION FIRST. A flat tile fixes position to 8 blocks; an isometric one
         to about 78, because inverting it needs a height we do not know (verified
         against the world spawn: 38 blocks off at a nominal y=64, 5 blocks off at
         the true height). The isometric maps also fire roughly seven times more
         often, so mixing the two lets the loose majority drag every centroid and
         scatter the clusters -- which is what happened: tracks went to zero.

         So use the precise source when it exists, and fall back to the loose one
         only for moments the flat map missed entirely. That keeps the ~10% extra
         time coverage the isometric maps genuinely add without paying for it in
         position. */
      var precise = [];
      var preciseErr = (model.blocksPerTile || 8) * 2;
      for (var q = 0; q < slice.length; q++) if (slice[q].err <= preciseErr) precise.push(slice[q]);
      var use = precise.length ? precise : slice;
      var groups = clusterTiles(use, clusterRadius);
      var looseOnly = !precise.length;
      for (var g = 0; g < groups.length; g++) {
        var grp = groups[g];
        /* Centre of the EXTENT, not of the density.

           A render does not mean "a player was here". Dynmap announces a tile
           only when its image actually changed -- IsoHDPerspective.java pushes
           the client update inside `if (mtile.matchesHashCode(crc) == false)`
           -- and what triggers a render is a block event, never a chunk load:
           the shipped render-triggers are blockplaced, blockbreak, leavesdecay,
           blockburn, chunkgenerated, blockformed, blockfaded, blockspread,
           pistonmoved, explosion, structuregrow and blockgrow. Block events only
           fire in LOADED chunks, so the player's part is holding chunks loaded
           while mobs and growth decide what changes inside them. Renders pile up
           wherever something grows or decays inside the loaded disc and stop
           dead where nothing does.

           At the calibration spot that terrain was a dark-oak forest to the
           north; the open stone the player actually stood on has not re-rendered
           since January. Averaging the renders therefore walks the estimate into
           the forest -- 102/112/143 blocks off the three known positions. The
           disc, though, is still centred on the player, so take the middle of
           the span the renders cover rather than their centre of mass: 63/64/101
           blocks off, and X lands within 2 blocks twice (2172 vs 2174, 2124 vs
           2122). What is left is nearly pure Z, the south half of the disc being
           clipped by ground too barren to ever report.

           Trimming the span to 5-95% is worse (106 blocks), not better -- the
           extreme points are exactly the ones that pin the disc edge. */
        var chunks = new Map(), maps = {};
        var sw = 0;
        var minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
        for (var k = 0; k < grp.length; k++) {
          sw += 1 / Math.max(1, grp[k].err * grp[k].err);
          if (grp[k].x < minX) minX = grp[k].x;
          if (grp[k].x > maxX) maxX = grp[k].x;
          if (grp[k].z < minZ) minZ = grp[k].z;
          if (grp[k].z > maxZ) maxZ = grp[k].z;
          var ck = Math.floor(grp[k].x / 16) + "," + Math.floor(grp[k].z / 16);
          chunks.set(ck, true);
          maps[grp[k].map] = (maps[grp[k].map] || 0) + 1;
        }
        var cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2;
        var rad = 0;
        for (k = 0; k < grp.length; k++) rad += Math.hypot(grp[k].x - cx, grp[k].z - cz);
        nodes.push({
          ms: sliceStart + sliceMs / 2, cx: cx, cz: cz,      // WORLD blocks
          tiles: grp.length, chunks: chunks.size, maps: maps,
          radius: grp.length ? rad / grp.length : 0,          // blocks
          /* NOT the formal sqrt(1/sum-weights): that says 2 blocks with fifteen
             8-block tiles, while the three known positions of the calibration
             session land 63-101 blocks from the extent centre. The renders are
             not scattered evenly around the player -- they follow whatever
             terrain is tickable inside the loaded disc -- so the bias does not
             shrink with more samples. The honest uncertainty is tied to the disc
             radius itself. */
          /* ONE RENDER IS NOT A 12-BLOCK FIX. The measured radius of a group is
             only meaningful once there are enough renders to have sampled the
             disc: a slice holding a single tile has radius 0, and the formula
             was reporting that as an 8-to-12-block position when the tile is a
             median 86 blocks from the player (42.9h of solo stretches). Half a
             track's slices hold one or two renders, so this was the dominant
             source of the scribble -- two overconfident single-tile estimates
             200 blocks apart cleared the noise floor and got drawn as walking.

             The floor is the disc radius shrunk by the square root of the
             sample count, which is what averaging n draws from the disc buys,
             and never below the bias the extent centre carries anyway. */
          err: Math.max(Math.sqrt(1 / sw), (grp.length ? rad / grp.length : 0) * 0.6,
                        DISC_BLOCKS / Math.sqrt(grp.length), 12),
          loose: looseOnly,
          online: grp[grp.length - 1].online, roster: grp[grp.length - 1].roster
        });
      }
      slice = [];
    }

    for (var i = 0; i < pts.length; i++) {
      var t = pts[i];
      if (kinds !== "all" && t.kind && t.kind !== kinds) continue;
      // .ms, not .tileMs: these are world points from any map, not flat tiles.
      var bucket = Math.floor(t.ms / sliceMs) * sliceMs;
      if (sliceStart === null) sliceStart = bucket;
      if (bucket !== sliceStart) { flushSlice(); sliceStart = bucket; }
      slice.push(t);
    }
    flushSlice();

    /* ---- 2. link centroids across slices into tracks ------------------- */
    var open = [], done = [], nextId = 1;
    function appendNode(best, nd) {
      if (best.points.length) best.dist += Math.hypot(nd.cx - best.lastTx, nd.cz - best.lastTz);
      best.points.push({ ms: nd.ms, tx: nd.cx, tz: nd.cz, radius: nd.radius, err: nd.err,
                         chunks: nd.chunks, online: nd.online, roster: nd.roster });
      best.chunks += nd.chunks;
      best.lastMs = nd.ms; best.lastTx = nd.cx; best.lastTz = nd.cz;
      if (nd.cx < best.minTx) best.minTx = nd.cx;
      if (nd.cx > best.maxTx) best.maxTx = nd.cx;
      if (nd.cz < best.minTz) best.minTz = nd.cz;
      if (nd.cz > best.maxTz) best.maxTz = nd.cz;
      var snap = DV.snapshotAt && DV.snapshotAt(model, nd.ms);
      if (snap && !snap.truncated && snap.roster.length) {
        // Identity feasibility spans the track, not just its last two samples.
        // A -> A+B -> B is a handoff even though adjacent rosters intersect.
        best._rosterPossible = best._rosterPossible
          ? best._rosterPossible.filter(function (nm) { return snap.roster.indexOf(nm) >= 0; })
          : snap.roster.slice();
      }
    }
    function compatible(tr, nd) {
      if (!DV.snapshotAt) return true;
      var a = DV.snapshotAt(model, tr.lastMs), b = DV.snapshotAt(model, nd.ms);
      if (a && b && model.uncoveredMs && model.uncoveredMs(tr.lastMs, nd.ms) > (model.retentionMs || 28000)) return false;
      if (!a || !b || a.truncated || b.truncated || b.resumed) return !b || !b.resumed;
      // Slice midpoints can precede a join by half a slice after render-delay
      // correction. An empty edge sample must not discard that first anchor.
      if (!a.roster.length || !b.roster.length) return true;
      if (opts.cumulativeRoster !== false && tr._rosterPossible && !tr._rosterPossible.some(function (nm) { return b.roster.indexOf(nm) >= 0; })) return false;
      // Complete disjoint rosters prove that the old identity cannot continue.
      // A truncated sample does not prove a departure.
      return a.roster.some(function (nm) { return b.roster.indexOf(nm) >= 0; });
    }
    for (var n = 0; n < nodes.length;) {
      var batch = [], batchMs = nodes[n].ms;
      while (n < nodes.length && nodes[n].ms === batchMs) batch.push(nodes[n++]);
      // Stable ties must not depend on the server's tile emission order.
      batch.sort(function (a, b) { return a.cx - b.cx || a.cz - b.cz; });
      for (var k2 = open.length - 1; k2 >= 0; k2--) {
        if (batchMs - open[k2].lastMs > maxGapMs) { done.push(open[k2]); open.splice(k2, 1); }
      }
      /* Linking is O(nodes x open). If a pathological input leaves hundreds of
         tracks open at once the whole build crawls, so retire the stalest rather
         than degrade without saying why. */
      if (open.length > 64) {
        open.sort(function (x, y) { return x.lastMs - y.lastMs; });
        while (open.length > 64) done.push(open.shift());
      }
      var unmatched = (open.length + 1) * 4, impossible = unmatched * (open.length + 1) * 4;
      var costs = open.map(function (tr) {
        var elapsed = (batchMs - tr.lastMs) / sliceMs;
        return batch.map(function (nd) {
          var d = Math.hypot(nd.cx - tr.lastTx, nd.cz - tr.lastTz);
          if (elapsed <= 0 || d > maxStep * elapsed || !compatible(tr, nd)) return impossible;
          var predicted = d;
          // Motion helps only when measured displacement clears the error bars.
          // A noisy stationary disc must never acquire a confident velocity.
          if (tr.points.length >= 2 && opts.predictMotion !== false) {
            var prev = tr.points[tr.points.length - 2], last = tr.points[tr.points.length - 1];
            var dt = last.ms - prev.ms, dx = last.tx - prev.tx, dz = last.tz - prev.tz;
            if (dt > 0 && Math.hypot(dx, dz) > prev.err + last.err && Math.hypot(dx, dz) / dt <= maxStep / sliceMs) {
              var f = Math.min(1, (batchMs - tr.lastMs) / dt);
              predicted = Math.hypot(nd.cx - tr.lastTx - dx * f, nd.cz - tr.lastTz - dz * f);
            }
          }
          return (d * 0.25 + Math.min(predicted, maxStep * elapsed) * 0.75) / (maxStep * elapsed);
        }).concat(Array(open.length).fill(unmatched));
      });
      var matches = minimumAssignment(costs), consumed = new Set();
      for (k2 = 0; k2 < matches.length; k2++) {
        var col = matches[k2];
        if (col < 0 || col >= batch.length || costs[k2][col] >= unmatched) continue;
        appendNode(open[k2], batch[col]);
        consumed.add(col);
      }
      for (var bi = 0; bi < batch.length; bi++) {
        if (consumed.has(bi)) continue;
        var nd = batch[bi];
        var fresh = { id: nextId++, points: [], startMs: nd.ms, lastMs: nd.ms,
          lastTx: nd.cx, lastTz: nd.cz, minTx: nd.cx, maxTx: nd.cx,
          minTz: nd.cz, maxTz: nd.cz, dist: 0, chunks: 0 };
        appendNode(fresh, nd);
        open.push(fresh);
      }
    }
    done = done.concat(open);

    /* MERGE PARALLEL TRACKS. One player's load disc is sparse -- a 20s slice
       holds a median of four tiles spread across a couple of hundred blocks --
       so single-linkage inside a slice often splits the disc into fragments, and
       the linker then runs several tracks side by side through the same area at
       the same time. The calibration session made it concrete: one player
       standing still produced FOUR overlapping tracks. Two tracks that overlap
       in time with mean positions inside one cluster radius are the same disc,
       so fold them together. Two players genuinely that close are one track
       anyway -- this signal cannot tell them apart, and pretending otherwise is
       how you get five tracks for three players. */
    function meanPos(tr) {
      // Cached: the merge loop reads means inside an O(n^2) pair scan, and
      // recomputing over the full point list each time made the whole build
      // forty times slower than the linking it was cleaning up after.
      if (!tr._mean) {
        var sx = 0, sz = 0;
        for (var q = 0; q < tr.points.length; q++) { sx += tr.points[q].tx; sz += tr.points[q].tz; }
        tr._mean = { x: sx / tr.points.length, z: sz / tr.points.length };
      }
      return tr._mean;
    }
    var merged = true;
    while (merged) {
      merged = false;
      for (var a2 = 0; a2 < done.length; a2++) {
        for (var b2 = a2 + 1; b2 < done.length; b2++) {
          var A = done[a2], B = done[b2];
          var overlap = Math.min(A.lastMs, B.lastMs) - Math.max(A.startMs, B.startMs);
          if (overlap <= 0) continue;
          var pa = meanPos(A), pb = meanPos(B);
          if (Math.hypot(pa.x - pb.x, pa.z - pb.z) > clusterRadius) continue;
          // Equal whole-track means do not imply one player: crossing paths can
          // have identical means while being hundreds of blocks apart at once.
          var ai = 0, bj = 0, separated = false;
          while (ai < A.points.length && bj < B.points.length) {
            var ap = A.points[ai], bp = B.points[bj];
            if (ap.ms < bp.ms) { ai++; continue; }
            if (bp.ms < ap.ms) { bj++; continue; }
            if (Math.hypot(ap.tx - bp.tx, ap.tz - bp.tz) > clusterRadius) { separated = true; break; }
            ai++; bj++;
          }
          if (separated) continue;
          // fold B into A and recompute everything derived from the points
          A.points = A.points.concat(B.points).sort(function (u, v) { return u.ms - v.ms; });
          /* Fragments from one build share slice midpoints, so after the sort the
             merged list holds PAIRS at the same instant. Left alone they zigzag
             the distance sum (the path would hop fragment-to-fragment every
             slice); coalesce same-instant points into one err-weighted estimate
             instead. */
          var co = [];
          for (var q3 = 0; q3 < A.points.length; q3++) {
            var last = co[co.length - 1];
            if (last && A.points[q3].ms === last.ms) {
              var w1 = 1 / Math.max(1, last.err * last.err);
              var w2 = 1 / Math.max(1, A.points[q3].err * A.points[q3].err);
              last.tx = (last.tx * w1 + A.points[q3].tx * w2) / (w1 + w2);
              last.tz = (last.tz * w1 + A.points[q3].tz * w2) / (w1 + w2);
              last.radius = Math.max(last.radius || 0, A.points[q3].radius || 0,
                                     Math.hypot(last.tx - A.points[q3].tx, last.tz - A.points[q3].tz));
              last.err = Math.max(last.err, A.points[q3].err);
              last.chunks = (last.chunks || 0) + (A.points[q3].chunks || 0);
            } else {
              co.push(A.points[q3]);
            }
          }
          A.points = co;
          A._mean = null;
          A.startMs = A.points[0].ms;
          A.lastMs = A.points[A.points.length - 1].ms;
          A.lastTx = A.points[A.points.length - 1].tx;
          A.lastTz = A.points[A.points.length - 1].tz;
          A.chunks += B.chunks;
          A.minTx = Math.min(A.minTx, B.minTx); A.maxTx = Math.max(A.maxTx, B.maxTx);
          A.minTz = Math.min(A.minTz, B.minTz); A.maxTz = Math.max(A.maxTz, B.maxTz);
          A.dist = 0;
          for (var q2 = 1; q2 < A.points.length; q2++) {
            A.dist += Math.hypot(A.points[q2].tx - A.points[q2 - 1].tx,
                                 A.points[q2].tz - A.points[q2 - 1].tz);
          }
          done.splice(b2, 1);
          merged = true;
          b2--;               // keep scanning against the grown A in place --
          continue;           // restarting the whole sweep per merge was O(n^3)
        }
      }
    }

    var tracks = done.filter(function (tr) { return tr.points.length >= minPoints; });
    /* THE REVIEWER'S OWN ANSWERS, bound to the data before anything is read off
       it. bindOverrides fixes which track each one landed on; the moves are
       applied here, because a corrected position has to be in place before
       attribution judges what could have got there and before the path is
       settled around it. Nothing happens at all when no overrides are passed,
       which is how the scoring tools run. */
    var overrides = bindOverrides(tracks, opts.overrides || [], sliceMs, clusterRadius);
    applyMoves(overrides);
    tracks.forEach(function (tr) {
      tr.durationMs = tr.lastMs - tr.startMs;
      tr.spanTiles = Math.hypot(tr.maxTx - tr.minTx, tr.maxTz - tr.minTz);
      var bpt = model.blocksPerTile;
      tr.blocksTravelled = Math.round(tr.dist);
      // The disc the loads sat in, in blocks -- roughly the render distance, and
      // the honest error bar on any single position estimate along this path.
      var rsum = 0;
      tr.points.forEach(function (p) { rsum += (p.radius || 0); });
      tr.loadRadiusBlocks = Math.round(rsum / tr.points.length);
      tr.speedBlocksPerSec = tr.durationMs > 0 ? tr.blocksTravelled / (tr.durationMs / 1000) : 0;
    });
    attributeTracks(tracks, model, opts, sliceMs, overrides);

    // Settle the path before reading anything off it, then label every leg and
    // lift the impossible ones out as events.
    tracks.forEach(function (tr) { steadyPath(tr, opts); });
    tracks.forEach(function (tr) { annotateTrack(tr, model, opts); });
    tracks.overrides = overrides;    // orphans included, so the page can say so
    return tracks;
  }

  /* ==========================================================================
     WHAT THE REVIEWER SAID
     --------------------------------------------------------------------------
     Everything above works from renders alone, and there is a floor to what
     renders can settle. Three people online, one disc of loaded chunks, nothing
     to separate them: the model is right to say "unattributed", and a person
     who knows whose base that is can still be right to say "that is Steve".
     This is where the second kind of answer gets in -- as its own kind, never
     disguised as the first.

     WHY NOT tr.id. The linker numbers tracks with a counter as it goes
     (nextId++). The log grows every poll, merges fold one track into another
     and its number simply disappears, and a parameter change renumbers
     everything. An override keyed on "#1389" would be pointing at a different
     path within the hour, silently.

     WHAT IS STABLE is the slicing: a point's time is
     floor(ms / sliceMs) * sliceMs + sliceMs/2, an absolute grid that does not
     depend on what data exists, and positions are stored in WORLD blocks, so
     they survive a switch between map types as well. An override therefore
     remembers WHEN and WHERE it was made -- a moment and a place, both of which
     are facts about the world -- and re-finds its track on every build. If the
     data around it changes enough that nothing matches, it is kept and reported
     as orphaned rather than quietly dropped: a judgement the reviewer made is
     not something to lose because the linker drew a slightly different line. */
  function bindOverrides(tracks, list, sliceMs, radius) {
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var o = list[i];
      // A group region preserves ambiguity and must never bind to one path.
      if (o && o.kind === "region") continue;
      if (!o || !isFinite(o.ms)) continue;
      var b = { rec: o, id: o.id, kind: o.kind, scope: o.scope, player: o.player || "",
                ms: o.ms, ax: o.ax, az: o.az, x: o.x, z: o.z, note: o.note || "",
                mech: o.mech || "", bMs: o.bMs, bx: o.bx, bz: o.bz,
                track: null, point: null, distance: NaN, orphan: true,
                toTrack: null, toPoint: null };
      /* TIME FIRST, distance only to break a tie.
         Ranking on distance alone looked equivalent and was not: the path is
         settled before it is drawn, and settling holds a run of points at one
         averaged position while the player stands still. So several points
         carry the SAME coordinates, the anchor matches all of them equally, and
         "nearest" silently picked whichever came first -- a move made at
         18:46:30 bound itself to the point at 18:45:30 and corrected the wrong
         minute. The moment is the specific half of an anchor; the place is what
         tells two players in the same minute apart. */
      var hit = nearestPoint(tracks, o.ms, o.ax, o.az, sliceMs, radius);
      if (hit) { b.track = hit.track; b.point = hit.point; b.distance = hit.d; b.timeOffMs = hit.dt; }
      /* A crossing is only bound when BOTH ends are. Half of one is not a
         weaker version of the claim, it is a different claim -- "they left
         here" with nowhere to arrive -- so it counts as orphaned and says so
         rather than being applied to whatever the other end drifted onto. */
      if (b.kind === "link" || b.kind === "unlink") {
        var hitB = nearestPoint(tracks, o.bMs, o.bx, o.bz, sliceMs, radius);
        if (hitB) { b.toTrack = hitB.track; b.toPoint = hitB.point; b.toDistance = hitB.d; }
        b.orphan = !(b.track && b.toTrack);
        if (b.track && b.toTrack && b.track === b.toTrack) {
          // Both ends on one path means the linker already joined them: there is
          // no jump to name. Reported rather than applied.
          b.orphan = true;
          b.sameTrack = true;
        }
      } else {
        b.orphan = !b.track;
      }
      out.push(b);
    }
    return out;
  }

  /* The point an anchor names: nearest in TIME first, distance only to break a
     tie. Ranking on distance alone looked equivalent and was not -- the path is
     settled before it is drawn, and settling holds a run of points at one
     averaged position while the player stands still, so several points match an
     anchor equally well and "nearest" silently picked whichever came first. A
     move made at 18:46:30 bound itself to the point at 18:45:30 and corrected
     the wrong minute. The moment is the specific half of an anchor; the place
     is what tells two players in the same minute apart. */
  function nearestPoint(tracks, ms, ax, az, sliceMs, radius) {
    if (!isFinite(ms) || !isFinite(ax) || !isFinite(az)) return null;
    var best = null, bestT = Infinity, bestD = Infinity;
    for (var t = 0; t < tracks.length; t++) {
      var pts = tracks[t].points;
      for (var p = 0; p < pts.length; p++) {
        /* One slice either side. The anchor was taken from a point, so an exact
           hit is the normal case; the tolerance is for a rebuild that
           re-clustered the neighbourhood slightly, not for guessing. */
        var dt = Math.abs(pts[p].ms - ms);
        if (dt > sliceMs) continue;
        var d = Math.hypot(pts[p].tx - ax, pts[p].tz - az);
        if (d > radius) continue;
        if (dt > bestT || (dt === bestT && d >= bestD)) continue;
        bestT = dt; bestD = d;
        best = { track: tracks[t], point: pts[p], d: d, dt: dt };
      }
    }
    return best;
  }

  /* A move says the estimate was wrong and the player was HERE. The raw
     estimate stays on rx/rz like every other quietened point -- nothing in this
     file destroys what was measured -- and the pin is what the path, the
     attribution and the drawn line all use from here on. */
  function applyMoves(bound) {
    var touched = [];
    for (var i = 0; i < bound.length; i++) {
      var b = bound[i];
      if (b.kind !== "move" || !b.point) continue;
      b.point.pinned = true;
      b.point.pinnedBy = b.id;
      // What the renders actually said, kept so the correction can be shown as
      // a correction -- "moved 240 blocks" -- and never silently swallowed.
      b.point.ex = b.point.tx; b.point.ez = b.point.tz;
      b.point.movedBlocks = Math.round(Math.hypot(b.x - b.point.tx, b.z - b.point.tz));
      b.movedBlocks = b.point.movedBlocks;
      b.point.tx = b.x; b.point.tz = b.z;
      if (touched.indexOf(b.track) < 0) touched.push(b.track);
    }
    touched.forEach(rederive);
  }

  /* Everything downstream reads the extent and the distance off the points, so
     a moved point means both have to be worked out again. */
  function rederive(tr) {
    var pts = tr.points;
    tr.dist = 0;
    tr.minTx = tr.maxTx = pts[0].tx; tr.minTz = tr.maxTz = pts[0].tz;
    for (var i = 0; i < pts.length; i++) {
      if (i) tr.dist += Math.hypot(pts[i].tx - pts[i - 1].tx, pts[i].tz - pts[i - 1].tz);
      if (pts[i].tx < tr.minTx) tr.minTx = pts[i].tx;
      if (pts[i].tx > tr.maxTx) tr.maxTx = pts[i].tx;
      if (pts[i].tz < tr.minTz) tr.minTz = pts[i].tz;
      if (pts[i].tz > tr.maxTz) tr.maxTz = pts[i].tz;
    }
    tr.lastTx = pts[pts.length - 1].tx;
    tr.lastTz = pts[pts.length - 1].tz;
    tr._mean = null;
    tr.blocksTravelled = Math.round(tr.dist);
    tr.spanTiles = Math.hypot(tr.maxTx - tr.minTx, tr.maxTz - tr.minTz);
    tr.speedBlocksPerSec = tr.durationMs > 0 ? tr.blocksTravelled / (tr.durationMs / 1000) : 0;
    return tr;
  }

  /* ==========================================================================
     A PATH THAT ONLY MOVES WHEN IT CAN BE SHOWN TO HAVE MOVED
     --------------------------------------------------------------------------
     Even with the right person on the right track, the drawn line came out as a
     scribble: a knot of legs shooting a few hundred blocks out and back inside a
     small area. None of that is travel. Two things produce it, and both are
     properties of the estimator rather than of the player.

     The estimate jitters because it is the centre of whatever happened to
     render in that minute, and what renders is a sparse, lopsided sample of a
     disc roughly 86 blocks in radius. Half the slices carry one or two renders.
     Successive centres therefore hop across the disc while the player stands
     still -- exactly the effect that moved the slice length from 20s to 60s,
     just not all the way gone.

     And a lone render can be nowhere near the player at all. Renders fire on
     block events in LOADED chunks, so anything still loaded can speak up: one
     tile at (420,-644) landed in the middle of a session otherwise confined
     between z -60 and -340, for one slice, and the path dutifully sprinted
     400 blocks north and back.

     So the path is settled before anything is read off it:

       * a step smaller than the combined error of its two endpoints is not a
         step. Hold position and fold the new estimate into a running mean of
         where we already are -- successive extent centres are independent
         draws, so averaging them while stationary genuinely tightens the
         answer, unlike averaging renders inside one slice (which walks into
         whatever terrain ticks, and is why the extent centre is used at all).

       * A MOVE MUST STICK. Someone who went 400 blocks is still 400 blocks
         away a minute later. If the next estimate falls back toward where they
         were rather than following, the excursion did not happen and the point
         is an outlier, not a leg. This is the one that kills the stray-render
         spikes, and it costs nothing real: a genuine move is confirmed by its
         own continuation.

     Raw estimates are kept on rx/rz so nothing is destroyed, only quietened.
     ======================================================================== */

  /* How far a loading tile sits from the player it belongs to: median 10.8
     tiles over 42.9h of stretches with exactly one person online. The scale of
     everything uncertain here. */
  var DISC_BLOCKS = 86;

  function steadyPath(tr, opts) {
    opts = opts || {};
    if (opts.steadyPath === false) return tr;
    var pts = tr.points;
    if (!pts || pts.length < 2) return tr;
    /* A pinned point keeps the position it was given -- rx/rz included, so the
       running mean below treats it as the reading rather than smoothing back
       toward an estimate the reviewer has already rejected. The measured
       centroid is not lost: applyMoves left it on ex/ez. */
    for (var i = 0; i < pts.length; i++) { pts[i].rx = pts[i].tx; pts[i].rz = pts[i].tz; }

    var ax = pts[0].rx, az = pts[0].rz, n = 1;
    pts[0].tx = ax; pts[0].tz = az;
    for (i = 1; i < pts.length; i++) {
      var p = pts[i];
      /* An assertion, not an estimate. It starts a fresh run rather than being
         averaged into where we thought they were: "they were HERE" is exactly
         the confirmed move the rule below is looking for. */
      if (p.pinned) { ax = p.rx; az = p.rz; n = 1; p.tx = ax; p.tz = az; continue; }
      var sig = Math.max(24, Math.hypot(p.err || 0, pts[i - 1].err || 0));
      var d = Math.hypot(p.rx - ax, p.rz - az);

      if (d <= sig) {                       // indistinguishable from here
        n++; ax += (p.rx - ax) / n; az += (p.rz - az) / n;
        p.tx = ax; p.tz = az; p.steady = true;
        continue;
      }
      /* Far enough to be a move -- but only if the next estimate goes with it.
         The last point has nothing to confirm it, so it is taken at face value
         rather than silently deleted at the end of every track. */
      var nx = pts[i + 1];
      if (nx && Math.hypot(nx.rx - ax, nx.rz - az) < Math.hypot(nx.rx - p.rx, nx.rz - p.rz)) {
        p.tx = ax; p.tz = az; p.outlier = true;
        continue;
      }
      ax = p.rx; az = p.rz; n = 1;
      p.tx = ax; p.tz = az;
    }

    // Everything downstream reads the path, so re-derive it from the settled one.
    tr.dist = 0;
    tr.minTx = tr.maxTx = pts[0].tx; tr.minTz = tr.maxTz = pts[0].tz;
    for (i = 0; i < pts.length; i++) {
      if (i) tr.dist += Math.hypot(pts[i].tx - pts[i - 1].tx, pts[i].tz - pts[i - 1].tz);
      if (pts[i].tx < tr.minTx) tr.minTx = pts[i].tx;
      if (pts[i].tx > tr.maxTx) tr.maxTx = pts[i].tx;
      if (pts[i].tz < tr.minTz) tr.minTz = pts[i].tz;
      if (pts[i].tz > tr.maxTz) tr.maxTz = pts[i].tz;
    }
    tr.lastTx = pts[pts.length - 1].tx;
    tr.lastTz = pts[pts.length - 1].tz;
    tr.blocksTravelled = Math.round(tr.dist);
    tr.spanTiles = Math.hypot(tr.maxTx - tr.minTx, tr.maxTz - tr.minTz);
    tr.speedBlocksPerSec = tr.durationMs > 0 ? tr.blocksTravelled / (tr.durationMs / 1000) : 0;
    tr.settled = pts.filter(function (q) { return q.steady || q.outlier; }).length;
    return tr;
  }

  /* ==========================================================================
     WHOSE TRACK IS IT -- BY ELIMINATION, AND AFTER THE FACT
     --------------------------------------------------------------------------
     The old rule was "one player online for the whole track, and exactly one
     name in the roster". That answers almost nothing on a server that usually
     has three or four people on: it named 27 of 417 tracks confidently.

     Two things it was throwing away.

     FIRST, absence is evidence. The candidate list was the UNION of every name
     seen anywhere along the track, which lets someone who logged in halfway
     through own a path that started before they arrived. Take the intersection
     instead: a player can only own a track they were online for at every point
     of. That one change eliminates most candidates outright.

     SECOND, and this is the user's: the answer usually arrives late. While
     three people are on there may be nothing to separate them, and the track
     may well be attributed wrongly or not at all. Then someone leaves -- and
     the leave is a hard, clean edge. Any track still producing points after it
     is not theirs; a track that stops right at it very likely is. So this runs
     over the WHOLE window and works backwards from the edges, rather than
     deciding as it goes.

     Elimination then propagates, because a person is in one place at a time: as
     soon as a track is pinned to someone, every other track overlapping it in
     time loses that name, which can leave a neighbour with a single candidate,
     and so on to a fixed point. That is how a busy evening resolves -- not from
     the middle, but inward from whoever left first.

     ======================================================================== */

  /* How close a track's end has to sit to a leave before the two are treated as
     the same event. Generous, because loading stops when the player stops
     moving, not when they disconnect -- someone can stand still for minutes
     before logging out. This only ever ADDS evidence; it never eliminates. */
  var EDGE_WINDOW_MS = 300000;

  function attributeTracks(tracks, model, opts, sliceMs, bound) {
    opts = opts || {};
    var edge = opts.edgeWindowMs === undefined ? EDGE_WINDOW_MS : opts.edgeWindowMs;
    var snaps = model.snapshots || [];
    var free = [];

    /* Viability is decided against each player's ONLINE INTERVAL, not by
       intersecting the rosters attached to the track's points. Point-wise
       intersection looked equivalent and was not: a track's first slice
       midpoint routinely lands a few seconds before the join it belongs to --
       tile times are shifted back by the render-queue delay, and a slice is
       stamped at its middle -- so the roster there is empty and the
       intersection eliminates everybody. On the calibration session it left
       every candidate set empty and the harness placed 0 of 11 points.

       Intervals also say the thing we actually mean: was this person online for
       the whole stretch the track covers. */
    var spans = onlineSpans(snaps, model.feedEvents);
    var slack = sliceMs;                     // one slice of edge slop, both ends
    tracks.forEach(function (tr) {
      tr.candidates = []; tr.viable = []; tr.player = null; tr.confident = false;
      tr.attribution = "";
      tr.exclusionUncertain = false;
      // Cleared per pass, not per build: a track object outlives an override
      // being deleted, and a stale pin left on it would be indistinguishable
      // from a live one.
      tr.pinnedBy = null; tr.pinNote = ""; tr.conflict = "";
      tr.bias = null; tr.biasId = null; tr.biasNote = ""; tr.biasRefused = "";
      free.push(tr);

      /* DV.snapshotAt, not atOrBefore: a sample only describes a moment we were
         watching. The feed replays its buffer after a restart, so a track's
         first points can predate the tracker being up at all, and reading the
         roster back through that hole put fifteen-day-old names on a track from
         this afternoon -- then elimination handed it to one of them. No roster
         there means no candidates from there, which is the honest input. */
      var seen = new Map(), firstKnownMs = Infinity, rosterUncertain = false;
      tr.points.forEach(function (p) {
        var s = DV.snapshotAt(model, p.ms);
        if (!s) { rosterUncertain = true; return; }
        if (s.truncated) rosterUncertain = true;
        if (p.ms < firstKnownMs) firstKnownMs = p.ms;
        for (var i = 0; i < s.roster.length; i++) seen.set(s.roster[i], (seen.get(s.roster[i]) || 0) + 1);
      });
      /* Viability is asked of the part of the track we could see a roster for.
         Judged over the whole span instead, a track that begins in the replayed
         buffer disqualifies everyone -- nobody's session covers a stretch that
         has no sessions recorded in it -- and the "nobody covers it" fallback
         below then restores every candidate, which is how the stale names got
         their second chance. */
      var lo = Math.max(tr.startMs, isFinite(firstKnownMs) ? firstKnownMs : tr.startMs) + slack;
      var hi = tr.lastMs - slack;
      if (lo > hi) { lo = hi = Math.min(Math.max((tr.startMs + tr.lastMs) / 2, lo - slack), tr.lastMs); }
      tr.candidates = Array.from(seen.entries())
        .sort(function (a, b) { return b[1] - a[1]; })
        .map(function (e) { return e[0]; });
      tr.viable = tr.candidates.filter(function (nm) {
        var list = spans.get(nm) || [];
        for (var i = 0; i < list.length; i++) if (list[i][0] <= lo && list[i][1] >= hi) return true;
        return false;
      });
      /* Nobody covers the whole span. That happens where the roster itself is
         unreliable (a capped sample, a ping outage mid-track), and eliminating
         everyone would be reading a hole in the data as a fact about people. */
      if (!tr.viable.length && rosterUncertain) tr.viable = tr.candidates.slice();
      tr.rosterUncertain = rosterUncertain;
    });

    // Time order, so the resolution runs forwards and the reachability check
    // above always has the earlier, better-anchored positions to work from.
    free.sort(function (a, b) { return a.startMs - b.startMs; });

    /* ---- the hard edges: joins and leaves -------------------------------- */
    var trans = model.transitions || [];
    function edgeNames(type, ms, before) {
      var out = [];
      for (var i = 0; i < trans.length; i++) {
        var t = trans[i];
        if (t.type !== type) continue;
        // A track's timestamps are slice midpoints, so allow half a slice either
        // way on top of the window.
        var lo = before ? t.ms - edge : t.ms - sliceMs * 0.75;
        var hi = before ? t.ms + sliceMs * 0.75 : t.ms + edge;
        if (ms >= lo && ms <= hi) out.push({ player: t.player, uncertain: t.uncertain, ms: t.ms });
      }
      return out;
    }
    free.forEach(function (tr) {
      tr.startsAtJoin = edgeNames("join", tr.startMs, false);
      tr.endsAtLeave = edgeNames("leave", tr.lastMs, true);
    });

    /* ---- assign, then propagate the exclusion ---------------------------- */
    function overlap(a, b) {
      return Math.min(a.lastMs, b.lastMs) >= Math.max(a.startMs, b.startMs);
    }
    /* Would this name have to be in two places at once?

       Elimination is only as good as its premise, which is that everyone online
       is loading overworld chunks somewhere. Someone in the nether is not, so
       their share of the overworld goes unclaimed and the argument "nobody else
       is left, so it must be them" hands it to whoever happens to be missing --
       which is exactly the person who cannot have made it. Caught by the
       calibration: bigboytrain360 stepped into a portal at 14:38 and came out
       at Jaune four minutes later, and the leftover track 6,441 blocks away was
       confidently assigned to them.

       So an assignment has to answer for the geometry: arriving faster than
       anything can travel is refused.

       KNOWN COST, ACCEPTED. A pearl parked in a stasis chamber crosses any
       distance instantly, so some refusals here are refusing real movement.
       There used to be an exemption for it -- a chamber is a loaded chunk
       holding an entity, so the chunk-loader pass had already located every
       chamber in use, and arriving on ground that pass called "held" was
       allowed at any speed. That exemption is gone with the pass: from renders
       alone a chunk loader and a player standing in one place are the same
       thing, so "this ground was held" was never established, and a stasis
       exemption resting on it let any fast jump through wherever somebody
       happened to have stood still. Refusing all of them loses a few genuine
       pulls and keeps out the rest.

       The case that motivated the check is unaffected: nothing puts a player
       in the middle of the pale-oak forest ninety seconds after they were
       11,000 blocks away. */
    var maxBps = opts.maxAttributionBps === undefined ? 80 : opts.maxAttributionBps;
    function reachable(tr, name) {
      for (var i = 0; i < free.length; i++) {
        var u = free[i];
        if (u === tr || u.player !== name || !u.points.length) continue;
        var gapMs, d;
        if (u.lastMs <= tr.startMs) {
          gapMs = tr.startMs - u.lastMs;
          d = Math.hypot(tr.points[0].tx - u.lastTx, tr.points[0].tz - u.lastTz);
        } else if (u.startMs >= tr.lastMs) {
          gapMs = u.startMs - tr.lastMs;
          d = Math.hypot(u.points[0].tx - tr.lastTx, u.points[0].tz - tr.lastTz);
        } else {
          return false;                       // overlapping in time: one person, one place
        }
        if (d / Math.max(1, gapMs / 1000) <= maxBps) continue;
        return false;
      }
      return true;
    }

    function assign(tr, name, how, confident) {
      tr.player = name;
      tr.confident = !!confident;
      tr.attribution = how;
      /* One person, one place. Every other track running at the same time just
         lost this candidate -- which is what turns a single certainty into a
         chain of them. */
      for (var i = 0; i < free.length; i++) {
        var u = free[i];
        if (u === tr || u.player) continue;
        if (!overlap(tr, u)) continue;
        var k = u.viable.indexOf(name);
        if (k >= 0) { u.viable.splice(k, 1); if (!confident) u.exclusionUncertain = true; }
      }
    }

    /* ---- what the reviewer asserted, before any rule runs ----------------
       A "player" override is a certainty from outside the signal, so it goes in
       exactly where a certainty goes: through assign(), which strips that name
       from every track running alongside. That is the point of putting it here
       rather than painting the label on afterwards -- one pin can settle its
       neighbours by elimination, which is the same machinery the model uses on
       itself.

       It is NOT checked against reachability or the roster first. The reviewer
       may know about a stasis pearl, a name change, a vanished admin -- things
       the renders cannot see. What the check does instead is SAY SO: a pin that
       the geometry or the roster argues with keeps a conflict on it, and the
       panel shows both. Refusing outright would be the model overruling the
       person; hiding the disagreement would be the person overruling the
       evidence without ever seeing it. */
    (bound || []).forEach(function (b) {
      if (b.kind !== "player" || !b.track || !b.player) return;
      b.track.pinnedBy = b.id;
      b.track.pinNote = b.note || "";
      if (!reachable(b.track, b.player)) {
        b.conflict = b.player + " would have had to cross more ground than anything travels to be here";
      } else if (b.track.candidates.length && b.track.candidates.indexOf(b.player) < 0) {
        b.conflict = b.player + " is not in any roster this track was seen under";
      }
      b.track.conflict = b.conflict || "";
      assign(b.track, b.player, "you set this" + (b.note ? ": " + b.note : ""), true);
    });
    /* A "likely" is the other kind of thing entirely and does NOT go in here.
       It is a preference, not an assertion, so it waits for rule (a2) below,
       where it decides between candidates that are all still standing. */
    (bound || []).forEach(function (b) {
      if (b.kind !== "likely" || !b.track || !b.player) return;
      b.track.bias = b.player;
      b.track.biasId = b.id;
      b.track.biasNote = b.note || "";
    });

    /* One round can only resolve so much, and every resolution can unlock
       another, so the cap has to scale with the work rather than be a round
       number. At 20 it silently starved: the edge rule assigns at most a few
       tracks per round and a four-day log has hundreds, so most of the log
       never got its turn -- the calibration session's own track sat there with
       a single matching leave, unclaimed. */
    var changed = true, rounds = 0, maxRounds = free.length + 20;
    while (changed && rounds++ < maxRounds) {
      changed = false;

      /* (a) one candidate left standing -- and able to have got there.

         The geometry check belongs here too, not only on the weaker rules. Two
         tracks running at the same time compete for the same names, and
         whichever is assigned first takes one out of play for the other, so an
         arbitrary order decides the answer: the pale-oak track and the Jaune
         track were swapping owners depending on which came first in the list,
         putting bigboytrain360 6,462 blocks from where they were. Refusing an
         assignment that needs a player to cross 11,000 blocks in ninety seconds
         removes the arbitrariness -- one of the two orderings is simply not
         possible, and the tracks are worked through in time order so that
         earlier, better-anchored positions constrain later ones. */
      for (var i = 0; i < free.length; i++) {
        var tr = free[i];
        if (tr.player || tr.viable.length !== 1) continue;
        if (!reachable(tr, tr.viable[0])) continue;
        assign(tr, tr.viable[0],
          tr.candidates.length === 1
            ? "the only player online for the whole track"
            : "the only candidate covering the whole segment; activity from other players may share this footprint",
          tr.candidates.length === 1 && !tr.exclusionUncertain && !tr.rosterUncertain);
        changed = true;
      }
      if (changed) continue;

      // Bounded identity memory does not invent points through missing renders.
      // Only a unique nearby known owner in the SAME online session can carry
      // forward. A quit/rejoin or coverage hole prevents this propagation.
      for (i = 0; i < free.length; i++) {
        tr = free[i];
        if (tr.player || !tr.points.length) continue;
        var owners = new Set();
        for (var mi = 0; mi < free.length; mi++) {
          var old = free[mi];
          if (!old.player || old === tr || old.lastMs >= tr.startMs) continue;
          var silence = tr.startMs - old.lastMs;
          if (silence > (opts.identityMemoryMs === undefined ? 180000 : opts.identityMemoryMs)) continue;
          if (tr.viable.indexOf(old.player) < 0) continue;
          if (Math.hypot(tr.points[0].tx - old.lastTx, tr.points[0].tz - old.lastTz) > DISC_BLOCKS) continue;
          if (model.uncoveredMs && model.uncoveredMs(old.lastMs, tr.startMs) > 0) continue;
          var sameSession = (spans.get(old.player) || []).some(function (s) { return s[0] <= old.lastMs && s[1] >= tr.startMs; });
          if (sameSession) owners.add(old.player);
        }
        if (owners.size !== 1) continue;
        var remembered = Array.from(owners)[0];
        if (!reachable(tr, remembered)) continue;
        assign(tr, remembered, "nearby activity resumed within the same online session; movement during the gap was unobserved", false);
        changed = true;
      }
      if (changed) continue;

      // An observed solo interval anchors an already continuous track even
      // after more players join. The old whole-span test threw that information
      // away by allowing a slice of slack at both ends. Preserve its qualified
      // identity rather than restarting attribution from all later names.
      for (i = 0; i < free.length; i++) {
        tr = free[i];
        // Experimental only. Elgeis replay showed that a solo roster at one
        // point can anchor ambient renders thousands of blocks from the player.
        // Disabled by default; see the dated research note and ablation report.
        if (opts.soloAnchors !== true) continue;
        if (tr.player) continue;
        var solo = new Set();
        tr.points.forEach(function (p) {
          var s = DV.snapshotAt(model, p.ms);
          if (s && !s.truncated && s.count === 1 && s.roster.length === 1) solo.add(s.roster[0]);
        });
        if (solo.size !== 1) continue;
        var anchored = Array.from(solo)[0];
        if (tr.viable.indexOf(anchored) < 0 || !reachable(tr, anchored)) continue;
        assign(tr, anchored, "continuous activity anchored while " + anchored + " was the only named player online; later activity may share this footprint", false);
        changed = true;
      }
      if (changed) continue;

      /* (a2) the reviewer's read of it, where the evidence has run out.

         Above rule (b), because a person who watched this server is better
         evidence than "the track happens to stop near the time somebody logged
         off" -- but strictly below (a), because elimination is a proof and a
         hunch is not. The bias only ever picks from names that are STILL
         VIABLE: if the roster says they were not online, or the geometry says
         they could not have got there, the hunch loses and says why. That
         refusal is recorded rather than ignored -- being told "no, and here is
         the reason" is the whole value of marking a guess as a guess. */
      for (i = 0; i < free.length; i++) {
        tr = free[i];
        if (tr.player || !tr.bias) continue;
        if (tr.viable.indexOf(tr.bias) < 0) {
          tr.biasRefused = tr.bias + " was not online for all of this track";
          continue;
        }
        if (!reachable(tr, tr.bias)) {
          tr.biasRefused = tr.bias + " could not have crossed the ground in time";
          continue;
        }
        assign(tr, tr.bias, "you marked this likely" + (tr.biasNote ? ": " + tr.biasNote : ""), false);
        changed = true;
      }
      if (changed) continue;

      /* (b) the edges. A track that stops exactly when someone leaves, and only
         one of its candidates left then, is theirs -- this is the case that only
         becomes decidable after the fact, which is the whole reason this pass
         runs over the finished window rather than as tracks are built. */
      for (i = 0; i < free.length; i++) {
        tr = free[i];
        if (tr.player) continue;
        var hit = edgeMatch(tr.endsAtLeave, tr.viable);
        if (hit && !reachable(tr, hit.player)) hit = null;
        if (hit) {
          assign(tr, hit.player, "ends when " + hit.player + " left" +
            (hit.uncertain ? " (a leave the roster is not sure of)" : ""), false);
          changed = true;
          continue;
        }
        hit = edgeMatch(tr.startsAtJoin, tr.viable);
        if (hit && !reachable(tr, hit.player)) hit = null;
        if (hit) {
          assign(tr, hit.player, "starts " +
            Math.max(0, Math.round((tr.startMs - hit.ms) / 1000)) + "s after " + hit.player + " joined" +
            (hit.uncertain ? " (a join the roster is not sure of)" : ""), false);
          changed = true;
        }
      }
      if (changed) continue;

      // Do not infer identity merely because someone appears in exactly one
      // unclaimed candidate set. Two online players can share one footprint;
      // that rule assigned the first name in iteration order to their shared
      // track. The unresolved candidate set is retained for later evidence.
    }

    /* Ordering is a presentation detail, but it is also what makes the two
       feeds line up: the panel and the map both walk this list. */
    tracks.sort(function (a, b) { return a.startMs - b.startMs; });
    return tracks;
  }

  /* ==========================================================================
     WHAT WENT WITH THE CHUNK-LOADER PASS
     --------------------------------------------------------------------------
     There used to be a stasis-chamber detector here. It rested entirely on the
     held-ground pass: a parked pearl is an entity in a loaded chunk, so every
     chamber in use was already in the held-site list, and the signature was
     "somebody appears on held ground, instantly, from far enough away that
     nothing else explains it".

     It went out with the pass it was built on, because the premise did not
     hold. From renders alone there is no separating a chunk loader from a
     player who stopped moving -- both are a fixed patch that keeps re-rendering
     -- so "this ground was being held" was a guess, and every finding stacked
     on it inherited the guess. A chamber inferred from ground that was really
     just somebody's base is not a chamber, and the label read as evidence.

     Nothing replaces it for now. A jump with no accounting is reported as the
     unexplained jump it is, which is the honest reading of a signal that cannot
     see entities.
     ======================================================================== */

  /* Every stretch each player was continuously online, from the snapshots.
     A truncated sample (the server capping its name list) is not a disconnect,
     so it never closes a span -- treating it as one chopped long sessions into
     dozens of fragments, none of which covered any track. */
  function onlineSpans(snaps, feedEvents) {
    var open = new Map(), out = new Map();
    function close(name, endMs) {
      if (!out.has(name)) out.set(name, []);
      out.get(name).push([open.get(name), endMs]);
      open.delete(name);
    }
    for (var i = 0; i < snaps.length; i++) {
      var s = snaps[i], now = new Set(s.roster);
      /* A snapshot the model marked `resumed` is the first sight of the roster
         after a stretch nobody was watching. Carrying spans through it claims
         someone was online for the whole outage on the strength of being there
         before it and after -- and a span is what decides whether a name is
         viable for a track, so that claim hands out tracks on both sides of a
         gap. Everyone open is closed at the last moment we actually saw them;
         whoever is still here starts a fresh span at this sample. */
      if (s.resumed && i > 0) {
        var lastSeenMs = snaps[i - 1].ms;
        Array.from(open.keys()).forEach(function (nm) { close(nm, lastSeenMs); });
      }
      if (!s.truncated) {
        Array.from(open.keys()).forEach(function (nm) { if (!now.has(nm)) close(nm, s.ms); });
      }
      now.forEach(function (nm) { if (!open.has(nm)) open.set(nm, s.ms); });
    }
    // Still listed in the last snapshot: still online, so the span has no end.
    Array.from(open.keys()).forEach(function (nm) { close(nm, Infinity); });
    var byName = new Map();
    (feedEvents || []).forEach(function (e) {
      if (!byName.has(e.player)) byName.set(e.player, []);
      byName.get(e.player).push(e);
    });
    byName.forEach(function (events, name) {
      events.sort(function (a,b) { return a.ms - b.ms; });
      var prior = out.get(name) || [], refined = [];
      // Preserve history before the first directly observed edge. A cached
      // status sample after a quit cannot extend this identity past the quit.
      prior.forEach(function (s) {
        if (s[0] < events[0].ms) refined.push([s[0], Math.min(s[1], events[0].ms)]);
      });
      var start = null;
      events.forEach(function (e) {
        if (e.type === "join") { if (start === null) start = e.ms; }
        else if (e.type === "leave" && start !== null) { refined.push([start, e.ms]); start = null; }
      });
      if (start !== null) refined.push([start, Infinity]);
      out.set(name, refined);
    });
    return out;
  }

  /* Exactly one of the edge's names is still viable -> that is the answer. Two
     is a coincidence we cannot resolve and zero is no evidence at all; both are
     left alone rather than guessed at. */
  function edgeMatch(edges, viable) {
    var hit = null;
    for (var i = 0; i < (edges || []).length; i++) {
      if (viable.indexOf(edges[i].player) < 0) continue;
      if (hit && hit.player !== edges[i].player) return null;
      if (!hit) hit = edges[i];
    }
    return hit;
  }

  /* Single-linkage grouping within one time slice. Cheap (slices hold a handful
     of tiles) and it does the one job needed: keep a player's disc together
     without merging two players who loaded at the same moment. */
  function clusterTiles(pts, radius) {
    var groups = [];
    for (var i = 0; i < pts.length; i++) {
      var hit = [];
      for (var g = 0; g < groups.length; g++) {
        for (var j = 0; j < groups[g].length; j++) {
          if (Math.hypot(pts[i].x - groups[g][j].x, pts[i].z - groups[g][j].z) <= radius) {
            hit.push(g); break;
          }
        }
      }
      if (!hit.length) { groups.push([pts[i]]); continue; }
      groups[hit[0]].push(pts[i]);
      // this point bridges several groups: merge them
      for (var h = hit.length - 1; h >= 1; h--) {
        groups[hit[0]] = groups[hit[0]].concat(groups[hit[h]]);
        groups.splice(hit[h], 1);
      }
    }
    return groups;
  }

  /* ==========================================================================
     CHUNK LOADERS: WHY THERE IS NO LONGER A PASS FOR THEM
     --------------------------------------------------------------------------
     A chunk loader, spawn chunks, or a farm left running keeps a patch of world
     loaded with nobody near it, so it renders forever from a fixed spot. There
     was a pass here that tried to find those places and lift them out of the
     tracks, by arguing from the roster: if a 60-second slice held more separated
     places than the server had people, the surplus was not people, and the
     surplus was taken to be whichever place was re-drawing ground it already
     had rather than discovering new ground.

     It is removed, and the reason is the one that was there all along in the
     first sentence: those renders are indistinguishable from a stationary
     player. A machine holding a patch open and a person standing in their base
     produce the same signal, and every gate added to tell them apart -- repeat
     rate, vote counts, a 60% loss rate, per-visit episodes -- was tuning the
     odds of a coin toss, not deciding it. When it guessed wrong it did not
     degrade quietly: it took a player's own base, called it a machine, and
     removed that person's real movement from the record. Whole visits vanished
     into a dashed ring.

     Wrong tracks are visible and can be argued with. Deleted ones cannot. So
     the renders stay in, a base that someone is standing in reads as a person
     standing in it, and a farm left running reads as a person too -- which is
     wrong, but wrong in the direction that keeps the evidence on the page.
     ======================================================================== */

  /* ==========================================================================
     HOW a player moved, and the EVENTS between
     --------------------------------------------------------------------------
     Speeds are measured, not assumed. Over 42.7h of single-player stretches the
     centroid-to-centroid speed distribution came out:

         p10 0.9 | p25 2.4 | p50 4.5 | p75 7.3 | p90 10.6 | p95 16.5 | p99 129

     The median of 4.5 blocks/s is Minecraft's walking speed (4.317), which is
     the strongest evidence available that these paths are real movement and not
     an artefact. The bands below are cut at the game's own speeds.

     The 1% above 80 b/s cannot be a player moving through the overworld at all,
     so it is an EVENT rather than travel. Two kinds are distinguishable:

       * dimension change -- loads stop entirely, then resume far away. The
         nether is 8:1, so a 500-block overworld jump is only ~60 blocks walked;
         of the 7 such reappearances in this data the implied nether speed is
         3.1 b/s, i.e. an ordinary walk. Overworld loads stop because the player
         is not in the overworld to cause any.
       * teleport -- a jump with no gap in loading. An ender pearl is capped at
         about 50 blocks, so a long instant jump is a command or a portal pair.

     And a player standing still generates NO loads: only 71% of 20s slices in a
     solo stretch contain any. Silence is therefore information, and the gap is
     labelled "stationary" rather than being drawn as a straight line across the
     map to wherever they turned up next.
     ======================================================================== */

  var MODES = [
    { name: "stationary", max: 1.0,  note: "not moving; the loads are the edge of the disc flickering" },
    { name: "walking",    max: 5.0,  note: "walking is 4.3 blocks/s" },
    { name: "sprinting",  max: 8.0,  note: "sprinting 5.6, sprint-jumping ~7.1" },
    { name: "horse/boat", max: 15.0, note: "boat 8, horse up to ~14" },
    { name: "fast",       max: 80.0, note: "ice boat or elytra" },
    { name: "event",      max: Infinity, note: "faster than anything on foot: a teleport or a dimension change" }
  ];
  // Not a speed band: assigned when loading stopped long enough that we simply
  // did not observe the movement, however ordinary it may have been.
  var UNOBSERVED = { name: "unobserved", note: "no loads for a while -- they were still, elsewhere, or in another dimension" };

  function classifySpeed(bps) {
    for (var i = 0; i < MODES.length; i++) if (bps < MODES[i].max) return MODES[i].name;
    return "event";
  }

  /* Walk a track's points and label each leg, turning the impossible ones into
     events. `portals` (from the Nelt tables, in NETHER coordinates) lets a
     dimension change name the portal it probably came out of. */
  function annotateTrack(tr, model, opts) {
    opts = opts || {};
    var bpt = model.blocksPerTile;
    // A leg one slice long is continuous observation, not a gap; the threshold
    // must scale with the slicing or coarser slices turn all walking into
    // "unobserved" (measured: 67% of all time, walking 0%).
    var slice = opts.sliceMs === undefined ? 60000 : opts.sliceMs;
    var gapMs = opts.stationaryGapMs === undefined ? Math.max(45000, slice * 1.75) : opts.stationaryGapMs;
    var portals = opts.portals || null;
    var legs = [], events = [], modeTime = {};

    for (var i = 1; i < tr.points.length; i++) {
      var a = tr.points[i - 1], b = tr.points[i];
      var dt = (b.ms - a.ms) / 1000;
      var dist = Math.hypot(b.tx - a.tx, b.tz - a.tz);   // already blocks
      if (dt <= 0) continue;
      var bps = dist / dt;
      var gapped = (b.ms - a.ms) > gapMs;

      /* RESOLUTION LIMIT, measured not assumed. In the calibration session the
         centroid of a STANDING player's loads wandered 12-36 blocks per minute,
         and a real 52-block sprint plus a 64-block walk both stayed inside that
         noise -- movement smaller than the combined position error of the two
         estimates is indistinguishable from standing still. So a leg is only
         called movement when the displacement clears that bar; below it, the
         honest label is stationary, whatever the raw speed arithmetic says. */
      var sig = Math.max(24, Math.hypot(a.err || 0, b.err || 0));
      if (dist < sig && bps < 80) {
        legs.push({ ms: a.ms, mode: "stationary", bps: bps, blocks: Math.round(dist), belowNoise: true });
        modeTime.stationary = (modeTime.stationary || 0) + dt;
        continue;
      }

      /* Only an IMPOSSIBLE speed is an event. A gap on its own is not: losing
         sight of someone for a minute while they walk 70 blocks is just a quiet
         minute, and calling that a dimension change (an earlier version did)
         labelled a quarter of all track time as teleporting. What a gap does
         cost is certainty -- we did not see how they got there -- so a plausible
         move across a gap is "unobserved" rather than a claim about walking. */
      var mode;
      if (bps >= 80) mode = "event";
      else if (gapped) mode = (dist < bpt * 2) ? "stationary" : "unobserved";
      else mode = classifySpeed(bps);

      if (mode === "event") {
        var ev = {
          ms: a.ms, endMs: b.ms, fromTx: a.tx, fromTz: a.tz, toTx: b.tx, toTz: b.tz,
          blocks: Math.round(dist), gapSec: Math.round(dt), bps: bps,
          kind: gapped ? "dimension" : "teleport"
        };
        /* Through the nether the same journey is an eighth as far. That only
           EXPLAINS the jump if the implied nether pace is itself a pace someone
           could travel at -- too slow and they never needed the nether, too fast
           and the nether does not account for it either. */
        ev.netherBps = (dist / 8) / dt;
        if (ev.kind === "dimension" && ev.netherBps >= 2 && ev.netherBps <= 40) {
          ev.explains = "consistent with the nether at " + ev.netherBps.toFixed(1) +
            " blocks/s (8:1, so " + Math.round(dist / 8) + " blocks travelled there)";
        }
        if (dist <= 50 && dt < 5) { ev.kind = "pearl"; ev.explains = "within ender-pearl range"; }
        if (portals) {
          ev.nearestPortal = nearestPortal(portals, b.tx, b.tz);
          if (ev.nearestPortal && ev.nearestPortal.distBlocks <= PORTAL_CONFIRM_BLOCKS) {
            ev.explains = (ev.explains ? ev.explains + "; " : "") +
              "arrives " + Math.round(ev.nearestPortal.distBlocks) + " blocks from the public portal \"" +
              ev.nearestPortal.name + "\"";
          }
        }
        events.push(ev);
      }
      legs.push({ ms: a.ms, mode: mode, bps: bps, blocks: Math.round(dist) });
      modeTime[mode] = (modeTime[mode] || 0) + dt;
    }

    tr.legs = legs;
    tr.events = events;
    tr.modeTime = modeTime;
    var best = null;
    for (var m in modeTime) if (!best || modeTime[m] > modeTime[best]) best = m;
    tr.dominantMode = best || "stationary";
    // Time actually spent moving, as opposed to elapsed.
    tr.movingSec = 0;
    for (m in modeTime) if (m !== "stationary" && m !== "event" && m !== "unobserved") tr.movingSec += modeTime[m];
    return tr;
  }

  /* Events happen BETWEEN tracks, not inside them.

     The linker refuses to join two centroids further apart than a player could
     travel, so a teleport or a nether crossing does not appear as a fast leg --
     it ends one track and starts another. Looking for events only inside tracks
     therefore finds none by construction, which is exactly what the first
     version did. So pair up consecutive tracks that could belong to the same
     player and ask whether the jump between them needs explaining. */
  function linkEvents(tracks, model, opts) {
    opts = opts || {};
    var bpt = model.blocksPerTile;
    var maxGapMs = opts.eventGapMs === undefined ? 600000 : opts.eventGapMs;  // 10 min
    var portals = opts.portals || null;
    var out = [];

    /* The reviewer's crossings. Bound in the same pass as everything else, so
       they name the same tracks the rest of the build is talking about. */
    var bound = (opts.overrides || tracks.overrides || []).filter(function (b) {
      return (b.kind === "link" || b.kind === "unlink") && !b.orphan;
    });
    function pairOverride(kind, from, to) {
      for (var k = 0; k < bound.length; k++) {
        if (bound[k].kind !== kind) continue;
        if (bound[k].track === from && bound[k].toTrack === to) return bound[k];
      }
      return null;
    }

    /* Has the reviewer said this departure -- or this arrival -- belongs to a
       DIFFERENT crossing?

       A person is one person: they leave a place once and turn up once. So a
       manual link out of A is not just an extra claim alongside the model's
       A -> B, it CONTRADICTS it, and the same holds at the arriving end. Left
       unsaid, correcting "this connects to the wrong path" drew both the right
       answer and the wrong one, which is worse than the wrong one alone. */
    function contradicted(from, to) {
      for (var k = 0; k < bound.length; k++) {
        var b = bound[k];
        if (b.kind !== "link") continue;
        if (b.track === from && b.toTrack !== to) return b;
        if (b.toTrack === to && b.track !== from) return b;
      }
      return null;
    }

    // Research and rejection cases: docs/research/2026-10-19-tracker-accuracy.md.
    // A name at one endpoint is not evidence for an anonymous crowded endpoint.
    var sessions = onlineSpans(model.snapshots || [], model.feedEvents);
    // Index once: long recordings must not rescan every status row per pair.
    var boundarySet = new Set();
    (model.snapshots || []).forEach(function (snap) {
      boundarySet.add(snap.ms);
      if (isFinite(snap.validUntilMs)) boundarySet.add(snap.validUntilMs);
    });
    var statusBoundaries = Array.from(boundarySet).sort(function (a, b) { return a - b; })
      .map(function (ms) { return {ms:ms}; });
    function sharedPlayer(a, b) {
      if (a.player && b.player && a.player !== b.player) return null;
      if (model.uncoveredMs && model.uncoveredMs(a.lastMs, b.startMs) > 0) return null;
      var name = a.player || b.player, bothNamed = !!(a.player && b.player);
      var checks = [a.lastMs, b.startMs];
      for (var index = M.lowerBound(statusBoundaries, a.lastMs);
           index < statusBoundaries.length && statusBoundaries[index].ms < b.startMs; index++) {
        if (statusBoundaries[index].ms > a.lastMs) checks.push(statusBoundaries[index].ms);
      }
      for (var c = 0; c < checks.length; c++) {
        var snap = DV.snapshotAt(model, checks[c]);
        if (!snap || (snap.resumed && snap.ms > a.lastMs)) return null;
        if (!bothNamed) {
          if (snap.truncated || snap.roster.length !== 1 ||
              Math.max(snap.online || 0, snap.count || 0, snap.roster.length) !== 1) return null;
          if (name && name !== snap.roster[0]) return null;
          name = snap.roster[0];
        }
      }
      // Public lifecycle edges also apply when one endpoint was anonymous.
      return name && (sessions.get(name) || []).some(function (span) {
        return span[0] <= a.lastMs && span[1] > b.startMs;
      }) ? name : null;
    }

    // Resolve the closest temporal continuations first. A continuation consumes
    // its endpoints even when it needs no portal/teleport explanation.
    var byStart = tracks.slice().sort(function (a, b) {
      return a.startMs - b.startMs || String(a.id).localeCompare(String(b.id));
    });
    var proposals = [], departures = new Set(), arrivals = new Set();
    bound.forEach(function (binding) {
      binding.applied = false;
      binding.replaced = false;
      if (binding.kind === "link") {
        departures.add(binding.track);
        arrivals.add(binding.toTrack);
      }
    });
    for (var i = 0; i < byStart.length; i++) {
      var a = byStart[i];
      for (var j = i + 1; j < byStart.length; j++) {
        var b = byStart[j], gap = b.startMs - a.lastMs;
        if (gap <= 0) continue;
        if (gap > maxGapMs) break;
        var no = pairOverride("unlink", a, b);
        if (no) { no.applied = true; continue; }
        var moved = contradicted(a, b);
        if (moved) { moved.replaced = true; continue; }
        var owner = sharedPlayer(a, b);
        if (owner) proposals.push({from:a, to:b, owner:owner, gap:gap});
      }
    }
    proposals.sort(function (a, b) {
      return a.gap - b.gap || a.to.startMs - b.to.startMs ||
        String(a.from.id).localeCompare(String(b.from.id)) ||
        String(a.to.id).localeCompare(String(b.to.id));
    });
    proposals.forEach(function (proposal) {
      var a = proposal.from, b = proposal.to;
      if (departures.has(a) || arrivals.has(b)) return;
      departures.add(a); arrivals.add(b);
      var ev = makeEvent(a, a.points[a.points.length - 1], b, b.points[0], false);
      if (ev) { ev.player = proposal.owner; out.push(ev); }
    });

    /* Crossings the model never drew. A reviewer who knows the highway can see
       a departure and an arrival that the pairing rules threw away -- the gap
       ran past ten minutes, the two ends were attributed to different people,
       or the jump was slow enough to look like a walk. Asserting one is the
       whole point of being able to say something the signal cannot. */
    for (var q = 0; q < bound.length; q++) {
      var b2 = bound[q];
      if (b2.kind !== "link" || b2.applied) continue;
      var made = makeEvent(b2.track, b2.point, b2.toTrack, b2.toPoint, true);
      if (!made) continue;
      decorate(made, b2);
      b2.applied = true;
      out.push(made);
    }
    out.sort(function (x, y) { return x.ms - y.ms; });
    return out;

    /* What the reviewer said about a crossing, laid over what was worked out
       about it. The inferred reading is kept on `wasKind`/`wasExplains` rather
       than overwritten: being able to see that the model called this a nether
       crossing and you called it a pearl is the point of recording either. */
    function decorate(ev, b) {
      ev.wasKind = ev.kind;
      ev.wasExplains = ev.explains || "";
      ev.overrideId = b.id;
      ev.byHand = true;
      if (b.mech && b.mech !== "unknown") ev.kind = b.mech;
      ev.explains = (b.mech && b.mech !== "unknown" ? "you say " + b.mech : "you say this is one crossing") +
                    (b.note ? ": " + b.note : "");
      if (b.player) ev.player = b.player;
      return ev;
    }

    function makeEvent(a, fromPoint, best, toPoint, forced) {
      var dt = (toPoint.ms - fromPoint.ms) / 1000;
      var dist = Math.hypot(toPoint.tx - fromPoint.tx, toPoint.tz - fromPoint.tz);
      if (dt <= 0) return null;
      var bps = dist / dt;
      /* A plausible walk across the gap needs no special explanation -- unless
         somebody says it happened anyway, which is exactly the crossing the
         rule below would have thrown away. */
      var minimumDistance = Math.max(0, dist - positionError(fromPoint) - positionError(toPoint));
      if (!forced && minimumDistance / dt <= 8) return null;

      var ev = {
        ms: fromPoint.ms, endMs: toPoint.ms, gapSec: Math.round(dt),
        fromTx: fromPoint.tx, fromTz: fromPoint.tz, toTx: toPoint.tx, toTz: toPoint.tz,
        blocks: Math.round(dist), bps: bps,
        fromTrack: a.id, toTrack: best.id,
        // Both ends are ordinary track points, so a hand-moved position shows
        // up here too -- the panel says which end you corrected and by how far.
        fromMoved: fromPoint.movedBlocks || 0, toMoved: toPoint.movedBlocks || 0,
        player: a.player || best.player || null,
        kind: bps >= 80 ? "teleport" : "dimension"
      };
      ev.netherBps = (dist / 8) / dt;
      if (ev.netherBps >= 2 && ev.netherBps <= 40) {
        ev.kind = "dimension";
        ev.explains = "consistent with the nether at " + ev.netherBps.toFixed(1) +
          " blocks/s (8:1, so about " + Math.round(dist / 8) + " blocks travelled there)";
      } else if (bps >= 80) {
        ev.explains = dist <= 50 ? "within ender-pearl range"
                                 : "too fast for any overworld travel; a portal pair or a command";
        if (dist <= 50) ev.kind = "pearl";
      }
      if (portals) {
        var pFrom = nearestPortal(portals, ev.fromTx, ev.fromTz);
        var pTo = nearestPortal(portals, ev.toTx, ev.toTz);
        ev.portalFrom = pFrom; ev.portalTo = pTo;
        /* Both ends near a public portal is the strongest confirmation available
           without server logs: the player vanished by one and reappeared by
           another, which is what using the highway looks like from outside. */
        /* Only claim a portal when the player really was AT it: within 16 blocks,
           and with a position estimate good enough for 16 blocks to mean
           something. At the 256 blocks this used, half the map qualifies and
           several portals are usually in range at once -- it named a portal for
           92 events on coincidence alone. */
        var errFrom = positionError(fromPoint);
        var errTo = positionError(toPoint);
        ev.posErrorBlocks = Math.round(Math.max(errFrom, errTo));
        var sureFrom = pFrom && pFrom.distBlocks <= PORTAL_CONFIRM_BLOCKS && errFrom <= PORTAL_CONFIRM_BLOCKS;
        var sureTo = pTo && pTo.distBlocks <= PORTAL_CONFIRM_BLOCKS && errTo <= PORTAL_CONFIRM_BLOCKS;
        if (sureFrom && sureTo) {
          ev.kind = "portal";
          ev.explains = "left \"" + pFrom.name + "\" and arrived at \"" + pTo.name +
            "\" (" + Math.round(pFrom.distBlocks) + " and " + Math.round(pTo.distBlocks) + " blocks away)";
        } else if (sureTo) {
          ev.explains = (ev.explains ? ev.explains + "; " : "") +
            "arrives " + Math.round(pTo.distBlocks) + " blocks from the public portal \"" + pTo.name + "\"";
        }
      }
      return ev;
    }
  }

  /* Nelt portals are published in NETHER coordinates; the overworld position is
     eight times that. */
  function nearestPortal(portals, wx, wz) {
    var best = null;
    for (var i = 0; i < portals.length; i++) {
      var p = portals[i];
      var ox = p.x * 8, oz = p.z * 8;
      var d = Math.hypot(ox - wx, oz - wz);
      if (!best || d < best.distBlocks) best = { name: p.name, x: ox, z: oz, distBlocks: d, entity: p.entity };
    }
    return best;
  }

  /* How close a player must be before we will say they used a given portal.
     A portal is a single block: standing "near" one at 256 blocks means nothing,
     and at that range several portals are usually in reach anyway. */
  var PORTAL_CONFIRM_BLOCKS = 16;

  /* Our position estimate is the centroid of a disc of loaded chunks, so it
     carries real error. Claiming a 16-block coincidence is only honest when the
     estimate is itself good to about that, which needs enough loads to average
     the disc down. */
  function positionError(point) {
    if (point && point.err) return point.err;
    var r = (point && point.radius) || 0;              // blocks
    return Math.max(12, r * 0.6);
  }

  /* The view window's whole job: which of the tracks the log knows about have
     anything to say about this range of time. A selection, never a rebuild --
     the tracks handed in were inferred from everything (see buildTracks), and
     the ones handed back are those same objects, uncut, so a track that starts
     before the window still knows where it came from. */
  function tracksInWindow(tracks, from, to) {
    if (!tracks) return tracks;
    var f = isFinite(from) ? from : -Infinity;
    var t = isFinite(to) ? to : Infinity;
    return tracks.filter(function (tr) { return tr.lastMs >= f && tr.startMs <= t; });
  }

  /* How well does the track count match the number of people actually online?
     This is the honest scoreboard for the linking parameters above: if the two
     disagree badly, the gates are wrong and the tracks are fiction. */
  function scoreTracks(model, tracks, opts) {
    opts = opts || {};
    var stepMs = opts.stepMs || 60000;
    var from = opts.from, to = opts.to;
    if (!isFinite(from) || !isFinite(to)) return null;
    var pts = 0, agree = 0, sumErr = 0, over = 0, under = 0;
    for (var t = from; t <= to; t += stepMs) {
      if (!model.covered(t)) continue;
      var snap = DV.snapshotAt(model, t);
      if (!snap) continue;
      var active = 0;
      for (var i = 0; i < tracks.length; i++) {
        if (tracks[i].startMs <= t && tracks[i].lastMs >= t) active++;
      }
      pts++;
      /* Scored against snap.online: the defensible head-count, which counts a
         player the sample named even when the count column left them out. */
      sumErr += Math.abs(active - snap.online);
      if (active === snap.online) agree++;
      else if (active > snap.online) over++; else under++;
    }
    return pts ? { samples: pts, exact: agree / pts, meanAbsErr: sumErr / pts,
                   overCount: over / pts, underCount: under / pts } : null;
  }

  /* Parse the Nelt tables (tab separated, nether coordinates). */

  function splitLines(text) {
    return String(text).split("\n").map(function (l) {
      return l.charAt(l.length - 1) === "\r" ? l.slice(0, -1) : l;
    }).filter(function (l) { return l.trim(); });
  }

  function parsePortals(tsv) {
    var lines = splitLines(tsv);
    if (!lines.length) return [];
    var head = lines[0].split("	");
    var iName = head.indexOf("Name"), iX = head.indexOf("X"), iZ = head.indexOf("Z");
    var iEnt = head.indexOf("Political Entity"), iHide = head.indexOf("Hide");
    var out = [];
    for (var i = 1; i < lines.length; i++) {
      var c = lines[i].split("	");
      if (iHide >= 0 && c[iHide] === "1") continue;
      var x = parseInt(c[iX], 10), z = parseInt(c[iZ], 10);
      if (isNaN(x) || isNaN(z)) continue;
      out.push({ name: c[iName] || "?", x: x, z: z, entity: iEnt >= 0 ? c[iEnt] : "" });
    }
    return out;
  }

  function parseHighways(tsv) {
    var lines = splitLines(tsv);
    if (!lines.length) return [];
    var head = lines[0].split("	");
    function idx(n) { return head.indexOf(n); }
    var i1 = idx("X Position 1"), j1 = idx("Z Position 1"), i2 = idx("X Position 2"), j2 = idx("Z Position 2");
    var iId = idx("ID"), iMain = idx("Main");
    var out = [];
    for (var i = 1; i < lines.length; i++) {
      var c = lines[i].split("	");
      var a = parseInt(c[i1], 10), b = parseInt(c[j1], 10), d = parseInt(c[i2], 10), e = parseInt(c[j2], 10);
      if ([a, b, d, e].some(isNaN)) continue;
      out.push({ x1: a, z1: b, x2: d, z2: e, id: c[iId] || "", main: c[iMain] === "1" });
    }
    return out;
  }

  DV.infer = {
    worldToTile: worldToTile, worldPoints: worldPoints, projector: projector, heightBand: heightBand, inferHeights: inferHeights,
    buildTracks: buildTracks, tracksInWindow: tracksInWindow, scoreTracks: scoreTracks,
    annotateTrack: annotateTrack, classifySpeed: classifySpeed, MODES: MODES,
    nearestPortal: nearestPortal, parsePortals: parsePortals, parseHighways: parseHighways,
    linkEvents: linkEvents, minimumAssignment: minimumAssignment, onlineSpans: onlineSpans
  };
})(window.DV);
