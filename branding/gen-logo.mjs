// Frost logo generator: an eighth note cut from ice.
// node branding/gen-logo.mjs  ->  branding/*.svg (rasterised to PNG by render.mjs in WebView2)
// One silhouette for every asset; detail is added or removed per size, never the shape.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = path.dirname(fileURLToPath(import.meta.url));

function rng(seed) {
  return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}

// ---------------------------------------------------------------- silhouette (1024 box)
const HEAD = { cx: 410, cy: 730, rx: 170, ry: 122, rot: -24 };
const STEM_R = 572;
const stemPoly = w => [[STEM_R - w, 190], [STEM_R, 166], [STEM_R, 700], [STEM_R - w, 700]];
// the flag: from the stem top, out and down to a curled tip, then back along the inside
const FLAG = { start: [STEM_R, 168], segs: [[[590, 266], [692, 298], [744, 390]], [[792, 474], [778, 564], [734, 626]], [[750, 558], [736, 494], [692, 454]], [[656, 422], [614, 408], [STEM_R, 396]]] };
const flagD = () => `M ${FLAG.start.join(' ')} ` + FLAG.segs.map(s => `C ${s.map(p => p.join(' ')).join(', ')}`).join(' ') + ' Z';
function flagPoly() {
  const pts = []; let p0 = FLAG.start;
  for (const [c1, c2, p3] of FLAG.segs) {
    for (let i = 1; i <= 24; i++) {
      const t = i / 24, u = 1 - t;
      pts.push([u * u * u * p0[0] + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t * t * t * p3[0], u * u * u * p0[1] + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t * t * t * p3[1]]);
    }
    p0 = p3;
  }
  return [FLAG.start, ...pts];
}
function inPoly(x, y, poly) {
  let ins = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) ins = !ins;
  }
  return ins;
}
function inHead(x, y) {
  const a = HEAD.rot * Math.PI / 180, dx = x - HEAD.cx, dy = y - HEAD.cy;
  const u = dx * Math.cos(a) + dy * Math.sin(a), v = -dx * Math.sin(a) + dy * Math.cos(a);
  return (u / HEAD.rx) ** 2 + (v / HEAD.ry) ** 2 <= 1;
}
function makeShape(stemW) {
  const stem = stemPoly(stemW), flag = flagPoly();
  const inside = (x, y) => inHead(x, y) || inPoly(x, y, stem) || inPoly(x, y, flag);
  // distance to the edge (px) on a 4 px grid, two-pass chamfer
  const S = 4, N = 1024 / S, D = new Float32Array(N * N);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) D[j * N + i] = inside(i * S + 2, j * S + 2) ? 1e9 : 0;
  const k = (i, j) => j * N + i;
  for (let j = 1; j < N; j++) for (let i = 1; i < N - 1; i++) D[k(i, j)] = Math.min(D[k(i, j)], D[k(i - 1, j)] + S, D[k(i, j - 1)] + S, D[k(i - 1, j - 1)] + S * 1.414, D[k(i + 1, j - 1)] + S * 1.414);
  for (let j = N - 2; j >= 0; j--) for (let i = N - 2; i > 0; i--) D[k(i, j)] = Math.min(D[k(i, j)], D[k(i + 1, j)] + S, D[k(i, j + 1)] + S, D[k(i + 1, j + 1)] + S * 1.414, D[k(i - 1, j + 1)] + S * 1.414);
  const dist = (x, y) => { const i = Math.max(0, Math.min(N - 1, Math.round(x / S))), j = Math.max(0, Math.min(N - 1, Math.round(y / S))); return D[k(i, j)]; };
  const a = HEAD.rot;
  const svg = (attrs) => `<ellipse cx="${HEAD.cx}" cy="${HEAD.cy}" rx="${HEAD.rx}" ry="${HEAD.ry}" transform="rotate(${a} ${HEAD.cx} ${HEAD.cy})" ${attrs}/>` +
    `<polygon points="${stem.map(p => p.join(',')).join(' ')}" ${attrs}/><path d="${flagD()}" ${attrs}/>`;
  return { inside, dist, svg };
}

// ---------------------------------------------------------------- ice shading
const RAMP = [[0, [7, 22, 52]], [0.32, [22, 70, 142]], [0.55, [52, 150, 222]], [0.76, [150, 226, 255]], [0.9, [214, 246, 255]], [1, [250, 254, 255]]];
function ramp(t) {
  t = Math.max(0, Math.min(1, t));
  for (let i = 1; i < RAMP.length; i++) if (t <= RAMP[i][0]) {
    const [t0, c0] = RAMP[i - 1], [t1, c1] = RAMP[i], f = (t - t0) / (t1 - t0);
    return `rgb(${c0.map((c, k) => Math.round(c + (c1[k] - c) * f)).join(',')})`;
  }
  return 'rgb(250,254,255)';
}
const L = (() => { const v = [-0.55, -0.8, 0.95], n = Math.hypot(...v); return v.map(x => x / n); })();

