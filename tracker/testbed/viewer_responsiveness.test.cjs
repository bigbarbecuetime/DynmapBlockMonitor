const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {Worker} = require('node:worker_threads');
const {loadPipeline} = require('./score');
const js = path.resolve(__dirname, '../viewer/js');
function context(extra={}) {
  const ctx = {window:{DV:{}}, console, TextDecoder, TextEncoder, Uint8Array, AbortController,
    setTimeout, clearTimeout, ...extra};
  vm.createContext(ctx);
  for (const file of ['csv.js','compute.js','image-cache.js']) vm.runInContext(fs.readFileSync(path.join(js,file),'utf8'),ctx);
  return ctx.window.DV;
}
const stamp = s => new Date(Date.parse('2026-10-18T00:00:00Z') + s*1000).toISOString();
const plain = x => JSON.parse(JSON.stringify(x));

test('repeated historical/imported account rows produce one player and one join, including cached appends',()=>{
  const DV=loadPipeline(), cache={}, rows=[{time:stamp(0),count:'0',player:''},
    {time:stamp(5),count:'1',player:'Alpha'}];
  DV.model.build([],rows,{cache,skewMs:0});
  rows.push({time:stamp(5),count:'1',player:'Alpha'},{time:stamp(5),count:'1',player:'ALPHA'});
  const m=DV.model.build([],rows,{cache,skewMs:0});
  assert.equal(m.snapshots.at(-1).online,1);
  assert.deepEqual(plain(m.snapshots.at(-1).roster),['Alpha']);
  assert.equal(m.snapshots.at(-1).overfull,false);
  assert.equal(m.transitions.filter(t=>t.type==='join').length,1);
});

