'use strict';
// an image that can't load (offline) is hidden instead of showing a broken-image icon
document.addEventListener('error', e => { if (e.target && e.target.tagName === 'IMG') e.target.style.visibility = 'hidden'; }, true);
/* Floating mini player. Holds no audio: it mirrors the main window's state (mini-state, mini-viz)
   and sends every action back to it (mini-ctl), so there is one playback engine. Its place on
   screen, size and window styles belong to the Rust side (src-tauri/src/mini.rs). */
const T = window.__TAURI__;
const win = T.window.getCurrentWindow();
const $ = s => document.querySelector(s);
const send = (cmd, v) => T.event.emitTo('main', 'mini-ctl', { cmd, v }).catch(() => {});
const P = {
  play: '<path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.2-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5z"/>',
  pause: '<rect x="6" y="4" width="4.2" height="16" rx="1.2"/><rect x="13.8" y="4" width="4.2" height="16" rx="1.2"/>',
  next: '<path d="M5 5.2v13.6a1 1 0 0 0 1.55.83L16 13.3V18a1 1 0 0 0 2 0V6a1 1 0 0 0-2 0v4.7L6.55 4.37A1 1 0 0 0 5 5.2z"/>',
  prev: '<path d="M19 5.2v13.6a1 1 0 0 1-1.55.83L8 13.3V18a1 1 0 0 1-2 0V6a1 1 0 0 1 2 0v4.7l9.45-6.33A1 1 0 0 1 19 5.2z"/>',
  heart: '<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>',
  volume: '<path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>',
  low: '<path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>',
  mute: '<path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="m22 9-6 6M16 9l6 6"/>',
  pin: '<path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  wave: '<path d="M2 12h2M6 8v8M10 4v16M14 7v10M18 10v4M22 12h0"/>',
  shuffle: '<path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.7-1.1 2-1.7 3.3-1.7H22"/><path d="m18 2 4 4-4 4"/><path d="M2 6h1.9c1.5 0 2.9.9 3.6 2.2"/><path d="M22 18h-5.9c-1.3 0-2.6-.7-3.3-1.8l-.5-.8"/><path d="m18 14 4 4-4 4"/>',
  repeat: '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>',
  expand: '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>',
  note: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
};
const icon = (n, fill) => `<svg class="${fill || ['play', 'pause', 'next', 'prev'].includes(n) ? 'fill' : ''}" viewBox="0 0 24 24">${P[n]}</svg>`;
const fmt = s => { s = Math.max(0, Math.floor(s || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

let last = 0, st = null, at = 0, showViz = localStorage.getItem('mini-viz') !== '0', vizData = null, raf = 0, seeking = -1;
[['b-prev', 'prev'], ['b-next', 'next'], ['b-pin', 'pin'], ['b-close', 'x'], ['b-show', 'expand'], ['b-viz', 'wave'], ['b-shuffle', 'shuffle'], ['b-repeat', 'repeat']].forEach(([id, n]) => { $('#' + id).innerHTML = icon(n); });
$('#ph').innerHTML = icon('note');

function render() {
  if (!st) return;
  const root = document.documentElement;
  root.classList.toggle('light', st.theme === 'light');
  if (root.dataset.mode !== st.mode) root.dataset.mode = st.mode || 'standard';
  // the same accents as the main window (palette or song colours); the CSS glides between them
  if (st.accents) { root.style.setProperty('--accent', st.accents.a); root.style.setProperty('--violet', st.accents.b); root.style.setProperty('--accent-3', st.accents.c); }
  $('#shell').classList.toggle('empty', !st.has);
  $('#t').textContent = st.title; $('#a').textContent = st.artist || (st.has ? '' : 'Frost');
  $('#t').title = st.title; $('#a').title = st.artist;
  const art = $('#art');
  if (art.dataset.k !== st.art) {
    art.dataset.k = st.art;
    const old = art.querySelector('img');
    if (st.art) {
      const im = new Image(); im.alt = ''; im.draggable = false; im.style.opacity = '0';
      im.onload = () => { im.style.opacity = '1'; if (old) { old.classList.add('leaving'); setTimeout(() => old.remove(), 500); } };
      im.onerror = () => im.remove();
      im.src = st.art; art.insertBefore(im, $('#vizart'));
    } else if (old) old.remove();
    $('#bgart').style.backgroundImage = st.art ? `url("${st.art}")` : '';
  }
  const play = $('#b-play');
  play.innerHTML = icon(st.playing ? 'pause' : 'play');
  play.classList.toggle('loading', !!st.loading);
  play.title = st.playing ? 'Pause (Space)' : 'Play (Space)';
  const fav = $('#b-fav'); fav.innerHTML = icon('heart', st.fav); fav.classList.toggle('on', st.fav);
  const muted = st.muted || !st.volume;
  $('#b-mute').innerHTML = icon(muted ? 'mute' : st.volume < 0.5 ? 'low' : 'volume');
  const vol = $('#vol');
  if (document.activeElement !== vol) vol.value = Math.round(st.volume * 100);
  vol.style.setProperty('--p', `${muted ? 0 : vol.value}%`);
  $('#b-shuffle').classList.toggle('on', !!st.shuffle);
  $('#b-repeat').classList.toggle('on', st.repeat !== 'off'); $('#b-repeat').classList.toggle('rep1', st.repeat === 'one');
  $('#b-repeat').title = `Repeat: ${st.repeat}`;
  $('#b-pin').classList.toggle('on', !!st.onTop);
  $('#b-pin').title = st.onTop ? 'Always on top: on' : 'Always on top: off';
  $('#b-viz').classList.toggle('on', showViz && st.viz);
  $('#b-viz').hidden = !st.viz;
  // the record and the ring are round: they take the cover's place; the other styles run behind the controls
  $('#viz').hidden = !(showViz && st.viz) || round();
  $('#vizart').hidden = !(showViz && st.viz) || !round();
  $('#art').classList.toggle('disc', !$('#vizart').hidden && st.vizMode === 'vinyl');
  progress();
  loop();
}
const round = () => st && FrostViz.KIND[FrostViz.modeOf(st.vizMode)] === 'stage';
// the visualizer's colours glide to the main window's over about a second, as they do there
let vcol = null;
function vizColors(dt) {
  const to = st.colors;
  if (!to) return null;
  if (!vcol) vcol = { a: to.a.slice(), b: to.b.slice(), c: to.c.slice() };
  const k = 1 - Math.pow(0.02, dt);   // ~98 % of the way in one second
  for (const n of ['a', 'b', 'c']) for (let i = 0; i < 3; i++) vcol[n][i] += (to[n][i] - vcol[n][i]) * k;
  return vcol;
}
function progress() {
  if (!st) return;
  const pos = seeking >= 0 ? seeking * st.dur : st.playing ? st.pos + (performance.now() - at) / 1000 : st.pos;
  const p = st.dur ? Math.min(1, pos / st.dur) : 0;
  $('#bar i').style.width = `${p * 100}%`;
  $('#bar b').style.left = `${p * 100}%`;
  $('#bar').setAttribute('aria-valuenow', Math.round(p * 100));
  $('#cur').textContent = fmt(Math.min(pos, st.dur || pos)); $('#dur').textContent = fmt(st.dur);
}
function loop() {
  if (raf) return;
  const frame = now => {
    raf = 0;
    // 30 fps is plenty for a progress bar and the visualizer. The next animation frame is asked for only
    // when it is due: asking every vsync kept the render pipeline at the screen's rate (raf is a flag here)
    if (now - last < 31) { raf = setTimeout(() => { raf = requestAnimationFrame(frame); }, 31 - (now - last)); return; }
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    progress();
    const vizOn = st && st.viz && showViz;
    if (vizOn) {
      const f = new Uint8Array(1024), w = new Uint8Array(64).fill(128);
      // the main window sends 48 log-spaced bins; spread them so FrostViz's own binning reads them back
      if (vizData && st.playing) {
        for (let i = 0; i < 48; i++) { const a = Math.floor(Math.pow(737, i / 48)), b = Math.max(a + 1, Math.floor(Math.pow(737, (i + 1) / 48))); for (let k = a; k < b; k++) f[k] = vizData.f[i]; }
        vizData.w.forEach((v, i) => { w[i] = v; });
      }
      const o = { ...(st.vo || {}), speed: st.speed, intensity: st.intensity, freq: f, wave: w, t: now, playing: st.playing, colors: vizColors(dt), dpr: Math.min(2, devicePixelRatio || 1) };
      if (round()) FrostViz.draw($('#vizart'), { ...o, mode: st.vizMode, art: st.art, label: st.label, sub: st.sub, rpm: st.rpm, light: st.light, shadow: st.shadow, bg: 'none', size: 1 });
      else FrostViz.draw($('#viz'), { ...o, mode: st.vizMode, particles: (o.particles ?? 1) * 0.5 });
    }
    if (st && (st.playing || seeking >= 0)) raf = setTimeout(() => { raf = requestAnimationFrame(frame); }, 28);   // paused: render() draws the one still frame
  };
  raf = requestAnimationFrame(frame);
}
function close() {
  send('bye');
  document.body.classList.add('leaving');
  setTimeout(() => win.close(), 140);
}

T.event.listen('mini-state', e => { st = e.payload; at = performance.now(); render(); });
T.event.listen('mini-viz', e => { vizData = e.payload; });
// opened because the main window was minimized: the visualizer is the point, so turn it on
T.event.listen('mini-auto', () => { if (!showViz) { showViz = true; send('viz', true); render(); } });
T.event.listen('mini-close', close);
send('hello', showViz);
window.addEventListener('beforeunload', () => send('bye'));

$('#b-play').onclick = () => send('toggle');
$('#b-next').onclick = () => send('next');
$('#b-prev').onclick = () => send('prev');
$('#b-fav').onclick = () => send('fav');
$('#b-mute').onclick = () => send('mute');
$('#vol').oninput = e => { e.target.style.setProperty('--p', `${e.target.value}%`); send('volume', e.target.value / 100); };
$('#b-show').onclick = () => send('show');
$('#b-shuffle').onclick = () => send('shuffle');
$('#b-repeat').onclick = () => send('repeat');
$('#b-close').onclick = close;
$('#b-pin').onclick = () => send('ontop', !(st && st.onTop));
$('#b-viz').onclick = () => { showViz = !showViz; localStorage.setItem('mini-viz', showViz ? '1' : '0'); send('viz', showViz); render(); };
// the background and the cover move the window (it snaps to the nearest corner when let go); double-click opens Frost
for (const el of [$('#drag'), $('#art')]) {
  el.addEventListener('mousedown', e => { if (e.button === 0 && e.detail === 1) win.startDragging().catch(() => {}); });
  el.addEventListener('dblclick', () => send('show'));
}
// seek by clicking or dragging the bar; the position is sent once, when the button is released
const bar = $('#bar');
const frac = e => { const r = bar.getBoundingClientRect(); return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)); };
bar.addEventListener('pointerdown', e => { if (!st || !st.dur) return; bar.setPointerCapture(e.pointerId); bar.classList.add('drag'); seeking = frac(e); progress(); loop(); });
bar.addEventListener('pointermove', e => { if (seeking >= 0) { seeking = frac(e); progress(); } });
bar.addEventListener('pointerup', e => { if (seeking < 0) return; send('seek', frac(e)); if (st) { st.pos = frac(e) * st.dur; at = performance.now(); } seeking = -1; bar.classList.remove('drag'); progress(); });
bar.addEventListener('keydown', e => {
  if (!st || !st.dur || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
  e.preventDefault(); e.stopPropagation();
  const pos = st.playing ? st.pos + (performance.now() - at) / 1000 : st.pos;
  send('seek', Math.max(0, Math.min(1, (pos + (e.key === 'ArrowLeft' ? -5 : 5)) / st.dur)));
});
// scrolling anywhere on the player changes the volume
window.addEventListener('wheel', e => { if (!st) return; e.preventDefault(); send('volume', Math.max(0, Math.min(1, Math.round((st.volume - Math.sign(e.deltaY) * 0.02) * 100) / 100))); }, { passive: false });
document.addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT') return;
  if (e.key === ' ') { e.preventDefault(); send('toggle'); }
  else if (e.key === 'Escape') close();
  else if (e.key === 'ArrowRight' && e.ctrlKey) send('next');
  else if (e.key === 'ArrowLeft' && e.ctrlKey) send('prev');
  else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); if (st) send('volume', Math.max(0, Math.min(1, st.volume + (e.key === 'ArrowUp' ? 0.05 : -0.05)))); }
  else if (e.key.toLowerCase() === 'm') send('mute');
});
