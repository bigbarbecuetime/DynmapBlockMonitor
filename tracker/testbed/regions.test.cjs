const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {loadPipeline}=require('./score'),js=path.resolve(__dirname,'../viewer/js');
const plain=v=>JSON.parse(JSON.stringify(v));
function fixture(){
  const DV=loadPipeline(),handlers=new Map(),drawings=[],storage=new Map();
  const ctx=new Proxy({},{get:(o,k)=>o[k] || (k==='measureText'?()=>({width:100}):(...args)=>drawings.push([k,...args])),set:(o,k,v)=>(o[k]=v,true)});
  const canvas={style:{},getContext:()=>ctx,getBoundingClientRect:()=>({left:0,top:0,width:1000,height:600}),setPointerCapture(){},addEventListener:(k,v)=>handlers.set(k,v)};
  const window={DV,devicePixelRatio:1,localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)}};
  const scope={window,console,getComputedStyle:()=>({getPropertyValue:n=>n}),requestAnimationFrame:()=>1,fetch:()=>Promise.reject(new Error('static'))};
  vm.createContext(scope);for(const file of ['regions.js','overrides.js','image-cache.js','tiles.js'])vm.runInContext(fs.readFileSync(path.join(js,file),'utf8'),scope);
  let selections=[],cancelled=0;const map=DV.createMap(canvas,{onRegionSelect:r=>selections.push(r),onRegionCancel:()=>cancelled++});
  map.setModel({tiles:[],blocksPerTile:8,snapshots:[]});map.resize();map.centerWorld(0,0,8);
  function event(type,x,y,extra={}){handlers.get(type)({type,clientX:x,clientY:y,button:0,pointerId:1,pointerType:'mouse',...extra});}
  return {DV,map,selections,event,drawings,get cancelled(){return cancelled;}};
}
function region(){return {id:'region-test-1',kind:'region',scope:'region',ms:10000,bMs:20000,ax:-100,az:-80,bx:100,bz:80,players:['Alpha','Bravo'],note:'Both likely in the west area'};}

test('manual group regions round-trip through the static store with time, bounds, names and note',async()=>{
  const f=fixture();await f.DV.overrides.load();const r=region();let list=await f.DV.overrides.save(r);
  assert.deepEqual(plain(list[0].players),r.players);assert.equal(list[0].bMs,r.bMs);assert.equal(list[0].note,r.note);assert.ok(list[0].created);
  list=await f.DV.overrides.load();assert.equal(list.length,1);assert.equal(list[0].bx,100);
  list=await f.DV.overrides.save({...r,players:['Alpha','Charlie'],bx:120});assert.equal(list.length,1);assert.equal(list[0].bx,120);
  assert.deepEqual(plain(list[0].players),['Alpha','Charlie']);assert.equal((await f.DV.overrides.remove(r.id)).length,0);
});
test('invalid group observations cannot become half-applied records or single-player pins',async()=>{
  const f=fixture();for(const patch of [{players:['Alpha']},{players:['Alpha','alpha']},{players:['Alpha','bad name']},{bMs:10000},{bx:-100},{az:NaN}]){
    const r={...region(),...patch};assert.ok(f.DV.regions.validate(r));await assert.rejects(f.DV.overrides.save(r));
  }
  assert.deepEqual(plain(f.DV.regions.names('Alpha, alpha; Bravo')),['Alpha','Bravo']);
});
test('a reverse drag draws world bounds without panning and disarms after completion',()=>{
  const f=fixture();f.map.setRegionMode(true);f.event('pointerdown',600,400);f.event('pointermove',400,200);f.event('pointerup',400,200);
  assert.equal(f.selections.length,1);assert.deepEqual(plain(f.selections[0]),{ax:-100,az:-100,bx:100,bz:100});assert.equal(f.map.regionMode(),false);
  f.map.setRegionMode(true);f.event('pointerdown',400,200);f.event('pointerup',400,200);assert.equal(f.selections.length,1);assert.equal(f.cancelled,1);
});
test('cancelled drags, Escape disarm and multi-touch never save a region; middle drag still pans',()=>{
  const f=fixture();f.map.setRegionMode(true);f.event('pointerdown',400,200);f.event('pointermove',600,400);f.event('pointercancel',600,400);
  assert.equal(f.selections.length,0);assert.equal(f.cancelled,1);
  f.map.setRegionMode(true);f.event('pointerdown',400,200);f.map.setRegionMode(false);f.event('pointerup',600,400);assert.equal(f.selections.length,0);
  f.map.setRegionMode(true);f.event('pointerdown',400,200);f.event('pointerdown',600,400,{pointerId:2,pointerType:'touch'});f.event('pointerup',600,400,{pointerId:2});f.event('pointerup',400,200);assert.equal(f.selections.length,0);
  f.map.setRegionMode(true);f.event('pointerdown',500,300,{button:1});f.event('pointermove',600,300,{button:1});f.event('pointerup',600,300,{button:1});
  f.event('pointerdown',500,300);f.event('pointerup',600,400);assert.equal(f.selections[0].ax,-100);assert.equal(f.selections[0].bx,0);
});
test('group regions use the same window and cursor cutoff as historical tracks',()=>{
  const f=fixture(),r=region();assert.equal(f.DV.regions.visible(r,0,30000,9999),false);assert.equal(f.DV.regions.visible(r,21000,30000,30000),false);
  assert.equal(f.DV.regions.visible(r,0,9999,30000),false);assert.equal(f.DV.regions.visible(r,0,30000,15000),true);
  f.map.setRegions([r]);f.map.setWindow(0,30000,15000);f.map.flush();assert.ok(f.drawings.some(v=>v[0]==='fillText' && v[1]==='Alpha + Bravo · likely · manual'));
});
test('a likely group does not bind to an arbitrary track or turn either name into a certainty',()=>{
  const f=fixture(),model={tiles:[],blocksPerTile:8,snapshots:[{ms:0,roster:['Alpha','Bravo'],count:2,validUntilMs:Infinity}],transitions:[]};
  const options={worldPoints:[30000,90000,150000].map(ms=>({ms,x:0,z:0,err:8,online:2,roster:['Alpha','Bravo'],map:'flat2',kind:'edit'})),kind:'all',clusterRadius:20,minPoints:1,steadyPath:false};
  const before=f.DV.infer.buildTracks(model,options),after=f.DV.infer.buildTracks(model,{...options,overrides:[{...region(),ms:30000,bMs:150000}]});
  assert.deepEqual(plain(after),plain(before));assert.equal(after.overrides.length,0);
});
test('Show region frames all four world corners on an isometric projection',()=>{
  const f=fixture(),r={...region(),ax:-5000,az:-3000,bx:5000,bz:3000};
  f.map.set({showGrid:false,showMarkers:false,showRuler:false});f.map.setMapConfig({worldtomap:[1,0,-1,.5,-1,.5],tilescale:0});
  f.map.fitRegion(r);f.map.setRegions([r]);f.map.setWindow(0,30000,15000);f.drawings.length=0;f.map.flush();
  const closed=f.drawings.findIndex(v=>v[0]==='closePath');assert.ok(closed>=0);
  const corners=f.drawings.slice(0,closed).filter(v=>v[0]==='lineTo'||v[0]==='moveTo').slice(-4);assert.equal(corners.length,4);
  for(const [,x,y] of corners){assert.ok(x>=69 && x<=931);assert.ok(y>=69 && y<=531);}
});
