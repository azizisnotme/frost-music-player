'use strict';
/* Frost visualizer: draws analyser data (frequency bytes 0..255, waveform bytes centred on 128).
   Shared by the main window and the floating mini player; it never invents a signal: with no
   data, or silence, it draws nothing but a flat baseline. */
(function (root) {
  const MODES = [
    ['bars', 'Spectrum bars'], ['wave', 'Waveform'], ['circle', 'Circular spectrum'],
    ['spectrum', 'Frequency curve'], ['ambient', 'Ambient glow'], ['art', 'Artwork pulse'], ['vinyl', 'Vinyl record'],
  ];
  // log-spaced bins so bass doesn't swallow the picture
  function bins(freq, n) {
    const out = new Float32Array(n);
    if (!freq || !freq.length) return out;
    const max = freq.length * 0.72;
    for (let i = 0; i < n; i++) {
      const a = Math.floor(Math.pow(max, i / n)), b = Math.max(a + 1, Math.floor(Math.pow(max, (i + 1) / n)));
      let s = 0;
      for (let k = a; k < b; k++) s += freq[k];
      out[i] = s / (b - a) / 255;
    }
    return out;
  }
  function energy(freq) {
    if (!freq || !freq.length) return { bass: 0, mid: 0, treble: 0, level: 0 };
    const n = freq.length, avg = (a, b) => { let s = 0; for (let i = a; i < b; i++) s += freq[i]; return s / Math.max(1, b - a) / 255; };
    const bass = avg(1, Math.floor(n * 0.03)), mid = avg(Math.floor(n * 0.03), Math.floor(n * 0.2)), treble = avg(Math.floor(n * 0.2), Math.floor(n * 0.6));
    return { bass, mid, treble, level: bass * 0.5 + mid * 0.35 + treble * 0.15 };
  }
  function palette(ctx, c) {
    const s = getComputedStyle(c);
    return { a: s.getPropertyValue('--viz-a').trim() || '#7dd3fc', b: s.getPropertyValue('--viz-b').trim() || '#c4b5fd' };
  }
  const peaks = new WeakMap();
  // ---------------------------------------------------------------- vinyl record
  // The disc (grooves, label, artwork) is drawn once into an offscreen canvas and only rotated per frame;
  // reflections and the tonearm are drawn on top and do not turn, which is what makes it read as a real record.
  const vinyl = new WeakMap(), images = new Map();
  function image(url) {
    if (!url) return null;
    let im = images.get(url);
    if (!im) {
      if (images.size > 24) images.delete(images.keys().next().value);   // bounded: a few covers at most
      im = new Image(); im.decoding = 'async'; im.src = url; images.set(url, im);
    }
    return im.complete && im.naturalWidth ? im : null;
  }
  function seeded(n) { let x = n || 1; return () => { x = (x * 16807) % 2147483647; return x / 2147483647; }; }
  function bakeDisc(D, art, label, sub) {
    const c = document.createElement('canvas'); c.width = c.height = D;
    const g = c.getContext('2d'), R = D / 2, rnd = seeded(D + (label || '').length * 131);
    g.translate(R, R);
    const base = g.createRadialGradient(0, 0, R * 0.3, 0, 0, R);
    base.addColorStop(0, '#16161a'); base.addColorStop(0.7, '#0d0d10'); base.addColorStop(1, '#060608');
    g.fillStyle = base; g.beginPath(); g.arc(0, 0, R, 0, Math.PI * 2); g.fill();
    // grooves: hundreds of fine rings, a few quiet bands between tracks
    const lab = R * 0.34, step = Math.max(1, D / 520);
    const bands = [0.52, 0.64, 0.75, 0.86].map(f => R * f);
    g.lineWidth = Math.max(0.6, step * 0.55);
    for (let r = lab + R * 0.05; r < R * 0.965; r += step) {
      const inBand = bands.some(b => Math.abs(r - b) < step * 2.5);
      g.strokeStyle = inBand ? 'rgba(0,0,0,.55)' : `rgba(255,255,255,${(0.025 + rnd() * 0.04).toFixed(3)})`;
      g.beginPath(); g.arc(0, 0, r, 0, Math.PI * 2); g.stroke();
      // each groove is a lit ridge with a shadowed valley beside it, so the surface reads as cut, not printed
      if (!inBand) { g.strokeStyle = 'rgba(0,0,0,.32)'; g.beginPath(); g.arc(0, 0, r + step * 0.5, 0, Math.PI * 2); g.stroke(); }
    }
    // the quiet bands between tracks sit lower: a bright outer edge where the light catches the step
    g.lineWidth = Math.max(0.6, step * 0.7);
    for (const b of bands) { g.strokeStyle = 'rgba(255,255,255,.09)'; g.beginPath(); g.arc(0, 0, b + step * 2.8, 0, Math.PI * 2); g.stroke(); }
    // uneven pressing: faint arcs so the turning disc is visible, as on a real record under light
    for (let k = 0; k < 7; k++) {
      const r = lab + R * 0.08 + rnd() * R * 0.55, a = rnd() * Math.PI * 2;
      g.strokeStyle = `rgba(255,255,255,${(0.05 + rnd() * 0.05).toFixed(3)})`; g.lineWidth = step * (1 + rnd() * 2);
      g.beginPath(); g.arc(0, 0, r, a, a + 0.5 + rnd() * 1.2); g.stroke();
    }
    // lead-in rim
    g.strokeStyle = 'rgba(255,255,255,.12)'; g.lineWidth = step * 1.5; g.beginPath(); g.arc(0, 0, R * 0.985, 0, Math.PI * 2); g.stroke();
    // label: the current cover, or a typographic label with the artist and title
    g.save(); g.beginPath(); g.arc(0, 0, lab, 0, Math.PI * 2); g.clip();
    if (art) {
      const s = Math.max((lab * 2) / art.naturalWidth, (lab * 2) / art.naturalHeight);
      g.drawImage(art, -art.naturalWidth * s / 2, -art.naturalHeight * s / 2, art.naturalWidth * s, art.naturalHeight * s);
      g.fillStyle = 'rgba(0,0,0,.12)'; g.fillRect(-lab, -lab, lab * 2, lab * 2);
    } else {
      const lg = g.createLinearGradient(-lab, -lab, lab, lab); lg.addColorStop(0, '#7f1d2d'); lg.addColorStop(1, '#3b1d5c');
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
    g.fillStyle = lip; g.beginPath(); g.arc(0, 0, lab + R * 0.04, 0, Math.PI * 2); g.arc(0, 0, lab, 0, Math.PI * 2, true); g.fill('evenodd');
    g.strokeStyle = 'rgba(255,255,255,.16)'; g.lineWidth = Math.max(1, step); g.beginPath(); g.arc(0, 0, lab - step * 0.5, Math.PI * 1.05, Math.PI * 1.75); g.stroke();
    // spindle hole
    g.fillStyle = '#d8d8dc'; g.beginPath(); g.arc(0, 0, R * 0.022, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#222'; g.beginPath(); g.arc(0, 0, R * 0.012, 0, Math.PI * 2); g.fill();
    return c;
  }
  function drawVinyl(ctx, w, h, o, canvas, dpr) {
    let st = vinyl.get(canvas);
    if (!st) { st = { a: 0, last: 0, arm: 0, key: '', disc: null }; vinyl.set(canvas, st); }
    const t = o.t || 0, dt = st.last ? Math.min(0.1, (t - st.last) / 1000) : 0; st.last = t;
    if (o.playing) st.a = (st.a + dt * ((o.rpm || 33.3) / 60) * Math.PI * 2 * (o.speed || 1)) % (Math.PI * 2);
    st.arm += ((o.playing ? 1 : 0) - st.arm) * Math.min(1, dt * 4);   // the arm swings over the record and back
    const light = o.light == null ? 0.6 : o.light, bg = o.bg || 'deck', sh = o.shadow == null ? 0.6 : o.shadow;
    // camera angle (degrees) from the 3D view: edges show thickness on the near side, reflections follow the yaw
    const tiltK = Math.sin(((o.camTilt || 0) * Math.PI) / 180), yawK = Math.sin(((o.camYaw || 0) * Math.PI) / 180);
    const deck = bg === 'deck';
    const box = Math.min(w, h) * (o.size || 0.9);
    const cx = w / 2 - (deck ? box * 0.06 : 0), cy = h / 2, R = deck ? box * 0.41 : box * 0.48;
    if (bg === 'glow') {
      const gl = ctx.createRadialGradient(cx, cy, R * 0.6, cx, cy, R * 1.6);
      gl.addColorStop(0, 'rgba(160,30,50,.35)'); gl.addColorStop(1, 'transparent'); ctx.fillStyle = gl; ctx.fillRect(0, 0, w, h);
    }
    if (deck) {
      const dw = box * 1.12, dh = box * 0.98, dx = w / 2 - dw / 2, dy = cy - dh / 2, rr = box * 0.035;
      ctx.save(); ctx.shadowColor = `rgba(0,0,0,${sh.toFixed(2)})`; ctx.shadowBlur = 40 * dpr; ctx.shadowOffsetY = (18 + 24 * tiltK) * dpr;
      // plinth side: a darker slab below the top face, deeper as the camera tilts
      const th = box * (0.015 + 0.05 * tiltK);
      ctx.fillStyle = '#0b0809'; ctx.beginPath(); ctx.roundRect ? ctx.roundRect(dx - yawK * th, dy + th, dw, dh, rr) : ctx.rect(dx, dy + th, dw, dh); ctx.fill();
      ctx.shadowColor = 'transparent';
      const pg = ctx.createLinearGradient(dx, dy, dx, dy + dh); pg.addColorStop(0, '#2a1e20'); pg.addColorStop(1, '#141012');
      ctx.fillStyle = pg; ctx.beginPath(); ctx.roundRect ? ctx.roundRect(dx, dy, dw, dh, rr) : ctx.rect(dx, dy, dw, dh); ctx.fill(); ctx.restore();
      ctx.strokeStyle = 'rgba(255,255,255,.07)'; ctx.lineWidth = dpr; ctx.beginPath(); ctx.roundRect ? ctx.roundRect(dx + 0.5, dy + 0.5, dw - 1, dh - 1, rr) : ctx.rect(dx, dy, dw, dh); ctx.stroke();
      // platter
      ctx.fillStyle = '#0a0a0b'; ctx.beginPath(); ctx.arc(cx, cy, R * 1.04, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,.08)'; ctx.beginPath(); ctx.arc(cx, cy, R * 1.04, 0, Math.PI * 2); ctx.stroke();
    } else {
      ctx.save(); ctx.shadowColor = `rgba(0,0,0,${(sh * 0.92).toFixed(2)})`; ctx.shadowBlur = 30 * dpr; ctx.shadowOffsetY = (12 + 20 * tiltK) * dpr;
      ctx.fillStyle = '#08080a'; ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    }
    // disc, rebuilt only when its size or label changes
    const D = Math.max(64, Math.round(R * 2)), art = image(o.art);
    const key = `${D}|${o.art || ''}|${art ? 1 : 0}|${o.label || ''}`;
    if (st.key !== key) { st.disc = bakeDisc(D, art, o.label, o.sub); st.key = key; }
    // record edge: a thin dark rim offset toward the viewer, so the disc reads as a slab, not a sticker
    const et = R * (0.008 + 0.03 * tiltK);
    if (et > 0.5) { ctx.fillStyle = '#030304'; ctx.beginPath(); ctx.arc(cx - yawK * et, cy + et, R, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,.06)'; ctx.lineWidth = dpr; ctx.beginPath(); ctx.arc(cx - yawK * et, cy + et, R - dpr, 0.15 * Math.PI, 0.85 * Math.PI); ctx.stroke(); }
    ctx.save(); ctx.translate(cx, cy); ctx.rotate(st.a); ctx.drawImage(st.disc, -D / 2, -D / 2); ctx.restore();
    // fixed reflections: two soft wedges of light that stay put while the record turns
    if (light > 0 && ctx.createConicGradient) {
      const cg = ctx.createConicGradient(-Math.PI / 4 + yawK * 0.9 - tiltK * 0.3, cx, cy), a = (0.16 * light).toFixed(3), z = 'rgba(255,255,255,0)';
      cg.addColorStop(0, z); cg.addColorStop(0.06, `rgba(255,255,255,${a})`); cg.addColorStop(0.13, z);
      cg.addColorStop(0.5, z); cg.addColorStop(0.56, `rgba(255,240,240,${(a * 0.7).toFixed(3)})`); cg.addColorStop(0.63, z); cg.addColorStop(1, z);
      ctx.save(); ctx.beginPath(); ctx.arc(cx, cy, R * 0.985, 0, Math.PI * 2); ctx.arc(cx, cy, R * 0.36, 0, Math.PI * 2, true); ctx.clip('evenodd');
      ctx.fillStyle = cg; ctx.fillRect(cx - R, cy - R, R * 2, R * 2); ctx.restore();
      const rim = ctx.createRadialGradient(cx - R * 0.3, cy - R * 0.4, R * 0.1, cx, cy, R);
      rim.addColorStop(0, `rgba(255,255,255,${(0.05 * light).toFixed(3)})`); rim.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = rim; ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.fill();
    }
    if (deck) {
      // tonearm: pivot top-right, resting beside the record when paused
      const px = cx + R * 1.18, py = cy - R * 0.92, len = R * 1.28;
      // played, the stylus starts at the lead-in (about 0.9 R) and works inward with the song's progress
      const rest = Math.PI * 0.48, play = Math.PI * (0.592 + 0.09 * Math.min(1, Math.max(0, o.progress || 0)));
      const ang = rest + (play - rest) * st.arm;
      const hx = px + Math.cos(ang) * len, hy = py + Math.sin(ang) * len;
      const metal = (x0, y0, x1, y1) => { const g = ctx.createLinearGradient(x0, y0, x1, y1); g.addColorStop(0, '#f2f2f4'); g.addColorStop(0.5, '#9a9aa2'); g.addColorStop(1, '#d4d4da'); return g; };
      ctx.save(); ctx.shadowColor = 'rgba(0,0,0,.55)'; ctx.shadowBlur = 10 * dpr; ctx.shadowOffsetX = 4 * dpr; ctx.shadowOffsetY = 6 * dpr;
      ctx.fillStyle = metal(px - R * 0.1, py - R * 0.1, px + R * 0.1, py + R * 0.1); ctx.beginPath(); ctx.arc(px, py, R * 0.1, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = metal(px, py, hx, hy); ctx.lineCap = 'round'; ctx.lineWidth = R * 0.03;
      ctx.beginPath(); ctx.moveTo(px - Math.cos(ang) * R * 0.18, py - Math.sin(ang) * R * 0.18); ctx.lineTo(hx, hy); ctx.stroke();
      ctx.fillStyle = '#3a3a40'; ctx.beginPath(); ctx.arc(px - Math.cos(ang) * R * 0.2, py - Math.sin(ang) * R * 0.2, R * 0.055, 0, Math.PI * 2); ctx.fill();
      ctx.translate(hx, hy); ctx.rotate(ang + Math.PI / 2 + 0.35); ctx.fillStyle = '#d8d8de'; ctx.fillRect(-R * 0.035, -R * 0.02, R * 0.07, R * 0.12);
      ctx.restore();
      ctx.fillStyle = `rgba(239,68,68,${o.playing ? 0.9 : 0.25})`; ctx.beginPath(); ctx.arc(cx - R * 1.02, cy + R * 0.98, R * 0.025, 0, Math.PI * 2); ctx.fill();
    }
  }
  /** o: { mode, intensity (0.5..2), freq, wave, dpr, speed; vinyl: art, label, sub, playing, rpm, size, light, bg } */
  function draw(canvas, o) {
    const dpr = o.dpr || Math.min(2, root.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, w, h);
    const k = o.intensity || 1, col = palette(ctx, canvas);
    const grad = (x0, y0, x1, y1) => { const g = ctx.createLinearGradient(x0, y0, x1, y1); g.addColorStop(0, col.a); g.addColorStop(1, col.b); return g; };
    const mode = o.mode || 'bars';
    if (mode === 'vinyl') { drawVinyl(ctx, w, h, o, canvas, dpr); return energy(o.freq); }
    if (mode === 'bars') {
      const n = Math.max(16, Math.min(96, Math.floor(w / (7 * dpr)))), v = bins(o.freq, n), gap = 2 * dpr, bw = (w - gap * (n - 1)) / n;
      let pk = peaks.get(canvas); if (!pk || pk.length !== n) { pk = new Float32Array(n); peaks.set(canvas, pk); }
      ctx.fillStyle = grad(0, h, 0, 0);
      for (let i = 0; i < n; i++) {
        const bh = Math.max(dpr, Math.min(1, v[i] * k) * h * 0.96);
        pk[i] = Math.max(bh, pk[i] - h * 0.012 * (o.speed || 1));
        const x = i * (bw + gap);
        ctx.globalAlpha = 0.9; ctx.beginPath(); ctx.roundRect ? ctx.roundRect(x, h - bh, bw, bh, Math.min(bw / 2, 3 * dpr)) : ctx.rect(x, h - bh, bw, bh); ctx.fill();
        ctx.globalAlpha = 0.5; ctx.fillRect(x, h - pk[i] - 2 * dpr, bw, 1.5 * dpr);
      }
      ctx.globalAlpha = 1;
    } else if (mode === 'wave') {
      const d = o.wave; ctx.lineWidth = 2.2 * dpr; ctx.strokeStyle = grad(0, 0, w, 0); ctx.shadowColor = col.a; ctx.shadowBlur = 10 * dpr;
      ctx.beginPath();
      const n = d && d.length ? d.length : 2;
      for (let i = 0; i < n; i++) {
        const y = d && d.length ? h / 2 + ((d[i] - 128) / 128) * (h / 2) * 0.9 * k : h / 2;
        const x = (i / (n - 1)) * w;
        i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
      }
      ctx.stroke(); ctx.shadowBlur = 0;
    } else if (mode === 'circle') {
      const n = 96, v = bins(o.freq, n / 2), cx = w / 2, cy = h / 2, r0 = Math.min(w, h) * 0.24;
      const e = energy(o.freq);
      ctx.beginPath(); ctx.arc(cx, cy, r0 * (0.92 + e.bass * 0.25 * k), 0, Math.PI * 2);
      ctx.fillStyle = col.b; ctx.globalAlpha = 0.12 + e.bass * 0.25; ctx.fill(); ctx.globalAlpha = 1;
      ctx.lineWidth = Math.max(2, (Math.PI * 2 * r0 / n) * 0.55); ctx.lineCap = 'round'; ctx.strokeStyle = grad(cx - r0, cy - r0, cx + r0, cy + r0);
      for (let i = 0; i < n; i++) {
        const val = v[i < n / 2 ? i : n - 1 - i], len = Math.min(Math.min(w, h) * 0.24, val * k * Math.min(w, h) * 0.26) + dpr;
        const a = (i / n) * Math.PI * 2 - Math.PI / 2, c = Math.cos(a), s = Math.sin(a);
        ctx.beginPath(); ctx.moveTo(cx + c * r0, cy + s * r0); ctx.lineTo(cx + c * (r0 + len), cy + s * (r0 + len)); ctx.stroke();
      }
    } else if (mode === 'spectrum') {
      const n = 64, v = bins(o.freq, n);
      const pts = []; for (let i = 0; i < n; i++) pts.push([(i / (n - 1)) * w, h - Math.min(1, v[i] * k) * h * 0.92]);
      const path = () => { ctx.moveTo(0, h); ctx.lineTo(pts[0][0], pts[0][1]); for (let i = 1; i < n; i++) { const [x0, y0] = pts[i - 1], [x1, y1] = pts[i]; ctx.quadraticCurveTo(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2); } ctx.lineTo(w, h); ctx.closePath(); };
      ctx.beginPath(); path(); const g = ctx.createLinearGradient(0, 0, 0, h); g.addColorStop(0, col.a); g.addColorStop(1, 'transparent');
      ctx.fillStyle = g; ctx.globalAlpha = 0.55; ctx.fill(); ctx.globalAlpha = 1; ctx.lineWidth = 2 * dpr; ctx.strokeStyle = grad(0, 0, w, 0); ctx.stroke();
    } else if (mode === 'ambient') {
      const e = energy(o.freq), t = (o.t || 0) / 1000 * (o.speed || 1);
      const orb = (x, y, r, c, a) => { const g = ctx.createRadialGradient(x, y, 0, x, y, r); g.addColorStop(0, c); g.addColorStop(1, 'transparent'); ctx.globalAlpha = a; ctx.fillStyle = g; ctx.fillRect(0, 0, w, h); };
      const m = Math.max(w, h);
      orb(w * (0.3 + Math.sin(t * 0.3) * 0.08), h * 0.55, m * (0.25 + e.bass * 0.45 * k), col.a, Math.min(0.85, 0.15 + e.bass * 0.9 * k));
      orb(w * (0.7 + Math.cos(t * 0.25) * 0.08), h * 0.45, m * (0.2 + e.mid * 0.45 * k), col.b, Math.min(0.8, 0.12 + e.mid * 0.9 * k));
      orb(w * 0.5, h * (0.3 + Math.sin(t * 0.4) * 0.06), m * (0.12 + e.treble * 0.4 * k), '#e0f2fe', Math.min(0.5, e.treble * 0.8 * k));
      ctx.globalAlpha = 1;
    }
    return energy(o.freq);
  }
  root.FrostViz = { MODES, draw, energy, bins };
})(window);
