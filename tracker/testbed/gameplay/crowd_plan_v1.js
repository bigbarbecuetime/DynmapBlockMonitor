/* Opt-in 24-client data collection; no positions/plan times enter the tracker.
   Protocol: docs/research/2026-10-16-crowd-turnover-data.md. */
'use strict';
const legacy=require('./plan');
function actors(duration,profile,seed,count,layout,origin) {
  if(duration!==1800 || profile!=='varied-terrain' || count!==24 || layout!=='dense')
    throw new Error('exact 1800-second/24-client productive terrain declaration required');
  if(!origin || !Number.isInteger(origin.x) || !Number.isInteger(origin.z) ||
      Math.abs(origin.x)>8000 || Math.abs(origin.z)>8000)throw new Error('prepared scene origin required');
  const names=['Alpha','Bravo','Charlie','Delta','Echo','Foxtrot','Golf','Hotel',
    ...Array.from({length:16},(_,i)=>`QAPlayer${String(i+9).padStart(2,'0')}`)];
  const random=legacy.rng(seed^0x24C0),spots=[];
  return names.map((name,i)=>{
    let x=origin.x,z=origin.z,placed=i===0;
    for(let attempt=0;!placed && attempt<80;attempt++){
      const angle=random()*Math.PI*2,radius=4+random()*16;
      x=Math.round(origin.x+Math.cos(angle)*radius);z=Math.round(origin.z+Math.sin(angle)*radius);
      placed=spots.every(p=>Math.hypot(p.x-x,p.z-z)>2.5);
    }
    if(!placed)throw new Error('could not place distinct compact cohort');
    spots.push({x,z});
    return {name,x,z,sceneX:origin.x,sceneZ:origin.z,
      join:(i<16?0:600)+2*(i%4),leave:(i<8?1200:i<16?1770:1780)+2*(i%4),
      reconnect:i%4===3,reconnectAfter:600};
  });
}
module.exports={rng:legacy.rng,nextGoal:legacy.nextGoal,actors};