function facets(shape, spacing, seed, relief) {
  const r = rng(seed), pts = [];
  const cols = Math.ceil(1024 / spacing) + 2;
  for (let j = 0; j < cols; j++) {
    const row = [];
    for (let i = 0; i < cols; i++) {
      const x = (i - 0.5) * spacing + (r() - 0.5) * spacing * 0.8, y = (j - 0.5) * spacing + (r() - 0.5) * spacing * 0.8;
      const d = shape.dist(x, y);
      const z = relief * Math.pow(Math.min(1, d / (spacing * 1.25)), 0.75) + (r() - 0.5) * relief * 0.2;
      row.push([x, y, z, d]);
    }
    pts.push(row);
  }
  const out = [];
  const tri = (a, b, c) => {
    const cx = (a[0] + b[0] + c[0]) / 3, cy = (a[1] + b[1] + c[1]) / 3;
    if (Math.max(a[3], b[3], c[3]) <= 0 && !shape.inside(cx, cy)) return;
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    if (nz < 0) { nx = -nx; ny = -ny; nz = -nz; }
    const n = Math.hypot(nx, ny, nz) || 1, s = (nx * L[0] + ny * L[1] + nz * L[2]) / n;
    let t = 0.24 + 0.76 * ((s - 0.35) / 0.62) + (r() - 0.5) * 0.07;   // a raised floor: clear ice, never black
    const dc = shape.dist(cx, cy);
    if (dc < spacing * 0.35) t = t * 0.55 + 0.42;              // frozen rim catches the light
    if (s > 0.93) t = Math.max(t, 0.96);                        // specular planes
    out.push(`<polygon points="${[a, b, c].map(p => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ')}" fill="${ramp(t)}"/>`);
  };
  for (let j = 0; j < cols - 1; j++) for (let i = 0; i < cols - 1; i++) {
    const p = pts[j][i], q = pts[j][i + 1], s = pts[j + 1][i], u = pts[j + 1][i + 1];
    if (r() < 0.5) { tri(p, q, u); tri(p, u, s); } else { tri(p, q, s); tri(q, u, s); }
  }
  return out.join('');
}

// frost ferns: ice crystals branch at 60 degrees
function dendrites(shape, seed) {
  const r = rng(seed), segs = [];
  const grow = (x, y, ang, len, w, depth) => {
    const steps = Math.max(2, Math.round(len / 14));
    let px = x, py = y;
    for (let s = 1; s <= steps; s++) {
      const nx = px + Math.cos(ang) * len / steps, ny = py + Math.sin(ang) * len / steps;
      if (!shape.inside(nx, ny)) break;
      segs.push(`M${px.toFixed(1)} ${py.toFixed(1)}L${nx.toFixed(1)} ${ny.toFixed(1)}`);
      if (depth > 0 && s % 2 === 0) {
        const side = r() < 0.5 ? 1 : -1, sub = len * (0.32 + r() * 0.12) * (1 - s / steps * 0.5);
        grow(nx, ny, ang + side * Math.PI / 3, sub, w * 0.65, depth - 1);
        if (r() < 0.55) grow(nx, ny, ang - side * Math.PI / 3, sub * 0.8, w * 0.65, depth - 1);
      }
      px = nx; py = ny;
    }
  };
  const seeds = [[268, 770, -0.35, 150], [330, 840, -0.9, 120], [500, 640, -1.25, 110], [540, 520, -1.62, 170], [520, 330, -1.4, 110], [640, 330, 0.55, 120], [720, 520, 1.2, 90], [470, 700, 0.15, 90]];
  for (const [x, y, a, l] of seeds) grow(x, y, a, l, 2, 2);
  return segs.join('');
}

// small ice crystals growing out of the edge
function shards(list, light, dark) {
  return list.map(([x, y, deg, len, w]) => {
    const a = deg * Math.PI / 180, px = -Math.sin(a), py = Math.cos(a);
    const b1 = [x + px * w, y + py * w], b2 = [x - px * w, y - py * w], tip = [x + Math.cos(a) * len, y + Math.sin(a) * len], back = [x - Math.cos(a) * 10, y - Math.sin(a) * 10];
    const P = pts => pts.map(p => p.map(v => v.toFixed(1)).join(',')).join(' ');
    return `<polygon points="${P([back, b1, tip])}" fill="${light}"/><polygon points="${P([back, tip, b2])}" fill="${dark}"/><polyline points="${P([b1, tip, b2])}" fill="none" stroke="rgba(235,250,255,.7)" stroke-width="1.6" stroke-linejoin="round"/>`;
  }).join('');
}
const SHARDS = [[262, 794, 200, 28, 13], [282, 826, 222, 18, 9], [516, 192, 240, 24, 11], [736, 622, 100, 24, 11], [764, 472, 10, 16, 8]];

