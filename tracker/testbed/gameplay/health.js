'use strict';
function finitePosition(bot) {
  const p=bot.entity && bot.entity.position;
  return !!p && [p.x,p.y,p.z].every(Number.isFinite);
}
function finiteKinematics(bot) {
  if(!finitePosition(bot))return false;
  const entity=bot.entity;
  if(entity.velocity && ![entity.velocity.x,entity.velocity.y,entity.velocity.z].every(Number.isFinite))return false;
  return ['yaw','pitch'].every(key=>entity[key]===undefined || Number.isFinite(entity[key]));
}
function healthy(bot) { return !bot._qaEnded && finiteKinematics(bot); }
function waitSpawn(bot,ms=60000) {
  return new Promise((resolve,reject)=>{
    const finish=(error)=>{
      clearTimeout(timer);
      bot.removeListener('spawn',spawned); bot.removeListener('error',failed); bot.removeListener('end',ended);
      error?reject(error):resolve();
    };
    const spawned=()=>finish(finitePosition(bot)?null:new Error('non-finite spawn position'));
    const failed=error=>finish(error), ended=()=>finish(new Error('connection ended before spawn'));
    const timer=setTimeout(()=>finish(new Error('spawn timeout')),ms);
    bot.once('spawn',spawned); bot.once('error',failed); bot.once('end',ended);
  });
}
async function bounded(action,bot,ms=8000) {
  let timer,monitor,ended;
  try {
    if(!healthy(bot))throw new Error('client unavailable or non-finite position');
    const result=await Promise.race([action,new Promise((_,reject)=>{
      const fail=()=>reject(new Error('client unavailable or non-finite position'));
      ended=fail; bot.once('end',ended);
      if(!healthy(bot))fail();
      monitor=setInterval(()=>{if(!healthy(bot))fail();},100);
      timer=setTimeout(()=>reject(new Error('action timeout')),ms);
    })]);
    if(!healthy(bot))throw new Error('client unavailable or non-finite position');
    return result;
  } finally {
    clearTimeout(timer); clearInterval(monitor);
    if(ended)bot.removeListener('end',ended);
    if(!bot._qaEnded && bot.targetDigBlock)bot.stopDigging();
  }
}
function quit(bot,reason) {bot._qaIntentionalQuit=true;if(!bot._qaEnded)bot.quit(reason);}
module.exports={finitePosition,finiteKinematics,healthy,waitSpawn,bounded,quit};
