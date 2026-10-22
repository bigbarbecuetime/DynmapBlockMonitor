const test=require('node:test'),assert=require('node:assert/strict');
const crowd=require('./crowd_plan_v1'),legacy=require('./plan');
const make=(seed=932,origin={x:420,z:-612})=>crowd.actors(1800,'varied-terrain',seed,24,'dense',origin);
test('24 actual-client declarations include sustained concurrent crowd and six independent rejoin windows',()=>{
 const actors=make();assert.equal(actors.length,24);assert.equal(new Set(actors.map(a=>a.name)).size,24);
 assert.equal(actors.filter(a=>a.reconnect).length,6);
 for(const a of actors){
  assert.match(a.name,/^[A-Za-z0-9_]{3,16}$/);assert.ok(a.leave-a.join>1000);
  assert.ok(Math.hypot(a.x-a.sceneX,a.z-a.sceneZ)<=21);
  assert.ok(a.leave<=1800 && a.join>=0);
 }
 let all24=0,max=0;
 for(let t=0;t<1800;t++){
  const alive=actors.filter(a=>a.join<=t && t<a.leave &&
    !(a.reconnect && a.join+a.reconnectAfter<=t && t<a.join+a.reconnectAfter+15)).length;
  max=Math.max(max,alive);all24+=Number(alive===24);
 }
 assert.equal(max,24);assert.ok(all24>=500);
});
test('crowd seeds and origin translations are deterministic without changing lifecycle schedule',()=>{
 const a=make(),same=make(),b=make(933),moved=make(932,{x:520,z:-812});
 assert.deepEqual(a,same);assert.notDeepEqual(a.map(p=>[p.x,p.z]),b.map(p=>[p.x,p.z]));
 for(let i=0;i<a.length;i++){
  assert.equal(moved[i].x-a[i].x,100);assert.equal(moved[i].z-a[i].z,-200);
  for(const k of ['join','leave','reconnect','reconnectAfter'])assert.equal(moved[i][k],a[i][k]);
 }
 assert.equal(crowd.rng,legacy.rng);assert.equal(crowd.nextGoal,legacy.nextGoal);
});
test('large cohort cannot silently change duration, count, profile, layout or prepared origin',()=>{
 for(const args of [[900,'varied-terrain',932,24,'dense',{x:0,z:0}],
  [1800,'varied-terrain',932,16,'dense',{x:0,z:0}],
  [1800,'varied',932,24,'dense',{x:0,z:0}],
  [1800,'varied-terrain',932,24,'randomized',{x:0,z:0}],
  [1800,'varied-terrain',932,24,'dense',undefined],
  [1800,'varied-terrain',932,24,'dense',{x:9000,z:0}]])assert.throws(()=>crowd.actors(...args));
 assert.equal(legacy.actors(900,'varied-terrain',932,16,'dense').length,16);
 assert.throws(()=>legacy.actors(900,'varied-terrain',932,24,'dense'));
});
