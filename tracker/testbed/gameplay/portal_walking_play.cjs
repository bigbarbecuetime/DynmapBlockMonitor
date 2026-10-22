/* Real portal contact and movement. Private client QA log, never tracker input.
   Protocol: docs/research/2026-10-20-portal-walking-control.md */
'use strict';
const mineflayer=require('mineflayer'),{Vec3}=require('vec3'),fs=require('node:fs'),path=require('node:path');
const {healthy,finiteKinematics,waitSpawn,bounded,quit}=require('./health');
const {installVelocityCompat,installTickEnd}=require('./protocol_compat');
const out=process.env.GAMEPLAY_OUT,duration=Number(process.env.GAMEPLAY_SECONDS||360);
const warmup=Number(process.env.GAMEPLAY_PORTAL_WARMUP||0);
if(![0,90,120].includes(warmup))throw Error('Portal warmup must be0,90or120 seconds');
if(!out||duration<360)throw Error('Bounded portal capture requires output and >=360 seconds');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const log=row=>fs.appendFileSync(path.join(out,'client.jsonl'),JSON.stringify({time:new Date().toISOString(),...row})+'\n');
const beat=()=>fs.writeFileSync(path.join(out,'client.heartbeat'),String(Date.now()));
beat();const pulse=setInterval(beat,5000);const clients=[];
const dimension=b=>String(b.game.dimension).replace('minecraft:','');
async function connect(name,x,z){
 const b=mineflayer.createBot({host:'127.0.0.1',port:Number(process.env.MC_PORT||25566),username:name,version:'1.21.4',auth:'offline',respawn:false});
 clients.push(b);b._qaName=name;
 installVelocityCompat(b);if(process.env.GAMEPLAY_TICK_END==='1')installTickEnd(b);
 b.on('death',()=>{log({player:name,phase:'death'});b._qaEnded=true;b.clearControlStates();b.quit('QA death');});
 b.on('error',e=>log({player:name,phase:'error',error:e.message}));
 b.on('kicked',reason=>log({player:name,phase:'kicked',reason}));
 b.on('end',reason=>{b._qaEnded=true;log({player:name,phase:'end',reason});});
 b.on('spawn',()=>log({player:name,phase:'spawn',world:dimension(b),position:b.entity?.position}));
 // Pinned 1.21.4 client has no player_loaded sender. Private QA compatibility:
 // wait for this world's terrain before acknowledging load; see physical portal note.
 b._qaLoadGeneration=0;
 b.on('respawn',()=>{b._qaLoadGeneration++;b._qaLoadedWorld=null;});
 b.on('spawn',()=>{
  const generation=b._qaLoadGeneration,world=dimension(b);
  (async()=>{
   const until=Date.now()+10000;
   while(healthy(b)&&generation===b._qaLoadGeneration&&b.blockAt(b.entity.position)==null){
    if(Date.now()>until)throw Error('Terrain load timeout');
    await sleep(50);
   }
   if(!healthy(b)||generation!==b._qaLoadGeneration||b._client.state!=='play')return;
   b._client.write('player_loaded',{});
   b._qaLoadedWorld=world;
   log({player:name,phase:'terrain-ready',world,position:b.entity.position});
  })().catch(e=>{log({player:name,phase:'error',error:e.message});quit(b);});
 });
 b.on('forcedMove',()=>log({player:name,phase:'server-position',world:dimension(b),position:b.entity?.position}));
 b.on('physicsTick',()=>{if(b.entity&&!finiteKinematics(b)){b._qaEnded=true;b.clearControlStates();b.quit('invalid physics');}});
 await waitSpawn(b);await sleep(1500);
 b.chat('/gamemode survival');await sleep(300);
 b.chat('/tp @s '+x+' 64 '+z);await sleep(1800);
 b.chat('/give @s diamond_pickaxe');await sleep(300);
 b.chat('/give @s white_wool 128');await sleep(300);
 b.chat('/give @s cobblestone 128');await sleep(600);
 if(!healthy(b)||Math.hypot(b.entity.position.x-x,b.entity.position.z-z)>2||Math.abs(b.entity.position.y-64)>1)throw Error(name+' setup failed');
 log({player:name,phase:'setup-complete',world:dimension(b),position:b.entity.position});
 return b;
}
async function walk(b,x,z,timeout=45000,allowDimensionChange=false){
 const initial=dimension(b),until=Date.now()+timeout;
 log({player:b._qaName,phase:'walk-start',world:initial,position:b.entity.position,goal:{x,z}});
 let progressAt=0;
 while(healthy(b)&&dimension(b)===initial&&Math.hypot(b.entity.position.x-x,b.entity.position.z-z)>.25){
  if(Date.now()>until)throw Error(b._qaName+' walk timeout '+x+','+z);
  await b.lookAt(new Vec3(x,b.entity.position.y+1.62,z),true);
  b.setControlState('forward',true);await sleep(50);
  if(Date.now()>progressAt){
   progressAt=Date.now()+5000;
   log({player:b._qaName,phase:'walk-progress',world:dimension(b),position:b.entity.position,goal:{x,z}});
  }
 }
 b.clearControlStates();
 if(!healthy(b))throw Error('Client unavailable');
 if(!allowDimensionChange&&dimension(b)!==initial)throw Error('Unexpected world change during walk');
 log({player:b._qaName,phase:'walk-finish',world:dimension(b),position:b.entity.position,goal:{x,z}});
}
async function enter(b,x,z,target){
 log({player:b._qaName,phase:'portal-entry-start',world:dimension(b),position:b.entity.position,target});
 await walk(b,x,z,20000,true);
 const until=Date.now()+35000;
 while(dimension(b)!==target||b._qaLoadedWorld!==target){
  if(!healthy(b)||Date.now()>until)throw Error(b._qaName+' portal arrival failed: '+dimension(b)+' -> '+target);
  await sleep(100);
 }
 await sleep(1000);
 log({player:b._qaName,phase:'portal-arrived',world:dimension(b),position:b.entity.position});
}
async function activity(b,until){
 let cycle=0;
 while(Date.now()<until){
  if(!healthy(b))throw Error(b._qaName+' unavailable during activity');
  const p=b.entity.position,at=new Vec3(Math.floor(p.x)+2,Math.floor(p.y),Math.floor(p.z)+1);
  try{
   const old=b.blockAt(at);
   if(old&&old.name!=='air'){
    const pick=b.inventory.items().find(x=>x.name==='diamond_pickaxe');
    if(pick)await b.equip(pick,'hand');
    await bounded(b.dig(old),b,8000);
   }
   const item=b.inventory.items().find(x=>x.name===(cycle%2?'white_wool':'cobblestone'));
   const floor=b.blockAt(at.offset(0,-1,0));
   if(!item||!floor||floor.name==='air')throw Error('Missing fixture floor or inventory');
   await b.equip(item,'hand');await bounded(b.placeBlock(floor,new Vec3(0,1,0)),b,8000);
   log({player:b._qaName,phase:'block-action',world:dimension(b),position:b.entity.position});
  }catch(e){log({player:b._qaName,phase:'block-action-error',error:e.message});}
  cycle++;await sleep(Math.min(5000,Math.max(0,until-Date.now())));
 }
}
async function main(){
 let alpha,bravo,charlie;
 if(warmup){
  // Earlier public roster/map history can anchor identity; private setup stays out of inference.
  const stage=async bots=>{
   log({phase:'public-anchor-stage-start',players:bots.map(b=>b._qaName),seconds:warmup});
   const until=Date.now()+warmup*1000;
   await Promise.all(bots.map(b=>activity(b,until)));
   log({phase:'public-anchor-stage-complete',players:bots.map(b=>b._qaName)});
  };
  alpha=await connect('Alpha',1000.5,996.5);await stage([alpha]);
  bravo=await connect('Bravo',-1000.5,996.5);await stage([alpha,bravo]);
  charlie=await connect('Charlie',-500.5,1496.5);await stage([alpha,bravo,charlie]);
 }else{
  [alpha,bravo,charlie]=await Promise.all([connect('Alpha',1000.5,996.5),connect('Bravo',-1000.5,996.5),connect('Charlie',-500.5,1496.5)]);
 }
 const start=Date.now(),end=start+duration*1000-5000;
 log({phase:'scenario-start',protocol:'physical-portals-walking-v1',portalWarmupSeconds:warmup});
 await Promise.all([
  (async()=>{
   await activity(alpha,start+60000);
   await enter(alpha,1000.5,1000.5,'the_nether');
   await walk(alpha,126.5,121.5);await walk(alpha,225.5,121.5);
   await enter(alpha,225.5,125.5,'overworld');
   await walk(alpha,1800.5,996.5);
   await activity(alpha,Date.now()+60000);
   await enter(alpha,1800.5,1000.5,'the_nether');
   await walk(alpha,225.5,121.5);await walk(alpha,125.5,121.5);
   await enter(alpha,125.5,125.5,'overworld');
   await walk(alpha,1000.5,996.5);await activity(alpha,end);
  })(),
  (async()=>{
   await activity(bravo,start+150000);
   log({player:'Bravo',phase:'command-control-start',position:bravo.entity.position});
   bravo.chat('/tp @s -1800.5 64 996.5');await sleep(1500);
   if(Math.hypot(bravo.entity.position.x+1800.5,bravo.entity.position.z-996.5)>2)throw Error('Command control failed');
   log({player:'Bravo',phase:'command-control-arrived',position:bravo.entity.position});
   await activity(bravo,end);
  })(),
  (async()=>{
   await activity(charlie,start+60000);
   log({player:'Charlie',phase:'walking-control-start',world:dimension(charlie),position:charlie.entity.position});
   await walk(charlie,299.5,1496.5,230000,false);
   log({player:'Charlie',phase:'walking-control-arrived',world:dimension(charlie),position:charlie.entity.position});
   await activity(charlie,end);
  })()
 ]);
 log({phase:'scenario-complete'});
 fs.writeFileSync(path.join(out,'done.marker'),'physical-portals-walking-v1\n');
}
main().catch(e=>{log({phase:'scenario-failed',error:e.stack});process.exitCode=1;})
 .finally(()=>{clearInterval(pulse);for(const b of clients)quit(b);setTimeout(()=>process.exit(process.exitCode||0),1500);});