function rangeServer(initial) {
  let bytes=Buffer.from(initial), calls=[];
  return {calls, set: s=>{bytes=Buffer.from(s);}, fetch:async(_url,opts)=>{
    calls.push(opts.headers.Range);
    const match=/bytes=(\d+)-(\d*)/.exec(opts.headers.Range||'');
    const start=match?+match[1]:0, end=match&&match[2]?Math.min(+match[2],bytes.length-1):bytes.length-1;
    if(start>=bytes.length) return new Response(null,{status:416,headers:{'Content-Range':`bytes */${bytes.length}`}});
    return new Response(bytes.subarray(start,end+1),{status:match?206:200,headers:{'Content-Range':`bytes ${start}-${end}/${bytes.length}`}});
  }};
}
test('bounded UTF-8 history batches plus concurrent live append reproduce every row exactly once',async()=>{
  const header='time,player,note\n', body=Array.from({length:90},(_,i)=>`${i},Alpha,été-${i}\n`).join('');
  const server=rangeServer(header+body), DV=context({fetch:server.fetch});
  const tail=new DV.csv.Tailer('/test',{tailBytes:173});
  let rows=(await tail.poll()).rows;
  server.set(header+body+'90,Bravo,new\n');
  while(tail.startByte>tail.headerBytes) {
    const [past,live]=await Promise.all([tail.backfill(null,173),tail.poll()]);
    rows=past.rows.concat(rows,live.rows);
  }
  assert.deepEqual(plain(rows),plain(DV.csv.parse(header+body+'90,Bravo,new\n').rows));
  for(const range of server.calls.filter(r=>r&&r!=='bytes=0-4095')) {
    const [,a,b]=/bytes=(\d+)-(\d*)/.exec(range); if(b)assert.ok(+b-+a+1<=173);
  }
});
test('rotation resolves instead of waiting on its own in-flight promise',async()=>{
  const server=rangeServer('time,player\n1,Alpha\n2,Bravo\n'),DV=context({fetch:server.fetch});
  const tail=new DV.csv.Tailer('/test'); await tail.poll(); server.set('time,player\n');
  const r=await Promise.race([tail.poll(),new Promise((_,rej)=>{const t=setTimeout(()=>rej(Error('stuck')),500);t.unref();})]);
  assert.equal(r.reset,true); assert.equal(r.rows.length,0);
});
test('single-flight reads and stalled requests release cleanly after timeout',async()=>{
  let calls=0;
  const DV=context({fetch:(_url,opts)=>new Promise((_,reject)=>{calls++;opts.signal.addEventListener('abort',()=>reject(Error('aborted')));})});
  const tail=new DV.csv.Tailer('/test',{timeoutMs:20});
  const result=await Promise.allSettled([tail.poll(),tail.poll()]);
  assert.equal(calls,1);assert.ok(result.every(x=>x.status==='rejected'));assert.equal(tail.inFlight,null);
});
test('image queue cancels obsolete viewport work and late callbacks cannot consume slots twice',()=>{
  const instances=[],timers=new Map();let serial=0,paints=0;
  class Image {constructor(){instances.push(this);}set src(v){this.url=v;}}
  const DV=context({Image,setTimeout:fn=>{timers.set(++serial,fn);return serial;},clearTimeout:id=>timers.delete(id)});
  const cache=DV.createImageCache(()=>paints++,{concurrency:2});
  cache.begin();cache.get('old-a');cache.get('old-b');cache.get('old-c');cache.end();
  const late=instances[0].onload;
  assert.equal(instances.length,2);
  cache.begin();cache.get('new');cache.end();
  assert.equal(instances.length,3);assert.equal(instances[0].url,'');assert.equal(instances[1].url,'');
  assert.equal(cache.loading(),1);late();assert.equal(cache.loading(),1);
  instances[2].onload();assert.equal(cache.loading(),0);assert.equal(paints,1);
});
test('hung images time out and allow queued visible images to start',()=>{
  const instances=[],timers=new Map();let serial=0;
  class Image {constructor(){instances.push(this);}set src(v){this.url=v;}}
  const DV=context({Image,setTimeout:fn=>{timers.set(++serial,fn);return serial;},clearTimeout:id=>timers.delete(id)});
  const cache=DV.createImageCache(()=>{}, {concurrency:1});
  cache.begin();const first=cache.get('hung');cache.get('next');cache.end();
  [...timers.values()][0]();assert.equal(first.loading,false);assert.equal(first.ok,false);
  assert.equal(instances[1].url,'next');cache.clear();assert.equal(cache.loading(),0);assert.equal(timers.size,0);
});
test('worker model and identity output equal synchronous pipeline while parent keeps servicing timers',async()=>{
  const worker=new Worker(`const {parentPort}=require('node:worker_threads');const fs=require('fs'),vm=require('vm'),path=require('path');global.self=global;global.postMessage=m=>parentPort.postMessage(m);global.importScripts=(...files)=>files.forEach(f=>vm.runInThisContext(fs.readFileSync(path.join(${JSON.stringify(js)},f),'utf8')));importScripts('compute-worker.js');parentPort.on('message',data=>self.onmessage({data}));`,{eval:true});
  try {
    let id=0;const run=(kind,payload)=>new Promise((resolve,reject)=>{
      const number=++id;worker.once('message',r=>r.error?reject(Error(r.error)):resolve(r.result));worker.postMessage({id:number,kind,payload});
    });
    const DV=loadPipeline(), helper=context();
    const chunks=[{time:stamp(0),event:'tracker starting'},...Array.from({length:24},(_,i)=>({time:stamp(i*60+1),tile_ts:String(Date.parse(stamp(i*60+1))),tile:`https://example.test/tiles/world/flat2/0_0/${i%3}_0.png`}))];
    const players=[{time:stamp(0),event:'tracker starting'},{time:stamp(0),count:'1',player:'Alpha'}];
    const options={skewMs:0}, expected=DV.model.build(chunks,players,options);
    let ticks=0;const timer=setInterval(()=>ticks++,1);
    const result=await run('model',{chunks,players,options});clearInterval(timer);assert.ok(ticks>0);
    assert.deepEqual(plain(result),plain(helper.compute.modelData(expected)));
    const restored=helper.compute.wireModel(result);
    for(let t=Date.parse(stamp(0))-40000;t<Date.parse(stamp(30));t+=500)assert.equal(restored.covered(t),expected.covered(t));
    assert.equal(restored.uncoveredMs(0,Date.parse(stamp(30))),expected.uncoveredMs(0,Date.parse(stamp(30))));
    assert.equal(restored.extendLive(Date.parse(stamp(35))),expected.extendLive(Date.parse(stamp(35))));
    assert.deepEqual(plain(restored.bounds),plain(expected.bounds));
    const trackOptions={minPoints:1,steadyPath:false,kind:'all'};
    const tracked=await run('tracks',{model:helper.compute.modelData(restored),options:trackOptions});
    const tracks=DV.infer.buildTracks(expected,trackOptions);
    assert.ok(tracks.length>0);
    assert.deepEqual(plain(tracked.tracks),plain(tracks));
    assert.deepEqual(plain(tracked.events),plain(DV.infer.linkEvents(tracks,expected,{overrides:tracks.overrides||[]})));
  } finally {await worker.terminate();}
});

