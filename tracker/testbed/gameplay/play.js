/* Actual Minecraft protocol clients. Routes use client physics and controls;
   only initial placement uses /tp. Actions go through dig/place packets. */
const mineflayer = require('mineflayer');
const { Vec3 } = require('vec3');
const fs = require('node:fs');
const path = require('node:path');
const {finiteKinematics,healthy,waitSpawn,bounded,quit}=require('./health');
const {installVelocityCompat,installTickEnd}=require('./protocol_compat');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const out = process.env.GAMEPLAY_OUT;
if (!out) throw new Error('GAMEPLAY_OUT is required');
const duration = Number(process.env.GAMEPLAY_SECONDS || 480);
const log = row => fs.appendFileSync(path.join(out, 'client.jsonl'), JSON.stringify({time: new Date().toISOString(), ...row}) + '\n');
const heartbeat=()=>fs.writeFileSync(path.join(out,'client.heartbeat'),String(Date.now()));
heartbeat();setInterval(heartbeat,5000).unref();
const terrain = ['terrain','varied-terrain'].includes(process.env.GAMEPLAY_PROFILE);
const varied = ['varied','varied-terrain'].includes(process.env.GAMEPLAY_PROFILE);
const quiet = process.env.GAMEPLAY_PROFILE === 'quiet';
const productive = process.env.GAMEPLAY_BEHAVIOR === 'productive' ? require('./productive') : null;
const cohortMode=process.env.GAMEPLAY_COHORT_MODE||'legacy';
if(!['legacy','crowd-turnover-v1'].includes(cohortMode))throw new Error('unknown cohort mode');
const plan = cohortMode==='crowd-turnover-v1' ? require('./crowd_plan_v1') : require('./plan');
const seed = Number(process.env.GAMEPLAY_SEED || 10215);
const origin=process.env.GAMEPLAY_SCENE_X!==undefined||process.env.GAMEPLAY_SCENE_Z!==undefined ?
  {x:Number(process.env.GAMEPLAY_SCENE_X),z:Number(process.env.GAMEPLAY_SCENE_Z)}:undefined;
