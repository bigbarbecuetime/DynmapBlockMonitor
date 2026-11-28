/* Opt-in QA protocol; see docs/research/2026-10-15-productive-gameplay.md.
   Client completion is diagnostic. Only passive server truth confirms edits. */
'use strict';
const {Vec3}=require('vec3');
const {healthy,bounded}=require('./health');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const mineable=new Set(['grass_block','dirt','coarse_dirt','rooted_dirt','stone',
  'cobblestone','white_wool','oak_log','birch_log','spruce_log','acacia_log',
  'jungle_log','dark_oak_log','mangrove_log','cherry_log']);

function nextGoal(actor,cycle,random) {
  const shared=cycle%3===2;
  return {x:Math.round((shared?actor.sceneX:actor.x)+(random()-.5)*(shared?24:64)),
    z:Math.round((shared?actor.sceneZ:actor.z)+(random()-.5)*(shared?24:64)),
    sprint:random()<.45,material:random()<.5?'white_wool':'cobblestone',
    pauseMs:random()<.2?8000:1000+Math.round(random()*2500)};
}

function routeBudget(position,goal,remainingMs) {
  const distance=Math.hypot(position.x-goal.x,position.z-goal.z);
  return Math.max(0,Math.min(60000,remainingMs-12000,
    Math.max(8000,6000+1000*distance/(goal.sprint?4.5:3))));
}

function players(bot) {
  return [bot.entity,...Object.values(bot.entities||{}).filter(entity=>
    entity!==bot.entity && (entity.type==='player'||entity.username))]
    .filter(entity=>entity?.position && ['x','y','z'].every(k=>Number.isFinite(entity.position[k])));
}

function protectedBlock(bot,position,support=false) {
  return players(bot).some(entity=>{
    const p=entity.position,width=(entity.width||.6)/2+.15;
    const horizontal=position.x+1>p.x-width && position.x<p.x+width &&
      position.z+1>p.z-width && position.z<p.z+width;
    return horizontal && (support
      ? position.y<p.y+.1 && position.y+1>p.y-1.1
      : position.y+1>p.y && position.y<p.y+(entity.height||1.8));
  });
}

function localBlocks(bot) {
  const base=bot.entity.position.floored(),result=[];
  for(let x=-4;x<=4;x++)for(let z=-4;z<=4;z++)for(let y=-2;y<=2;y++){
    const block=bot.blockAt(base.offset(x,y,z));
    if(block)result.push(block);
  }
  return result;
}

function digCandidates(bot) {
  return localBlocks(bot).filter(block=>mineable.has(block.name) &&
    block.boundingBox==='block' && !protectedBlock(bot,block.position,true) &&
    !protectedBlock(bot,block.position) && bot.canDigBlock(block) && bot.canSeeBlock(block));
}

function placeCandidates(bot) {
  const eye=bot.entity.position.offset(0,bot.entity.eyeHeight||1.62,0);
  return localBlocks(bot).filter(block=>{
    if(block.boundingBox!=='block')return false;
    const dest=block.position.offset(0,1,0),above=bot.blockAt(dest);
    // Only upward faces, no underwater replacement or player-body placement.
    return above?.name==='air' && dest.offset(.5,.5,.5).distanceTo(eye)<4.5 &&
      eye.y>dest.y && !protectedBlock(bot,dest) && bot.canSeeBlock(block);
  });
}

async function work(bot,{random,material,deadline,log,cycle}) {
  const requested=3+Math.floor(random()*4);
  const counts={digCompleted:0,placeCompleted:0,failed:0,skipped:0};
  const note=row=>log({phase:'productive-operation',cycle,...row});
  for(const kind of ['dig','place'])for(let i=0;i<requested;i++){
    if(!healthy(bot)||Date.now()+1500>=deadline)break;
    const candidates=kind==='dig'?digCandidates(bot):placeCandidates(bot);
    if(!candidates.length){counts.skipped++;note({kind,state:'skipped',reason:'no visible reachable target'});break;}
    const block=candidates[Math.floor(random()*candidates.length)];
    const target=kind==='dig'?block.position:block.position.offset(0,1,0);
    const details={kind,index:i,target:{x:target.x,y:target.y,z:target.z},block:block.name};
    let started=false;
    try {
      const item=kind==='dig'?bot.pathfinder.bestHarvestTool(block):bot.inventory.items().find(i=>i.name===material);
      if(kind==='place'&&!item)throw new Error('building inventory exhausted');
      if(item)await bounded(bot.equip(item,'hand'),bot,Math.min(3000,deadline-Date.now()));
      const expectedDigMs=kind==='dig'?bot.digTime(block):null;
      if(kind==='dig'&&(!Number.isFinite(expectedDigMs)||expectedDigMs+1500>deadline-Date.now())){
        counts.skipped++;note({...details,state:'skipped',reason:'dig exceeds remaining work budget',expectedDigMs});continue;
      }
      const timeout=kind==='dig'?expectedDigMs+1500:6500;
      if(timeout>deadline-Date.now())break;
      Object.assign(details,{tool:bot.heldItem?.name||null,expectedDigMs,
        inWater:!!bot.entity.isInWater,onGround:!!bot.entity.onGround,
        position:{...bot.entity.position},timeoutMs:timeout});
      note({...details,state:'start'});started=true;
      await bounded(kind==='dig'?bot.dig(block,true,'raycast'):bot.placeBlock(block,new Vec3(0,1,0)),bot,timeout);
      counts[kind+'Completed']++;
      note({...details,state:'client-completed',serverConfirmed:false});
    } catch(error) {
      counts.failed++;note({...details,state:'failed',started,error:error.message});
    }
    // Let actual server block updates and other actors arrive before reselecting.
    await sleep(150);
  }
  log({phase:'productive-work',cycle,requestedPerKind:requested,...counts,
    position:{...bot.entity.position},serverConfirmed:false});
  return counts;
}

module.exports={nextGoal,routeBudget,protectedBlock,digCandidates,placeCandidates,work};
