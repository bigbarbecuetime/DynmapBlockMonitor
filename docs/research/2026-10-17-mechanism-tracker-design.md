# World-model tracker: design for 90% at ~8 blocks (2026-10-17)

Status: design plus feasibility measurements, nothing implemented. Deployment was
checked first: `phantom` and `phantom-viewer` run image `52ce176e`, all 13 runtime files
hash-match this checkout and the Codex workspace, and feed polls succeed. Nothing
needed redeploying.

## 1. Summary

- The feed shows **changes inside the area a player keeps ticking** (leaf decay, leaf
  litter, crops, spread, placed blocks), not the blocks a player walks on. A player is
  the centre of the ticking area, never the centroid of its changes.
- On elgeis (**Purpur 26.3**) that area is the simulation-distance box: Chebyshev
  <= 10 chunks around the player's chunk. On the QA testbed (Paper 1.21.4) random-tick
  changes follow a 128-block disc instead, so QA currently validates other physics.
- Every pipeline so far, including my first estimator here, used a small part of the
  information. Positive changes over a fixed window give only 2-17% chunk-level pins.
  That is one estimator's ceiling, not the data's (an earlier draft wrongly called 90%
  out of reach).
- The design is a **generative world model**. Know what is on the ground and how
  Minecraft changes it (worldgen, trees, crops, grass, farms, builds), then explain
  every change, and every expected change that did not happen, as a consequence of
  where players are. Section 4 lists eleven information sources. Three are already
  measured to help:
  - silence of whole-log sensors: 67 -> 8 blocks at the one-sided calibration spot
  - isometric maps: about 2x the flat2 sensors
  - secondary effects of edits: 39% of grass spread sits within 8 blocks of an edit

## 2. Targets

Scoring unit: (true player, minute) on QA truth and elgeis calibration.

| Metric | Definition | Target |
|---|---|---|
| Correct | named claim with the right name inside the position gate / named claims | >= 0.90 |
| Covered | online player-minutes with a correct named claim / online player-minutes | >= 0.90 |
| Existence | online player-minutes with any track for that name | >= 0.95 |

Position gate (decision needed): **Chebyshev 8** (|dx| <= 8 and |dz| <= 8, the 16x16
cell around the claim). Box evidence is chunk-quantised. A chunk-centre claim lands
within Euclidean 8 only 78.5% of the time, so Euclidean 8 needs sub-chunk evidence
(sources 6-8) for every claim.

## 3. Measured physics

Scripts and outputs: `tracker/testbed/mechanism/`. QA truth captures (38) live in the
Codex workspace under `tracker/testbed/run/*/runs/*`.

| # | Finding | Number |
|---|---|---|
| M1 | QA random-tick changes within 128 blocks (chunk centre) of a player | 0.989-0.998 |
| M1 | QA scheduled ticks (falling blocks, form) follow the sim-distance square | 0.24-0.30 inside 128 |
| M1 | QA new chunks generated at Chebyshev distance from player | peak at 12 (VD 10 + 2) |
| M1 | public tile caused by an edit, within 8 blocks of the editor | 0.994 |
| M1 | render delay edit -> tile, p10/p50/p90 (QA) | 9 / 49 / 77 s |
| M2 | elgeis changes around known standing points, Chebyshev chunk distance | 5-10, Euclid to 243 |
| M2 | 128-disc fit on elgeis | tight (1-6 r) but 115-120 blocks wrong |
| M2 | box fit, both x edges active | x error 3-6 blocks |
| M3 | positive-only box, solo 2/5/10/20 min windows pinned to 1 chunk | 2 / 6 / 11 / 17% |
| M7 | + whole-log sensor silence (5 min, flat2 only, no motion model), P(chunk) >= 0.9 | 7.7% -> 11.2% |
| M7 | + silence at the one-sided join spot | 67 -> 8 blocks, right chunk at 0.89 |
| M8 | `t` (iso) changes with no flat2 change in their footprint, Oct 9-13 | 55% of 30,329 (rough) |
| M9 | QA grass spread / fade within 8 blocks of an edit in the prior 5 min | 0.39 / 0.22 |
| M5 | elgeis join/leave edges isolated by +-60 s / +-30 s | 0.63 / 0.78 of 1,711 |
| M6 | Oct 16 render sweep | 461,830 flat2 tiles, 411k unique, ~20k/h |

Remaining calibration misses (M7) fall into three kinds:
- **Nothing changed near the player in that window** (fresh out of a portal, a bare
  cliff near the border). This needs continuity and dead-zone reasoning.
- **Moving players scored with a stationary window.** This needs the motion model.
- **Overlapping players, or overconfidence** from treating chunks as independent.

## 4. Information inventory

