'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {guardReads,loadViewer,prefix,buildAt,sampleTrack,sampleHeads}=require('./viewer_public_replay_v1');
const track={id:1,player:'public',points:[{ms:10000,tx:10,tz:0},{ms:20000,tx:20,tz:10}]};

test('exact and bracketed states preserve explicit inferred timing and account',()=>{
  assert.equal(sampleTrack(track,10000,30000).support,'exact');
  const p=sampleTrack(track,15000,30000);assert.equal(p.x,15);assert.equal(p.z,5);assert.equal(p.account,'public');
  assert.equal(p.observed,true);assert.equal(p.stateTime,15);assert.equal(p.availableAt,30);
});
test('future nominal points are invisible and held heads expire after120seconds',()=>{
  const p=sampleTrack(track,15000,15000);assert.equal(p.support,'held');assert.equal(p.x,10);assert.equal(p.observed,false);
  assert.equal(sampleTrack(track,140000,140000).x,20);assert.equal(sampleTrack(track,140001,140001),null);
  assert.equal(sampleTrack(track,5000,30000),null);
});
test('duplicate account claims are retained separately and all four state heads exist',()=>{
  const heads=sampleHeads([track,{...track,id:2}],30);assert.deepEqual(heads.map(h=>h.lagSeconds),[0,30,60,90]);
  assert.equal(heads[0].tracks.length,2);assert.deepEqual(heads[0].tracks.map(t=>t.account),['public','public']);
});
test('appended future public records do not alter a real viewer prefix build',()=>{
  const DV=loadViewer(),base=Date.parse('2026-10-16T00:00:00Z'),t=base+250000,chunks=[];
  for(let i=0;i<50;i++)for(let x=0;x<6;x++){
    const ms=base+i*5000;chunks.push({time:new Date(ms).toISOString(),tile_time:new Date(ms).toISOString(),
      tile_ts:String(ms),tile:`http://localhost/tiles/world/flat2/0_0/${x*2}_0.png`,event:'',error:''});
  }
  const data={'chunks.csv':chunks,'players.csv':Array.from({length:50},(_,i)=>({time:new Date(base+i*5000).toISOString(),count:'1',player:'PublicOne'})),
    'block_changes.csv':[],'feed_events.csv':[],mapConfigs:{}};
  const original=buildAt(DV,data,t);assert.ok(original.length>0);assert.ok(original[0].points.length>=3);
  const future=new Date(t+60000).toISOString();
  const changed={...data,'players.csv':[...data['players.csv'],{time:future,count:'2',player:'future'}],
    'chunks.csv':[...chunks,{...chunks[0],time:future,tile_ts:String(t+300000)}]};
  assert.equal(JSON.stringify(original),JSON.stringify(buildAt(DV,changed,t)));
  assert.equal(prefix(data['players.csv'],t).length,50);
});
test('strict read allowlist rejects LABEL paths and restores fs after failures',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'viewer-public-')),file=path.join(dir,'configuration.json');
  fs.writeFileSync(file,'{}');const original=fs.readFileSync;
  try{
    assert.equal(guardReads([file],()=>fs.readFileSync(file,'utf8')).value,'{}');
    assert.throws(()=>guardReads([file],()=>fs.readFileSync(path.join(dir,'harness','truth.csv'),'utf8')),/Non-public/);
    assert.equal(fs.readFileSync,original);
  }finally{fs.unlinkSync(file);fs.rmdirSync(dir);}
});
