/* Evaluation adapter only. Protocol: docs/research/2026-10-16-causal-viewer-baseline.md.
   Unchanged viewer inference, causal public prefixes, explicit segment/held timing. */
'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),crypto=require('node:crypto');
const VIEWER=path.resolve(__dirname,'../viewer/js');
const MODULES=['csv.js','model.js','infer.js','timeline.js'];
const PUBLIC=['chunks.csv','players.csv','feed_events.csv','feed_polls.csv','changes.csv',
  'block_changes.csv','world.csv','image_metadata.csv','image_observations.csv'];
const LAGS=[0,30,60,90];
const key=p=>process.platform==='win32'?path.resolve(p).toLowerCase():path.resolve(p);
const sha=p=>fs.existsSync(p)?crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'):null;

function guardReads(allowed,work) {
  const original=fs.readFileSync,permitted=new Set(allowed.map(key)),reads=[];
  fs.readFileSync=function(file,...args){
    if(typeof file!=='string'||!permitted.has(key(file)))throw new Error('Non-public adapter file read rejected');
    reads.push(path.resolve(file));return original.call(fs,file,...args);
  };
  try{return {value:work(),reads};}finally{fs.readFileSync=original;}
}

function loadViewer() {
  const ctx={window:{},console:{log(){}}};ctx.globalThis=ctx;vm.createContext(ctx);
  for(const name of MODULES)vm.runInContext(fs.readFileSync(path.join(VIEWER,name),'utf8'),ctx,{filename:name});
  return ctx.window.DV;
}

function prefix(rows,atMs) {
  return rows.filter(row=>{
    const t=Date.parse(row.time);if(!Number.isFinite(t))throw new Error('Nonfinite public arrival');
    return t<=atMs;
  });
}

function buildAt(DV,data,atMs) {
  const model=DV.model.build(prefix(data['chunks.csv'],atMs),prefix(data['players.csv'],atMs),{
    liveEdgeMs:atMs,mapConfigs:data.mapConfigs,blockChangeRows:prefix(data['block_changes.csv'],atMs),
    feedEventRows:prefix(data['feed_events.csv'],atMs)});
  return DV.infer.buildTracks(model,{mapConfigs:data.mapConfigs});
}

function sampleTrack(track,stateMs,availableMs) {
  const points=track.points.filter(p=>p.ms<=availableMs).slice().sort((a,b)=>a.ms-b.ms);
  let left=null,right=null;
  for(const p of points){
    if(![p.ms,p.tx,p.tz].every(Number.isFinite))throw new Error('Nonfinite inferred track point');
    if(p.ms<=stateMs)left=p;else{right=p;break;}
  }
  if(!left)return null;
  let x=left.tx,z=left.tz,observed=false,support='held',latest=left.ms;
  if(left.ms===stateMs){observed=true;support='exact';}
  else if(right){
    const fraction=(stateMs-left.ms)/(right.ms-left.ms);
    x+=fraction*(right.tx-left.tx);z+=fraction*(right.tz-left.tz);
    observed=true;support='segment';latest=right.ms;
  }else if(stateMs-left.ms>120000)return null;
  return {id:String(track.id),account:track.player||null,x,z,observed,support,
    stateTime:stateMs/1000,availableAt:availableMs/1000,
    sourcePointAgeSeconds:(stateMs-left.ms)/1000,availablePointAgeSeconds:(availableMs-latest)/1000};
}

function sampleHeads(tracks,availableSeconds) {
  return LAGS.map(lag=>({lagSeconds:lag,stateTime:availableSeconds-lag,
    tracks:tracks.map(t=>sampleTrack(t,(availableSeconds-lag)*1000,availableSeconds*1000)).filter(Boolean)}));
}

