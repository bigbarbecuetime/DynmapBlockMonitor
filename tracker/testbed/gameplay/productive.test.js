'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {Vec3}=require('vec3');
const P=require('./productive');
function fixture() {
  const bot=new EventEmitter(),blocks=new Map();
  bot.entity={position:new Vec3(.5,64,.5),eyeHeight:1.62,onGround:true,isInWater:false};
  bot.entities={};bot.blockAt=position=>blocks.get(position.toString())||{name:'air',position,boundingBox:'empty'};
  bot.canDigBlock=()=>true;bot.canSeeBlock=()=>true;
  const put=(x,y,z,name='dirt')=>{
    const block={position:new Vec3(x,y,z),name,boundingBox:name==='water'?'empty':'block'};
    blocks.set(block.position.toString(),block);return block;
  };
  return {bot,put};
}

test('route budget allows physical travel but preserves time for work and departure',()=>{
  assert.equal(P.routeBudget({x:0,z:0},{x:250,z:0,sprint:false},120000),60000);
  assert.equal(P.routeBudget({x:0,z:0},{x:250,z:0,sprint:false},20000),8000);
  assert.equal(P.routeBudget({x:0,z:0},{x:250,z:0,sprint:false},5000),0);
  assert.ok(P.routeBudget({x:0,z:0},{x:60,z:0,sprint:true},120000)<
    P.routeBudget({x:0,z:0},{x:60,z:0,sprint:false},120000));
});

test('dig selection rejects hidden blocks and every visible player support/body',()=>{
  const {bot,put}=fixture();const safe=put(2,63,0),own=put(0,63,0),other=put(3,63,0),hidden=put(-2,63,0);
  bot.entities.other={type:'player',position:new Vec3(3.5,64,.5)};
  bot.canSeeBlock=block=>block!==hidden;
  assert.deepEqual(P.digCandidates(bot),[safe]);
  assert.equal(P.protectedBlock(bot,own.position,true),true);
  assert.equal(P.protectedBlock(bot,other.position,true),true);
});

test('placement rejects occupied player bodies, non-air replacements and excessive reach',()=>{
  const {bot,put}=fixture();const safe=put(2,63,0);put(0,63,0);put(-2,63,0);put(-2,64,0,'water');put(4,62,4);
  assert.deepEqual(P.placeCandidates(bot),[safe]);
  bot.entities.other={type:'player',position:new Vec3(2.5,64,.5)};
  assert.deepEqual(P.placeCandidates(bot),[]);
});

test('dig uses the selected tool and raycast while client completion stays unconfirmed',async()=>{
  const {bot,put}=fixture();put(2,63,0);const rows=[],calls=[];
  bot.pathfinder={bestHarvestTool:()=>({name:'diamond_shovel'})};
  bot.inventory={items:()=>[]};bot.equip=async item=>{bot.heldItem=item;};
  bot.digTime=()=>70;
  bot.dig=async(block,look,face)=>{calls.push({look,face,tool:bot.heldItem.name});};
  await P.work(bot,{random:()=>0,material:'white_wool',deadline:Date.now()+4000,log:row=>rows.push(row),cycle:0});
  assert.equal(calls.length,3);
  assert.ok(calls.every(call=>call.look===true&&call.face==='raycast'&&call.tool==='diamond_shovel'));
  const completed=rows.filter(row=>row.state==='client-completed');
  assert.equal(completed.length,3);assert.ok(completed.every(row=>row.serverConfirmed===false&&row.expectedDigMs===70));
  assert.ok(rows.some(row=>row.kind==='place'&&row.state==='failed'&&row.error.includes('inventory')));
});

test('disconnected actors cannot issue new work operations',async()=>{
  const {bot}=fixture();bot._qaEnded=true;
  bot.blockAt=()=>{throw new Error('should not inspect unavailable world');};
  const rows=[];
  const counts=await P.work(bot,{random:()=>0,material:'white_wool',deadline:Date.now()+10000,log:row=>rows.push(row),cycle:0});
  assert.equal(counts.digCompleted+counts.placeCompleted,0);assert.equal(rows.length,1);
});
