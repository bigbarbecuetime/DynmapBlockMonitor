// occupancy.js on synthetic logs: renders drawn from the measured Purpur kernel
// (simulation box, fringe, edits at the player's chunk) around scripted
// positions, through the real model.js. Fast checks of the cases the graded
// captures measure for real: placement, a staggered join, and a shared box.
const test = require('node:test'), assert = require('node:assert/strict');
const { loadPipeline } = require('./score_occupancy');

const DV = loadPipeline();
const T0 = Date.parse('2026-10-01T12:00:00Z');

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
function iso(ms) { return new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z'); }
function tileUrl(cx, cz, r) {
  // A random tile inside chunk (cx, cz): tile x = floor(x/8), tile y = -floor(z/8) - 1.
  const x = cx * 16 + Math.floor(r() * 16), z = cz * 16 + Math.floor(r() * 16);
  const tx = Math.floor(x / 8), ty = -Math.floor(z / 8) - 1;
  return `http://h/tiles/world/flat2/${tx >> 5}_${ty >> 5}/${tx}_${ty}.png`;
}

/* players: [{name, join, leave, at: (sec) => [x, z]}] in seconds from T0.
   Each 10 s a ticked chunk renders with probability lq, the player's own chunk
   with probability edit; renders reach the log 40 s later. */
function simulate(players, seconds, seed) {
  const r = rng(seed), chunks = [], roster = [];
  chunks.push({ time: iso(T0 - 5000), tile_time: '', tile_ts: '', tile: '', event: 'tracker starting (clock 0.0s)', error: '' });
  roster.push({ time: iso(T0 - 5000), count: '', player: '', event: 'tracker starting (clock 0.0s)', error: '' });
  for (let s = 0; s <= seconds; s += 10) {
    const on = players.filter(p => s >= p.join && s < p.leave), ms = T0 + s * 1000;
    if (on.length) on.forEach(p => roster.push({ time: iso(ms), count: String(on.length), player: p.name, event: '', error: '' }));
    else roster.push({ time: iso(ms), count: '0', player: '', event: '', error: '' });
    const ticked = new Set(), own = new Set();
    on.forEach(p => {
      const [x, z] = p.at(s), cx = Math.floor(x / 16), cz = Math.floor(z / 16);
      own.add(cx + ',' + cz);
      for (let dx = -10; dx <= 10; dx++) for (let dz = -10; dz <= 10; dz++) ticked.add((cx + dx) + ',' + (cz + dz));
    });
    const render = (key, ts) => {
      const [cx, cz] = key.split(',').map(Number);
      chunks.push({ time: iso(ts + 2000), tile_time: iso(ts), tile_ts: String(ts), tile: tileUrl(cx, cz, r), event: '', error: '' });
    };
    ticked.forEach(key => { if (r() < 0.006) render(key, ms + 40000 + Math.floor(r() * 10000)); });
    own.forEach(key => { if (r() < 0.5) render(key, ms + 40000 + Math.floor(r() * 10000)); });
  }
  chunks.sort((a, b) => (a.tile_ts ? Number(a.tile_ts) : 0) - (b.tile_ts ? Number(b.tile_ts) : 0));
  return DV.model.build(chunks, roster, {});
}

test('a lone player is placed within 32 blocks and listed for their area', () => {
  const m = simulate([{ name: 'Alpha', join: 0, leave: 900, at: () => [300, 300] }], 900, 1);
  const occ = DV.occupancy.build(m, {});
  const t = T0 + 600000, e = occ.estimate('Alpha', t);
  assert.ok(Math.hypot(e.x - 300, e.z - 300) < 32, `estimate ${Math.round(e.x)},${Math.round(e.z)}`);
  const rank = occ.rank(t, 300, 300, 64);
  assert.equal(rank[0].name, 'Alpha');
  assert.ok(rank[0].p > 0.8, `P ${rank[0].p}`);
});

test('a box that appears after a staggered join goes to the joiner, not to the player already on', () => {
  const m = simulate([
    { name: 'Alpha', join: 0, leave: 900, at: () => [300, 300] },
    { name: 'Bravo', join: 240, leave: 900, at: () => [-1200, 900] }
  ], 900, 2);
  const occ = DV.occupancy.build(m, {}), t = T0 + 700000;
  const a = occ.estimate('Alpha', t), b = occ.estimate('Bravo', t);
  assert.ok(Math.hypot(a.x - 300, a.z - 300) < 64, `Alpha at ${Math.round(a.x)},${Math.round(a.z)}`);
  assert.ok(Math.hypot(b.x + 1200, b.z - 900) < 64, `Bravo at ${Math.round(b.x)},${Math.round(b.z)}`);
  assert.ok(occ.massNear('Alpha', t, 300, 300, 64) > 0.7);
  assert.ok(occ.massNear('Bravo', t, 300, 300, 64) < 0.2);
});

test('two players in one box are both listed for it', () => {
  const m = simulate([
    { name: 'Alpha', join: 0, leave: 900, at: () => [300, 300] },
    { name: 'Bravo', join: 120, leave: 900, at: () => [324, 300] }
  ], 900, 3);
  const occ = DV.occupancy.build(m, {}), t = T0 + 700000;
  const rank = occ.rank(t, 312, 300, 64);
  assert.equal(rank.map(r => r.name).sort().join(','), 'Alpha,Bravo');
  rank.forEach(r => assert.ok(r.p > 0.6, `${r.name} ${r.p}`));
});

test('the map layer paints each name\'s chunks, its trail and a labelled ring', () => {
  const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
  const m = simulate([{ name: 'Alpha', join: 0, leave: 600, at: () => [300, 300] }], 600, 5);
  const occ = DV.occupancy.build(m, {});
  const v = DV.occupancy.view(occ, { cursor: T0 + 400000, area: { x: 300, z: 300, r: 64 } });
  v.history = occ.history(T0, T0 + 600000, 60);
  // The real tiles.js against a canvas that records every call.
  const drawings = [], ctx = new Proxy({}, { get: (o, k) => o[k] || (k === 'measureText' ? () => ({ width: 50 }) : (...a) => drawings.push([k, ...a])), set: (o, k, val) => (o[k] = val, true) });
  const canvas = { style: {}, getContext: () => ctx, getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }), addEventListener() {}, setPointerCapture() {} };
  const scope = { window: { DV, devicePixelRatio: 1, localStorage: { getItem() {}, setItem() {} } }, console, getComputedStyle: () => ({ getPropertyValue: n => n }), requestAnimationFrame: () => 1, fetch: () => Promise.reject(new Error('static')) };
  vm.createContext(scope);
  for (const f of ['regions.js', 'overrides.js', 'image-cache.js', 'tiles.js']) vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../viewer/js', f), 'utf8'), scope);
  const map = DV.createMap(canvas, {});
  map.setModel(m); map.resize(); map.centerWorld(300, 300, 4);
  map.set({ showOccupancy: true, mode: 'heat' });
  map.setOccupancy(v); map.flush();
  const fills = drawings.filter(d => d[0] === 'fill').length, labels = drawings.filter(d => d[0] === 'fillText').map(d => d[1]);
  assert.ok(fills > 10, `fills ${fills}`);
  assert.ok(labels.some(l => /^Alpha \d+%/.test(l)), labels.join(' | '));
  assert.ok(drawings.some(d => d[0] === 'arc'));
});

test('the display view carries distributions, trails and an area ranking as plain data', () => {
  const m = simulate([{ name: 'Alpha', join: 0, leave: 600, at: () => [300, 300] }], 600, 4);
  const occ = DV.occupancy.build(m, {});
  const v = DV.occupancy.view(occ, { cursor: T0 + 400000, area: { x: 300, z: 300, r: 64 } });
  const h = occ.history(T0, T0 + 600000, 60);
  assert.equal(v.now.length, 1);
  assert.ok(v.now[0].cells.length >= 3 && v.now[0].cells.length % 3 === 0);
  assert.equal(v.area.ranked[0].name, 'Alpha');
  assert.equal(h[0].name, 'Alpha');
  assert.ok(h[0].strip.length > 10 && h[0].cells.length > 0);
  assert.doesNotThrow(() => JSON.stringify(v));
});
