const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {Worker}=require('node:worker_threads');const http=require('node:http'),zlib=require('node:zlib');
const {loadPipeline}=require('./score');const js=path.resolve(__dirname,'../viewer/js');
const plain=x=>JSON.parse(JSON.stringify(x));
function history() {
  const DV=loadPipeline(),scope={window:{DV},TextDecoder,TextEncoder,Uint8Array};vm.createContext(scope);
  for(const name of ['csv.js','compute.js','history.js'])vm.runInContext(fs.readFileSync(path.join(js,name),'utf8'),scope);
  return DV;
}
test('streaming history parser matches CSV with quotes, embedded newlines, UTF-8 and arbitrary byte cuts',()=>{
  const DV=history(),text=`\ufefftime,player,note\r\n1,Alpha,été\r\n2,Bravo,"first\nsecond, ""quoted"""\r\n\n3,Charlie,done\n`;
  const expected=DV.csv.parse(text),bytes=Buffer.from(text);
  for(const size of [1,2,3,7,64,65536]){const parser=DV.history.parser();for(let i=0;i<bytes.length;i+=size)parser.consume(bytes.subarray(i,i+size));const result=parser.result();assert.deepEqual(plain(result.rows),plain(expected.rows));assert.deepEqual(plain(result.fields),plain(expected.fields));assert.equal(result.bytes,bytes.length);assert.equal(result.pending.length,0);}
});
test('partial final records retain their exact bytes for subsequent live tailing',()=>{
  const DV=history(),parser=DV.history.parser(),bytes=Buffer.from('time,player\n1,Alpha\n2,é');
  parser.consume(bytes.subarray(0,bytes.length-1));const result=parser.result();
  assert.equal(result.rows.length,1);assert.deepEqual(Buffer.from(result.pending),bytes.subarray(bytes.indexOf('2,'),bytes.length-1));
  const tail=new DV.csv.Tailer('/log');tail.fields=result.fields;tail.bytes=result.bytes;tail.pending=result.pending;
  const rest=Buffer.concat([bytes.subarray(bytes.length-1),Buffer.from('\n')]);const rows=tail._consume(rest.buffer.slice(rest.byteOffset,rest.byteOffset+rest.byteLength),false).rows;
  assert.equal(rows[0].player,'é');
});
test('historical display projection retains global correlation inputs and every timeline timestamp',()=>{
  const DV=history(),base=Date.parse('2026-10-18T00:00:00Z'),stamp=s=>new Date(base+s*1000).toISOString();
  const chunks=[{time:stamp(0),event:'tracker starting'},...Array.from({length:20},(_,i)=>({time:stamp(i*60),tile_ts:String(base+i*60000),tile:`https://example.test/tiles/world/flat2/0_0/${i%3}_0.png`}))];
  const players=[{time:stamp(0),count:'1',player:'Alpha'}],model=DV.model.build(chunks,players,{skewMs:0,renderDelayMs:0});
  const older=DV.history.project(model,base,base+300000,true,{cursor:base+1000000,corrWindowMs:60000});
  assert.ok(older.tiles.length>0);assert.ok(older.tiles.every(t=>t.tileMs<=base+300000));
  assert.equal(older.timelineTimes.length,model.tiles.length);assert.equal(older.globalTileCount,model.tiles.length);
  assert.ok(older.correlationTiles.some(t=>t.tileMs>base+300000));
  assert.deepEqual(plain(older.snapshots),plain(model.snapshots));
});
test('large-window heat summary preserves all density and half-life mass',()=>{
  const DV=history(),tiles=Array.from({length:50001},(_,i)=>({tileMs:i,tx:i%2,tz:0})),tileIndex=new Map();
  tiles.forEach((t,i)=>{const key=`${t.tx},0`;if(!tileIndex.has(key))tileIndex.set(key,{events:[]});tileIndex.get(key).events.push(i);});
  const m={tiles,tileIndex,steps:[],snapshots:[]};
  const projected=DV.history.project(m,0,60000,true,{cursor:50000,metric:'count',halfLifeMs:1000,kinds:'all'});
  assert.equal(projected.tiles.length,2);assert.equal(projected.heatSummary.cells.reduce((n,c)=>n+c.n,0),tiles.length);
  const expected=tiles.filter(t=>t.tx===0).reduce((n,t)=>n+Math.pow(.5,(50000-t.tileMs)/1000),0);
  const cell=projected.heatSummary.cells.find(c=>c.tx===0),actual=cell.accum*Math.pow(.5,(50000-cell.accumAt)/1000);
  assert.ok(Math.abs(actual-expected)<1e-8);
});
test('worker loads full compressed history, retains outside-window inference and tails from exact snapshot offsets',async()=>{
  const stamp=s=>new Date(Date.parse('2026-10-18T00:00:00Z')+s*1000).toISOString();
  const logs={
    'chunks.csv':'time,tile_ts,tile,event\n'+stamp(0)+',,,tracker starting\n'+Array.from({length:30},(_,i)=>`${stamp(i*60+1)},${Date.parse(stamp(i*60+1))},https://example.test/tiles/world/flat2/0_0/${i%3}_0.png,\n`).join(''),
    'players.csv':`time,count,player,event\n${stamp(0)},1,Alpha,\n`
  };
  const server=http.createServer((req,res)=>{const name=req.url.split('/').at(-1),data=logs[name];if(data===undefined){res.writeHead(404);return res.end();}const bytes=Buffer.from(data);if(req.url.startsWith('/api/')){res.writeHead(200,{'Content-Encoding':'gzip','X-Log-Bytes':bytes.length});return res.end(zlib.gzipSync(bytes));}const match=/bytes=(\d+)-/.exec(req.headers.range||'');if(match){const start=+match[1];if(start>=bytes.length){res.writeHead(416,{'Content-Range':`bytes */${bytes.length}`});return res.end();}res.writeHead(206,{'Content-Range':`bytes ${start}-${bytes.length-1}/${bytes.length}`});return res.end(bytes.subarray(start));}res.end(bytes);});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}`;
  const worker=new Worker(`const {parentPort}=require('node:worker_threads');const fs=require('fs'),vm=require('vm'),path=require('path');global.self=global;global.postMessage=m=>parentPort.postMessage(m);global.importScripts=(...files)=>files.forEach(f=>vm.runInThisContext(fs.readFileSync(path.join(${JSON.stringify(js)},f),'utf8')));importScripts('compute-worker.js');parentPort.on('message',data=>self.onmessage({data}));`,{eval:true});
  let serial=0;function run(kind,payload){return new Promise((resolve,reject)=>{const id=++serial;function receive(r){if(r.id!==id||r.progress)return;worker.off('message',receive);r.error?reject(Error(r.error)):resolve(r.result);}worker.on('message',receive);worker.postMessage({id,kind,payload});});}
  try {
    await run('historyLoad',{api:base+'/api/logs/',base:base+'/data'});
    const options={mapType:'flat2',skewMs:0,renderDelayMs:0},from=Date.parse(stamp(0)),to=Date.parse(stamp(600));
    const view=await run('historyModel',{options,from,to,heat:{cursor:to,corrWindowMs:60000}});
    assert.ok(view.tiles.length>0);assert.equal(view.datasetRows.chunks,31);assert.ok(view.globalTileCount>view.tiles.length);
    const tracks=await run('historyTracks',{modelOptions:options,options:{minPoints:1,kind:'all',steadyPath:false},from,to});
    assert.ok(tracks.tracks.length>0);assert.equal(tracks.tracks[0].player,'Alpha');
    const polled=await run('historyPoll',{});assert.equal(polled.added,0);
    logs['chunks.csv']+=`${stamp(1801)},${Date.parse(stamp(1801))},https://example.test/tiles/world/flat2/0_0/2_0.png,\n`;
    const polledTogether=await Promise.all([run('historyPoll',{}),run('historyPoll',{})]);
    assert.ok(polledTogether.every(r=>r.added===1));
    assert.equal((await run('historyModel',{options,from,to})).datasetRows.chunks,32);
  } finally {await worker.terminate();await new Promise(r=>server.close(r));}
});
