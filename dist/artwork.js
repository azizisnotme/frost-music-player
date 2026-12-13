'use strict';
/* Artwork analysis, shared by the main window and the mini player. One small read of each cover gives:
   - crop: the cover's real picture inside it. YouTube's 4:3 frames (hqdefault) carry black letterbox bars
     above and below a 16:9 picture, often with a plain band either side of a square cover. Showing those
     with object-fit: cover left a black strip along the top. The bars are found by their pixels (uniform
     rows and columns matching the edge) and cut off on screen with object-view-box; files are never changed.
   - palette: the cover's main colours, by hue, weighted by how much of the picture they cover and how
     colourful they are, so a few bright pixels or a grey background don't win.
   Results are cached by URL (palettes also across launches). */
(function (root) {
  const done = new Map(), pending = new Map();
  const KEY = 'frost-art-v2', MAX = 600;
  try { localStorage.removeItem('frost-art-v1'); } catch { }   // 2.10 beta cache (it trimmed square covers)
  try { const saved = JSON.parse(localStorage.getItem(KEY) || '[]'); for (const [u, v] of saved) done.set(u, v); } catch { }
  let saveT = 0;
  const persist = () => { clearTimeout(saveT); saveT = setTimeout(() => { try { localStorage.setItem(KEY, JSON.stringify([...done].slice(-MAX))); } catch { } }, 1500); };

  // ---- colour helpers (0..255 rgb, 0..1 hsl)
  function hsl([r, g, b]) {
    r /= 255; g /= 255; b /= 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
    if (!d) return [0, 0, l];
    const s = d / (1 - Math.abs(2 * l - 1));
    const h = mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [h / 6, s, l];
  }
  function rgb([h, s, l]) {
    const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h * 6) % 2) - 1)), m = l - c / 2, k = Math.floor(h * 6) % 6;
    const [r, g, b] = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][k < 0 ? k + 6 : k];
    return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
  }
  const hex = c => '#' + c.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
  const parse = s => { const m = /^#?([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(String(s).trim()); return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : null; };
  const lum = ([r, g, b]) => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };

  // ---- letterbox: trim uniform edge rows/columns that match the edge colour
  function trimEdges(d, W, H) {
    // letterboxing only happens when a cover is put in a frame of another shape (4:3, 16:9); a square cover's
    // plain border is part of its design (4:44, framed prints) and is kept
    if (Math.abs(W - H) / Math.max(W, H) < 0.04) return null;
    const px = (x, y) => { const i = (y * W + x) * 4; return [d[i], d[i + 1], d[i + 2]]; };
    const line = (horiz, k, from, to) => {   // mean and spread of one row (horiz) or column
      let s0 = 0, s1 = 0, s2 = 0, q = 0, n = 0;
      for (let t = from; t < to; t++) { const [r, g, b] = horiz ? px(t, k) : px(k, t); const y = 0.3 * r + 0.59 * g + 0.11 * b; s0 += r; s1 += g; s2 += b; q += y * y; n++; }
      const m = [s0 / n, s1 / n, s2 / n], my = 0.3 * m[0] + 0.59 * m[1] + 0.11 * m[2];
      return { m, sd: Math.sqrt(Math.max(0, q / n - my * my)) };
    };
    const near = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]) < 42;
    const trim = (horiz, start, dir, limit, from, to) => {
      const edge = line(horiz, start, from, to);
      if (edge.sd > 12) return 0;
      let k = 0;
      while (k < limit) { const l = line(horiz, start + dir * k, from, to); if (l.sd > 12 || !near(l.m, edge.m)) break; k++; }
      return k;
    };
    let top = trim(true, 0, 1, Math.floor(H * 0.3), 0, W), bottom = trim(true, H - 1, -1, Math.floor(H * 0.3), 0, W);
    // a single bar is a blank area at one edge of a real picture, not a letterbox: keep it
    if (Math.abs(top - bottom) > H * 0.06) top = bottom = 0;
    let left = trim(false, 0, 1, Math.floor(W * 0.3), top, H - bottom), right = trim(false, W - 1, -1, Math.floor(W * 0.3), top, H - bottom);
    if (Math.abs(left - right) > W * 0.06) left = right = 0;
    const f = [top / H, right / W, bottom / H, left / W].map(v => (v < 0.02 ? 0 : +v.toFixed(4)));
    return f.some(Boolean) ? f : null;
  }

  // ---- palette: hue histogram over the cropped picture
  function paletteOf(d, W, H, crop) {
    const [t, r, b, l] = crop || [0, 0, 0, 0];
    const x0 = Math.floor(l * W), x1 = Math.ceil((1 - r) * W), y0 = Math.floor(t * H), y1 = Math.ceil((1 - b) * H);
    const B = 24, buckets = Array.from({ length: B }, () => ({ w: 0, r: 0, g: 0, b: 0, s: 0, l: 0 }));
    let total = 0, colourful = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const i = (y * W + x) * 4, c = [d[i], d[i + 1], d[i + 2]], [hh, s, ll] = hsl(c);
      total++;
      if (s < 0.2 || ll < 0.1 || ll > 0.92) continue;
      const w = s * (1 - Math.abs(ll - 0.5) * 1.4);
      if (w <= 0) continue;
      colourful += w;
      const k = Math.floor(hh * B) % B, bk = buckets[k];
      bk.w += w; bk.r += c[0] * w; bk.g += c[1] * w; bk.b += c[2] * w;
    }
    // too little colour in the picture: no palette, the theme's own colours stay
    if (!total || colourful / total < 0.04) return null;
    // neighbouring hue buckets belong together: smooth before choosing
    const sm = buckets.map((bk, k) => { const p = buckets[(k + B - 1) % B], n = buckets[(k + 1) % B]; return { k, w: bk.w + 0.5 * (p.w + n.w), own: bk }; }).sort((x, y) => y.w - x.w);
    const avg = bk => bk.w ? [bk.r / bk.w, bk.g / bk.w, bk.b / bk.w] : null;
    const first = sm[0], a = avg(first.own) || avg(buckets[(first.k + 1) % B]);
    if (!a) return null;
    const dist = k => { const x = Math.abs(k - first.k); return Math.min(x, B - x) * (360 / B); };
    const second = sm.find(x => dist(x.k) >= 40 && x.own.w > first.w * 0.12);
    let b2 = second ? avg(second.own) : null;
    if (!b2) { const [hh, s, ll] = hsl(a); b2 = rgb([(hh + 0.09) % 1, Math.min(1, s * 0.9), Math.min(0.8, ll + 0.08)]); }   // analogous partner
    return { a: hex(a), b: hex(b2), share: +(colourful / total).toFixed(3) };
  }

  function analyse(url) {
    if (!url) return Promise.resolve(null);
    if (done.has(url)) return Promise.resolve(done.get(url));
    if (pending.has(url)) return pending.get(url);
    const p = new Promise(res => {
      const im = new Image();
      im.crossOrigin = 'anonymous'; im.decoding = 'async';
      const finish = v => { pending.delete(url); if (v) { done.set(url, v); persist(); } res(v); };
      const timer = setTimeout(() => finish(null), 15000);
      im.onload = () => {
        clearTimeout(timer);
        try {
          const nw = im.naturalWidth, nh = im.naturalHeight, k = Math.min(1, 96 / Math.max(nw, nh));
          const W = Math.max(8, Math.round(nw * k)), H = Math.max(8, Math.round(nh * k));
          const c = document.createElement('canvas'); c.width = W; c.height = H;
          const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(im, 0, 0, W, H);
          const d = g.getImageData(0, 0, W, H).data, crop = trimEdges(d, W, H);
          finish({ crop, pal: paletteOf(d, W, H, crop), w: nw, h: nh });
        } catch { finish(null); }   // a host that doesn't allow reading its pixels: shown as it is
      };
      im.onerror = () => { clearTimeout(timer); finish(null); };
      im.src = url;
    });
    pending.set(url, p);
    return p;
  }
  const cropOf = url => (done.get(url) || {}).crop || null;
  const inset = c => `inset(${c.map(v => (v * 100).toFixed(2) + '%').join(' ')})`;
  // every cover that loads is checked once; a cropped one is cut to its picture on screen
  function fit(img) {
    const url = img.currentSrc || img.src;
    if (!url || url.startsWith('data:') || img.closest('[data-nocrop]') || img.classList.contains('logo')) return;
    const known = done.get(url);
    if (known) { if (known.crop) img.style.objectViewBox = inset(known.crop); return; }
    // a square cover has no letterbox worth the read
    if (Math.abs(img.naturalWidth - img.naturalHeight) < 4) return;
    analyse(url).then(v => { if (v && v.crop && (img.currentSrc || img.src) === url) img.style.objectViewBox = inset(v.crop); });
  }
  document.addEventListener('load', e => { if (e.target && e.target.tagName === 'IMG') fit(e.target); }, true);
  root.FrostArt = { analyse, cropOf, fit, color: { hsl, rgb, hex, parse, lum, contrast }, _test: { trimEdges, paletteOf } };
})(window);
