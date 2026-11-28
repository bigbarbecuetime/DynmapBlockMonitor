# Dynmap public source audit — 2026-10-15

Read the upstream `webbukkit/dynmap` v3.0 sources listed below. Upstream is
Apache-2.0; no upstream Java code was copied into the tracker. The public Elgeis
endpoints `/up/configuration`, `/up/world/8302018/0`, and
`/tiles/_markers_/marker_8302018.json` returned successfully on this date.
Private snapshots are kept under the ignored testbed baseline directory.

* [ClientUpdateComponent.java](https://github.com/webbukkit/dynmap/blob/v3.0/DynmapCore/src/main/java/org/dynmap/ClientUpdateComponent.java),
  `buildClientUpdate`, lines 56–60: world time, weather, configuration hash.
  Lines 114–129 and 142–167 explicitly redact hidden player coordinates and
  adjust visible counts. The placeholder `(0,64,0)` is not a spawn observation.
  Elgeis returned an empty `players` array: no direct position measurements were
  available. Capture valid published positions only when world/name/coordinates
  are actually present; do not infer them from hidden placeholders.
* [Client.java](https://github.com/webbukkit/dynmap/blob/v3.0/DynmapCore/src/main/java/org/dynmap/Client.java),
  `PlayerJoinMessage`, `PlayerQuitMessage`, `Tile`, `ComponentMessage`: the feed
  can expose account-bearing join/quit timestamps and component messages in
  addition to tile filenames. Join/quit timestamps are independent of delayed
  map renders and can constrain status-sample gaps. This one Elgeis snapshot
  contained `tile` and `component`, not join/quit events; their availability over
  a whole session remains to be measured. No public chat contents are collected.
* [ClientUpdateServlet.java](https://github.com/webbukkit/dynmap/blob/v3.0/DynmapCore/src/main/java/org/dynmap/servlet/ClientUpdateServlet.java),
  `doGet`, lines 113–121: inclusive timestamp filtering (`>= since`). A short
  cursor overlap plus bounded deduplication is appropriate. Response timestamps
  are snapshots, not block-event timestamps. Authentication protections remain
  in force; no private endpoint or permission bypass is involved.
* [IsoHDPerspective.java](https://github.com/webbukkit/dynmap/blob/v3.0/DynmapCore/src/main/java/org/dynmap/hdmap/IsoHDPerspective.java),
  render/hash matching and tile coordinate calculations: a tile notification
  identifies a changed render, not the block event or its player. Pixel diffs
  locate visible surface changes but cannot reveal hidden underground edits,
  unchanged-looking block substitutions, block IDs, or exact action time.
* [InternalClientUpdateComponent.java](https://github.com/webbukkit/dynmap/blob/v3.0/DynmapCore/src/main/java/org/dynmap/InternalClientUpdateComponent.java)
  builds periodic world snapshots. Polling faster than the publication period
  cannot manufacture finer event timing. Failed image fetches must not delay
  feed or Minecraft status collection beyond the short retention buffer.

Elgeis publishes world `8302018`, map names `flat2`, `surface`, `night`, `night2`,
and `test1`. `flat2` is the 16-pixel/block overhead texture map. `surface` is
isometric; the two night maps have scale 4, and `test1` uses the `topo` shader.
The historical project's map key `t` is a prefix rather than the current display
name. Use the actual published `prefix` and `worldtomap`, not names alone.
The topographic view is an additional height constraint, not a raw numeric
heightmap endpoint. Multiple isometric tiles merely coinciding in render time
do not prove they describe the same block.

The marker snapshot contains one point and one area in the `markers` set.
These are public map annotations, not player tracks. Component messages can
invalidate marker caches; they do not expose an authoritative block-change log.
Keep configuration snapshots because map scales and perspectives can change.

Selected use: collect join/quit events, valid published positions, configuration
snapshots, and individual changed surface cells; preserve the distinction
between those measurements and inferred player assignments. A new server-side
plugin on Elgeis would provide authoritative data, but is outside the currently
available public sources and has not been installed there.

Further source check: `SimpleWebChatComponent.java`, lines 41–68, only emits
join/quit messages when chat forwarding is enabled and the player is visible.
`DynmapCore.postPlayerJoinQuitToWeb`, lines 2374–2380, has the same visibility
check. These edges therefore cannot be assumed available for Elgeis's hidden
players. The implementation treats them as optional refinements; Minecraft
status polling remains necessary. Two local runs without that component
produced no lifecycle feed rows, as expected.

Version limit: Elgeis currently reports **3.9-SNAPSHOT-Dev**, whereas the cached
local Paper-compatible plugin is **3.7-beta-8** (runtime reports
3.7-SNAPSHOT-968/core-985). A request to the official 3.9 snapshot build URL
returned HTTP 406; a matching binary was not obtained. Geometry is verified from
Elgeis's current response, but exact render timing parity is not established.
The flat-map lighting is `shadows` on Elgeis; the new natural-terrain provision
uses that setting. Earlier flat-world QA ran the existing `default` lighting
configuration and should not be described as an exact Elgeis reproduction.


## Pixel-location ablation declared before implementation

The learned event localizer currently receives tile centres and changed-cell
counts, not the collected block-column coordinates. Test this information gap
on reserved VALIDATION909 only, before any910 accuracy access. Compare the
existing fixed geometric radius32/64/240 at capacities32/128 against two public
streams: surface-change columns only, and those columns plus classified first
sight tile centres. A column event becomes usable at its image-arrival time;
a first-sight classification also cannot precede image arrival. Use unchanged
query times/anchors/target sets from the existing validation export, identical
120-second context/range and maximum-cardinality matching. This is a diagnostic
of available evidence, not an actor detector or proof of continuous tracking.

Prior source audit of IsoHDPerspective supplies the render/change semantics,
not a likelihood or motion algorithm. A changed column is an interval-bearing
surface observation; mobs, growth and lighting can cause it, and edits may
coalesce or be invisible. Do not attach an actor or exact block-action time.
Validate projection, causal image arrival, duplicate handling and file access.
Compare full precision/recall and empty-target false positives, not just matched
distance. Reject a representation if it loses more useful signal than it adds.
Preparation is linear in public CSV rows; clustering may be quadratic in bounded
query items. Record preparation/evaluation time and memory; no new gameplay is
created. Retain negative results and do not silently replace the running ML
inputs or the final predeclared raw-baseline selection policy.


## Current branch and tile-version headers follow-up

The upstream branch named v3.0 currently declares version3.9-SNAPSHOT in
build.gradle line41; it is a branch name, not evidence that the earlier source
audit used a3.0 release. git ls-remote on2026-10-15 returned
93b454efb8802dc7406d6873434f2aeec5c636f4. Branch raw files were read in full;
commit-addressed raw URLs failed in the web tool. A subsequent direct HTTPS
download succeeded: all four cited source files were read in full at that
revision, with SHA/URL manifests under ignored baseline/dynmap-src-93b454e.
The downloaded licence identifies Apache2.0; no upstream Java code was copied.
Elgeis's Dev build still has no confirmed matching binary/hash.
An open third-party3.9 PR binary is not accepted as an Elgeis-matching build.

MapStorageResourceHandler.java handle(), lines94-124 reads the stored PNG, returns an
ETag based on its hash, supports If-None-Match/304 and sets Last-Modified from
the stored tile. Sources:
https://github.com/webbukkit/dynmap/blob/93b454efb8802dc7406d6873434f2aeec5c636f4/DynmapCore/src/main/java/org/dynmap/servlet/MapStorageResourceHandler.java
and https://github.com/webbukkit/dynmap/blob/93b454efb8802dc7406d6873434f2aeec5c636f4/build.gradle.
The handler also serves face/marker images and marker JSON; these are not raw
block/event/height data. ClientConfigurationServlet applies visibility filtering
to world/map configuration, not a separate hidden position feed.

Selected collection improvement, before implementation: archive ETag and
Last-Modified from the SAME HTTP response as saved/diffed PNG bytes, with their
SHA and notification timestamp in a separate image_metadata.csv. Separate schema
avoids corrupting an existing image_observations.csv header. A queued request
may fetch a render newer than its triggering notification; headers support
diagnosing that mismatch and eventual coalescing-aware models. Do not treat
Last-Modified as block-action time or infer an actor. No inference rule changes
and no conditional request/cache redesign are selected here. Check single-fetch
body/header agreement and tolerate missing headers. Verify actual local HTTP
headers in the next captured run; third-party proxies may omit/alter them.

Actual local capture validation: by16:21UTC,913 had358 same-response metadata
rows, all with ETag and Last-Modified. Its availability log had134 received
responses, zero errors and33 successful empty snapshots. These are public
collection-health measurements only; no reserved913 tracking/identity scores
or ground-truth coordinates were inspected. Both save+diff and diff-only modes
have single-fetch body/header regressions, including missing optional headers.

Additional player-field check at the same pinned revision: ClientUpdateComponent
lines136–143 sends real health/armor only when sendhealth is enabled for the
world and the player is visible; otherwise both are0. Hidden-player entries at
lines148–165 also publish0/0. These values cannot be treated as independent
hidden-player behavior cues or as measured death/unequipped observations.
Visible-player health could be collected in a separately declared experiment,
but it does not recover the missing signal under the audited hidden-player
conditions. No Elgeis permissions, configuration or collector schema changed.


## Public membership timestamp availability, 2026-10-16

The current productive-worlds17TRAIN/development captures contain zero playerjoin
or playerquit rows in their public feed_events CSVs. The full aggregate/hash
report is public-membership-source-time-availability-2026-10-16.json. No harness
reads or player records were needed. Source-time precision therefore supplies no
extra evidence to these captured roster histories, even though Dynmap's message
format can carry it. This agrees with the already-reviewed hidden-player gate;
it does not establish that every possible Elgeis session has no such events.
Keep logging events if actually published; never reconstruct them from truth.


A separate public-world-context availability audit over the same17captures
finds49world.csvrows,14captures with night,2with storm and1with thunder. The
current13NNfeatures omit these phase/weather variables even though the public
feed supplies them. Collector record_world logs only phase/weather/count/config
CHANGES, not every servertime tick; do not manufacture a continuous clock from
these samples. A later global-context provider must preserve observation age/
coverage and causal availability. This is measured input availability/variation,
not a selected architecture or proof of accuracy improvement. The roster
collector already writes unchanged-roster heartbeats every30seconds, so there
is no missing-heartbeat fix to make there; its introductory comment is older.
