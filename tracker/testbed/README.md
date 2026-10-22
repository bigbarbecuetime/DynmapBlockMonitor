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

## Graded scenarios and the occupancy score

`scenarios/graded/` builds up in difficulty, so a change can be read level by
level: `g1_solo`; `g2_two_apart`, `g3_three_apart`, `g4_five_apart` (staggered
joins); `g5_close_joins` (three joins inside one status poll, separate leaves);
`g6_together` (players inside one tick box, one leaving and coming back);
`g7_pearls` (pearl hops and a stasis pull across the map); `g8_portals` and
`g9_portals_quiet` (nether trips: the map only shows the overworld).

```powershell
python tracker/testbed/setup.py --name suite --server purpur --seed 20261022 --java "C:\Program Files\Java\jdk-26.0.1\bin\java.exe"
python tracker/testbed/build_plugin.py --server purpur --jdk "C:\Program Files\Java\jdk-26.0.1"
python -u tracker/testbed/run_graded.py --name suite --java "C:\Program Files\Java\jdk-26.0.1\bin\java.exe"
node tracker/testbed/score_occupancy.js --run suite                 # the occupancy model
node tracker/testbed/score_occupancy.js --run suite --model tracks  # the old track pipeline, same measures
node tracker/testbed/sweep_occupancy.js --runs suite,p263 --try '{}' --try '{"couple":1}'
```

`score_occupancy.js` measures, every 30 s for every truth player: **prec32**
(best point within 32 blocks), **found64** (P within 64 blocks of the truth
>= 0.5), **missed** (that P < 0.1), **ranked** (of the k players really within
64 blocks of a player, how many the model ranks top k there), **ECE** (are the
probabilities calibrated), **nether** (P(elsewhere) >= 0.5 while in the nether)
and **afterJump** (found/prec 30-180 s after a pearl, stasis pull or nether
exit). `sweep_occupancy.js` scores settings on every capture at once, since a
change that helps one level often costs another.

Measured 2026-10-22 on the `suite` slot (Purpur 26.3, natural world), occupancy
defaults vs the old track pipeline, same scorer. Cells are prec32 / found64 /
missed, in %. Each level is one capture of 25-100 samples, so a few points
either way is one or two samples:

| level | old tracks | occupancy | notes |
|---|---|---|---|
| g1 solo | 42 / 58 / 42 | 79 / 79 / 8 | solo settings (below); still 100 / 100, walking 50 / 50 |
| g1b solo, 25 min | - | 88 / 88 / 8 | still 100 / 100; the misses are walks with no renders on the way |
| g2 two apart | 67 / 90 / 10 | 87 / 90 / 8 | ECE 0.08 |
| g3 three apart | 10 / 13 / 87 | 72 / 85 / 10 | ECE 0.08 |
| g4 five apart | 0 / 0 / 100 | 56 / 60 / 32 | was 5 / 4 / 84 before `headSteps` and `couple` 0.8; what is left is quiet bases drifting to the busy one |
| g5 joins in one poll | 48 / 54 / 46 | 85 / 94 / 4 | resolved from the leaves (reverse start) |
| g6 together | 17 / 32 / 68 | 40 / 48 / 11 | ranked 73; who is where inside one box is not observable |
| g7 pearls, stasis | 67 / 71 / 29 | 71 / 81 / 17 | after a jump: 88% found |
| g8 portals (magnet base) | 0 / 0 / 100 | 32 / 25 / 57 | queue ~10 min behind |
| g9 portals, quiet | 22 / 32 / 68 | 76 / 76 / 3 | with the portal list: 13% of trip samples called elsewhere (was 0), 85% within 32 blocks after an exit |
| p263 crowd (5 real clients) | 0 / 0 / 100 | 33 / 85 / 4 | ECE 0.11 (0.04 at `couple` 0.6) |

**Still vs moving.** `score_occupancy.js` also reports samples where the player
stands, mines or builds ("still") apart from walking and sprinting ("moving").
Walking covers 130 blocks per 30 s step and a render lands tens of seconds
after its tick, so a walker is misplaced by speed x delay error: 10 s of error
is 43 blocks. On g1 the walk's leading-edge renders came a steady 60-70 s after
the box reached them, but the default delay grid jumps 50 -> 80 s with a 30%
spread. With one name online (`solo` in `occupancy.js` DEFAULTS) the model uses
a 10 s delay grid, a 15% spread and walking headings (still, or one of eight
directions at walking pace, persisting step to step): g1 walking samples went
10 / 30 -> 50 / 50 and still 93 -> 100. With several names the same settings
let identities swap around joins and sprints (g3 72 -> 62) and cost 1.6x, so
they stay off there. The render delay is estimated per two minutes of render
time and shown in the viewer's "Who is where" panel, where it can be pinned by
hand.