function replay(run,schedule) {
  const manifest=JSON.parse(fs.readFileSync(path.join(run,'manifest.json'),'utf8'));
  if(!['train','validation'].includes(schedule.role)||manifest.splitRole!==schedule.role)
    throw new Error('Explicit actual TRAIN/development role required');
  if(path.resolve(schedule.run)!==path.resolve(run)||!Array.isArray(schedule.times)||!schedule.times.length||
    schedule.times.some((t,i)=>!Number.isFinite(t)||(i&&t<=schedule.times[i-1])))throw new Error('Invalid explicit public schedule');
  const sourceFiles=[...PUBLIC.map(n=>path.join(run,'data',n)),path.join(run,'data/configuration.json')];
  const codeFiles=[__filename,...MODULES.map(n=>path.join(VIEWER,n))];
  const before=new Map([...sourceFiles,...codeFiles].map(p=>[p,sha(p)]));
  const guarded=guardReads([...sourceFiles,...codeFiles],()=>{
    const DV=loadViewer(),data={};
    for(const name of PUBLIC){const f=path.join(run,'data',name);data[name]=fs.existsSync(f)?DV.csv.parse(fs.readFileSync(f,'utf8')).rows:[];}
    const config=JSON.parse(fs.readFileSync(path.join(run,'data/configuration.json'),'utf8'));
    const world=(config.worlds||[]).find(w=>w.name==='world');if(!world)throw new Error('Declared public world projection missing');
    data.mapConfigs=Object.fromEntries((world.maps||[]).map(m=>[m.prefix,m]));
    return schedule.times.map(t=>({time:t,availableAt:t,cadenceFrame:true,evaluationFrame:true,
      heads:sampleHeads(buildAt(DV,data,t*1000),t)}));
  });
  for(const [file,digest] of before)if(sha(file)!==digest)throw new Error('Frozen viewer/public source changed');
  return {frames:guarded.value,metadata:{run:path.resolve(run),role:schedule.role,frames:guarded.value.length,
    partialFunctionalProfile:!!schedule.partialFunctionalProfile,
    sources:Object.fromEntries(sourceFiles.map(f=>[path.relative(run,f).replaceAll('\\','/'),before.get(f)])),
    codeHashes:Object.fromEntries(codeFiles.map(f=>[path.relative(path.resolve(__dirname,'../..'),f).replaceAll('\\','/'),before.get(f)])),
    publicReadPaths:[...new Set(guarded.reads)],lagsSeconds:LAGS,heldMaximumSeconds:120,
    scope:'Causal unchanged viewer inference with explicit evaluation sampler. Segment-supported observed flag is not a fresh physical measurement. Held120 is a diagnostic assumption, not exact UI retention. No LABEL/harness reads.'}};
}

function main() {
  const args=process.argv.slice(2),get=n=>{const i=args.indexOf(n);if(i<0||!args[i+1])throw new Error('Missing '+n);return args[i+1];};
  const run=path.resolve(get('--run')),clock=path.resolve(get('--schedule')),out=path.resolve(get('--out'));
  const meta=out.replace(/\.jsonl$/,'.meta.json');if(meta===out||fs.existsSync(out)||fs.existsSync(meta))throw new Error('Fresh jsonl output required');
  const schedule=JSON.parse(fs.readFileSync(clock,'utf8')),scheduleHash=sha(clock),started=performance.now();
  const result=replay(run,schedule);
  if(sha(clock)!==scheduleHash)throw new Error('Public schedule changed');
  result.metadata.scheduleHash=scheduleHash;result.metadata.seconds=(performance.now()-started)/1000;
  fs.mkdirSync(path.dirname(out),{recursive:true});fs.writeFileSync(out,result.frames.map(f=>JSON.stringify(f)).join('\n')+'\n',{flag:'wx'});
  fs.writeFileSync(meta,JSON.stringify(result.metadata,null,2),{flag:'wx'});
  process.stdout.write(JSON.stringify({status:'complete',frames:result.frames.length,seconds:result.metadata.seconds,
    partialFunctionalProfile:result.metadata.partialFunctionalProfile})+'\n');
}
if(require.main===module)main();
module.exports={guardReads,loadViewer,prefix,buildAt,sampleTrack,sampleHeads,replay};
