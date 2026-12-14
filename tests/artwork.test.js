// Checks of the cover analysis in dist/artwork.js (letterbox trimming, palette) and the pure parts of
// dist/viz.js (band layout, style names). Run: node tests/artwork.test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const store = new Map();
const ctx = {
  window: {}, localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) },
  document: { addEventListener() {} }, setTimeout, clearTimeout, Math, JSON, Map, Float32Array, Uint8Array, Image: class {}, devicePixelRatio: 1,
};
ctx.window = ctx;
vm.createContext(ctx);
for (const f of ['artwork.js', 'viz.js']) vm.runInContext(fs.readFileSync(`${__dirname}/../dist/${f}`, 'utf8'), ctx, { filename: f });
const { _test: { trimEdges, paletteOf }, color } = ctx.FrostArt;

// an RGBA image W×H filled by f(x, y) → [r, g, b]
function img(W, H, f) { const d = new Uint8ClampedArray(W * H * 4); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const [r, g, b] = f(x, y); d.set([r, g, b, 255], (y * W + x) * 4); } return d; }
const noisy = (x, y) => [(x * 37 + y * 91) % 200 + 30, (x * 53 + y * 17) % 180 + 40, (x * 11 + y * 73) % 160 + 50];

// 1. a 4:3 frame (96×72) with 9-row black bars top and bottom: the bars are found and cut
{
  const W = 96, H = 72, d = img(W, H, (x, y) => (y < 9 || y >= H - 9 ? [0, 0, 0] : noisy(x, y)));
  const c = trimEdges(d, W, H);
  assert(c, 'letterbox found');
  assert(Math.abs(c[0] - 9 / 72) < 0.02 && Math.abs(c[2] - 9 / 72) < 0.02, `top/bottom ${c}`);
  assert.strictEqual(c[1], 0); assert.strictEqual(c[3], 0);
}
// 2. a square cover with a plain designed border is never trimmed
{
  const W = 96, d = img(W, W, (x, y) => (y < 8 || y >= W - 8 || x < 8 || x >= W - 8 ? [245, 210, 170] : noisy(x, y)));
  assert.strictEqual(trimEdges(d, W, W), null);
}
// 3. a 16:9 frame with no bars stays whole; a bar on one side only is picture, not letterbox
{
  const W = 96, H = 54;
  assert.strictEqual(trimEdges(img(W, H, noisy), W, H), null);
  assert.strictEqual(trimEdges(img(W, H, (x, y) => (y < 10 ? [0, 0, 0] : noisy(x, y))), W, H), null);
}
// 4. palette: a red cover with a blue patch gives red first, blue second; a grey cover gives none
{
  const W = 60, H = 60, d = img(W, H, (x, y) => (x > 40 ? [40, 90, 220] : [210, 40, 50]));
  const p = paletteOf(d, W, H, null), a = color.hsl(color.parse(p.a)), b = color.hsl(color.parse(p.b));
  assert(a[0] < 0.05 || a[0] > 0.95, `primary is red: ${p.a}`);
  assert(b[0] > 0.55 && b[0] < 0.7, `secondary is blue: ${p.b}`);
  assert.strictEqual(paletteOf(img(W, H, (x, y) => { const v = (x * 4 + y) % 255; return [v, v, v]; }), W, H, null), null);
}
// 5. colour helpers round-trip and contrast is WCAG's
{
  for (const c of [[125, 211, 252], [4, 17, 29], [250, 30, 90]]) { const back = color.rgb(color.hsl(c)); back.forEach((v, i) => assert(Math.abs(v - c[i]) <= 1, `${c} → ${back}`)); }
  assert(Math.abs(color.contrast([0, 0, 0], [255, 255, 255]) - 21) < 0.01);
}
// 6. visualizer: silence gives flat bands, a tone lifts only its own region; retired 'art' maps to Crystal
{
  const V = ctx.FrostViz, quiet = V.bins(new Uint8Array(1024), 32);
  assert(quiet.every(v => v === 0), 'silence is flat');
  const f = new Uint8Array(1024); for (let k = 20; k < 24; k++) f[k] = 255;
  const b = V.bins(f, 32), top = b.indexOf(Math.max(...b));
  assert(b[top] > 0.5 && b[0] === 0 && b[31] === 0, `tone stays local: ${Array.from(b).map(v => v.toFixed(1))}`);
  assert.strictEqual(V.modeOf('art'), 'crystal'); assert.strictEqual(V.modeOf('nope'), 'bars');
  for (const [m] of V.MODES) assert(V.KIND[m], `${m} has a place`);
}
// 7. every style draws on a stand-in canvas: silence, a loud song, reduced motion, small and huge sizes.
// Every coordinate handed to the canvas must be finite (a NaN or an infinity means a point projected
// from behind the camera or a division by zero), and the 3D camera never sees a point behind itself.
{
  const bad = [];
  let cur = '';
  const finite = (name, args) => { for (const v of args) if (typeof v === 'number' && !Number.isFinite(v)) bad.push(`${cur}: ${name}(${args.join(',')})`); };
  const grad = () => ({ addColorStop() {} });
  class Path2D { constructor() { return new Proxy({}, { get: (_, k) => (...a) => finite(`path.${String(k)}`, a) }); } }
  const g2d = () => new Proxy({ globalAlpha: 1, globalCompositeOperation: 'source-over' }, {
    get: (o, k) => k in o ? o[k] : k === 'measureText' ? s => ({ width: String(s).length * 7 }) : k.startsWith('create') ? (...a) => { finite(k, a); return grad(); } : (...a) => finite(String(k), a),
    set: (o, k, v) => { o[k] = v; return true; },
  });
  ctx.Path2D = Path2D;
  ctx.document.createElement = () => ({ width: 0, height: 0, getContext: g2d });
  const V = ctx.FrostViz, loud = new Uint8Array(1024).map((_, i) => 255 - (i >> 2)), wave = new Uint8Array(1024).map((_, i) => 128 + Math.round(100 * Math.sin(i / 9)));
  for (const [m] of V.MODES) {
    for (const [cw, ch] of [[320, 120], [1920, 1080], [1, 1]]) {
      for (const calm of [false, true]) {
        cur = `${m} ${cw}x${ch}${calm ? ' calm' : ''}`;
        const canvas = { clientWidth: cw, clientHeight: ch, width: 0, height: 0, getContext: g2d };
        let t = 1000, e;
        for (let f = 0; f < 90; f++) { t += 16.7; e = V.draw(canvas, { mode: m, freq: f < 20 ? new Uint8Array(1024) : loud, wave, t, dpr: 1, calm, colors: V.FROST }); }
        assert(Number.isFinite(e.level), `${m} level`);
        if (cw > 1 && !calm && m !== 'vinyl') assert(e.bass > 0.2, `${m} responds to a loud signal: ${e.bass}`);
      }
    }
  }
  assert.deepStrictEqual(bad.slice(0, 5), [], 'all canvas coordinates are finite');
  const { project, history, mirrorIdx } = V._test, cam = { cx: 100, hy: 50, zn: 2, f: 300, camY: 1 };
  assert.deepStrictEqual(Array.from(project(cam, 0, 1, 0).slice(0, 2)), [100, 50], 'a point at eye height in the middle lands on the horizon centre');
  assert(project(cam, 0, 0, 10)[1] < project(cam, 0, 0, 1)[1], 'the floor rises towards the horizon with depth');
  assert.deepStrictEqual([0, 3, 4, 7].map(j => mirrorIdx(j, 4)), [3, 0, 0, 3], 'lows in the middle, highs at the edges');
  const st = {}, a = new Float32Array([1, 2]);
  history(st, a, 0.01, 5, 0.05, false); history(st, new Float32Array([3, 4]), 0.06, 5, 0.05, false);
  assert.deepStrictEqual(Array.from(st.h3[0]), [3, 4], 'row 0 is live'); assert.deepStrictEqual(Array.from(st.h3[1]), [1, 2], 'older rows keep the past');
  history(st, a, 1, 5, 0.05, false); assert.strictEqual(st.h3.length, 5, 'history is bounded');
}
console.log('artwork + viz: all checks passed');
