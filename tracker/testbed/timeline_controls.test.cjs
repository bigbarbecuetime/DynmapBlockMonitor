const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {loadPipeline} = require('./score');
const js = path.resolve(__dirname, '../viewer/js');
const plain = value => JSON.parse(JSON.stringify(value));

function fixture() {
  const DV=loadPipeline(), handlers=new Map(), drawing=[];
  const ctx=new Proxy({}, {get:(obj,key)=>obj[key] || (key==='measureText'?()=>({width:10}):(...args)=>drawing.push([key,...args])),set:(obj,key,value)=>(obj[key]=value,true)});
  const canvas={style:{},width:1000,height:96,getContext:()=>ctx,
    getBoundingClientRect:()=>({left:0,top:0,width:1000,height:96}),
    setPointerCapture(){}, addEventListener(name,fn){handlers.set(name,fn);}};
  const scope={window:{DV,devicePixelRatio:1},getComputedStyle:()=>({getPropertyValue:n=>n}),requestAnimationFrame:()=>1,console};
  vm.createContext(scope);
  for(const file of ['timeline.js','image-cache.js','tiles.js'])vm.runInContext(fs.readFileSync(path.join(js,file),'utf8'),scope);
  let cursor=[],ranges=[],views=[],interactions=[],reset=0;
  const timeline=DV.createTimeline(canvas,{
    onCursor:ms=>cursor.push(ms),onWindow:(a,b)=>{ranges.push([a,b]);timeline.setWindow(a,b);},
    onViewChange:(a,b)=>views.push([a,b]),onInteraction:kind=>interactions.push(kind),onResetView:()=>reset++
  });
  const model={stamp:1,bounds:{minMs:0,maxMs:100000},tiles:[],snapshots:[],transitions:[],
    dataCoverage:[],coverage:[],chunkWindows:[],playerWindows:[]};
  timeline.setModel(model);timeline.setView(0,100000);timeline.setWindow(20000,80000);timeline.setCursor(50000);timeline.flush();
  function event(type,x,y=8,extra={}) {
    const ev={type,clientX:x,clientY:y,pointerId:1,pointerType:'mouse',button:0,deltaY:0,deltaMode:0,preventDefault(){this.prevented=true;},...extra};
    handlers.get(type)(ev);return ev;
  }
  return {DV,canvas,timeline,model,event,cursor,ranges,views,interactions,drawing,get reset(){return reset;}};
}

