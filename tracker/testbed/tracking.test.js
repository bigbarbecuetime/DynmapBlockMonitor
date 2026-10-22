const test = require('node:test');
const assert = require('node:assert/strict');
const {loadPipeline} = require('./score');
const plain = value => JSON.parse(JSON.stringify(value));

test('archive/diagnostic headers cannot replace tile or player evidence on import',()=>{
  const csv=loadPipeline().csv;
  assert.equal(csv.kind(['time','tile_time','tile_ts','tile','event','error']),'chunks');
  assert.equal(csv.kind(['player','time','count']),'players');
  for(const fields of [
    ['time','tile_ts','tile','sha256','file','bytes'],
    ['time','tile_ts','tile','sha256','http_etag','http_last_modified'],
    ['time','cursor','server_ts','updates','tiles','error'],
    ['time','servertime','storm','thunder','dyncount','confighash'],
    ['time','tile_ts','tile','kind','cells'],
    ['time','account','world','x','y','z']
  ])assert.equal(csv.kind(fields),'auxiliary');
  assert.equal(csv.kind(['time','player','world','x','y','z','activity']),'truth');
  assert.equal(csv.kind(['time','player','event','detail']),'truth');
  assert.equal(csv.kind(['time','countdown','tile_version'] ),null);
});

function fixture(series, snapshots) {
  const DV = loadPipeline();
  snapshots = snapshots || [{ms: 0, roster: ['Alpha', 'Bravo'], count: 2, validUntilMs: Infinity}];
  const model = {tiles: [], blocksPerTile: 8, snapshots, transitions: []};
  const points = series.flatMap((xs, i) => xs.map(x => ({ms: i * 60000 + 30000, x, z: 0,
    err: 8, online: 2, roster: ['Alpha', 'Bravo'], map: 'flat2', kind: 'edit'})));
  return {DV, model, points};
}
function build(f, extra = {}) {
  return f.DV.infer.buildTracks(f.model, {worldPoints: f.points, kind: 'all', clusterRadius: 20,
    minPoints: 1, steadyPath: false, ...extra});
}
test('a slice cannot put two independent observations on one track', () => {
  const f = fixture([[0,300], [20,320], [40,340]]);
  const tracks = build(f);
  assert.equal(tracks.length, 2);
  for (const tr of tracks) assert.equal(new Set(tr.points.map(p => p.ms)).size, tr.points.length);
  assert.deepEqual(plain(tracks.map(t => t.points.length)), [3,3]);
});
test('minimum assignment preserves a feasible second track when greedy steals its only observation', () => {
  const f = fixture([[0,100], [40,-50]]);
  const tracks = build(f, {maxStep: 100});
  assert.equal(tracks.length, 2);
  assert.deepEqual(plain(tracks.map(t => t.points.map(p => p.tx))), [[0,-50],[100,40]]);
});
test('association is invariant to input order within a slice', () => {
  const a = fixture([[0,300], [20,320], [40,340]]);
  const b = fixture([[300,0], [320,20], [340,40]]);
  assert.deepEqual(plain(build(a).map(t => t.points.map(p => p.tx))), plain(build(b).map(t => t.points.map(p => p.tx))));
});
test('tracks with identical mean positions remain separate when their simultaneous points disagree', () => {
  const f = fixture([[0,600], [200,400], [400,200], [600,0]]);
  const tracks = build(f, {clusterRadius: 80});
  assert.equal(tracks.length, 2);
  assert.deepEqual(plain(tracks.map(t => t.points.map(p => p.tx))), [[0,200,400,600],[600,400,200,0]]);
});
test('complete roster turnover at the same location separates identities', () => {
  const f = fixture([[0],[0],[0],[0]], [
    {ms:0, roster:['Alpha'], count:1, validUntilMs:120000},
    {ms:120000, roster:['Bravo'], count:1, validUntilMs:Infinity}]);
  const tracks = build(f);
  assert.equal(tracks.length, 2);
  assert.deepEqual(plain(tracks.map(t => t.player)), ['Alpha','Bravo']);
});
test('a capped status sample does not prove a disconnect', () => {
  const f = fixture([[0],[5],[10]], [
    {ms:0, roster:['Alpha'], count:1, validUntilMs:60000},
    {ms:60000, roster:['Bravo'], count:2, truncated:true, validUntilMs:120000},
    {ms:120000, roster:['Alpha','Bravo'], count:2, validUntilMs:Infinity}]);
  assert.equal(build(f).length, 1);
});

