# The test bed

Ground truth for the tracker: a real server, the real Dynmap plugin, and players
whose positions are known to the block because the server records them.

The tracker infers position from tiles re-rendering, and what makes a tile
re-render cannot be faked honestly from outside (renders follow block events,
random ticks and chunk generation inside the area a player keeps loaded, then
drain through Dynmap's queue). So everything here runs the real stack and only
the scoring reads truth.

## Two ways to drive players

| | how players move | use it for |
|---|---|---|
| `run.py` + `scenarios/*.yml` | in-process fake players (`harness/`), scripted legs: walk, sprint, stand, mine, teleport, cross-world | exact, repeatable layouts: N players apart, staggered joins, close groups, pearls, nether trips |
| `run_gameplay.py` + `gameplay/` | real protocol clients (Mineflayer) with client physics, real dig/place packets, physical portals (`--profile portals`) | realistic behaviour, reconnects, anonymous status samples |

Both write `run/<slot>/runs/<run>/` with the tracker's public `data/*.csv` and
private `harness/truth*.csv` (positions every second, world changes, transfers).
Truth never enters inference.

## Running

From the repository root, Java 21 (Paper) or the JDK the slot was provisioned with.

```powershell
python tracker/testbed/setup.py --name plains --seed 1337 --mc-port 25566 --web-port 8124
python tracker/testbed/build_plugin.py
python tracker/testbed/run.py --name plains --scenario tracker/testbed/scenarios/plains_basic.yml
node tracker/testbed/score.js --run plains
```

Real clients:

```powershell
npm ci --ignore-scripts --prefix tracker/testbed/gameplay
python -u tracker/testbed/run_gameplay.py --name accuracy --seconds 480
python -u tracker/testbed/collect_gameplay.py --name accuracy --seeds 902,903 --seconds 900
python tracker/testbed/audit_productive_gameplay.py RUN --plan PLAN.json --out REPORT.json
```

`suite.py` runs every scenario across every provisioned world and scores them
together. Runs are sequential: two servers would fight over ports, disk and CPU,
and a starved render queue would be measured as a slow tracker. `run.py` refuses
to start when a port is taken, because otherwise the tracker silently polls the
old server's Dynmap.

## Files

| | |
|---|---|
| `setup.py` | downloads and provisions a server slot (Paper 1.21.4 or Purpur) with the production map geometry |
| `build_plugin.py` | builds the passive truth plugin from `harness/src` (javac, no Gradle) |
| `run.py` | one scripted scenario end to end, then drains the render queue |
| `run_gameplay.py`, `collect_gameplay.py` | real-client sessions, one or a declared batch |
| `portal_fixture.py` | builds the physical portal pads for `--profile portals` |
| `liveness.py`, `quiet_images.py`, `seed_public_baselines.py`, `prepared_collection_resources_v1.py`, `crowd_turnover_v1.py` | runner support: watchdog, image baselines, resource guard, crowd plans |
| `score.js` | placement / attribution / presence / crossings through the real viewer modules |
| `validate_gameplay.js`, `viewer_public_replay_v1.js` | replay a capture through the viewer pipeline and report |
| `trajectory_metrics.py`, `identity_state.py` | identity-aware trajectory metrics (IDF1, assignment) |
| `mechanism/` | box-HMM prototype and the measured tick kernel (see `docs/research/2026-10-17-*`) |
| `*.test.js`, `*.test.cjs`, `test_*.py`, `gameplay/*.test.js` | regression tests, run by `.github/workflows/tracker-qa.yml` |

`cache/`, `run/`, `results/` and `harness/out/` are local and ignored.

## Pinned geometry

16 pixels per block on the flat map (`iso_S_90_hires`), 8 blocks per native
tile, the geometry elgeis publishes. The `_lowres` perspective looks identical
and is 4 px/block, which silently rescales every error by four, so
`/up/configuration` is checked after provisioning rather than trusted. Production
is Purpur 26.3 (Chebyshev-10-chunk tick box); Paper 1.21.4 gives a 128-block
random-tick disc. Parity between the two is not established.

## Measured facts worth keeping

- **Render delay is the dominant placement error.** A moving player is misplaced
  by `speed x delay error` (4.3 b/s walking). The delay was 36 s at a join, 177 s
  mid-run and 300 s+ under exploration on fresh terrain; settled worlds drain in
  tens of seconds. Scenarios should run on pre-generated ground
  (`pregenRadius`, `--keep-world`), which is what production looks like.
- **Roster edges are clean.** Joins and leaves were all found, 0-10 s late,
  exactly the 10 s status poll. A group arrival can be sampled mid-way ("2
  online, nobody named" then "4 online, all named").
- **Status names can be hidden.** A client with allow-server-listings off shows
  as `Anonymous Player`; `quiet.yml` exercises it.
- **A just-started Dynmap answers `timestamp: 0`.** `tracker.py` refuses
  implausible epochs (`plausible_epoch`) instead of re-dating the log to 1970.