| # | Source | Mechanism | Pins | Status |
|---|---|---|---|---|
| 1 | flat2 changes | tick box around the player's chunk | chunk per axis, where both edges have sensors | measured (M2, M3) |
| 2 | Silence | a sensor that changes whenever ticking stayed quiet -> no box covers it | the barren-side edge | measured (M7) |
| 3 | **World content model** | rendered surface (flat2 1 px/16 per block, iso sides, topo height) -> per-column class: leaves, logs, grass/dirt edges, crop + stage, water, kelp, vines, snow, sand, farm machinery, builds. Minecraft rules -> expected change rate per chunk, and what each change was | sensors everywhere, not only where the log saw coverage; a cause label on every change | to build |
| 4 | Worldgen | deterministic from the seed: natural trees, terrain, structures. A test seed is the world name 8302018 (cheap to check, no claim). Diff vs regenerated terrain = everything players made or removed | natural vs player-made; missing trees = chopped | to test |
| 5 | Iso maps (`t`, `test1`, `night`, `night2`) | see faces and overhangs flat2 cannot; `test1` topo gives height for iso -> world | ~2x sensors (M8) | in data, needs projection |
| 6 | Edits | pixel diff transition not produced by any natural rule | player within ~6 blocks | in data (`block_changes.csv`) |
| 7 | Secondary effects | leaf decay only after logs removed; grass regrows on exposed dirt; grass under placed blocks dies; crops reset by harvest; trampled farmland; paths, farmland, fire | the work site, minutes after the work | measured (M9) |
| 8 | Box dynamics | crossing a chunk border swaps a whole row of ticking chunks; first changes in the new row time the crossing | heading, speed, sub-chunk along the path | to build |
| 9 | Generation ring | exploring creates chunks at Chebyshev VD+2, a full ring row | chunk, both axes | measured on QA (M1) |
| 10 | Time / weather (`world.csv`) | growth needs light, snow/ice need precipitation, mobs at night | rates per condition -> sharper silence | in data |
| 11 | Roster and habits | 10 s status edges, logout position = login position, portal pairs, bases | identity anchors, session-to-session position | measured (M5) |

Excluded as player evidence: render sweeps (squares growing from a centre, coordinate
rectangles, steady rate, unique tiles). A sweep still refreshes the world content
model, and an in-game radius render is centred on its issuer.

## 5. Method

### 5.1 World model (sources 3, 4, 5, 10)

- Per column: surface class, height (topo), and natural or player-made (worldgen diff
  when the seed is known, otherwise inferred from shapes and materials).
- Per chunk: expected change rate given ticking, as a function of content and of
  time/weather. Fit Minecraft's known rules (random tick rate, growth stages, spread
  conditions) to the whole log, so rates exist even for chunks that were rarely
  covered. Farms and machines are high-rate sensors.
- Updated continuously from every image the collector fetches (sweeps included).

### 5.2 Event explanation (sources 6, 7, 9)

Each change gets a posterior over causes:
- ambient tick inside some box
- edit, by a player within reach
- secondary effect of an earlier edit nearby
- generation, from a player at VD+2
- background (loaders, spawn)
- sweep

Leaf decay is explained by the chopped tree it belongs to. The chop is the position
fix, timed by the decay's random-tick schedule.

### 5.3 Player state and inference (sources 1, 2, 8, 11)

- Per online name: position on a 10 s grid with a sub-chunk offset, plus an
  "elsewhere" state (nether/end).
- Motion model: walk/sprint, portal jumps between learned portal pairs, pearls, and
  login at the last logout position.
- Likelihood: the generative model of 5.1-5.2 for the whole set of online players
  (union of boxes, soft attribution of changes, and silence where expected changes
  did not occur). Chunk correlations, such as a whole forest quiet at night, come
  from the conditions model, not from independence.
- Particle or grid smoother over the whole log. A position pinned at any moment
  propagates through quiet stretches as long as nothing contradicts it.

### 5.4 Identity

- Box births and deaths ~d after a single join or leave (63-78% isolated).
- Solo stretches; logout/login position links; portal pairs; base habits.
- Global constraint solve over the whole log. Ambiguous segments stay unnamed with
  candidates.

### 5.5 Claims

A named claim needs P(inside gate) >= 0.9 and P(name) >= 0.9. Thresholds are set on
QA TRAIN plus calibration and scored on held-out data. Coverage then comes from 5.1-5.3
making more minutes confident, not from loosening the threshold.

## 6. Plan and gates

Each step reports before/after on the same datasets: elgeis calibration, solo
localisability (M3/M7 table), and QA held-out after parity.

