'use strict';
/* Frost visualizer. Draws the analyser data of the audio that is actually playing (frequency bytes 0..255,
   waveform bytes centred on 128); shared by the main window and the floating mini player.
   It never invents a signal: with no data, or silence, every style settles to rest.

   One pipeline feeds every style: log-spaced bands → per-band bass / mid / treble response → a slow
   automatic gain (quiet songs still fill the space, silence stays flat) → smoothing with a fast attack and
   a slower release. Each canvas keeps its own state, so a song change never resets a style, and a style
   change crossfades from the last frame instead of cutting. */
(function (root) {
  const MODES = [
    ['bars', 'Spectrum'], ['wave', 'Waveform'], ['spectrum', 'Aurora'], ['circle', 'Halo'],
    ['crystal', 'Crystal'], ['ambient', 'Nebula'], ['vinyl', 'Vinyl record'],
    ['skyline', 'Skyline 3D'], ['terrain', 'Landscape 3D'], ['tunnel', 'Tunnel 3D'],
  ];
  // where a style lives: a band along the bottom, a square stage, or a field that fills the background
  const KIND = { bars: 'band', wave: 'band', spectrum: 'band', circle: 'stage', crystal: 'stage', vinyl: 'stage', ambient: 'field', skyline: 'field', terrain: 'field', tunnel: 'stage' };
  const LEGACY = { art: 'crystal' };   // 'Artwork pulse' was retired: it barely showed and drew nothing beside the lyrics
  const modeOf = m => (KIND[m] ? m : LEGACY[m] || 'bars');
  const TAU = Math.PI * 2;
  const FROST = { a: [125, 211, 252], b: [167, 139, 250], c: [224, 242, 254] };
  const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
  const ease = p => 1 - Math.pow(1 - clamp(p, 0, 1), 3);
  const rgba = (c, a) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${clamp(a, 0, 1).toFixed(3)})`;
  const mix = (x, y, t) => [x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t];

  // ---------------------------------------------------------------- signal
  // log-spaced bands from ~35 Hz to ~17 kHz; narrow low bands interpolate between bins instead of repeating one
  function bins(freq, n) {
    const out = new Float32Array(n);
    if (!freq || !freq.length) return out;
    const lo = 1.5, hi = freq.length * 0.72, r = hi / lo;
    for (let i = 0; i < n; i++) {
      const a = lo * Math.pow(r, i / n), b = lo * Math.pow(r, (i + 1) / n);
      if (b - a < 1) {
        const c = (a + b) / 2, k = Math.floor(c), f = c - k;
        out[i] = ((freq[k] || 0) * (1 - f) + (freq[k + 1] || 0) * f) / 255;
      } else {
        let s = 0, m = 0;
        for (let k = Math.floor(a); k < Math.ceil(b) && k < freq.length; k++) { s += freq[k]; m++; }
        out[i] = m ? s / m / 255 : 0;
      }
    }
    return out;
  }
  function energy(freq) {
    if (!freq || !freq.length) return { bass: 0, mid: 0, treble: 0, level: 0 };
    const n = freq.length, avg = (a, b) => { let s = 0; for (let i = a; i < b; i++) s += freq[i]; return s / Math.max(1, b - a) / 255; };
    const bass = avg(1, Math.max(2, Math.floor(n * 0.03))), mid = avg(Math.floor(n * 0.03), Math.floor(n * 0.2)), treble = avg(Math.floor(n * 0.2), Math.floor(n * 0.6));
    return { bass, mid, treble, level: bass * 0.5 + mid * 0.35 + treble * 0.15 };
  }
  // how much of each response applies at position x (0 = lowest band, 1 = highest), blended across the crossovers
  function response(x, o) {
    const rb = o.bass == null ? 1 : o.bass, rm = o.mid == null ? 1 : o.mid, rt = o.treble == null ? 1 : o.treble;
    const s = (e0, e1, v) => clamp((v - e0) / (e1 - e0), 0, 1);
    const toMid = s(0.16, 0.3, x), toTreble = s(0.52, 0.66, x);
    return rb * (1 - toMid) + rm * toMid * (1 - toTreble) + rt * toTreble;
  }
  const states = new WeakMap();
  function stateOf(canvas) {
    let st = states.get(canvas);
    if (!st) { st = { mode: '', bands: null, peaks: null, e: { bass: 0, mid: 0, treble: 0, level: 0 }, peakLv: 0.35, waveLv: 0.1, last: 0, phase: 0, parts: [], hist: [], wv: null, fade: null, art: null, bassAvg: 0 }; states.set(canvas, st); }
    return st;
  }
  // bands for this frame: shaped, gain-normalised and smoothed in place (st.bands), energies in st.e
  function analyse(st, o, n, dt) {
    const raw = bins(o.freq, n);
    if (!st.bands || st.bands.length !== n) { st.bands = new Float32Array(n); st.peaks = new Float32Array(n); }
    let mx = 0;
    for (let i = 0; i < n; i++) if (raw[i] > mx) mx = raw[i];
    // the gain follows the loudest recent band and falls back slowly: a quiet passage is not blown up at once
    st.peakLv = Math.max(mx, st.peakLv - dt * 0.12);
    const gain = Math.min(1.7, 0.9 / Math.max(0.42, st.peakLv)), k = o.intensity || 1;
    const calm = o.calm ? 0.5 : 1;
    const att = 1 - Math.pow(1 - 0.55 * calm, dt * 60), rel = 1 - Math.pow(1 - 0.13 * calm, dt * 60);
    for (let i = 0; i < n; i++) {
      const target = clamp(raw[i] * gain * k * response(i / Math.max(1, n - 1), o), 0, 1.1), b = st.bands[i];
      st.bands[i] = b + (target - b) * (target > b ? att : rel);
      st.peaks[i] = Math.max(st.bands[i], st.peaks[i] - dt * 0.45);
    }
    const avg = (a, b) => { let s = 0; for (let i = a; i < b; i++) s += st.bands[i]; return s / Math.max(1, b - a); };
    const e = { bass: avg(0, Math.max(1, Math.round(n * 0.16))), mid: avg(Math.round(n * 0.16), Math.round(n * 0.55)), treble: avg(Math.round(n * 0.55), n) };
    for (const key of ['bass', 'mid', 'treble']) { const v = st.e[key]; st.e[key] = v + (e[key] - v) * (e[key] > v ? att : rel); }
    st.e.level = st.e.bass * 0.5 + st.e.mid * 0.35 + st.e.treble * 0.15;
    st.bassAvg += (st.e.bass - st.bassAvg) * Math.min(1, dt * 2.5);
    return st.bands;
  }
  // smooth curve through points (midpoint quadratic): no corners, no overshoot
  function curve(path, pts, closed) {
    const n = pts.length;
    if (n < 2) return;
    if (closed) {
      const m0 = [(pts[n - 1][0] + pts[0][0]) / 2, (pts[n - 1][1] + pts[0][1]) / 2];
      path.moveTo(m0[0], m0[1]);
      for (let i = 0; i < n; i++) { const p = pts[i], q = pts[(i + 1) % n]; path.quadraticCurveTo(p[0], p[1], (p[0] + q[0]) / 2, (p[1] + q[1]) / 2); }
      path.closePath();
    } else {
      path.lineTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < n - 1; i++) { const p = pts[i], q = pts[i + 1]; path.quadraticCurveTo(p[0], p[1], (p[0] + q[0]) / 2, (p[1] + q[1]) / 2); }
      path.lineTo(pts[n - 1][0], pts[n - 1][1]);
    }
  }
  // soft light dots, pre-rendered per colour (drawImage is far cheaper than a blur per particle)
  const sprites = new Map();
  function sprite(c) {
    const key = c.map(v => v >> 3).join();
    let s = sprites.get(key);
    if (!s) {
      if (sprites.size > 48) sprites.delete(sprites.keys().next().value);
      s = document.createElement('canvas'); s.width = s.height = 64;
      const g = s.getContext('2d'), gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
      gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.18, rgba(mix(c, [255, 255, 255], 0.5), 0.9)); gr.addColorStop(0.45, rgba(c, 0.35)); gr.addColorStop(1, rgba(c, 0));
      g.fillStyle = gr; g.fillRect(0, 0, 64, 64); sprites.set(key, s);
    }
    return s;
  }

  // ---------------------------------------------------------------- artwork (vinyl label, halo centre)
  const images = new Map();
  function image(url) {
    if (!url) return null;
    let im = images.get(url);
    if (!im) {
      if (images.size > 24) images.delete(images.keys().next().value);   // bounded: a few covers at most
      im = new Image(); im.decoding = 'async'; im.crossOrigin = 'anonymous'; im.src = url; images.set(url, im);
    }
    return im.complete && im.naturalWidth ? im : null;
  }
  // draws a cover into a square, cropped to its real picture (letterbox bars removed, see artwork.js)
  function drawCover(g, im, url, x, y, size) {
    const cr = root.FrostArt && root.FrostArt.cropOf(url);
    let sx = 0, sy = 0, sw = im.naturalWidth, sh = im.naturalHeight;
    if (cr) { sx = cr[3] * sw; sy = cr[0] * sh; sw *= 1 - cr[1] - cr[3]; sh *= 1 - cr[0] - cr[2]; }
    const s = Math.min(sw, sh);
    g.drawImage(im, sx + (sw - s) / 2, sy + (sh - s) / 2, s, s, x, y, size, size);
  }
  // the current cover, crossfading from the last one when the song changes
  function artLayer(st, url, t) {
    const im = image(url);
    if (!st.art) st.art = { url: '', im: null, prev: null, prevUrl: '', t0: 0 };
    const a = st.art;
    if (url !== a.url && (im || !url)) { a.prev = a.im; a.prevUrl = a.url; a.im = im; a.url = url; a.t0 = t; }
    return { im: a.im, url: a.url, prev: a.prev, prevUrl: a.prevUrl, p: ease((t - a.t0) / 700) };
  }

  // ---------------------------------------------------------------- vinyl record
  // The disc (grooves, label, artwork) is drawn once into an offscreen canvas and only rotated per frame;
  // reflections and the tonearm are drawn on top and do not turn, which is what makes it read as a real record.
  const vinyl = new WeakMap();
  function seeded(n) { let x = n || 1; return () => { x = (x * 16807) % 2147483647; return x / 2147483647; }; }
  function bakeDisc(D, art, url, label, sub, col) {
    const c = document.createElement('canvas'); c.width = c.height = D;
    const g = c.getContext('2d'), R = D / 2, rnd = seeded(D + (label || '').length * 131);
    g.translate(R, R);
    const base = g.createRadialGradient(0, 0, R * 0.3, 0, 0, R);
    base.addColorStop(0, '#16161a'); base.addColorStop(0.7, '#0d0d10'); base.addColorStop(1, '#060608');
    g.fillStyle = base; g.beginPath(); g.arc(0, 0, R, 0, TAU); g.fill();
    // grooves: hundreds of fine rings, a few quiet bands between tracks
    const lab = R * 0.34, step = Math.max(1, D / 520);
    const bands = [0.52, 0.64, 0.75, 0.86].map(f => R * f);
    g.lineWidth = Math.max(0.6, step * 0.55);
    for (let r = lab + R * 0.05; r < R * 0.965; r += step) {
      const inBand = bands.some(b => Math.abs(r - b) < step * 2.5);
      g.strokeStyle = inBand ? 'rgba(0,0,0,.55)' : `rgba(255,255,255,${(0.025 + rnd() * 0.04).toFixed(3)})`;
      g.beginPath(); g.arc(0, 0, r, 0, TAU); g.stroke();
      // each groove is a lit ridge with a shadowed valley beside it, so the surface reads as cut, not printed
      if (!inBand) { g.strokeStyle = 'rgba(0,0,0,.32)'; g.beginPath(); g.arc(0, 0, r + step * 0.5, 0, TAU); g.stroke(); }
    }
    // the quiet bands between tracks sit lower: a bright outer edge where the light catches the step
    g.lineWidth = Math.max(0.6, step * 0.7);
    for (const b of bands) { g.strokeStyle = 'rgba(255,255,255,.09)'; g.beginPath(); g.arc(0, 0, b + step * 2.8, 0, TAU); g.stroke(); }
    // uneven pressing: faint arcs so the turning disc is visible, as on a real record under light
    for (let k = 0; k < 7; k++) {
      const r = lab + R * 0.08 + rnd() * R * 0.55, a = rnd() * TAU;
      g.strokeStyle = `rgba(255,255,255,${(0.05 + rnd() * 0.05).toFixed(3)})`; g.lineWidth = step * (1 + rnd() * 2);
      g.beginPath(); g.arc(0, 0, r, a, a + 0.5 + rnd() * 1.2); g.stroke();
    }
    g.strokeStyle = 'rgba(255,255,255,.12)'; g.lineWidth = step * 1.5; g.beginPath(); g.arc(0, 0, R * 0.985, 0, TAU); g.stroke();
    // label: the current cover, or a typographic label with the artist and title
    g.save(); g.beginPath(); g.arc(0, 0, lab, 0, TAU); g.clip();
    if (art) {
      drawCover(g, art, url, -lab, -lab, lab * 2);
      g.fillStyle = 'rgba(0,0,0,.12)'; g.fillRect(-lab, -lab, lab * 2, lab * 2);
    } else {
      const lg = g.createLinearGradient(-lab, -lab, lab, lab); lg.addColorStop(0, rgba(mix(col.a, [10, 20, 50], 0.55), 1)); lg.addColorStop(1, rgba(mix(col.b, [10, 10, 40], 0.6), 1));
      g.fillStyle = lg; g.fillRect(-lab, -lab, lab * 2, lab * 2);
      g.fillStyle = 'rgba(255,255,255,.92)'; g.textAlign = 'center'; g.textBaseline = 'middle';
      const fit = (txt, px, w) => { g.font = `600 ${px}px "Segoe UI Variable Display","Segoe UI",sans-serif`; while (g.measureText(txt).width > w && px > 8) { px -= 1; g.font = `600 ${px}px "Segoe UI Variable Display","Segoe UI",sans-serif`; } };
      const top = (label || 'FROST').toUpperCase().slice(0, 40); fit(top, lab * 0.2, lab * 1.5); g.fillText(top, 0, -lab * 0.42);
      if (sub) { g.globalAlpha = 0.75; fit(sub.slice(0, 48), lab * 0.13, lab * 1.4); g.fillText(sub.slice(0, 48), 0, lab * 0.45); g.globalAlpha = 1; }
    }
    // paper label: a soft vignette so it looks printed on a curved surface, then a raised edge
    const vg = g.createRadialGradient(-lab * 0.25, -lab * 0.3, lab * 0.2, 0, 0, lab);
    vg.addColorStop(0, 'rgba(255,255,255,.08)'); vg.addColorStop(0.7, 'rgba(0,0,0,0)'); vg.addColorStop(1, 'rgba(0,0,0,.28)');
    g.fillStyle = vg; g.fillRect(-lab, -lab, lab * 2, lab * 2);
    g.restore();
    const lip = g.createRadialGradient(0, 0, lab, 0, 0, lab + R * 0.04);
    lip.addColorStop(0, 'rgba(0,0,0,.55)'); lip.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = lip; g.beginPath(); g.arc(0, 0, lab + R * 0.04, 0, TAU); g.arc(0, 0, lab, 0, TAU, true); g.fill('evenodd');
    g.strokeStyle = 'rgba(255,255,255,.16)'; g.lineWidth = Math.max(1, step); g.beginPath(); g.arc(0, 0, lab - step * 0.5, Math.PI * 1.05, Math.PI * 1.75); g.stroke();
    g.fillStyle = '#d8d8dc'; g.beginPath(); g.arc(0, 0, R * 0.022, 0, TAU); g.fill();
    g.fillStyle = '#222'; g.beginPath(); g.arc(0, 0, R * 0.012, 0, TAU); g.fill();
    return c;
  }
  function drawVinyl(ctx, w, h, o, canvas, dpr, st, col, dt) {
    let vs = vinyl.get(canvas);
    if (!vs) { vs = { a: 0, arm: 0, key: '', disc: null, prev: null, t0: 0 }; vinyl.set(canvas, vs); }
    const t = o.t || 0;
    if (o.playing) vs.a = (vs.a + dt * ((o.rpm || 33.3) / 60) * TAU * (o.speed || 1)) % TAU;
    vs.arm += ((o.playing ? 1 : 0) - vs.arm) * Math.min(1, dt * 4);   // the arm swings over the record and back
    const light = o.light == null ? 0.6 : o.light, bg = o.bg || 'deck', sh = o.shadow == null ? 0.6 : o.shadow;
    // camera angle (degrees) from the 3D view: edges show thickness on the near side, reflections follow the yaw
    const tiltK = Math.sin(((o.camTilt || 0) * Math.PI) / 180), yawK = Math.sin(((o.camYaw || 0) * Math.PI) / 180);
    const deck = bg === 'deck';
    const box = Math.min(w, h) * (o.size || 0.9);
    const cx = w / 2 - (deck ? box * 0.06 : 0), cy = h / 2, R = deck ? box * 0.41 : box * 0.48;
    if (bg === 'glow') {
      const gl = ctx.createRadialGradient(cx, cy, R * 0.6, cx, cy, R * 1.6);
      gl.addColorStop(0, rgba(col.a, 0.18 + st.e.bass * 0.3 * (o.glow == null ? 1 : o.glow))); gl.addColorStop(1, rgba(col.b, 0)); ctx.fillStyle = gl; ctx.fillRect(0, 0, w, h);
    }
    if (deck) {
      const dw = box * 1.12, dh = box * 0.98, dx = w / 2 - dw / 2, dy = cy - dh / 2, rr = box * 0.035;
      ctx.save(); ctx.shadowColor = `rgba(0,0,0,${sh.toFixed(2)})`; ctx.shadowBlur = 40 * dpr; ctx.shadowOffsetY = (18 + 24 * tiltK) * dpr;
      const th = box * (0.015 + 0.05 * tiltK);
      ctx.fillStyle = '#0b0809'; ctx.beginPath(); ctx.roundRect ? ctx.roundRect(dx - yawK * th, dy + th, dw, dh, rr) : ctx.rect(dx, dy + th, dw, dh); ctx.fill();
      ctx.shadowColor = 'transparent';
      const pg = ctx.createLinearGradient(dx, dy, dx, dy + dh); pg.addColorStop(0, '#2a1e20'); pg.addColorStop(1, '#141012');
      ctx.fillStyle = pg; ctx.beginPath(); ctx.roundRect ? ctx.roundRect(dx, dy, dw, dh, rr) : ctx.rect(dx, dy, dw, dh); ctx.fill(); ctx.restore();
      ctx.strokeStyle = 'rgba(255,255,255,.07)'; ctx.lineWidth = dpr; ctx.beginPath(); ctx.roundRect ? ctx.roundRect(dx + 0.5, dy + 0.5, dw - 1, dh - 1, rr) : ctx.rect(dx, dy, dw, dh); ctx.stroke();
      ctx.fillStyle = '#0a0a0b'; ctx.beginPath(); ctx.arc(cx, cy, R * 1.04, 0, TAU); ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,.08)'; ctx.beginPath(); ctx.arc(cx, cy, R * 1.04, 0, TAU); ctx.stroke();
    } else {
      ctx.save(); ctx.shadowColor = `rgba(0,0,0,${(sh * 0.92).toFixed(2)})`; ctx.shadowBlur = 30 * dpr; ctx.shadowOffsetY = (12 + 20 * tiltK) * dpr;
      ctx.fillStyle = '#08080a'; ctx.beginPath(); ctx.arc(cx, cy, R, 0, TAU); ctx.fill(); ctx.restore();
    }
    // disc, rebuilt only when its size or label changes; a new label fades in over the old one
    const D = Math.max(64, Math.round(R * 2)), art = image(o.art), crop = root.FrostArt ? String(root.FrostArt.cropOf(o.art) || '') : '';
    const key = `${o.art || ''}|${art ? 1 : 0}|${crop}|${o.label || ''}`;
    if (vs.key !== key || !vs.disc || vs.disc.width !== D) {
      const sameSong = vs.key === key;
      if (vs.disc && !sameSong) { vs.prev = vs.disc; vs.t0 = t; }
      vs.disc = bakeDisc(D, art, o.art, o.label, o.sub, col); vs.key = key;
    }
    const et = R * (0.008 + 0.03 * tiltK);
    if (et > 0.5) { ctx.fillStyle = '#030304'; ctx.beginPath(); ctx.arc(cx - yawK * et, cy + et, R, 0, TAU); ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,.06)'; ctx.lineWidth = dpr; ctx.beginPath(); ctx.arc(cx - yawK * et, cy + et, R - dpr, 0.15 * Math.PI, 0.85 * Math.PI); ctx.stroke(); }
    ctx.save(); ctx.translate(cx, cy); ctx.rotate(vs.a); ctx.drawImage(vs.disc, -D / 2, -D / 2, D, D);
    if (vs.prev) { const p = ease((t - vs.t0) / 700); if (p >= 1) vs.prev = null; else { ctx.globalAlpha = 1 - p; ctx.drawImage(vs.prev, -D / 2, -D / 2, D, D); ctx.globalAlpha = 1; } }
    ctx.restore();
    // the rim catches the music's colour on the beat
    const gk = o.glow == null ? 1 : o.glow;
    if (gk > 0 && st.e.bass > 0.02) {
      ctx.save(); ctx.strokeStyle = rgba(col.a, Math.min(0.55, st.e.bass * 0.7 * gk)); ctx.lineWidth = R * 0.012; ctx.shadowColor = rgba(col.a, 0.9); ctx.shadowBlur = R * 0.12 * gk;
      ctx.beginPath(); ctx.arc(cx, cy, R * 0.995, 0, TAU); ctx.stroke(); ctx.restore();
    }
    // fixed reflections: two soft wedges of light that stay put while the record turns
    if (light > 0 && ctx.createConicGradient) {
      const cg = ctx.createConicGradient(-Math.PI / 4 + yawK * 0.9 - tiltK * 0.3, cx, cy), a = (0.16 * light).toFixed(3), z = 'rgba(255,255,255,0)';
      cg.addColorStop(0, z); cg.addColorStop(0.06, `rgba(255,255,255,${a})`); cg.addColorStop(0.13, z);
      cg.addColorStop(0.5, z); cg.addColorStop(0.56, `rgba(240,248,255,${(a * 0.7).toFixed(3)})`); cg.addColorStop(0.63, z); cg.addColorStop(1, z);
      ctx.save(); ctx.beginPath(); ctx.arc(cx, cy, R * 0.985, 0, TAU); ctx.arc(cx, cy, R * 0.36, 0, TAU, true); ctx.clip('evenodd');
      ctx.fillStyle = cg; ctx.fillRect(cx - R, cy - R, R * 2, R * 2); ctx.restore();
      const rim = ctx.createRadialGradient(cx - R * 0.3, cy - R * 0.4, R * 0.1, cx, cy, R);
      rim.addColorStop(0, `rgba(255,255,255,${(0.05 * light).toFixed(3)})`); rim.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = rim; ctx.beginPath(); ctx.arc(cx, cy, R, 0, TAU); ctx.fill();
    }
    if (deck) {
      // tonearm: pivot top-right, resting beside the record when paused
      const px = cx + R * 1.18, py = cy - R * 0.92, len = R * 1.28;
      // played, the stylus starts at the lead-in (about 0.9 R) and works inward with the song's progress
      const rest = Math.PI * 0.48, play = Math.PI * (0.592 + 0.09 * clamp(o.progress || 0, 0, 1));
      const ang = rest + (play - rest) * vs.arm;
      const hx = px + Math.cos(ang) * len, hy = py + Math.sin(ang) * len;
      const metal = (x0, y0, x1, y1) => { const g = ctx.createLinearGradient(x0, y0, x1, y1); g.addColorStop(0, '#f2f2f4'); g.addColorStop(0.5, '#9a9aa2'); g.addColorStop(1, '#d4d4da'); return g; };
      ctx.save(); ctx.shadowColor = 'rgba(0,0,0,.55)'; ctx.shadowBlur = 10 * dpr; ctx.shadowOffsetX = 4 * dpr; ctx.shadowOffsetY = 6 * dpr;
      ctx.fillStyle = metal(px - R * 0.1, py - R * 0.1, px + R * 0.1, py + R * 0.1); ctx.beginPath(); ctx.arc(px, py, R * 0.1, 0, TAU); ctx.fill();
      ctx.strokeStyle = metal(px, py, hx, hy); ctx.lineCap = 'round'; ctx.lineWidth = R * 0.03;
      ctx.beginPath(); ctx.moveTo(px - Math.cos(ang) * R * 0.18, py - Math.sin(ang) * R * 0.18); ctx.lineTo(hx, hy); ctx.stroke();
      ctx.fillStyle = '#3a3a40'; ctx.beginPath(); ctx.arc(px - Math.cos(ang) * R * 0.2, py - Math.sin(ang) * R * 0.2, R * 0.055, 0, TAU); ctx.fill();
      ctx.translate(hx, hy); ctx.rotate(ang + Math.PI / 2 + 0.35); ctx.fillStyle = '#d8d8de'; ctx.fillRect(-R * 0.035, -R * 0.02, R * 0.07, R * 0.12);
      ctx.restore();
      ctx.fillStyle = o.playing ? rgba(col.a, 0.95) : 'rgba(150,170,200,.25)'; ctx.beginPath(); ctx.arc(cx - R * 1.02, cy + R * 0.98, R * 0.025, 0, TAU); ctx.fill();
    }
  }

  // ---------------------------------------------------------------- Spectrum: mirrored bars, bass at the centre
  function drawBars(ctx, w, h, o, st, col, dpr, dt) {
    const half = clamp(Math.floor(w / (10 * dpr) / 2), 12, 64), v = analyse(st, o, half, dt);
    const center = o.align === 'center', n = half * 2;
    const slot = w / n, gap = Math.max(1.2 * dpr, slot * 0.26), bw = slot - gap, r = Math.min(bw / 2, 4 * dpr);
    const base = center ? h * 0.5 : h * 0.74, maxH = (center ? h * 0.47 : h * 0.7) * (o.scale || 1), gk = o.glow == null ? 1 : o.glow;
    const bars = new Path2D(), refl = new Path2D(), caps = new Path2D();
    for (let j = 0; j < n; j++) {
      const i = j < half ? half - 1 - j : j - half, x = j * slot + gap / 2;
      const bh = Math.max(1.5 * dpr, Math.min(1, v[i]) * maxH), ph = Math.min(1, st.peaks[i]) * maxH;
      if (center) { bars.roundRect(x, base - bh, bw, bh * 2, r); caps.rect(x, base - ph - 3 * dpr, bw, 1.5 * dpr); caps.rect(x, base + ph + 1.5 * dpr, bw, 1.5 * dpr); }
      else { bars.roundRect(x, base - bh, bw, bh, [r, r, 1, 1]); refl.rect(x, base + 2 * dpr, bw, bh * 0.42); caps.rect(x, base - ph - 3.5 * dpr, bw, 1.6 * dpr); }
    }
    // floor light under the bars: the background-transparency setting decides how much
    const bgA = o.bgA == null ? 0.5 : o.bgA;
    if (bgA > 0) { const fl = ctx.createRadialGradient(w / 2, base, 0, w / 2, base, w * 0.55); fl.addColorStop(0, rgba(col.a, 0.16 * bgA * (0.4 + st.e.level))); fl.addColorStop(1, rgba(col.a, 0)); ctx.fillStyle = fl; ctx.fillRect(0, 0, w, h); }
    const hg = ctx.createLinearGradient(0, 0, w, 0);
    hg.addColorStop(0, rgba(col.b, 0.9)); hg.addColorStop(0.5, rgba(mix(col.a, col.c, 0.25), 1)); hg.addColorStop(1, rgba(col.b, 0.9));
    ctx.save(); ctx.fillStyle = hg; ctx.shadowColor = rgba(col.a, 0.75); ctx.shadowBlur = 14 * dpr * gk; ctx.fill(bars); ctx.restore();
    // a cold sheen down each bar: brightest at the top edge
    const vg = ctx.createLinearGradient(0, base - maxH, 0, base);
    vg.addColorStop(0, 'rgba(255,255,255,.28)'); vg.addColorStop(0.35, 'rgba(255,255,255,.06)'); vg.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = vg; ctx.fill(bars);
    if (!center) {
      const rg = ctx.createLinearGradient(0, base, 0, base + maxH * 0.42); rg.addColorStop(0, rgba(col.a, 0.26)); rg.addColorStop(1, rgba(col.a, 0));
      ctx.fillStyle = rg; ctx.fill(refl);
      const bl = ctx.createLinearGradient(0, 0, w, 0); bl.addColorStop(0, rgba(col.c, 0)); bl.addColorStop(0.5, rgba(col.c, 0.45)); bl.addColorStop(1, rgba(col.c, 0));
      ctx.fillStyle = bl; ctx.fillRect(0, base, w, Math.max(1, dpr));
    }
    ctx.fillStyle = rgba(col.c, 0.85); ctx.fill(caps);
  }

  // ---------------------------------------------------------------- Waveform: a liquid ribbon with fading echoes
  function drawWave(ctx, w, h, o, st, col, dpr, dt) {
    analyse(st, o, 32, dt);
    const d = o.wave, m = clamp(Math.floor(w / (5 * dpr)), 48, 220);
    if (!st.wv || st.wv.length !== m) { st.wv = new Float32Array(m); st.hist = []; }
    let rms = 0;
    const raw = new Float32Array(m);
    if (d && d.length) {
      const step = d.length / m;
      for (let i = 0; i < m; i++) { let s = 0, c = 0; for (let k = Math.floor(i * step); k < Math.floor((i + 1) * step); k++) { s += d[k] - 128; c++; } raw[i] = c ? s / c / 128 : 0; rms += raw[i] * raw[i]; }
      rms = Math.sqrt(rms / m);
    }
    st.waveLv = Math.max(rms, st.waveLv - dt * 0.1);
    const gain = Math.min(5, 0.42 / Math.max(0.06, st.waveLv)) * (o.intensity || 1);
    const sm = 1 - Math.pow(1 - (o.calm ? 0.25 : 0.5), dt * 60);
    for (let i = 0; i < m; i++) st.wv[i] += (raw[i] * gain - st.wv[i]) * sm;
    const cy = o.align === 'bottom' ? h * 0.62 : h / 2, amp = h * 0.42 * (o.scale || 1), gk = o.glow == null ? 1 : o.glow;
    const pts = (arr, k) => { const p = []; for (let i = 0; i < m; i++) { const x = (i / (m - 1)) * w, taper = Math.pow(Math.max(0, Math.sin(Math.PI * i / (m - 1))), 0.7); p.push([x, cy + clamp(arr[i], -1.2, 1.2) * amp * taper * k]); } return p; };
    // echoes: the shape a moment ago, fainter and flatter, for depth
    if ((st.histTick = (st.histTick || 0) + dt) > 0.06) { st.histTick = 0; st.hist.unshift(Float32Array.from(st.wv)); if (st.hist.length > 3) st.hist.pop(); }
    st.hist.forEach((arr, j) => {
      const pth = new Path2D(), p = pts(arr, 0.86 - j * 0.14); pth.moveTo(p[0][0], p[0][1]); curve(pth, p, false);
      ctx.strokeStyle = rgba(col.b, 0.22 - j * 0.06); ctx.lineWidth = (1.6 - j * 0.3) * dpr; ctx.stroke(pth);
    });
    const main = pts(st.wv, 1), mirror = main.map(([x, y]) => [x, 2 * cy - y]);
    const ribbon = new Path2D(); ribbon.moveTo(0, cy); curve(ribbon, main, false); ribbon.lineTo(w, cy); curve(ribbon, mirror.slice().reverse(), false); ribbon.closePath();
    const fg = ctx.createLinearGradient(0, cy - amp, 0, cy + amp);
    fg.addColorStop(0, rgba(col.a, 0)); fg.addColorStop(0.5, rgba(col.a, 0.2 + st.e.level * 0.15)); fg.addColorStop(1, rgba(col.b, 0));
    ctx.fillStyle = fg; ctx.fill(ribbon);
    const line = new Path2D(); line.moveTo(main[0][0], main[0][1]); curve(line, main, false);
    const lg = ctx.createLinearGradient(0, 0, w, 0); lg.addColorStop(0, rgba(col.b, 0.2)); lg.addColorStop(0.3, rgba(col.a, 1)); lg.addColorStop(0.5, rgba(col.c, 1)); lg.addColorStop(0.7, rgba(col.a, 1)); lg.addColorStop(1, rgba(col.b, 0.2));
    ctx.save(); ctx.strokeStyle = lg; ctx.lineWidth = 2.4 * dpr; ctx.lineJoin = 'round'; ctx.shadowColor = rgba(col.a, 0.9); ctx.shadowBlur = 16 * dpr * gk; ctx.stroke(line); ctx.restore();
    const ml = new Path2D(); ml.moveTo(mirror[0][0], mirror[0][1]); curve(ml, mirror, false);
    ctx.strokeStyle = rgba(col.b, 0.35); ctx.lineWidth = 1.2 * dpr; ctx.stroke(ml);
  }

  // ---------------------------------------------------------------- Aurora: layered light curtains over the spectrum
  function drawAurora(ctx, w, h, o, st, col, dpr, dt) {
    const n = 56, v = analyse(st, o, n, dt), ph = st.phase, center = o.align === 'center';
    const base = center ? h * 0.5 : h, maxH = (center ? h * 0.46 : h * 0.9) * (o.scale || 1), gk = o.glow == null ? 1 : o.glow;
    const layers = [
      { c: col.b, a: 0.42, f: x => 1.15 - x * 0.6, k: 0.9, sp: 0.7 },
      { c: col.a, a: 0.5, f: () => 1, k: 1, sp: 1 },
      { c: col.c, a: 0.32, f: x => 0.45 + x * 0.9, k: 0.75, sp: 1.4 },
    ];
    ctx.save(); ctx.globalCompositeOperation = 'lighter';
    layers.forEach((L, li) => {
      const pts = [];
      for (let i = 0; i < n; i++) {
        const x = i / (n - 1), s = (v[Math.max(0, i - 1)] + v[i] * 2 + v[Math.min(n - 1, i + 1)]) / 4;
        const und = o.calm ? 1 : 0.86 + 0.14 * Math.sin(ph * L.sp * 1.6 + x * 7 + li * 2);
        pts.push([x * w, base - Math.min(1, s * L.f(x) * L.k) * maxH * und]);
      }
      const p = new Path2D(); p.moveTo(0, base); curve(p, pts, false); p.lineTo(w, base); p.closePath();
      const g = ctx.createLinearGradient(0, base - maxH, 0, base);
      g.addColorStop(0, rgba(L.c, 0)); g.addColorStop(0.45, rgba(L.c, L.a * 0.55)); g.addColorStop(1, rgba(L.c, L.a));
      ctx.fillStyle = g; ctx.fill(p);
      if (center) { ctx.save(); ctx.translate(0, base * 2); ctx.scale(1, -1); ctx.globalAlpha = 0.45; ctx.fill(p); ctx.restore(); }
      if (li === 1) {
        const edge = new Path2D(); edge.moveTo(pts[0][0], pts[0][1]); curve(edge, pts, false);
        ctx.save(); ctx.strokeStyle = rgba(mix(col.a, col.c, 0.5), 0.8); ctx.lineWidth = 1.6 * dpr; ctx.shadowColor = rgba(col.a, 1); ctx.shadowBlur = 12 * dpr * gk; ctx.stroke(edge); ctx.restore();
      }
    });
    // curtains: faint vertical rays where the spectrum is strong
    const rays = 26;
    for (let r = 0; r < rays; r++) {
      const x = ((r + 0.5) / rays) * w, val = v[Math.floor((r / rays) * n)];
      if (val < 0.08) continue;
      const top = base - Math.min(1, val) * maxH * 1.05, g = ctx.createLinearGradient(0, top, 0, base);
      g.addColorStop(0, rgba(col.c, 0)); g.addColorStop(0.3, rgba(col.c, 0.12 * val)); g.addColorStop(1, rgba(col.c, 0));
      ctx.fillStyle = g; ctx.fillRect(x - 1.5 * dpr, top, 3 * dpr, base - top);
    }
    ctx.restore();
  }

  // ---------------------------------------------------------------- Halo: the cover inside a ring of light
  function drawHalo(ctx, w, h, o, st, col, dpr, dt) {
    const half = 48, v = analyse(st, o, half, dt), e = st.e, gk = o.glow == null ? 1 : o.glow;
    const cx = w / 2, cy = h / 2, R = Math.min(w, h) * 0.5 * (o.scale || 1) * 0.94;
    const r0 = R * 0.46 * (1 + e.bass * 0.05), rot = o.calm ? 0 : st.phase * 0.12;
    const bgA = o.bgA == null ? 0.5 : o.bgA;
    if (bgA > 0) { const bg = ctx.createRadialGradient(cx, cy, r0 * 0.8, cx, cy, R * 1.15); bg.addColorStop(0, rgba(col.a, (0.12 + e.level * 0.25) * bgA)); bg.addColorStop(1, rgba(col.b, 0)); ctx.fillStyle = bg; ctx.fillRect(0, 0, w, h); }
    // spectrum ring: mirrored left/right so it stays balanced; bass at the top
    const ring = (k, lift) => { const pts = []; for (let j = 0; j < half * 2; j++) { const i = j < half ? j : half * 2 - 1 - j, a = rot - Math.PI / 2 + (j / (half * 2)) * TAU, rr = r0 * 1.06 + Math.min(1, v[i]) * R * 0.44 * k + lift; pts.push([cx + Math.cos(a) * rr, cy + Math.sin(a) * rr]); } return pts; };
    const outer = new Path2D(); curve(outer, ring(1, 0), true);
    const inner = new Path2D(); inner.arc(cx, cy, r0 * 1.04, 0, TAU);
    ctx.save(); ctx.globalCompositeOperation = 'lighter';
    const rg = ctx.createRadialGradient(cx, cy, r0, cx, cy, R);
    rg.addColorStop(0, rgba(col.a, 0.55)); rg.addColorStop(0.6, rgba(col.b, 0.28)); rg.addColorStop(1, rgba(col.b, 0));
    const band = new Path2D(); band.addPath(outer); band.addPath(inner);
    ctx.fillStyle = rg; ctx.fill(band, 'evenodd');
    const echo = new Path2D(); curve(echo, ring(0.62, R * 0.02), true);
    ctx.strokeStyle = rgba(col.b, 0.45); ctx.lineWidth = 1.2 * dpr; ctx.stroke(echo);
    ctx.shadowColor = rgba(col.a, 1); ctx.shadowBlur = 18 * dpr * gk; ctx.strokeStyle = rgba(mix(col.a, col.c, 0.4), 0.95); ctx.lineWidth = 2 * dpr; ctx.stroke(outer);
    ctx.restore();
    // particles leave the ring where the highs are strongest
    const cap = Math.round(80 * (o.particles == null ? 1 : o.particles) * (o.calm ? 0 : 1));
    emitAndDraw(ctx, st, dt, cap, (e.treble * 1.6 + e.bass * 0.4) * cap * 0.9, () => {
      const j = Math.floor(Math.random() * half), side = Math.random() < 0.5 ? 1 : -1, a = rot - Math.PI / 2 + side * (j / (half * 2)) * TAU, rr = r0 * 1.06 + Math.min(1, v[j]) * R * 0.44;
      const sp = R * (0.12 + Math.random() * 0.25) * (0.5 + v[j]);
      return { x: cx + Math.cos(a) * rr, y: cy + Math.sin(a) * rr, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, life: 0, max: 0.8 + Math.random() * 1.2, s: (1.5 + Math.random() * 2.5) * dpr, c: Math.random() < 0.6 ? col.c : col.a };
    }, o.speed);
    // the cover, round, with a lit rim
    const art = artLayer(st, o.art, o.t || 0);
    ctx.save(); ctx.beginPath(); ctx.arc(cx, cy, r0, 0, TAU); ctx.clip();
    const dg = ctx.createLinearGradient(cx - r0, cy - r0, cx + r0, cy + r0); dg.addColorStop(0, rgba(mix(col.a, [8, 14, 40], 0.6), 1)); dg.addColorStop(1, rgba(mix(col.b, [8, 10, 34], 0.65), 1));
    ctx.fillStyle = dg; ctx.fillRect(cx - r0, cy - r0, r0 * 2, r0 * 2);
    if (art.prev && art.p < 1) drawCover(ctx, art.prev, art.prevUrl, cx - r0, cy - r0, r0 * 2);
    if (art.im) { ctx.globalAlpha = art.prev ? art.p : 1; drawCover(ctx, art.im, art.url, cx - r0, cy - r0, r0 * 2); ctx.globalAlpha = 1; }
    const sh = ctx.createRadialGradient(cx - r0 * 0.35, cy - r0 * 0.4, r0 * 0.1, cx, cy, r0);
    sh.addColorStop(0, 'rgba(255,255,255,.10)'); sh.addColorStop(0.75, 'rgba(0,0,0,0)'); sh.addColorStop(1, 'rgba(0,0,0,.35)');
    ctx.fillStyle = sh; ctx.fillRect(cx - r0, cy - r0, r0 * 2, r0 * 2);
    ctx.restore();
    ctx.save(); ctx.strokeStyle = rgba(col.c, 0.35 + e.bass * 0.5); ctx.lineWidth = 1.6 * dpr; ctx.shadowColor = rgba(col.a, 0.9); ctx.shadowBlur = (8 + e.bass * 24) * dpr * gk;
    ctx.beginPath(); ctx.arc(cx, cy, r0, 0, TAU); ctx.stroke(); ctx.restore();
  }

  // ---------------------------------------------------------------- Crystal: a six-fold ice crystal grown by the spectrum
  function drawCrystal(ctx, w, h, o, st, col, dpr, dt) {
    const n = 36, v = analyse(st, o, n, dt), e = st.e, gk = o.glow == null ? 1 : o.glow;
    const cx = w / 2, cy = h / 2, R = Math.min(w, h) * 0.47 * (o.scale || 1), rot = o.calm ? 0 : st.phase * 0.06;
    const bgA = o.bgA == null ? 0.5 : o.bgA;
    if (bgA > 0) { const bg = ctx.createRadialGradient(cx, cy, 0, cx, cy, R * 1.1); bg.addColorStop(0, rgba(col.a, (0.1 + e.level * 0.3) * bgA)); bg.addColorStop(1, rgba(col.b, 0)); ctx.fillStyle = bg; ctx.fillRect(0, 0, w, h); }
    const spine = new Path2D(), branch = new Path2D(), tips = [];
    // a kite-shaped facet from (x0,y0) along angle a, length L, half-width k*L
    const shard = (p, x0, y0, a, L, k) => {
      const c = Math.cos(a), s = Math.sin(a), nx = -s, ny = c, mx = x0 + c * L * 0.35, my = y0 + s * L * 0.35, wv = L * k;
      p.moveTo(x0, y0); p.lineTo(mx + nx * wv, my + ny * wv); p.lineTo(x0 + c * L, y0 + s * L); p.lineTo(mx - nx * wv, my - ny * wv); p.closePath();
      return [x0 + c * L, y0 + s * L];
    };
    const core = R * (0.1 + e.bass * 0.06), arms = 6, pairs = 5;
    for (let k = 0; k < arms; k++) {
      const a = rot + (k / arms) * TAU - Math.PI / 2, len = R * (0.42 + 0.5 * Math.min(1, e.level * 1.3));
      tips.push(shard(spine, cx + Math.cos(a) * core * 0.6, cy + Math.sin(a) * core * 0.6, a, len, 0.07));
      for (let j = 0; j < pairs; j++) {
        const f = (j + 1) / (pairs + 1), bx = cx + Math.cos(a) * (core * 0.6 + len * f), by = cy + Math.sin(a) * (core * 0.6 + len * f);
        const val = Math.min(1, v[Math.floor(f * (n - 1))] * 1.1), bl = R * 0.4 * val * (1 - f * 0.45);
        if (bl < R * 0.02) continue;
        tips.push(shard(branch, bx, by, a + Math.PI / 3, bl, 0.12));
        tips.push(shard(branch, bx, by, a - Math.PI / 3, bl, 0.12));
      }
    }
    ctx.save(); ctx.globalCompositeOperation = 'lighter';
    const sg = ctx.createRadialGradient(cx, cy, 0, cx, cy, R);
    sg.addColorStop(0, rgba(col.c, 0.95)); sg.addColorStop(0.5, rgba(col.a, 0.75)); sg.addColorStop(1, rgba(col.b, 0.5));
    ctx.fillStyle = sg; ctx.shadowColor = rgba(col.a, 0.9); ctx.shadowBlur = 16 * dpr * gk; ctx.fill(spine);
    const bg2 = ctx.createRadialGradient(cx, cy, R * 0.1, cx, cy, R);
    bg2.addColorStop(0, rgba(col.a, 0.7)); bg2.addColorStop(1, rgba(col.b, 0.45));
    ctx.fillStyle = bg2; ctx.shadowBlur = 10 * dpr * gk; ctx.fill(branch);
    ctx.shadowBlur = 0; ctx.strokeStyle = rgba(col.c, 0.35); ctx.lineWidth = 0.8 * dpr; ctx.stroke(spine); ctx.stroke(branch);
    // inner hexagonal plate, turning the other way with the mids
    const plate = new Path2D(), pr = R * (0.2 + e.mid * 0.12), pa = -rot * 1.5;
    for (let k = 0; k < 6; k++) { const a = pa + (k / 6) * TAU; k ? plate.lineTo(cx + Math.cos(a) * pr, cy + Math.sin(a) * pr) : plate.moveTo(cx + Math.cos(a) * pr, cy + Math.sin(a) * pr); }
    plate.closePath();
    ctx.fillStyle = rgba(col.a, 0.1 + e.mid * 0.25); ctx.fill(plate); ctx.strokeStyle = rgba(col.c, 0.4 + e.mid * 0.4); ctx.lineWidth = 1.2 * dpr; ctx.stroke(plate);
    const cg = ctx.createRadialGradient(cx, cy, 0, cx, cy, core * 1.6); cg.addColorStop(0, 'rgba(255,255,255,.95)'); cg.addColorStop(0.4, rgba(col.c, 0.6)); cg.addColorStop(1, rgba(col.a, 0));
    ctx.fillStyle = cg; ctx.fillRect(cx - core * 1.6, cy - core * 1.6, core * 3.2, core * 3.2);
    // glints on the tips with the highs
    const gl = (o.particles == null ? 1 : o.particles) * Math.min(1, e.treble * 2.2);
    if (gl > 0.05) { const sp = sprite(col.c); ctx.globalAlpha = Math.min(1, gl); for (const [x, y] of tips) { const s = (4 + 10 * e.treble) * dpr; ctx.drawImage(sp, x - s, y - s, s * 2, s * 2); } ctx.globalAlpha = 1; }
    ctx.restore();
  }

  // ---------------------------------------------------------------- Nebula: drifting light that the music feeds
  function drawNebula(ctx, w, h, o, st, col, dpr, dt) {
    analyse(st, o, 32, dt);
    const e = st.e, ph = st.phase, m = Math.max(w, h), k = o.scale || 1, bgA = o.bgA == null ? 0.5 : o.bgA;
    const orb = (x, y, r, c, a) => { if (a < 0.01) return; const g = ctx.createRadialGradient(x, y, 0, x, y, r); g.addColorStop(0, rgba(c, a)); g.addColorStop(1, rgba(c, 0)); ctx.fillStyle = g; ctx.fillRect(x - r, y - r, r * 2, r * 2); };
    const drift = o.calm ? 0 : 1;
    ctx.save(); ctx.globalCompositeOperation = 'lighter';
    // three clouds of light: bass the largest and lowest, mids to the side, treble a small bright core above;
    // a faint rest level keeps the room lit between notes, the music swells it
    const lv = 0.6 + bgA * 0.8;
    orb(w * (0.32 + Math.sin(ph * 0.21) * 0.08 * drift), h * (0.6 + Math.cos(ph * 0.17) * 0.06 * drift), m * (0.3 + e.bass * 0.4) * k, col.a, (0.12 + e.bass * 0.75) * lv);
    orb(w * (0.7 + Math.cos(ph * 0.18) * 0.08 * drift), h * (0.4 + Math.sin(ph * 0.23) * 0.06 * drift), m * (0.26 + e.mid * 0.38) * k, col.b, (0.1 + e.mid * 0.7) * lv);
    orb(w * 0.5, h * (0.3 + Math.sin(ph * 0.29) * 0.05 * drift), m * (0.12 + e.treble * 0.3) * k, col.c, e.treble * 0.6 * lv);
    // a bass hit blooms a ring of light from the centre
    const cap = Math.round(150 * (o.particles == null ? 1 : o.particles) * (o.calm ? 0.3 : 1));
    if (cap && e.bass - st.bassAvg > 0.1 && (st.lastKick || 0) + 0.25 < (o.t || 0) / 1000) {
      st.lastKick = (o.t || 0) / 1000;
      for (let i = 0; i < 14 && st.parts.length < cap; i++) { const a = (i / 14) * TAU + Math.random() * 0.2, sp = m * (0.08 + e.bass * 0.18); st.parts.push({ x: w / 2, y: h / 2, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, life: 0, max: 1.4, s: 3 * dpr, c: col.c }); }
    }
    emitAndDraw(ctx, st, dt, cap, (e.mid * 0.7 + e.treble * 1.3) * cap * 0.5, () => {
      const c = [col.a, col.b, col.c][Math.floor(Math.random() * 3)];
      return { x: Math.random() * w, y: h * (0.2 + Math.random() * 0.8), vx: 0, vy: -m * (0.01 + Math.random() * 0.03), life: 0, max: 2 + Math.random() * 3, s: (1 + Math.random() * 2.6) * dpr, c, flow: true };
    }, o.speed, p => { if (p.flow && !o.calm) { p.vx += Math.sin(p.y * 0.008 + ph) * m * 0.004; p.vx *= 0.98; p.vy -= m * 0.004 * (0.3 + e.bass * 2) * dt * 10; } });
    ctx.restore();
  }
  // ---------------------------------------------------------------- 3D styles
  // A pinhole camera: world x right, y up, z into the screen; the camera sits at height camY, zn in front
  // of z = 0. Points behind the camera are never produced (every z drawn is >= 0). Depth is drawn far to
  // near (painter's order) with fog towards the far plane; nothing here is random: shape is the spectrum.
  const project = (cam, x, y, z) => { const s = cam.f / (z + cam.zn); return [cam.cx + x * s, cam.hy + (cam.camY - y) * s, s]; };
  // spectrum history for depth: row 0 is live, older rows recede. Returns how far (0..1) the rows have
  // scrolled towards the next step, so motion is continuous rather than stepping a row at a time.
  function history(st, v, dt, rows, every, calm) {
    if (!st.h3 || !st.h3.length || st.h3[0].length !== v.length) { st.h3 = [Float32Array.from(v)]; st.h3t = 0; }
    if (calm) { while (st.h3.length < rows) st.h3.push(Float32Array.from(v)); for (const r of st.h3) r.set(v); st.h3.length = rows; return 0; }
    st.h3t += dt;
    while (st.h3t >= every) { st.h3t -= every; st.h3.unshift(Float32Array.from(st.h3[0])); }
    st.h3[0].set(v);
    if (st.h3.length > rows) st.h3.length = rows;
    return st.h3t / every;
  }
  const mirrorIdx = (j, n) => (j < n ? n - 1 - j : j - n);   // lows in the middle, highs to both edges

  // Skyline: a city of lit prisms on a reflective floor; each row is the spectrum a moment ago
  function drawSkyline(ctx, w, h, o, st, col, dpr, dt) {
    const n = clamp(Math.round(w / (64 * dpr)), 8, 16), v = analyse(st, o, n, dt), cols = n * 2, R = 14;
    const fr = history(st, v, dt, R + 1, 0.075 / (o.speed || 1), o.calm);
    const W = 8, zn = 2.4, hy = h * 0.2, f = w * 0.5 * zn / W * 1.04;
    const cam = { cx: w / 2 + (o.calm ? 0 : Math.sin(st.phase * 0.25) * w * 0.02), hy, zn, f, camY: (h * 0.93 - hy) * zn / f };
    const H = (h * 0.34) * zn / f * (o.scale || 1), cw = 2 * W / cols, bw = cw * 0.64, step = 1.05, bd = step * 0.6;
    const gk = o.glow == null ? 1 : o.glow, bgA = o.bgA == null ? 0.5 : o.bgA, e = st.e;
    // floor: receding grid and a light pool that swells with the bass
    if (bgA > 0) {
      const [fx, fy] = project(cam, 0, 0, 0.4), pool = ctx.createRadialGradient(fx, fy, 0, fx, fy, w * 0.6);
      pool.addColorStop(0, rgba(col.a, 0.2 * bgA * (0.35 + e.bass))); pool.addColorStop(1, rgba(col.a, 0));
      ctx.fillStyle = pool; ctx.fillRect(0, hy, w, h - hy);
    }
    const grid = new Path2D();
    for (let k = 0; k <= R; k++) { const z = (k + fr) * step, [x0, y0] = project(cam, -W, 0, z), [x1] = project(cam, W, 0, z); grid.moveTo(x0, y0); grid.lineTo(x1, y0); }
    for (let j = 0; j <= cols; j += 2) { const x = -W + j * cw, [a0, b0] = project(cam, x, 0, 0), [a1, b1] = project(cam, x, 0, (R + 1) * step); grid.moveTo(a0, b0); grid.lineTo(a1, b1); }
    const gg = ctx.createLinearGradient(0, hy, 0, h); gg.addColorStop(0, rgba(col.b, 0)); gg.addColorStop(1, rgba(col.b, 0.16));
    ctx.strokeStyle = gg; ctx.lineWidth = Math.max(1, dpr * 0.8); ctx.stroke(grid);
    const order = Array.from({ length: cols }, (_, j) => j).sort((a, b) => Math.abs(b + 0.5 - n) - Math.abs(a + 0.5 - n));
    for (let k = Math.min(R, st.h3.length - 1); k >= 0; k--) {
      const row = st.h3[k], z0 = (k + fr) * step, zb = z0 + bd, fog = clamp(z0 / ((R + 1) * step), 0, 1), a = 0.8 * Math.pow(1 - fog, 1.5);
      if (a < 0.02) continue;
      const front = new Path2D(), top = new Path2D(), side = new Path2D(), refl = new Path2D();
      let yTop = Infinity, yBase = 0;
      for (const j of order) {
        const hv = Math.max(0.02, Math.min(1.05, row[mirrorIdx(j, n)]) * H), x0 = -W + j * cw + (cw - bw) / 2, x1 = x0 + bw;
        const p00 = project(cam, x0, 0, z0), p10 = project(cam, x1, 0, z0), p11 = project(cam, x1, hv, z0), p01 = project(cam, x0, hv, z0);
        const q01 = project(cam, x0, hv, zb), q11 = project(cam, x1, hv, zb);
        // the face towards the middle is the one the camera sees
        const sx = x1 < 0 ? x1 : x0 > 0 ? x0 : null;
        if (sx != null) { const s0 = project(cam, sx, 0, z0), s1 = project(cam, sx, 0, zb), s2 = project(cam, sx, hv, zb), s3 = project(cam, sx, hv, z0); side.moveTo(s0[0], s0[1]); side.lineTo(s1[0], s1[1]); side.lineTo(s2[0], s2[1]); side.lineTo(s3[0], s3[1]); side.closePath(); }
        if (hv < cam.camY) { top.moveTo(p01[0], p01[1]); top.lineTo(p11[0], p11[1]); top.lineTo(q11[0], q11[1]); top.lineTo(q01[0], q01[1]); top.closePath(); }
        front.rect(p00[0], p01[1], p10[0] - p00[0], p00[1] - p01[1]);
        if (k < 6) { const r1 = project(cam, x0, -hv * 0.5, z0); refl.rect(p00[0], p00[1], p10[0] - p00[0], r1[1] - p00[1]); }
        if (p01[1] < yTop) yTop = p01[1]; yBase = p00[1];
      }
      if (k < 6 && bgA > 0) { const rg = ctx.createLinearGradient(0, yBase, 0, yBase + (yBase - yTop) * 0.5); rg.addColorStop(0, rgba(col.a, 0.22 * a * bgA * 2)); rg.addColorStop(1, rgba(col.a, 0)); ctx.fillStyle = rg; ctx.fill(refl); }
      ctx.fillStyle = rgba(mix(mix(col.b, col.a, 0.3), [0, 0, 0], 0.45), 0.85 * a); ctx.fill(side);
      const fg = ctx.createLinearGradient(0, yTop, 0, yBase);
      fg.addColorStop(0, rgba(mix(col.a, col.c, 0.35 * (1 - fog)), 0.95 * a)); fg.addColorStop(1, rgba(mix(col.b, [0, 0, 0], 0.25), 0.7 * a));
      if (k === 0 && gk > 0) { ctx.save(); ctx.shadowColor = rgba(col.a, 0.7); ctx.shadowBlur = 16 * dpr * gk; ctx.fillStyle = fg; ctx.fill(front); ctx.restore(); }
      else { ctx.fillStyle = fg; ctx.fill(front); }
      ctx.fillStyle = rgba(mix(col.c, [255, 255, 255], 0.3), (0.55 + e.treble * 0.4) * a); ctx.fill(top);
    }
  }

  // Landscape: the spectrum's recent past as ridges in perspective, each hiding what lies behind it
  function drawTerrain(ctx, w, h, o, st, col, dpr, dt) {
    const n = 28, v = analyse(st, o, n, dt), R = 30, pts = n * 2 + 2;
    const fr = history(st, v, dt, R + 1, 0.05 / (o.speed || 1), o.calm);
    const W = 9, zn = 1.6, hy = h * 0.34, f = w * 0.5 * zn / W * 1.08;
    const cam = { cx: w / 2, hy, zn, f, camY: (h * 0.98 - hy) * zn / f };
    const H = h * 0.5 * zn / f * (o.scale || 1), step = 0.62, gk = o.glow == null ? 1 : o.glow, e = st.e;
    // a low sun behind the ridges: its size follows the slow bass, its brightness the level
    const sr = h * (0.16 + st.bassAvg * 0.12), sg = ctx.createRadialGradient(w / 2, hy, 0, w / 2, hy, sr * 2.6);
    sg.addColorStop(0, rgba(mix(col.c, [255, 255, 255], 0.4), 0.55 + e.level * 0.35)); sg.addColorStop(0.3, rgba(col.a, 0.32)); sg.addColorStop(1, rgba(col.b, 0));
    ctx.fillStyle = sg; ctx.fillRect(0, 0, w, hy + sr * 2.6);
    for (let k = Math.min(R, st.h3.length - 1); k >= 0; k--) {
      const row = st.h3[k], z = (k + fr) * step, fog = clamp(z / ((R + 1) * step), 0, 1), a = Math.pow(1 - fog, 1.15);
      const ridge = [];
      for (let i = 0; i < pts; i++) {
        const u = i / (pts - 1), x = -W + u * 2 * W, j = clamp(Math.round(u * (pts - 1)) - 1, 0, n * 2 - 1);
        const taper = Math.pow(Math.max(0, Math.sin(Math.PI * u)), 0.6), y = (i === 0 || i === pts - 1) ? 0 : Math.min(1.05, row[mirrorIdx(j, n)]) * H * taper;
        ridge.push(project(cam, x, y, z));
      }
      const [, floorY] = project(cam, 0, 0, z);
      const body = new Path2D(); body.moveTo(ridge[0][0], floorY); curve(body, ridge, false); body.lineTo(ridge[pts - 1][0], floorY); body.closePath();
      // occlusion without painting a solid colour: erase what is behind, then tint the face lightly
      ctx.globalCompositeOperation = 'destination-out'; ctx.fillStyle = 'rgba(0,0,0,1)'; ctx.fill(body);
      ctx.globalCompositeOperation = 'source-over';
      const tg = ctx.createLinearGradient(0, floorY - H * project(cam, 0, 0, z)[2], 0, floorY);
      tg.addColorStop(0, rgba(col.a, 0.16 * a)); tg.addColorStop(1, rgba(col.b, 0.03 * a)); ctx.fillStyle = tg; ctx.fill(body);
      const line = new Path2D(); line.moveTo(ridge[0][0], ridge[0][1]); curve(line, ridge, false);
      ctx.strokeStyle = rgba(mix(col.a, col.c, (1 - fog) * 0.6), 0.95 * a); ctx.lineWidth = Math.max(0.7, 2.4 * dpr * (1 - fog * 0.75));
      if (k === 0 && gk > 0) { ctx.save(); ctx.shadowColor = rgba(col.a, 0.9); ctx.shadowBlur = 14 * dpr * gk; ctx.stroke(line); ctx.restore(); }
      else ctx.stroke(line);
    }
  }

  // Tunnel: rings shaped by the spectrum fly at the camera and turn; treble throws sparks past it
  function drawTunnel(ctx, w, h, o, st, col, dpr, dt) {
    const n = 24, v = analyse(st, o, n, dt), N = 12, M = 48, e = st.e, sc = o.scale || 1;
    history(st, v, dt, N, 0.07 / (o.speed || 1), o.calm);
    if (!o.calm) st.travel = ((st.travel || 0) + dt * (o.speed || 1) * (0.35 + e.bass * 1.6)) % N;
    const tr = o.calm ? 0 : st.travel || 0, sway = o.calm ? 0 : 1;
    const zn = 1.2, f = Math.min(w, h) * 0.42 * zn * sc;
    const cam = { cx: w / 2 + Math.sin(st.phase * 0.31) * w * 0.03 * sway, hy: h / 2 + Math.cos(st.phase * 0.23) * h * 0.03 * sway, zn, f, camY: 0 };
    const gk = o.glow == null ? 1 : o.glow, depth = N * 0.9;
    // the vanishing point glows with the bass
    const vg = ctx.createRadialGradient(cam.cx, cam.hy, 0, cam.cx, cam.hy, Math.min(w, h) * (0.18 + e.bass * 0.22));
    vg.addColorStop(0, rgba(mix(col.c, [255, 255, 255], 0.5), 0.5 + e.level * 0.4)); vg.addColorStop(0.4, rgba(col.a, 0.2)); vg.addColorStop(1, rgba(col.b, 0));
    ctx.fillStyle = vg; ctx.fillRect(0, 0, w, h);
    const rings = [];
    for (let i = 0; i < N; i++) {
      const z = (((i - tr) % N + N) % N) * 0.9;   // ring i is i steps out; travel brings it closer
      const age = clamp(Math.round(z / depth * (st.h3.length - 1)), 0, st.h3.length - 1), row = st.h3[age];
      const rot = (i % 2 ? 1 : -1) * st.phase * 0.18 + i * 0.26, ps = [];
      for (let k = 0; k < M; k++) {
        const t = k / M, ang = t * TAU + rot, j = Math.min(n - 1, Math.floor((t < 0.5 ? t : 1 - t) * 2 * n));
        const r = 1 + Math.min(1.1, row[j]) * 0.42 * (k % 2 ? 1 : 0.8);
        const p = project(cam, Math.cos(ang) * r, Math.sin(ang) * r, z); ps.push(p);
      }
      rings.push({ z, ps });
    }
    rings.sort((a, b) => b.z - a.z);
    for (let i = 0; i < rings.length; i++) {
      const { z, ps } = rings[i], near = 1 - clamp(z / depth, 0, 1), a = Math.pow(near, 1.4) * (z < 0.35 ? z / 0.35 : 1);
      if (a < 0.02) continue;
      const ring = new Path2D(); curve(ring, ps, true);
      ctx.fillStyle = rgba(col.b, 0.05 * a); ctx.fill(ring);
      ctx.strokeStyle = rgba(mix(col.b, col.a, near), 0.9 * a); ctx.lineWidth = Math.max(0.6, 2.6 * dpr * near);
      if (near > 0.8 && gk > 0) { ctx.save(); ctx.shadowColor = rgba(col.a, 0.85); ctx.shadowBlur = 12 * dpr * gk; ctx.stroke(ring); ctx.restore(); }
      else ctx.stroke(ring);
      // struts to the next ring out give the tunnel its walls
      const next = rings[i - 1];
      if (next) { const lat = new Path2D(); for (let k = 0; k < M; k += 6) { lat.moveTo(ps[k][0], ps[k][1]); lat.lineTo(next.ps[k][0], next.ps[k][1]); } ctx.strokeStyle = rgba(col.c, 0.12 * a); ctx.lineWidth = Math.max(0.5, dpr * near); ctx.stroke(lat); }
    }
    // sparks: born in the distance on the treble, they rush past the camera
    const cap = Math.round(90 * (o.particles == null ? 1 : o.particles) * (o.calm ? 0 : 1));
    const sp = st.sparks || (st.sparks = []);
    if (cap > 0) { st.sacc = (st.sacc || 0) + dt * 70 * e.treble; while (st.sacc >= 1 && sp.length < cap) { st.sacc -= 1; const ang = (sp.length * 2.399 + st.phase) % TAU; sp.push({ ang, r: 0.4 + (sp.length % 7) / 7 * 1.1, z: depth, c: sp.length % 3 ? col.a : col.c }); } if (st.sacc > 4) st.sacc = 0; }
    let m = 0;
    for (const p of sp) {
      p.z -= dt * (o.speed || 1) * (3 + e.bass * 6);
      if (p.z <= 0.05) continue;
      const [x, y, s] = project(cam, Math.cos(p.ang) * p.r, Math.sin(p.ang) * p.r, p.z), sz = s * 0.05 * dpr;
      ctx.globalAlpha = clamp((1 - p.z / depth) * 1.2, 0, 1) * 0.9; ctx.drawImage(sprite(p.c), x - sz, y - sz, sz * 2, sz * 2);
      sp[m++] = p;
    }
    sp.length = m; ctx.globalAlpha = 1;
  }

  // a pooled particle system: spawn `rate` per second up to `cap`, move, fade, draw as light
  function emitAndDraw(ctx, st, dt, cap, rate, make, speed, step) {
    const ps = st.parts;
    if (cap > 0) { st.acc = (st.acc || 0) + rate * dt; while (st.acc >= 1 && ps.length < cap) { ps.push(make()); st.acc -= 1; } if (st.acc > 4) st.acc = 0; }
    const sp = speed || 1;
    let j = 0;
    for (let i = 0; i < ps.length; i++) {
      const p = ps[i]; p.life += dt;
      if (p.life >= p.max) continue;
      if (step) step(p);
      p.x += p.vx * dt * sp; p.y += p.vy * dt * sp;
      const f = p.life / p.max, a = f < 0.15 ? f / 0.15 : 1 - (f - 0.15) / 0.85, s = p.s * (1 + f * 0.6) * 3;
      ctx.globalAlpha = a * 0.9; ctx.drawImage(sprite(p.c), p.x - s, p.y - s, s * 2, s * 2);
      ps[j++] = p;
    }
    ps.length = j; ctx.globalAlpha = 1;
  }

  /** o: { mode, freq, wave, t, dpr, playing, colors {a,b,c} (rgb arrays), intensity, speed, bass, mid, treble,
   *  glow, particles, scale, bgA, align ('bottom' | 'center'), calm (reduced motion); vinyl: art, label, sub,
   *  rpm, size, light, bg, shadow, camYaw, camTilt, progress } */
  function draw(canvas, o) {
    const dpr = o.dpr || Math.min(2, root.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    const st = stateOf(canvas), mode = modeOf(o.mode), t = o.t || 0;
    // a style change keeps the last frame and fades it out over the new one: no blank frame, no jump
    if (st.mode && st.mode !== mode && canvas.width > 1) {
      const snap = document.createElement('canvas'); snap.width = canvas.width; snap.height = canvas.height;
      snap.getContext('2d').drawImage(canvas, 0, 0); st.fade = { c: snap, t0: t }; st.parts.length = 0;
    }
    st.mode = mode;
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, w, h);
    const dt = st.last ? clamp((t - st.last) / 1000, 0, 0.1) : 1 / 30; st.last = t;
    st.phase += dt * (o.speed || 1) * (o.calm ? 0 : 1);
    const c = o.colors || FROST, col = { a: c.a || FROST.a, b: c.b || FROST.b, c: c.c || FROST.c };
    if (mode === 'vinyl') { analyse(st, o, 24, dt); drawVinyl(ctx, w, h, o, canvas, dpr, st, col, dt); }
    else if (mode === 'bars') drawBars(ctx, w, h, o, st, col, dpr, dt);
    else if (mode === 'wave') drawWave(ctx, w, h, o, st, col, dpr, dt);
    else if (mode === 'spectrum') drawAurora(ctx, w, h, o, st, col, dpr, dt);
    else if (mode === 'circle') drawHalo(ctx, w, h, o, st, col, dpr, dt);
    else if (mode === 'crystal') drawCrystal(ctx, w, h, o, st, col, dpr, dt);
    else if (mode === 'skyline') drawSkyline(ctx, w, h, o, st, col, dpr, dt);
    else if (mode === 'terrain') drawTerrain(ctx, w, h, o, st, col, dpr, dt);
    else if (mode === 'tunnel') drawTunnel(ctx, w, h, o, st, col, dpr, dt);
    else drawNebula(ctx, w, h, o, st, col, dpr, dt);
    if (st.fade) {
      const p = (t - st.fade.t0) / 450;
      if (p >= 1 || p < 0) st.fade = null;
      else { ctx.globalAlpha = 1 - ease(p); ctx.drawImage(st.fade.c, 0, 0, w, h); ctx.globalAlpha = 1; }
    }
    return { bass: st.e.bass, mid: st.e.mid, treble: st.e.treble, level: st.e.level };
  }
  root.FrostViz = { MODES, KIND, modeOf, draw, energy, bins, FROST, _test: { project, history, mirrorIdx } };
})(window);
