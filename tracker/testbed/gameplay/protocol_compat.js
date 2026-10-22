'use strict';
// The pinned protocol schema supplies velocity:{x,y,z}; Mineflayer 4.33.0's
// entities handler still reads velocityX/Y/Z. Adapt field names, not physics.
// Reproduction and limits: docs/tracker-validation-2026-10-15.md.
function normalizeVelocity(packet) {
  if(['velocityX','velocityY','velocityZ'].some(k=>packet[k]!==undefined))return false;
  const v=packet.velocity;
  if(!v || ![v.x,v.y,v.z].every(n=>Number.isInteger(n) && n>=-32768 && n<=32767))return false;
  packet.velocityX=v.x;packet.velocityY=v.y;packet.velocityZ=v.z;
  return true;
}
function installVelocityCompat(bot,onAdapt=()=>{}) {
  const adapt=packet=>{if(normalizeVelocity(packet))onAdapt(packet);};
  bot._client.prependListener('entity_velocity',adapt);
  bot.once('end',()=>bot._client.removeListener('entity_velocity',adapt));
}
// 26.x servers (Purpur slots) take one position packet per client tick and
// clear that only on tick_end, which vanilla clients send every tick since
// 1.21.2 and Mineflayer 4.33.0 never sends; the second move packet is then
// kicked as invalid movement. Close each physics tick, and never let two
// position packets share one tick.
function installTickEnd(bot) {
  const client=bot._client,write=client.write.bind(client);
  let open=false;
  const end=()=>{write('tick_end',{});open=false;};
  client.write=(name,params)=>{
    if(name==='position'||name==='position_look'){if(open)end();open=true;}
    return write(name,params);
  };
  bot.on('physicsTick',end);
  bot.once('end',()=>bot.removeListener('physicsTick',end));
}
module.exports={normalizeVelocity,installVelocityCompat,installTickEnd};