const actors = quiet ? [
  {name:'Alpha',x:-24,z:0,join:0,leave:duration},
  {name:'Bravo',x:24,z:0,join:0,leave:duration},
  {name:'Charlie',x:0,z:24,join:0,leave:duration}
] : varied ? plan.actors(duration,process.env.GAMEPLAY_PROFILE,seed,Number(process.env.GAMEPLAY_PLAYERS||5),process.env.GAMEPLAY_LAYOUT||'fixed',origin) : terrain ? [
  {name:'Alpha',x:1000,z:1000,join:0,leave:duration},
  {name:'Bravo',x:1600,z:1000,join:60,leave:duration-30},
  {name:'Charlie',x:2200,z:1000,join:90,leave:duration-60}
] : [
  {name: 'Alpha', x: 0, z: 0, join: 0, leave: duration},
  {name: 'Bravo', x: 600, z: 0, join: 90, leave: duration},
  {name: 'Charlie', x: 1200, z: 0, join: 150, leave: duration - 60},
  {name: 'Delta', x: 24, z: 0, join: 210, leave: duration - 90, reconnect: true},
  {name: 'Echo', x: -600, z: 0, join: 270, leave: duration - 120},
];
const connections = new Set();
async function play(a) {
  const random = plan.rng(seed ^ a.name.charCodeAt(0) ^ (actors.indexOf(a)*1009));
  await sleep(a.join * 1000);
  function connect() {
    const client = mineflayer.createBot({host: '127.0.0.1', port: Number(process.env.MC_PORT || 25566), username: a.name, version: '1.21.4', auth: 'offline'});
    let adaptedVelocities=0;
    installVelocityCompat(client,packet=>{
      if(packet.entityId===client.entity?.id && ++adaptedVelocities<=3)
        log({player:a.name,phase:'velocity-schema-adapted',velocity:packet.velocity});
    });
    if(process.env.GAMEPLAY_TICK_END==='1')installTickEnd(client);
    connections.add(client);
    client.once('end',reason=>{
      client._qaEnded=true;connections.delete(client);
      log({player:a.name,phase:'connection-ended',intentional:!!client._qaIntentionalQuit,reason});
    });
    client.on('spawn',()=>{client._qaSpawned=true;});
    const checkKinematics=()=>{
      if(client._qaSpawned && client.entity && client.entity.position && !finiteKinematics(client) && !client._qaInvalidPhysics){
        client._qaInvalidPhysics=true;
        log({player:a.name,phase:'invalid-physics',position:client.entity.position,
          velocity:Object.fromEntries(['x','y','z'].map(k=>[k,String(client.entity.velocity?.[k])])),yaw:String(client.entity.yaw),pitch:String(client.entity.pitch)});
        client.clearControlStates();client.physicsEnabled=false;
        if(client.pathfinder)client.pathfinder.setGoal(null);
        client.quit('invalid physics');
      }
    };
    client.on('physicsTick',checkKinematics);
    // Packet handlers can corrupt velocity between physics ticks. Validate
    // after their synchronous dispatch, before the next simulation starts.
    client._client.on('entity_velocity',()=>queueMicrotask(checkKinematics));
    client._client.on('explosion',()=>queueMicrotask(checkKinematics));
    client.on('death',()=>log({player:a.name,death:true}));
    client.on('error', e => log({player: a.name, error: e.message}));
    client.on('kicked', reason => log({player: a.name, kicked: reason}));
    if (terrain) {
      const {pathfinder, Movements} = require('mineflayer-pathfinder');
      client.loadPlugin(pathfinder);
      client.once('spawn', () => {
        const movement = new Movements(client);
        movement.canDig = false;
        movement.allow1by1towers = false;
        client.pathfinder.setMovements(movement);
      });
    }
    return client;
  }
  let bot = connect();
  await waitSpawn(bot);
  // Runner ops the QA clients; this happens once before real movement begins.
  await sleep(2000);
  bot.chat(`/qatp ${a.name} ${a.x} ${a.z}`);
  bot.chat('/give @s diamond_pickaxe');
  bot.chat('/give @s cobblestone 64');
  bot.chat('/give @s white_wool 64');
  if(productive){
    bot.chat('/give @s diamond_shovel');bot.chat('/give @s diamond_axe');
    bot.chat('/give @s cobblestone 128');bot.chat('/give @s white_wool 128');
  }
  await sleep(3000);
  if (!healthy(bot) || Math.hypot(bot.entity.position.x-a.x,bot.entity.position.z-a.z)>4) {
    quit(bot);
    throw new Error(`initial placement failed for ${a.name}`);
  }
  log({player: a.name, phase: 'start', position: bot.entity.position});
  const start = Date.now();
  let injectedDrop;
  if(a.name==='Alpha' && Number(process.env.GAMEPLAY_DROP_AT)>0){
    injectedDrop=setTimeout(()=>{
      log({player:a.name,phase:'injected-disconnect'});
      bot._qaIntentionalQuit=false;bot._client.end('QA transport loss');
    },Number(process.env.GAMEPLAY_DROP_AT)*1000);
  }
  let direction = 1, cycle = 0, reconnected = false, recoveries=0;
  if(quiet){
    log({player:a.name,phase:'quiet-stationary-start',position:bot.entity.position});
    await sleep(60000);
    log({player:a.name,phase:'quiet-motion-start',position:bot.entity.position});
  }
  async function recover() {
    if(healthy(bot))return true;
    if(++recoveries>2){log({player:a.name,phase:'actor-aborted',reason:'client recovery exhausted'});return false;}
    log({player:a.name,phase:'recovery-disconnect',attempt:recoveries});
    quit(bot);await sleep(1000);bot=connect();
    try {await waitSpawn(bot);await sleep(2000);}
    catch(e){log({player:a.name,phase:'actor-aborted',reason:e.message});quit(bot);return false;}
    log({player:a.name,phase:'recovery-rejoined',position:bot.entity.position});
    return healthy(bot);
  }
  while ((Date.now() - start) / 1000 < a.leave - a.join - 8) {
    if(!await recover())break;
    if(quiet && Date.now()-start>=(duration-60)*1000){
      log({player:a.name,phase:'quiet-stationary-end',position:bot.entity.position});
      await sleep(Math.max(0,duration*1000-(Date.now()-start)-8000));break;
    }
    const leg = quiet ? {x:a.x*(cycle%2?1:-1),z:a.z*(cycle%2?1:-1),sprint:false} : productive ? productive.nextGoal(a,cycle,random) : varied ? plan.nextGoal(a,cycle,random) : {x:a.x+direction*45,z:a.z,sprint:cycle%3===0,
      material:Math.floor(cycle/2)%2?'white_wool':'cobblestone',pauseMs:3500};
    const goal = new Vec3(leg.x, bot.entity.position.y, leg.z);
    log({player:a.name,phase:'route-start',cycle,goal:leg,position:bot.entity.position});
    if (terrain) {
      const {goals} = require('mineflayer-pathfinder');
      const budget=productive?productive.routeBudget(bot.entity.position,leg,(a.leave-a.join-8)*1000-(Date.now()-start)):25000;
      if(productive){
        bot.pathfinder.movements.allowSprinting=leg.sprint;
        bot.pathfinder.movements.scafoldingBlocks=[];
        log({player:a.name,phase:'route-budget',cycle,budgetMs:budget,sprint:leg.sprint});
      }
      try {
        if(budget>0)await bounded(bot.pathfinder.goto(new goals.GoalXZ(goal.x,goal.z)),bot,budget);
      } catch (e) { log({player:a.name,routeError:e.message}); }
      bot.pathfinder.setGoal(null);
    } else {
      const until = Date.now() + (varied ? 45000 : 18000);
      while (Math.hypot(bot.entity.position.x-goal.x,bot.entity.position.z-goal.z) > 2 && Date.now() < until) {
        if(!healthy(bot))break;
        await bot.lookAt(goal.offset(0, 1.62, 0), true);
        bot.setControlState('forward', true);
        bot.setControlState('sprint', leg.sprint);
        bot.setControlState('jump', (varied || quiet) && bot.entity.isCollidedHorizontally);
        await sleep(200);
      }
    }
    bot.clearControlStates();
    if(!healthy(bot)){log({player:a.name,phase:'route-aborted',reason:'client unavailable'});if(!await recover())break;continue;}
    log({player: a.name, phase: 'route-end', reached:Math.hypot(bot.entity.position.x-goal.x,bot.entity.position.z-goal.z)<3, position: bot.entity.position});
    if(quiet){await sleep(1000);cycle++;continue;}
    direction *= -1;
    if (a.reconnect && !reconnected && Date.now() - start > (a.reconnectAfter||60)*1000) {
      quit(bot);
      log({player: a.name, phase: 'disconnect-for-rejoin'});
      await sleep(15000);
      bot = connect();
      await waitSpawn(bot);
      await sleep(2000);
      reconnected = true;
      log({player: a.name, phase: 'rejoined', position: bot.entity.position});
    }
    if(productive){
      const deadline=Math.min(Date.now()+30000,start+(a.leave-a.join-8)*1000);
      await productive.work(bot,{random,material:leg.material,deadline,cycle,log:row=>log({player:a.name,...row})});
    } else {
    const ground = bot.blockAt(bot.entity.position.floored().offset(0, -1, 2));
    try {
      const pick = bot.inventory.items().find(i => i.name === 'diamond_pickaxe');
      if (pick) await bounded(bot.equip(pick, 'hand'),bot);
      if (ground && bot.canDigBlock(ground)) await bounded(bot.dig(ground),bot);
      const reference = bot.blockAt(bot.entity.position.floored().offset(0, -1, -2));
      const above = bot.blockAt(bot.entity.position.floored().offset(0, 0, -2));
      if (above && above.name !== 'air' && bot.canDigBlock(above)) await bounded(bot.dig(above),bot);
      const stone = bot.inventory.items().find(i => i.name === leg.material);
      if (reference && reference.boundingBox === 'block' && stone) {
        await bounded(bot.equip(stone, 'hand'),bot);
        await bounded(bot.placeBlock(reference, new Vec3(0, 1, 0)),bot);
      }
      log({player: a.name, phase: 'work', position: bot.entity.position});
    } catch (e) { log({player: a.name, actionError: e.message}); }
    }
    await sleep(leg.pauseMs);
    cycle++;
    // Explicitly exercise anonymized status listings without disconnecting.
    if (a.name === 'Echo' && cycle === 2) { bot.setSettings({enableServerListing: false}); log({player: a.name, phase: 'anonymous-status'}); }
    if (a.name === 'Echo' && cycle === 4) { bot.setSettings({enableServerListing: true}); log({player: a.name, phase: 'named-status'}); }
  }
  clearTimeout(injectedDrop);
  quit(bot);
  log({player: a.name, phase: 'quit'});
}
Promise.all(actors.map(play)).then(() => {
  fs.writeFileSync(path.join(out, 'done.marker'), 'real clients complete\n');
}).catch(e => { log({fatal: e.stack}); for(const bot of connections) quit(bot); process.exitCode = 1; });
setTimeout(()=>{
  if (!fs.existsSync(path.join(out,'done.marker'))) {
    log({fatal:'gameplay watchdog expired'});
    for(const bot of connections) quit(bot);
    setTimeout(()=>process.exit(1),1000).unref();
  }
},(duration+90)*1000).unref();