test('Live requested during startup does not consume initial rows twice or wait for optional images',async()=>{
  const DV=loadPipeline(), helper=context();let rosterResolve,chunkPolls=0;
  const initialRoster=new Promise(resolve=>{rosterResolve=resolve;});
  class Tailer {
    constructor(url){this.url=url;this.calls=0;}
    poll(){this.calls++;
      if(this.url.endsWith('players.csv'))return this.calls===1?initialRoster:Promise.resolve({rows:[]});
      if(this.url.endsWith('chunks.csv')){chunkPolls++;return Promise.resolve({rows:[]});}
      return Promise.resolve({rows:[]});
    }
  }
  DV.csv.Tailer=Tailer;
  DV.compute={...helper.compute,create:()=>({run:async(kind,p)=>kind==='historyLoad'?new Promise(()=>{}):helper.compute.modelData(DV.model.build(p.chunks,p.players,p.options))})};
  const elements=new Map(),element=()=>({dataset:{},classList:{add(){},remove(){}},setAttribute(){}});
  const ctx={window:{DV},console,performance,Promise,URL,setTimeout,clearTimeout,location:{protocol:'http:',href:'http://localhost/viewer/'},
    document:{readyState:'loading',addEventListener(){},body:{dataset:{}},getElementById(id){if(!elements.has(id))elements.set(id,element());return elements.get(id);}}};
  vm.createContext(ctx);
  let source=fs.readFileSync(path.join(js,'app.js'),'utf8');
  source=source.replace('})(window.DV);',`
    map={get:function(){return false;}}; transport={setFollow:function(){},window:function(){return {t0:0,t1:1};}};
    applyModel=function(m){state.model=m;}; hideDrop=updateStatus=updateSourceNote=advanceLive=function(){};
    probeHistorical=loadMarkers=loadMapConfig=loadPoliticalDates=loadNelt=function(){return new Promise(function(){});};
    DV.loadingTest={state:state,load:loadFromServer,start:startLive,stop:stopLive};
  })(window.DV);`);
  vm.runInContext(source,ctx);
  const app=DV.loadingTest,ready=app.load();
  app.start(); app.start();assert.equal(chunkPolls,0);
  rosterResolve({rows:[{time:stamp(0),count:'1',player:'Alpha'}]});
  assert.equal(await ready,true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(app.state.playerRows.length,1);
  assert.equal(app.state.model.snapshots[0].online,1);
  assert.equal(chunkPolls,2); // exactly one initial read and one Live poll
  assert.equal(app.state.loading,false);assert.equal(app.state.live,true);
  app.stop();
});
