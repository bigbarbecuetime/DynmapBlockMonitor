const test=require('node:test'),assert=require('node:assert/strict');
const {loadPipeline,scoreCrossings}=require('./score');
function track(id,player,start,end,x) {
 return {id,player,startMs:start,lastMs:end,points:[
  {ms:start,tx:x,tz:0,err:8},{ms:end,tx:x,tz:0,err:8}]};
}
function model(roster=['Alpha','Bravo']) {
 return {blocksPerTile:8,feedEvents:[],transitions:[],snapshots:[
  {ms:0,roster,count:roster.length,online:roster.length,validUntilMs:Infinity}],
  uncoveredMs:()=>0};
}
test('crowded unnamed departure cannot inherit a named arrival',()=>{
 const DV=loadPipeline(),ts=[track(1,null,0,1000,0),track(2,'Alpha',60000,61000,1000)];
 assert.equal(DV.infer.linkEvents(ts,model(),{}).length,0);
});
test('two departures cannot reuse one arrival; latest compatible departure wins',()=>{
 const DV=loadPipeline(),ts=[track(1,'Alpha',0,1000,0),track(2,'Alpha',2000,3000,1),
 track(3,'Alpha',60000,61000,1000)];
 const events=DV.infer.linkEvents(ts,model(),{});
 assert.equal(events.length,1);assert.equal(events[0].fromTrack,2);
 assert.equal(events[0].toTrack,3);
});
test('an observed solo interval can connect an unnamed endpoint',()=>{
 const DV=loadPipeline(),ts=[track(1,null,0,1000,0),track(2,'Alpha',60000,61000,1000)];
 const events=DV.infer.linkEvents(ts,model(['Alpha']),{});
 assert.equal(events.length,1);assert.equal(events[0].player,'Alpha');
});
test('a logout and rejoin is not a portal journey',()=>{
 const DV=loadPipeline(),m=model(['Alpha']);
 m.snapshots=[{ms:0,roster:['Alpha'],online:1,count:1,validUntilMs:20000},
 {ms:20000,roster:[],online:0,count:0,validUntilMs:40000},
 {ms:40000,roster:['Alpha'],online:1,count:1,validUntilMs:Infinity}];
 assert.equal(DV.infer.linkEvents([track(1,'Alpha',0,1000,0),track(2,'Alpha',60000,61000,1000)],m,{}).length,0);
});
test('no automatic journey crosses an unobserved interval',()=>{
 const DV=loadPipeline(),m=model(['Alpha']);m.uncoveredMs=()=>10000;
 assert.equal(DV.infer.linkEvents([track(1,'Alpha',0,1000,0),track(2,'Alpha',60000,61000,1000)],m,{}).length,0);
});
test('manual links survive ambiguous rosters and reserve endpoints',()=>{
 const DV=loadPipeline(),a=track(1,null,0,1000,0),b=track(2,'Alpha',60000,61000,1000);
 const binding={id:'manual',kind:'link',track:a,point:a.points[1],toTrack:b,toPoint:b.points[0],player:'Alpha',mech:'portal'};
 const events=DV.infer.linkEvents([a,b],model(),{overrides:[binding]});
 assert.equal(events.length,1);assert.equal(events[0].byHand,true);assert.equal(events[0].kind,'portal');
});
test('wrong-player crossings are false positives and misses',()=>{
 const r=scoreCrossings([{ms:1000,player:'Bravo'}],[{ms:1000,player:'Alpha',event:'nether'}]);
 assert.equal(r.found,0);assert.equal(r.spurious,1);assert.equal(r.precision,0);
});
test('crossing matching maximizes distinct matches rather than depending on order',()=>{
 const events=[{ms:180000,player:'Alpha'},{ms:0,player:'Alpha'}];
 const truth=[{ms:100000,player:'Alpha',event:'teleport'},{ms:350000,player:'Alpha',event:'nether'}];
 assert.equal(scoreCrossings(events,truth).found,2);
 assert.equal(scoreCrossings(events.slice().reverse(),truth).found,2);
});

test('a 600-block gap at walking speed is not a dimension crossing',()=>{
 const DV=loadPipeline();
 assert.equal(DV.infer.linkEvents([track(1,'Alpha',0,1000,0),track(2,'Alpha',151000,152000,600)],model(['Alpha']),{}).length,0);
});
test('uncertain endpoints do not turn render jitter into a crossing',()=>{
 const DV=loadPipeline(),a=track(1,'Alpha',0,1000,0),b=track(2,'Alpha',21000,22000,200);
 a.points[1].err=100;b.points[0].err=100;
 assert.equal(DV.infer.linkEvents([a,b],model(['Alpha']),{}).length,0);
});

test('public quit/rejoin edges invalidate solo roster bridging',()=>{
 const DV=loadPipeline(),m=model(['Alpha']);
 m.feedEvents=[{ms:20000,type:'leave',player:'Alpha'},{ms:40000,type:'join',player:'Alpha'}];
 assert.equal(DV.infer.linkEvents([track(1,null,0,1000,0),track(2,'Alpha',60000,61000,1000)],m,{}).length,0);
});
test('expired status cannot bridge two named endpoints',()=>{
 const DV=loadPipeline(),m=model(['Alpha']);m.snapshots[0].validUntilMs=20000;
 assert.equal(DV.infer.linkEvents([track(1,'Alpha',0,1000,0),track(2,'Alpha',60000,61000,1000)],m,{}).length,0);
});
test('invalid crossing timestamps cannot match',()=>{
 assert.equal(scoreCrossings([{ms:1000,player:'Alpha'}],[{ms:NaN,player:'Alpha',event:'teleport'}]).found,0);
});