test('left click places the cursor on either band or rail; left dragging never resizes the window',()=>{
  const f=fixture();
  f.event('pointerdown',500,40);assert.equal(f.cursor.length,0);f.event('pointerup',500,40);
  f.event('pointerdown',350,8);f.event('pointerup',350,8);
  f.event('pointerdown',600,75);f.event('pointermove',700,75);f.event('pointerup',700,75);
  assert.deepEqual(f.cursor,[50000,35000]);assert.equal(f.ranges.length,0);
});
test('each handle changes only its own boundary and cannot cross the opposite handle',()=>{
  const f=fixture();
  f.event('pointerdown',200);f.event('pointermove',300);f.event('pointerup',300);
  assert.deepEqual(f.ranges.at(-1),[30000,80000]);
  f.event('pointerdown',800);f.event('pointermove',700);f.event('pointerup',700);
  assert.deepEqual(f.ranges.at(-1),[30000,70000]);
  f.event('pointerdown',300);f.event('pointermove',990);f.event('pointerup',990);
  assert.deepEqual(f.ranges.at(-1),[69000,70000]);assert.equal(f.cursor.length,0);
});
test('middle drag pans the shared view without moving cursor or analysis window',()=>{
  const f=fixture();const down=f.event('pointerdown',500,50,{button:1});
  f.event('pointermove',600,50,{button:1});f.event('pointerup',600,50,{button:1});
  assert.ok(down.prevented);assert.deepEqual(plain(f.timeline.view()),{a:-10000,b:90000});
  assert.equal(f.cursor.length,0);assert.equal(f.ranges.length,0);
});
test('zoom preserves the time under the pointer and window handles use the zoomed axis',()=>{
  const f=fixture();
  f.event('wheel',250,50,{deltaY:-250});assert.equal(f.timeline.msOf(250),25000);
  const a=f.timeline.view().a,b=f.timeline.view().b;
  const edge=f.timeline.xOf(20000);
  f.event('pointerdown',edge);f.event('pointermove',edge+100);f.event('pointerup',edge+100);
  assert.ok(Math.abs(f.ranges.at(-1)[0]-(20000+(b-a)*.1))<1e-8);
  assert.equal(f.ranges.at(-1)[1],80000);
  f.drawing.length=0;f.timeline.flush();
  const grip=f.drawing.find(x=>x[0]==='fillRect'&&x[3]===10&&x[4]===16);
  assert.ok(Math.abs(grip[1]+5-f.timeline.xOf(f.ranges.at(-1)[0]))<1e-8);
});
test('cancelled clicks, right clicks and pinch gestures never seek or resize',()=>{
  const f=fixture();
  f.event('pointerdown',500,40);f.event('pointercancel',500,40);
  f.event('pointerdown',500,40,{button:2});f.event('pointerup',500,40,{button:2});
  f.event('pointerdown',400,40,{pointerType:'touch'});
  f.event('pointerdown',600,40,{pointerType:'touch',pointerId:2});
  f.event('pointermove',700,40,{pointerType:'touch',pointerId:2});
  f.event('pointerup',700,40,{pointerType:'touch',pointerId:2});
  f.event('pointerup',400,40,{pointerType:'touch'});
  assert.equal(f.cursor.length,0);assert.equal(f.ranges.length,0);assert.ok(f.timeline.view().b-f.timeline.view().a<100000);
});
test('edge handles remain reachable at full-view bounds and honor loaded data limits',()=>{
  const f=fixture();f.timeline.setWindow(0,100000);
  f.event('pointerdown',3);f.event('pointermove',103);f.event('pointerup',103);
  assert.deepEqual(f.ranges.at(-1),[10000,100000]);
  f.event('pointerdown',997);f.event('pointermove',1097);f.event('pointerup',1097);
  assert.deepEqual(f.ranges.at(-1),[10000,100000]);
});
test('recent activity retains frequency and decay, and legacy Newest settings migrate to it',()=>{
  const f=fixture(), map=f.DV.createMap(f.canvas);
  const model={tiles:[{tx:0,tz:0,tileMs:0},{tx:0,tz:0,tileMs:1000},{tx:1,tz:0,tileMs:1000}],blocksPerTile:8};
  map.set({heatMetric:'last',halfLifeMs:1000});map.setModel(model);map.setWindow(0,2000,1000);
  assert.equal(map.get('heatMetric'),'recency');assert.equal(map.heatLegend().metric,'recency');
  assert.deepEqual(plain(map.topCells(2).map(c=>c.v)),[1.5,1]);
  map.setWindow(0,2000,2000);assert.deepEqual(plain(map.topCells(2).map(c=>c.v)),[.75,.5]);
  map.set({heatMetric:'count'});assert.deepEqual(plain(map.topCells(2).map(c=>c.v)),[2,1]);
});

test('cursor is a global upper cutoff while window independently bounds the heatmap',()=>{
  const f=fixture(),transport=f.DV.createTransport();transport.setModel(f.model);
  transport.setWindow(20000,80000,true);transport.setCursor(90000);
  assert.equal(transport.cursor,90000);assert.deepEqual(plain(transport.window()),{t0:20000,t1:80000});
  transport.setWindow(30000,70000,true);assert.equal(transport.cursor,90000);
  transport.setFollow(true);assert.equal(transport.cursor,100000);
  transport.setModel({...f.model,bounds:{minMs:0,maxMs:120000}});
  assert.equal(transport.cursor,120000);assert.deepEqual(plain(transport.window()),{t0:30000,t1:70000});
  const map=f.DV.createMap(f.canvas);map.setModel({tiles:[0,1000,2000,3000].map(tileMs=>({tx:0,tz:0,tileMs})),blocksPerTile:8});
  map.setWindow(0,1500,3000);assert.equal(map.topCells(1)[0].n,2);
  map.setWindow(0,1500,500);assert.equal(map.topCells(1)[0].n,1);
  map.setWindow(1000,1500,500);assert.equal(map.topCells(1).length,0);
});
