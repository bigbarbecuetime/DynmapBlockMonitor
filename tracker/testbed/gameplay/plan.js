/* Reproducible gameplay plans. No positions from this module enter the tracker. */
'use strict';
function rng(seed) {
  let state = seed >>> 0;
  return () => { state += 0x6D2B79F5; let t = state;
    t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
function actors(duration, profile,seed=10215,count=5,layout='fixed',origin) {
  if (!['varied','varied-terrain'].includes(profile)) throw new Error('unsupported plan profile');
  if(!Number.isInteger(count)||count<3||count>16)throw new Error('cohort size must be 3..16');
  if(!['fixed','randomized','dense'].includes(layout))throw new Error('unknown cohort layout');
  if(origin && (!Number.isInteger(origin.x)||!Number.isInteger(origin.z)||Math.abs(origin.x)>8000||Math.abs(origin.z)>8000))throw new Error('invalid scene origin');
  const sceneX=origin?origin.x:profile==='varied-terrain'?1000:0;
  const sceneZ=origin?origin.z:profile==='varied-terrain'?1000:0;
  const names = ['Alpha','Bravo','Charlie','Delta','Echo','Foxtrot','Golf','Hotel',
    ...Array.from({length:8},(_,i)=>`QAPlayer${String(i+9).padStart(2,'0')}`)].slice(0,count);
  if(layout==='randomized'||layout==='dense') {
    const random=rng(seed^0x51A7),near=layout==='dense'?count:2+Math.floor(random()*(count-2));
    const spots=[];
    return names.map((name,i)=>{
      let x=sceneX,z=sceneZ;
      if(i){
        for(let attempt=0;attempt<30;attempt++){
          const angle=random()*Math.PI*2,radius=layout==='dense'?8+random()*40:i<near?32+random()*120:480+random()*320;
          x=Math.round(sceneX+Math.cos(angle)*radius);z=Math.round(sceneZ+Math.sin(angle)*radius);
          if(spots.every(p=>Math.hypot(p.x-x,p.z-z)>(layout==='dense'?2:16)))break;
        }
      }
      spots.push({x,z});
      return {name,x,z,sceneX,sceneZ,join:Math.round(duration*(i?(count>8?.04+.46*i/(count-1):.04+.06*i):0)),
        leave:Math.round(duration*(1-.04*(i%4))),reconnect:i===3};
    });
  }
  if(count!==5)throw new Error('fixed legacy layouts require five actors');
  // Distinct arrivals, overlapping footprints, a departure, and a reconnect.
  // Fractions allow the same scenario family to run at different durations.
  return names.map((name,i) => ({name, x:sceneX+[0,96,-96,24,600][i], z:sceneZ+[0,48,48,-24,0][i],sceneX,sceneZ,
    join:Math.round(duration*[0,.08,.16,.24,.32][i]),
    leave:Math.round(duration*[1,.9,.8,.94,.85][i]), reconnect:i===3}));
}
function nextGoal(a, cycle, random) {
  // Independent material, speed, direction and pauses avoid a material/direction
  // shortcut. Some shared destinations deliberately cause close encounters.
  const shared = a.name !== 'Echo' && cycle % 4 === 2;
  return {x:Math.round((shared ? a.sceneX||0 : a.x)+(random()-.5)*(shared?40:200)),
    z:Math.round((shared ? a.sceneZ||0 : a.z)+(random()-.5)*(shared?40:160)),
    sprint:random()<.45, material:random()<.5?'white_wool':'cobblestone',
    pauseMs:random()<.2?12000:1200+Math.round(random()*3000)};
}
module.exports = {rng,actors,nextGoal};
