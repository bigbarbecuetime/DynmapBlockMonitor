const test=require('node:test'),assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {normalizeVelocity,installVelocityCompat,installTickEnd}=require('./protocol_compat');

test('nested wire velocity drives the actual pinned Mineflayer entity handler without NaN',()=>{
 const bot=new EventEmitter();bot._client=new EventEmitter();bot.version='1.21.4';
 bot.registry=require('prismarine-registry')('1.21.4');bot.supportFeature=bot.registry.supportFeature;
 require('mineflayer/lib/plugins/entities')(bot);
 // Reproduce the observed schema/handler mismatch before installing the fix.
 bot._client.emit('entity_velocity',{entityId:1,velocity:{x:800,y:1600,z:-800}});
 assert.equal(Number.isNaN(bot.entities[1].velocity.x),true);
 installVelocityCompat(bot);
 bot._client.emit('entity_velocity',{entityId:1,velocity:{x:800,y:1600,z:-800}});
 assert.deepEqual({...bot.entities[1].velocity},{x:.1,y:.2,z:-.1});
 const before=bot._client.listenerCount('entity_velocity');bot.emit('end');
 assert.equal(bot._client.listenerCount('entity_velocity'),before-1);
});

test('legacy velocity fields retain their exact wire values',()=>{
 const packet={velocityX:12,velocityY:-4,velocityZ:0,velocity:{x:800,y:1600,z:-800}};
 assert.equal(normalizeVelocity(packet),false);assert.equal(packet.velocityX,12);
});

test('tick_end closes each physics tick and separates position packets',()=>{
 const bot=new EventEmitter(),sent=[];bot._client={write:(name)=>sent.push(name)};
 installTickEnd(bot);
 bot._client.write('teleport_confirm',{});bot._client.write('position_look',{});
 bot._client.write('position',{});bot._client.write('flying',{});
 bot.emit('physicsTick');bot._client.write('look',{});bot._client.write('position',{});
 assert.deepEqual(sent,['teleport_confirm','position_look','tick_end','position','flying','tick_end','look','position']);
 bot.emit('end');bot.emit('physicsTick');assert.equal(sent.length,8);
});

test('invalid nested wire values cannot become apparently valid velocity fields',()=>{
 for(const value of [NaN,Infinity,32768,1.2,undefined]){
  const packet={velocity:{x:value,y:0,z:0}};
  assert.equal(normalizeVelocity(packet),false);assert.equal(packet.velocityX,undefined);
 }
});
