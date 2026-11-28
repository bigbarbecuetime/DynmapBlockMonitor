const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
function load(){const ctx={window:{DV:{}}};vm.createContext(ctx);vm.runInContext(fs.readFileSync(path.resolve(__dirname,'../viewer/js/identity-delay.js'),'utf8'),ctx);return ctx.window.DV.identityDelay;}
test('queued render burst across logout/login cannot automatically name the newly joined player',()=>{
  const delay=load(),points=[{ms:60000,tx:0,tz:0},{ms:90000,tx:1,tz:0}],track={player:'Bravo',points,confident:true};
  const model={transitions:[{type:'leave',player:'Alpha',ms:0},{type:'join',player:'Bravo',ms:30000}]};
  delay.apply([track],model,'guard60');assert.equal(track.player,null);assert.equal(track.delayCandidate,'Bravo');assert.equal(track.points,points);
});
test('manual pins and tracks with settled support survive the boundary abstention',()=>{
  const delay=load(),pin={player:'Bravo',pinnedBy:'manual-1',pinNote:'historical location',points:[{ms:60000}]};
  const settled={player:'Bravo',points:[{ms:60000},{ms:240000}]};
  delay.apply([pin,settled],{transitions:[{type:'join',player:'Bravo',ms:0}]},'guard120');
  assert.equal(pin.player,'Bravo');assert.equal(pin.pinnedBy,'manual-1');assert.equal(pin.pinNote,'historical location');assert.equal(settled.player,'Bravo');
});
test('manual identity and note rebind to the historical anchor after a full track rebuild',()=>{
  const {loadPipeline}=require('./score'),DV=loadPipeline();
  const model={tiles:[],blocksPerTile:8,snapshots:[{ms:0,roster:['Alpha'],count:1,validUntilMs:Infinity}],transitions:[]};
  const points=[30000,90000,150000].map(ms=>({ms,x:0,z:0,err:8,online:1,roster:['Alpha'],map:'flat2',kind:'edit'}));
  const options={worldPoints:points,kind:'all',clusterRadius:20,minPoints:1,steadyPath:false};
  const first=DV.infer.buildTracks(model,options)[0].points[0];
  const pin={id:'manual-1',kind:'player',scope:'track',ms:first.ms,ax:first.tx,az:first.tz,player:'Alpha',note:'Historical west-side position',created:'2026-10-18T00:00:00Z'};
  const rebuilt=DV.infer.buildTracks(model,{...options,overrides:[pin]});
  assert.equal(rebuilt[0].player,'Alpha');assert.equal(rebuilt[0].pinnedBy,pin.id);assert.equal(rebuilt[0].pinNote,pin.note);
});