| Step | Work | Gate |
|---|---|---|
| 1 | QA parity: Purpur 26.3 testbed with elgeis distances | QA kernel is a Chebyshev-10 box |
| 2 | World model v1 from flat2 + topo images: column classes, chunk rates; seed test | rate model predicts held-out solo windows better than whole-log rates alone |
| 3 | Event explanation: sweep, background, edit, secondary, generation | sweep >= 99% flagged; edit precision >= 0.95 on QA truth |
| 4 | Iso projection (t/test1/night) into world columns | sensor count up, M7 table improves |
| 5 | Smoother with motion model and silence | calibration: >= 90% of standing and walking points inside gate |
| 6 | Multi-player likelihood and identity solve | QA crowded: correct >= 0.90, covered reported |
| 7 | Viewer integration behind a switch, docker rebuild and redeploy | before/after on calibration and QA held-out |

## 7. World model v1 results (2026-10-17)

Scripts: `content.py`, `fetchzoom.py`, `worldmodel.py`, `seedtest.py` in
`tracker/testbed/mechanism/`; output `worldmodel-v1-2026-10-17.txt`.

**Imagery state on elgeis (found while building).**
- Since Oct 16 23:00 every native tile request returns a 143-byte placeholder (ETag
  `"305419896"` = 0x12345678). The feed still reports renders, so tick evidence is
  intact, but pixel diffs (`block_changes.csv`) are dead.
- Zoom >= 4 still serves real images outside blanked zones; some topo zoom tiles were
  rewritten today.
- At zoom 7, 24% of the world is blank, in squares and rectangles (zones mid-regen).
  The base area around (2174, -4837) is one of them, so it has no public imagery now.
- The collector overwrites its cached baselines with the placeholder. 81,013 of 233,463
  cached summaries are already blank, and when real tiles return every blanked tile
  will diff as "changed".

**Content -> change rate.** Whole world at zoom 7 (144 tiles, 1 px = 8x8 blocks),
classified into water / foliage / grass / sand / stone / snow / dirt / terracotta /
built / dark. Features per chunk: own and 5x5-neighbourhood class fractions,
brightness, saturation, heterogeneity. Logistic model of P(change in 5 min | ticking),
fit to the whole-log sensor coverage (24,101 chunks, 135k covered windows).

| Check | Constant rate | Content model |
|---|---:|---:|
| Held-out log-lik per covered window, fold 0 | -0.2239 | -0.2043 |
| Held-out log-lik per covered window, fold 1 | -0.2094 | -0.1953 |

Strongest weights: heterogeneity +8.6 (fine detail changes); water, terracotta, sand,
built -3.6 to -5.6 (quiet).

**Calibration before/after** (history-only sensors vs history + content prior):

| | Median error | <= 16 | MAP chunk right | solo P(chunk) >= 0.9 | >= 0.5 |
|---|---:|---:|---:|---:|---:|
| Before | 132.7 | 1 | 1 | 11.1% | 24.6% |
| After, prior strength 2 | 132.7 | 1 | 1 | 10.8% | 26.7% |
| After, prior strength 6 | 138.5 | 0 | 1 | 9.1% | 23.9% |

The content prior predicts change rates, but v1 does not move calibration:
- At 8 blocks per pixel, crop rows, grass edges and kelp average away.
- 8 of the 21 points sit in the blanked base zone.
- The dominant misses are motion, no-change-near-player and multiple players. A prior
  cannot fix those; steps 5 and 6 address them.

**Seed test.** World seed 8302018 (the world name) is **rejected**. A local 1.21.4
server with that seed puts the nearest badlands 6,448 blocks from the badlands south
of spawn, and the nearest snowy plains 2,172 blocks from the large southern snowfield.

**Topo.**
- Palette decoded: Dynmap default `topo`, keys gray 0 / olive 15 / dark green 31 /
  forest 47 / green 63 / yellow 79 / tan 95 / brown 111 / white 127, with water as
  pure blue. It looks scaled to the -64..320 world height.
- The isometric tile geometry is **not verified**. Topo water projected at y=62 lands
  on flat2 water 0% of the time under my first convention, and a convention search
  gives no clean separation.
- Derive the mapping from Dynmap's `IsoHDPerspective` before using topo heights or iso
  sensors (step 4).

**Next (v2):**
- 1 px/block content (zoom 4; ~76% of the world is currently real, ~7.4k tiles).
- Mechanism features: grass/dirt edge length, crop rows, kelp and water depth, leaf/log
  adjacency, farms.
- Then the motion smoother (step 5), the largest lever on the remaining misses.

## 8. Risks and needs

- **Ground truth is the bottleneck.** There are 21 calibration points from one
  account. About 30 more are needed across terrain (barren, forest, ocean, base),
  standing/walking/building, and with 2+ online.
- Purpur options may make the box radius differ per player; fit it per name if so.
- Worldgen diff needs the seed. Without it, natural vs player-made comes from shapes
  and materials only.
- The README's "Player tracks link chunk loads into paths" is stale (there is no
  chunkload trigger). Fix it in step 7.