**Joins a minute apart (g4).** A joiner's first ticks can land a step before
its login: the status poll lags up to 10 s and the delay has a spread. Those
renders went to whoever was online, who then sat on the joiner's base, and every
later name ended up one base along. `headSteps` (default 1) starts a joiner's
chain one step before its login, mirroring `tailSteps` after a logout.

**Busy bases (g4, g8).** Random ticks are per chunk, so two players in one box
render no more than one: the physical model is the union of boxes (`couple`
1). But under the full union a second chain in a group gains nothing in the
shared box and wanders to stray renders (g6 43 -> 28 within 32 blocks), while
the lower the coupling, the more every chain gains from sitting on a base that
renders a lot -- and a base that floods Dynmap's queue also starves everyone
else's renders, so quiet players have little to hold them. `couple` 0.6 -> 0.8
moved the suite mean from 54.9 / 64.3 / 25.4 to 58.9 / 65.4 / 22.9 (g4 34 ->
56, g6 43 -> 40, p263 calibration 0.04 -> 0.11). Charging a co-located chain
the same share of the box's silence (so the coupling is symmetric) cost g6
40 -> 32 and left g8 where it was. On g8 the base's backlog grows
from seconds to 10+ minutes in a quarter of an hour; the quiet bases' renders
arrive 6-10 minutes late, after their chains have already settled on the busy
base, so neither the delay nor the positions can be recovered from the other.

**Nether trips.** Dynmap here (and on elgeis) publishes only the overworld, so
a nether trip shows only as a base going quiet. Without more, the model called
it "elsewhere" in 0% of nether samples. Portals are the other half: the nether
is entered and left only through one, and elgeis publishes its public portals
(the Nelt, which the viewer already loads). With a portal list (`portals` in a
scenario, the Nelt in the viewer) going elsewhere is likely only at a portal,
coming back happens at one, and the per-step hidden cost is dropped since the
portal constraint already keeps spare chains out of the hidden state. g9:
P(elsewhere) during trips 0.00 -> 0.18 against 0.01 at home, 13% of trip
samples past 0.5, 85% within 32 blocks after an exit (was 77). g8's backlog
still hides its trips (0.12 during against 0.16 at home). Weighting silence more
(`tau`, `hiddenCost`, `enter`, a separate silence weight) found up to 67% of
g9's trips but cost groups and busy bases more (g6 missed 11 -> 30-46%),
because a base that floods the queue silences everyone else too.

**If the delay were known.** `oracle_delay.js` measures the true queue delay
per two minutes from a capture's truth and pins it (`delayFixed`). For one or
two players that is the gap left: g1 79/79/8 -> 79/92/8, g1b 88/88/8 -> 92/92/6,
g2 87/90/8 -> 90/92/5, g7 71/81/17 -> 83/98/0. But a walker's renders fit any
delay if their path is shifted in time to match, so only joins, leaves and
other players anchor it, and the estimate cannot get there from renders
alone. Scoring each block's delay against the lag of any join in it (a
joiner's first render in quiet ground) lifted g2 and g7 (87 -> 90, 71 -> 79)
but cost g1, g1b and g6, no net gain. With several players or a backlog (g3, g4, g8) one delay per block is
worse than the model's own mixture: delays inside one block run from seconds to
ten minutes.

**Settings are at a plateau.** Around the defaults, `couple` 0.7-0.9, `tau`
0.25-0.4, `hiddenCost` 0.4-0.8, `headSteps` 2, `joinGraceSteps` 2-4, `sweeps`
7, `swap` 0.25 and `delayDrift` 0.1-0.2 all move the suite mean by under two
points (about the sampling noise of ~700 samples) or make it worse.

Two capture hazards found the hard way: pre-generating ground with Dynmap
paused still QUEUES every generated chunk (the plugin now purges the queue
before anybody joins), and some ground renders so much (the base at 1500, 1500)
that it backs the queue up by minutes for everyone -- which the model has to
handle, but which a portal test should not depend on.

## Files

| | |
|---|---|
| `setup.py` | downloads and provisions a server slot (Paper 1.21.4 or Purpur) with the production map geometry |
| `build_plugin.py` | builds the passive truth plugin from `harness/src` (javac, no Gradle) |
| `run.py` | one scripted scenario end to end, then drains the render queue |
| `run_graded.py` | the graded scenarios in order on one slot, resuming where a batch stopped |
| `score_occupancy.js`, `sweep_occupancy.js` | who-is-where accuracy of `viewer/js/occupancy.js` (or the old tracks), per capture or across many |
| `oracle_delay.js` | a capture scored with the model's delay estimate and with the true delay pinned, to separate delay error from the rest |
| `check_dashboard.js` | the viewer's probability display (map layer and "Who is where" panel, real tiles.js/panels.js) on captures: every name drawn and listed, no NaN |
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
