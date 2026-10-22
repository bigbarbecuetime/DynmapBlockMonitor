/* Compare the exact same captured inputs. Server truth never enters inference. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const S = require('./score');
const dir = path.resolve(process.argv[2] || '');
const out = process.argv[3];
if (!out) throw new Error('usage: node validate_gameplay.js RUN_DIRECTORY OUTPUT.json');
const truth = S.readTruth(path.join(dir,'harness/truth.csv'));
const events = S.readEvents(path.join(dir,'harness/truth_events.csv'));
const clients = fs.readFileSync(path.join(dir,'harness/client.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
function evaluate(baseline) {
  const DV = S.loadPipeline(baseline);
  function rows(file) { const p = path.join(dir,'data',file); return fs.existsSync(p) ? DV.csv.parse(fs.readFileSync(p,'utf8')).rows : []; }
  const start = performance.now();
  const model = DV.model.build(rows('chunks.csv'),rows('players.csv'), {blockChangeRows:rows('block_changes.csv'),feedEventRows:rows('feed_events.csv')});
  const tracks = DV.infer.buildTracks(model,{});
  const elapsed = performance.now()-start;
  let ambiguity = 0, scored = 0, named = 0, correct = 0, falseNames = 0, switches = 0, fragments = new Map();
  for (const tr of tracks) {
    let previous = null;
    for (const p of tr.points) {
      const nearby = [];
      for (const [name,samples] of truth) {
        const t = S.truthAt(samples,p.ms,'world');
        if (t) nearby.push({name,d:Math.hypot(t.x-p.tx,t.z-p.tz)});
      }
      nearby.sort((a,b)=>a.d-b.d);
      if (!nearby.length) continue;
      scored++;
      if (nearby[1] && nearby[1].d-nearby[0].d < 32) { ambiguity++; continue; }
      if (!fragments.has(nearby[0].name)) fragments.set(nearby[0].name,new Set());
      fragments.get(nearby[0].name).add(tr.id);
      if (previous && previous !== nearby[0].name) switches++;
      previous = nearby[0].name;
      if (tr.player) { named++; if (tr.player === nearby[0].name) correct++; else falseNames++; }
    }
  }
  return {tiles:model.tiles.length,tracks:tracks.length,renderDelaySeconds:model.renderDelayMs/1000,
    rosterQuality:{snapshots:model.snapshots.length,cappedSnapshots:model.snapshots.filter(s=>s.truncated).length,
      anonymousSnapshots:model.snapshots.filter(s=>s.unnamed?.length).length,
      maxOnline:Math.max(0,...model.snapshots.map(s=>s.online||s.count||0)),
      maxNamedSample:Math.max(0,...model.snapshots.map(s=>s.roster?.length||0))},
    rosterTransitions:{named:model.transitions.filter(e=>!e.player.startsWith('(')).length,
      unnamed:model.transitions.filter(e=>e.player.startsWith('(')).length},
    pipelineMilliseconds:+elapsed.toFixed(2),placement:S.scorePlacement(tracks,truth,{}),
    legacyNearestAttribution:S.scoreAttribution(tracks,truth),
    identity:{points:scored,ambiguousClosePoints:ambiguity,unambiguousNamed:named,unambiguousCorrect:correct,
      incorrectNames:falseNames,nearestIdentitySwitches:switches,fragments:Object.fromEntries([...fragments].map(([n,v])=>[n,v.size]))}};
}
const override=process.argv.indexOf('--baseline');
const baseline = override>=0?path.resolve(process.argv[override+1]):path.join(__dirname,'baseline/infer.js');
function digest(file) {return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');}
function pipelineHashes(source) {
  const viewer=path.resolve(__dirname,'../viewer/js');
  const adjacent=source?path.join(path.dirname(source),'model.js'):null;
  return Object.fromEntries(['csv.js','model.js','infer.js','timeline.js'].map(name=>{
    const file=name==='infer.js'&&source?source:name==='model.js'&&adjacent&&fs.existsSync(adjacent)?adjacent:path.join(viewer,name);
    return [name,digest(file)];
  }));
}
const manifestFile=path.join(dir,'manifest.json');
const manifest=fs.existsSync(manifestFile)?JSON.parse(fs.readFileSync(manifestFile,'utf8')):{};
const report = {run:path.basename(dir),recordedPlayers:[...truth.keys()],
  capture:{profile:manifest.profile,seed:manifest.seed,role:manifest.splitRole,seconds:manifest.seconds,
    ambient:manifest.ambient,players:manifest.players,layout:manifest.layout,statusCap:manifest.statusCap,behavior:manifest.behavior||'legacy',
    clientsCompleted:fs.existsSync(path.join(dir,'harness/done.marker')),
    failureRecorded:fs.existsSync(path.join(dir,'failure.json'))},
  qaToolHash:digest(__filename),sourceHashes:{current:pipelineHashes(),baseline:fs.existsSync(baseline)?pipelineHashes(baseline):null},
  inputHashes:Object.fromEntries(['data/chunks.csv','data/players.csv','data/block_changes.csv','data/feed_events.csv',
    'harness/truth.csv','harness/truth_events.csv','harness/truth_environment.csv','harness/client.jsonl'].filter(f=>fs.existsSync(path.join(dir,f))).map(f=>[f,digest(path.join(dir,f))])),
  truthSamples:[...truth.values()].reduce((s,r)=>s+r.length,0),
  protocolClients:{routes:clients.filter(r=>r.phase==='route-end').length,actionErrors:clients.filter(r=>r.actionError||(r.phase==='productive-operation'&&r.state==='failed')).length,
    productive:manifest.behavior==='productive'?{
      started:clients.filter(r=>r.phase==='productive-operation'&&r.state==='start').length,
      clientCompleted:clients.filter(r=>r.phase==='productive-operation'&&r.state==='client-completed').length,
      failed:clients.filter(r=>r.phase==='productive-operation'&&r.state==='failed').length,
      skipped:clients.filter(r=>r.phase==='productive-operation'&&r.state==='skipped').length,
      serverConfirmation:'See serverActions; client completion is diagnostic only'}:null,
    nonFinitePositionRecords:clients.filter(r=>r.position&&['x','y','z'].some(k=>!Number.isFinite(r.position[k]))).length,
    unexpectedDisconnects:clients.filter(r=>r.phase==='connection-ended'&&!r.intentional).length,
    invalidPhysicsEvents:clients.filter(r=>r.phase==='invalid-physics').length,
    recoveredConnections:clients.filter(r=>r.phase==='recovery-rejoined').length,
    abortedActors:clients.filter(r=>r.phase==='actor-aborted').length,
    velocitySchemaAdaptationsLogged:clients.filter(r=>r.phase==='velocity-schema-adapted').length,
    confirmedReachedRoutes:clients.some(r=>r.phase==='route-end' && 'reached' in r) ? clients.filter(r=>r.phase==='route-end' && r.reached===true).length : null,
    routeErrors:clients.filter(r=>r.routeError).length,
    deaths:clients.filter(r=>r.death).length,
    reconnects:clients.filter(r=>r.phase==='rejoined').length,anonymousPhases:clients.filter(r=>r.phase==='anonymous-status').length,
    clientErrors:clients.filter(r=>r.kicked || r.error),fatal:clients.filter(r=>r.fatal)},
  serverActions:{joins:events.filter(e=>e.event==='join').length,leaves:events.filter(e=>e.event==='leave').length,
    mines:events.filter(e=>e.event==='mine').length,builds:events.filter(e=>e.event==='build').length},
  baseline:fs.existsSync(baseline)?evaluate(baseline):null,current:evaluate(),
  caveats:['Nearest-player identity is ambiguous within a 32-block distance margin.',
    'Sparse tile activity cannot provide continuous movement coverage.',
    'This is a local protocol-client test; production terrain/weather/rendering and plugin versions may differ.']};
const DV = S.loadPipeline();
const blockFile = path.join(dir,'data/block_changes.csv');
const changes = fs.existsSync(blockFile)?DV.csv.parse(fs.readFileSync(blockFile,'utf8')).rows:[];
const editEvents = events.filter(e=>['mine','build'].includes(e.event)).map(e=>{
  const [x,y,z] = e.detail.split(' ').map(Number); return {...e,x,y,z};
});
let strict = 0, delayed = 0;
const environmentFile=path.join(dir,'harness/truth_environment.csv');
const environment=fs.existsSync(environmentFile)?DV.csv.parse(fs.readFileSync(environmentFile,'utf8')).rows.map(e=>({...e,ms:Date.parse(e.time),x:+e.x,z:+e.z})):[];
const sessionStart=Math.min(...[...truth.values()].map(samples=>samples[0].ms));
let environmentMatches=0,unexplained=0,beforeSession=0;
const detected = new Set();
for (const c of changes) {
  const from = Date.parse(c.baseline_time), to = Date.parse(c.image_time);
  const same = editEvents.filter(e=>e.x===+c.x && e.z===+c.z && e.ms<=to);
  if (same.some(e=>e.ms>=from)) strict++;
  if (same.some(e=>e.ms>=from-120000)) { delayed++; detected.add(c.x+','+c.z); }
  const knownEnvironment=environment.some(e=>e.x===+c.x&&e.z===+c.z&&e.ms>=from-120000&&e.ms<=to);
  if(knownEnvironment)environmentMatches++;
  if(!same.some(e=>e.ms>=from-120000)&&!knownEnvironment)unexplained++;
  if(from<sessionStart)beforeSession++;
}
const firstFile=path.join(dir,'data/changes.csv');
const firstSight = fs.existsSync(firstFile)?DV.csv.parse(fs.readFileSync(firstFile,'utf8')).rows.filter(r=>r.kind==='first-sight').length:0;
report.surfaceChanges={rows:changes.length,matchingActionInSnapshotInterval:strict,matchingActionAllowing120sRenderLag:delayed,
  environmentEventsRecorded:environment.length,matchingKnownEnvironmentEvent:environmentMatches,
  changesWithoutKnownCause:unexplained,comparisonIntervalsStartingBeforeSession:beforeSession,
  distinctEditedCells:new Set(editEvents.map(e=>e.x+','+e.z)).size,distinctDetectedActionCells:detected.size,firstSightTiles:firstSight,
  note:'Matches are coordinate/time consistency, not actor attribution. Unexplained changes can be real environmental changes or have incomplete truth before this session. First sight has no baseline; coalescing prevents action recall from being inferred.'};
fs.writeFileSync(out,JSON.stringify(report,null,2));
console.log(JSON.stringify(report,null,2));
