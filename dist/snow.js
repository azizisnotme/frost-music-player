'use strict';
/* Snowfall: a few soft flakes drifting over the window. Sparse by design (about one flake per 38,000 px²,
   at most 60), drawn 20 times a second on one canvas. Each frame WebView2 produces costs about 0.2% of a
   core whatever is drawn, so the frame rate is the cost; the flakes move at most ~1.3 px a frame, so 20 is
   smooth. Paused while the window is minimised or hidden, and off with Settings › Appearance › Snowfall,
   with Animations off, or with Windows' reduce-motion setting. It sits above the panels, so the frosted
   glass never blurs the flakes away. */
(function () {
  let cv = null, ctx = null, raf = 0, tick = 0, last = 0, w = 0, h = 0;
  const flakes = [];
  const wanted = () => !MOBILE && !!S.settings && S.settings.snow !== false && S.settings.animations !== false && !reduceMotion() && !offScreen();   // reduceMotion(), offScreen(): app.js
  function flake(anywhere) {
    const r = 0.6 + Math.random() ** 2 * 2.1;
    return { x: Math.random() * w, y: anywhere ? Math.random() * h : -6, r, vy: 9 + r * 8, vx: (Math.random() - 0.5) * 6, ph: Math.random() * 6.283, a: 0.22 + Math.random() * 0.42 };
  }
  function size() {
    const dpr = Math.min(1.5, devicePixelRatio || 1);
    w = innerWidth; h = innerHeight;
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // Snowfall intensity scales the count (at most 120 flakes at 200 %)
    const k = Math.max(0.1, Math.min(2, S.settings.snowK ?? 1)), n = Math.min(Math.round(60 * k), Math.round((w * h) / 38000 * k));
    while (flakes.length < n) flakes.push(flake(true));
    flakes.length = n;
  }
  // one animation frame is asked for only when a frame is due: asking on every vsync (180 Hz screens) and
  // skipping most of them kept the whole render pipeline running at the screen's rate (~10% of a core)
  function frame(t) {
    raf = 0;
    tick = setTimeout(() => { tick = 0; raf = requestAnimationFrame(frame); }, 47);
    const dt = Math.min(0.1, (t - last) / 1000) * Math.max(0.2, S.settings.animK ?? 1); last = t;   // Animation intensity: drift speed
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = document.documentElement.classList.contains('light') ? '#7c9fd0' : '#e6f6ff';
    for (const f of flakes) {
      f.ph += dt * 0.8; f.y += f.vy * dt; f.x += (f.vx + Math.sin(f.ph) * 6) * dt;
      if (f.y > h + 6) Object.assign(f, flake(false));
      if (f.x < -6) f.x = w + 6; else if (f.x > w + 6) f.x = -6;
      ctx.globalAlpha = f.a;
      ctx.beginPath(); ctx.arc(f.x, f.y, f.r, 0, 6.283); ctx.fill();
    }
  }
  function snowSync(resize) {
    const on = wanted();
    if (resize === true && cv) size();
    if (on && !cv) {
      cv = document.createElement('canvas'); cv.id = 'snow'; cv.setAttribute('aria-hidden', 'true');
      document.body.append(cv); ctx = cv.getContext('2d'); size();
      addEventListener('resize', size);
    }
    if (cv) cv.hidden = !on;
    if (on && !raf && !tick) { last = performance.now(); raf = requestAnimationFrame(frame); }
    if (!on && (raf || tick)) { cancelAnimationFrame(raf); clearTimeout(tick); raf = tick = 0; ctx.clearRect(0, 0, w, h); }
  }
  document.addEventListener('visibilitychange', () => snowSync());
  globalThis.snowSync = snowSync;
})();