const glint = (x, y, s, o = 1) => `<g opacity="${o}" filter="url(#soft)"><path d="M${x} ${y - s}L${x + s * 0.16} ${y - s * 0.16}L${x + s} ${y}L${x + s * 0.16} ${y + s * 0.16}L${x} ${y + s}L${x - s * 0.16} ${y + s * 0.16}L${x - s} ${y}L${x - s * 0.16} ${y - s * 0.16}Z" fill="#fff"/></g>`;

// ---------------------------------------------------------------- one note, three levels of detail
function note({ level, stemW = 60 }) {
  const shape = makeShape(stemW), full = level === 'full';
  const spacing = full ? 58 : 150, relief = full ? 64 : 120;
  return `
  <g>
    ${shape.svg(`fill="none" stroke="url(#rim)" stroke-width="${full ? 10 : 30}" stroke-linejoin="round"`)}
    <g clip-path="url(#noteClip)">
      <rect width="1024" height="1024" fill="url(#base)"/>
      <g opacity="${full ? 0.8 : 1}">${facets(shape, spacing, full ? 11 : 5, relief)}</g>
      ${full ? `<g stroke="rgba(225,247,255,.16)" stroke-width="1.1" fill="none">${facets(shape, spacing, 11, relief).replace(/fill="[^"]+"/g, 'fill="none"')}</g>` : ''}
      ${full ? `<rect width="1024" height="1024" filter="url(#frostCloud)" opacity=".42"/><rect width="1024" height="1024" filter="url(#frostGrain)" opacity=".5"/>
      <path d="${dendrites(shape, 3)}" stroke="rgba(240,252,255,.42)" stroke-width="1.5" stroke-linecap="round" fill="none"/>` : ''}
      <g filter="url(#blur18)" opacity="${full ? 0.75 : 0.5}">
        <path d="M ${STEM_R - stemW + 14} 240 L ${STEM_R - stemW + 26} 236 L ${STEM_R - stemW + 30} 600 L ${STEM_R - stemW + 16} 610 Z" fill="#fff"/>
        <ellipse cx="350" cy="690" rx="70" ry="20" transform="rotate(-30 350 690)" fill="#fff"/>
        <path d="M 600 230 C 640 270, 690 300, 715 350" stroke="#fff" stroke-width="12" fill="none" stroke-linecap="round"/>
      </g>
    </g>
    ${full ? shards(SHARDS, '#cdefff', '#4f9fdc') : ''}
    ${full ? glint(STEM_R - stemW + 22, 250, 30, 0.95) + glint(326, 682, 22, 0.85) + glint(700, 330, 16, 0.7) : ''}
  </g>`;
}

const defs = (stemW, extra = '') => `<defs>
  <clipPath id="noteClip">${makeShape(stemW).svg('')}</clipPath>
  <linearGradient id="base" x1="0.15" y1="0.1" x2="0.85" y2="0.95"><stop offset="0" stop-color="#9fe6ff"/><stop offset=".45" stop-color="#2f86d6"/><stop offset="1" stop-color="#0b2a66"/></linearGradient>
  <linearGradient id="rim" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f4fdff"/><stop offset=".5" stop-color="#9fe2ff"/><stop offset="1" stop-color="#4c8fd6"/></linearGradient>
  <filter id="frostGrain" x="0" y="0" width="1" height="1"><feTurbulence type="fractalNoise" baseFrequency=".85" numOctaves="2" seed="7"/><feColorMatrix values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  3.2 0 0 0 -1.75"/></filter>
  <filter id="frostCloud" x="0" y="0" width="1" height="1"><feTurbulence type="fractalNoise" baseFrequency=".011" numOctaves="4" seed="19"/><feColorMatrix values="0 0 0 0 .92  0 0 0 0 .98  0 0 0 0 1  2.4 0 0 0 -1.05"/></filter>
  <filter id="blur18" x="-.5" y="-.5" width="2" height="2"><feGaussianBlur stdDeviation="9"/></filter>
  <filter id="soft" x="-1" y="-1" width="3" height="3"><feGaussianBlur stdDeviation="1.2" result="b"/><feGaussianBlur stdDeviation="7" in="SourceGraphic" result="g"/><feMerge><feMergeNode in="g"/><feMergeNode in="b"/></feMerge></filter>
  <filter id="glow" x="-.5" y="-.5" width="2" height="2"><feGaussianBlur stdDeviation="60"/></filter>
  <filter id="shadow" x="-.5" y="-.5" width="2" height="2"><feGaussianBlur stdDeviation="22"/></filter>
  ${extra}
</defs>`;

// the note's box is about x 247..790, y 166..861: centre it
const center = (s, cx = 512, cy = 512) => `translate(${cx} ${cy}) scale(${s}) translate(-518 -513)`;

const tile = (inset, radius) => `
  <linearGradient id="tileBg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#102552"/><stop offset=".55" stop-color="#081634"/><stop offset="1" stop-color="#040a1d"/></linearGradient>
  <radialGradient id="aurora" cx=".78" cy=".12" r=".6"><stop offset="0" stop-color="#8f7bff" stop-opacity=".35"/><stop offset="1" stop-color="#8f7bff" stop-opacity="0"/></radialGradient>
  <linearGradient id="tileEdge" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#bfe9ff" stop-opacity=".55"/><stop offset=".3" stop-color="#bfe9ff" stop-opacity=".08"/><stop offset="1" stop-color="#bfe9ff" stop-opacity=".02"/></linearGradient>
  <clipPath id="tileClip"><rect x="${inset}" y="${inset}" width="${1024 - 2 * inset}" height="${1024 - 2 * inset}" rx="${radius}"/></clipPath>`;
const tileBody = (inset, radius) => `
  <g clip-path="url(#tileClip)">
    <rect width="1024" height="1024" fill="url(#tileBg)"/>
    <rect width="1024" height="1024" fill="url(#aurora)"/>
    <circle cx="512" cy="540" r="300" fill="#4fc3ff" opacity=".28" filter="url(#glow)"/>
  </g>
  <rect x="${inset + 2}" y="${inset + 2}" width="${1024 - 2 * inset - 4}" height="${1024 - 2 * inset - 4}" rx="${radius - 2}" fill="none" stroke="url(#tileEdge)" stroke-width="4"/>`;

const svgDoc = (w, h, body) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${body}</svg>`;

// 1. application icon: the detailed note on a midnight-navy tile
const icon = svgDoc(1024, 1024, defs(60, tile(40, 210)) + tileBody(40, 210) +
  `<ellipse cx="500" cy="850" rx="210" ry="26" fill="#01040c" opacity=".35" filter="url(#shadow)"/><g transform="${center(0.9, 512, 515)}">${note({ level: 'full' })}</g>`);
// 2. transparent logo: the same note alone
const mark = svgDoc(1024, 1024, defs(60) + `<g transform="${center(1.08)}">${note({ level: 'full' })}</g>`);
// 3. small icon: big facets, a bold rim, a slightly heavier stem; no texture, ferns, shards or glints
const small = svgDoc(1024, 1024, defs(76, tile(16, 200)) + tileBody(16, 200) + `<g transform="${center(1.02, 512, 516)}">${note({ level: 'small', stemW: 76 })}</g>`);
// 3b. small transparent mark: the simplified note alone, for the app's own 24-48 px logo spots
const smallMark = svgDoc(1024, 1024, defs(76) + `<g transform="${center(1.08)}">${note({ level: 'small', stemW: 76 })}</g>`);
// 4. wordmark: the note and "Frost" in the same ice
const word = svgDoc(1840, 760, defs(60, `
  <linearGradient id="txt" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f6feff"/><stop offset=".48" stop-color="#bdeeff"/><stop offset=".52" stop-color="#8fd8ff"/><stop offset="1" stop-color="#3f93dc"/></linearGradient>
  <clipPath id="txtClip"><text x="760" y="540" font-family="Segoe UI Variable Display, Segoe UI, sans-serif" font-weight="600" font-size="400" letter-spacing="-6">Frost</text></clipPath>`) +
  `<g transform="translate(380 380) scale(.72) translate(-518 -513)">${note({ level: 'full' })}</g>
   <text x="760" y="540" font-family="Segoe UI Variable Display, Segoe UI, sans-serif" font-weight="600" font-size="400" letter-spacing="-6" fill="none" stroke="#9fe2ff" stroke-opacity=".55" stroke-width="10" stroke-linejoin="round">Frost</text>
   <text x="760" y="540" font-family="Segoe UI Variable Display, Segoe UI, sans-serif" font-weight="600" font-size="400" letter-spacing="-6" fill="url(#txt)">Frost</text>
   <g clip-path="url(#txtClip)"><rect width="2400" height="760" filter="url(#frostCloud)" opacity=".35"/><rect width="2400" height="760" filter="url(#frostGrain)" opacity=".35"/>
     <path d="M 780 300 L 1960 260" stroke="#fff" stroke-width="16" opacity=".55" filter="url(#blur18)"/></g>`);

for (const [n, s] of Object.entries({ 'frost-icon': icon, 'frost-logo': mark, 'frost-icon-small': small, 'frost-logo-small': smallMark, 'frost-wordmark': word })) {
  fs.writeFileSync(path.join(OUT, `${n}.svg`), s);
  console.log(n, (s.length / 1024).toFixed(0) + ' KB');
}
