const test=require('node:test'),assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {healthy,waitSpawn,bounded}=require('./health');
function client(){const bot=new EventEmitter();bot.entity={position:{x:1,y:2,z:3}};return bot;}
test('invalid physics and disconnected clients are not healthy',()=>{
 const bot=client();assert.equal(healthy(bot),true);
 bot.entity.position.x=NaN;assert.equal(healthy(bot),false);
 bot.entity.position.x=1;bot._qaEnded=true;assert.equal(healthy(bot),false);
});

test('finite coordinates cannot hide NaN velocity before the next physics tick',()=>{
 const bot=client();bot.entity.velocity={x:0,y:NaN,z:0};
 assert.equal(healthy(bot),false);
 bot.entity.velocity.y=0;assert.equal(healthy(bot),true);
 bot.entity.yaw=NaN;assert.equal(healthy(bot),false);
});
test('an ended connection promptly cancels actions and removes listeners',async()=>{
 const bot=client();const pending=bounded(new Promise(()=>{}),bot,10000);
 bot.emit('end');await assert.rejects(pending,/unavailable/);
 assert.equal(bot.listenerCount('end'),0);
});
test('an already resolved action cannot make a disconnected client healthy',async()=>{
 const bot=client();bot._qaEnded=true;
 await assert.rejects(bounded(Promise.resolve('done'),bot),/unavailable/);
});
test('spawn failure cleans up all wait listeners',async()=>{
 const bot=client();const pending=waitSpawn(bot,10000);
 bot.emit('end');await assert.rejects(pending,/before spawn/);
 for(const name of ['end','error','spawn'])assert.equal(bot.listenerCount(name),0);
});
