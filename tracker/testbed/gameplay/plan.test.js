const test=require('node:test'),assert=require('node:assert/strict');
const {rng,actors,nextGoal}=require('./plan');
test('prepared public scene origins translate actor placements and shared routes without changing lifecycles',()=>{
 const a=actors(900,'varied-terrain',918,10,'dense'),b=actors(900,'varied-terrain',918,10,'dense',{x:712,z:1448});
 for(let i=0;i<a.length;i++){
  assert.equal(b[i].x-a[i].x,-288);assert.equal(b[i].z-a[i].z,448);
  assert.equal(b[i].join,a[i].join);assert.equal(b[i].leave,a[i].leave);
  const aa=nextGoal(a[i],2,rng(918)),bb=nextGoal(b[i],2,rng(918));
  assert.equal(bb.x-aa.x,-288);assert.equal(bb.z-aa.z,448);
 }
 assert.throws(()=>actors(900,'varied',918,5,'dense',{x:Infinity,z:0}));
 assert.throws(()=>actors(900,'varied',918,5,'dense',{x:0,z:9000}));
});
test('sixteen-player dense cohorts have valid unique names and meaningful lifecycles',()=>{
 const group=actors(360,'varied',916,16,'dense');
 assert.equal(group.length,16);assert.equal(new Set(group.map(p=>p.name)).size,16);
 assert.deepEqual(group,actors(360,'varied',916,16,'dense'));
 for(const actor of group){
  assert.match(actor.name,/^[A-Za-z0-9_]{3,16}$/);
  assert.ok(actor.leave-actor.join>120);
  assert.ok(Math.hypot(actor.x,actor.z)<=49);
 }
 assert.throws(()=>actors(360,'varied',916,17,'dense'));
});
test('seeded plans repeat exactly and different seeds vary the routes',()=>{
 const actor=actors(900,'varied')[0];
 const generate=seed=>{const random=rng(seed);return Array.from({length:20},(_,i)=>nextGoal(actor,i,random));};
 assert.deepEqual(generate(901),generate(901));
 assert.notDeepEqual(generate(901),generate(902));
});
test('every actor has time to exercise gameplay at the minimum run duration',()=>{
 for(const actor of actors(360,'varied'))assert.ok(actor.leave-actor.join>120);
});
test('randomized layouts vary cohort geometry and support eight scheduled players',()=>{
 const a=actors(360,'varied-terrain',907,8,'randomized');
 const b=actors(360,'varied-terrain',908,8,'randomized');
 assert.deepEqual(a,actors(360,'varied-terrain',907,8,'randomized'));
 assert.notDeepEqual(a.map(p=>[p.x,p.z]),b.map(p=>[p.x,p.z]));
 assert.equal(a.length,8);
 for(const player of a){
  assert.ok(player.leave-player.join>120);
  assert.ok(Number.isFinite(player.x)&&Number.isFinite(player.z));
 }
});