test('overlapping adjacent rosters cannot hand one identity from Alpha to Bravo', () => {
  const f = fixture([[0],[0],[0],[0]], [
    {ms:0,roster:['Alpha'],count:1,validUntilMs:60000},
    {ms:60000,roster:['Alpha','Bravo'],count:2,validUntilMs:120000},
    {ms:120000,roster:['Bravo'],count:1,validUntilMs:Infinity}]);
  const tracks=build(f);
  assert.equal(tracks.length,2);
  assert.deepEqual(plain(tracks.map(t=>t.points.length)),[2,2]);
});
test('a resumed observation cannot silently connect through an outage', () => {
  const f = fixture([[0],[0]], [
    {ms:0, roster:['Alpha'], count:1, validUntilMs:60000},
    {ms:60000, roster:['Alpha'], count:1, resumed:true, validUntilMs:Infinity}]);
  assert.equal(build(f).length, 2);
});
test('physically gated observations start a new track', () => {
  assert.equal(build(fixture([[0],[10000]])).length, 2);
});
test('unresolved nearby players remain candidates instead of inventing a name', () => {
  const tracks = build(fixture([[0],[1],[2]]));
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].player, null);
  assert.deepEqual(Array.from(tracks[0].viable).sort(), ['Alpha','Bravo']);
});
test('the rejected solo-anchor experiment stays disabled by default', () => {
  const f = fixture([[0],[10],[20],[30]], [
    {ms:0,roster:['Alpha'],count:1,validUntilMs:60000},
    {ms:60000,roster:['Alpha','Bravo'],count:2,validUntilMs:Infinity}]);
  assert.equal(build(f)[0].player,null);
  const tracks = build(f,{soloAnchors:true});
  assert.equal(tracks[0].player,'Alpha');
  assert.equal(tracks[0].confident,false);
});

test('whole-span survival does not make a mixed-player footprint a certain identity', () => {
  const f=fixture(Array.from({length:7},()=>[0]),[
    {ms:0,roster:['Alpha'],count:1,validUntilMs:60000},
    {ms:60000,roster:['Alpha','Bravo'],count:2,validUntilMs:300000},
    {ms:300000,roster:['Alpha'],count:1,validUntilMs:Infinity}]);
  const tracks=build(f);
  assert.equal(tracks.length,1);
  assert.equal(tracks[0].player,'Alpha');
  assert.equal(tracks[0].confident,false);
  assert.match(tracks[0].attribution,/other players/);
});
test('public quit/rejoin edges override a cached status sample', () => {
  const f = fixture([],[{ms:0,roster:['Alpha'],count:1,validUntilMs:Infinity}]);
  const spans = f.DV.infer.onlineSpans(f.model.snapshots,[
    {ms:60000,type:'leave',player:'Alpha'}, {ms:120000,type:'join',player:'Alpha'}]);
  assert.deepEqual(plain(spans.get('Alpha')).map(s=>[s[0],s[1]===null?'infinity':s[1]]), [[0,60000],[120000,'infinity']]);
});
test('minimum assignment agrees with brute force on small rectangular costs', () => {
  const {DV}=fixture([]);
  let seed=17;
  function rnd() {seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;}
  for(let k=0;k<40;k++) {
    const n=1+k%4,m=n+2;
    const cost=Array.from({length:n},()=>Array.from({length:m},()=>Math.floor(rnd()*100)));
    let best=Infinity;
    function visit(i,used,sum) {
      if(i===n) {best=Math.min(best,sum);return;}
      for(let j=0;j<m;j++) if(!used.has(j)) {used.add(j);visit(i+1,used,sum+cost[i][j]);used.delete(j);}
    }
    visit(0,new Set(),0);
    const result=DV.infer.minimumAssignment(cost);
    assert.equal(new Set(result).size,n);
    assert.equal(result.reduce((s,c,i)=>s+cost[i][c],0),best);
  }
});
test('truth interpolation does not create a player during a reconnect gap', () => {
  const {truthAt}=require('./score');
  assert.equal(truthAt([{ms:0,world:'world',x:0,z:0},{ms:30000,world:'world',x:30,z:0}],15000,'world'),null);
});
test('anonymous status settings do not invent a leave and rejoin', () => {
  const {DV}=fixture([]);
  const stamp=s=>'2026-10-15T00:'+s+'Z';
  const lifecycle=[{time:stamp('00:00'),event:'tracker starting'},{time:stamp('04:00'),event:'tracker stopped'}];
  const players=[...lifecycle,
    {time:stamp('00:01'),count:'2',player:'Alpha'},{time:stamp('00:01'),count:'2',player:'Bravo'},
    {time:stamp('01:00'),count:'2',player:'Alpha'},{time:stamp('01:00'),count:'2',player:'Anonymous Player'},
    {time:stamp('02:00'),count:'2',player:'Alpha'},{time:stamp('02:00'),count:'2',player:'Bravo'}];
  const model=DV.model.build(lifecycle,players,{renderDelayMs:0,skewMs:0});
  assert.equal(model.transitions.filter(e=>e.player==='Bravo').length,0);
});
test('identity survives a short quiet gap without inventing intermediate positions', () => {
  const f=fixture([[0],[0],[0],[],[5],[5],[5]],[
    {ms:0,roster:['Alpha'],count:1,validUntilMs:180000},
    {ms:180000,roster:['Alpha','Bravo'],count:2,validUntilMs:Infinity}]);
  const tracks=build(f,{minPoints:3});
  assert.equal(tracks.length,2);
  assert.deepEqual(plain(tracks.map(t=>t.player)),['Alpha','Alpha']);
  assert.equal(tracks[1].confident,false);
  assert.ok(tracks[0].lastMs<tracks[1].startMs);
});
