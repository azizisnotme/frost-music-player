'use strict';
/* Frost Music Player — UI. Talks to the Rust backend through window.__TAURI__ (withGlobalTauri). */
const T = window.__TAURI__;
// changes that follow the account: after one, account sync runs a few seconds later (dist/account.js)
const SYNCED_CMDS = new Set(['playlist_create', 'playlist_set', 'playlist_rename', 'playlist_delete', 'track_fav', 'library_remove']);
const invoke = (cmd, args) => {
  const p = FrostNet.limited(T.core.invoke(cmd, args), cmd);
  if (SYNCED_CMDS.has(cmd) || (cmd === 'state_set' && args && args.key === 'settings')) p.then(() => window.syncSoon && window.syncSoon(), () => {});
  return p;
};
const fileSrc = p => T.core.convertFileSrc(p);
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
// phones: a layout for touch, and a native player that keeps going while the page sleeps (dist/native-audio.js)
const NATIVE = !!(window.FrostNative && FrostNative.audio), MOBILE = NATIVE;
const ANDROID = MOBILE && /android/i.test(navigator.userAgent);
const audio = NATIVE ? FrostNative.audio : $('#audio');
const view = $('#view');

// ---------------------------------------------------------------- icons
const P = {
  play: '<path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.2-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5z"/>',
  pause: '<rect x="6" y="4" width="4.2" height="16" rx="1.2"/><rect x="13.8" y="4" width="4.2" height="16" rx="1.2"/>',
  next: '<path d="M5 5.2v13.6a1 1 0 0 0 1.55.83L16 13.3V18a1 1 0 0 0 2 0V6a1 1 0 0 0-2 0v4.7L6.55 4.37A1 1 0 0 0 5 5.2z"/>',
  prev: '<path d="M19 5.2v13.6a1 1 0 0 1-1.55.83L8 13.3V18a1 1 0 0 1-2 0V6a1 1 0 0 1 2 0v4.7l9.45-6.33A1 1 0 0 1 19 5.2z"/>',
  shuffle: '<path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.7-1.1 2-1.7 3.3-1.7H22"/><path d="m18 2 4 4-4 4"/><path d="M2 6h1.9c1.5 0 2.9.9 3.6 2.2"/><path d="M22 18h-5.9c-1.3 0-2.6-.7-3.3-1.8l-.5-.8"/><path d="m18 14 4 4-4 4"/>',
  repeat: '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>',
  heart: '<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>',
  queue: '<path d="M21 15V6"/><path d="M18.5 18a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z"/><path d="M12 12H3"/><path d="M16 6H3"/><path d="M12 18H3"/>',
  speaker: '<rect x="4" y="2" width="16" height="20" rx="2"/><circle cx="12" cy="14" r="4"/><path d="M12 6h.01"/>',
  volume: '<path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>',
  mute: '<path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="m22 9-6 6M16 9l6 6"/>',
  home: '<path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M9 22V12h6v10"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  library: '<path d="m16 6 4 14"/><path d="M12 6v14"/><path d="M8 8v12"/><path d="M4 4v16"/>',
  lyrics: '<path d="m11 7.6-6.8 8.1a1.9 1.9 0 0 0 2.7 2.7L15 11.6"/><circle cx="16" cy="7" r="5"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
  settings: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
  min: '<path d="M5 12h14"/>',
  max: '<rect x="5" y="5" width="14" height="14" rx="2"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  disc: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="3"/>',
  music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  compass: '<circle cx="12" cy="12" r="10"/><path d="m16.2 7.8-2 6.3-6.4 2.1 2-6.3z"/>',
  flake: '<path d="M12 2v20M4.9 4.9l14.2 14.2M2 12h20M4.9 19.1 19.1 4.9"/><path d="m9 4 3 3 3-3M9 20l3-3 3 3M4 9l3 3-3 3M20 9l-3 3 3 3"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  file: '<path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><path d="M14 2v6h6"/>',
  more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
  trash: '<path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  export: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m17 8-5-5-5 5"/><path d="M12 3v12"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  grip: '<circle cx="9" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="15" cy="18" r="1"/>',
  playnext: '<path d="M3 6h13M3 12h9M3 18h9"/><path d="m16 14 5 3-5 3z"/>',
  addq: '<path d="M3 6h13M3 12h13M3 18h8"/><path d="M18 15v6M15 18h6"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
  alert: '<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>',
  cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.7-9h1.8a4.5 4.5 0 1 1 0 9Z"/>',
  copy: '<rect x="8" y="8" width="14" height="14" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  sparkle: '<path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2z"/>',
  clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  back: '<path d="m15 18-6-6 6-6"/>',
  pausec: '<circle cx="12" cy="12" r="10"/><path d="M10 15V9M14 15V9"/>',
  playc: '<circle cx="12" cy="12" r="10"/><path d="m10 8 6 4-6 4z"/>',
  filter: '<path d="M22 3H2l8 9.46V19l4 2v-8.54L22 3z"/>',
  sort: '<path d="m3 16 4 4 4-4M7 20V4M21 8l-4-4-4 4M17 4v16"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  expand: '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>',
  shrink: '<path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/>',
  popout: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="M15 3h6v6M10 14 21 3"/>',
  panel: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18"/>',
  wave: '<path d="M2 12h2M6 8v8M10 4v16M14 7v10M18 10v4M22 12h0"/>',
  globe: '<circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 0 1 0 20M12 2a15.3 15.3 0 0 0 0 20"/>',
  trend: '<path d="m22 7-8.5 8.5-5-5L2 17"/><path d="M16 7h6v6"/>',
  import: '<path d="M12 3v12"/><path d="m8 11 4 4 4-4"/><path d="M8 5H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"/>',
  pin: '<path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  explicit: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M14.5 8h-5v8h5M9.5 12h4"/>',
};
const FILLED = new Set(['play', 'pause', 'next', 'prev']);
const icon = (n, cls = '') => `<svg class="i ${FILLED.has(n) ? 'fill' : ''} ${cls}" viewBox="0 0 24 24" aria-hidden="true">${P[n] || ''}</svg>`;
const hydrate = (root = document) => {
  $$('[data-icon]', root).forEach(el => {
    el.insertAdjacentHTML('afterbegin', icon(el.dataset.icon));
    if (el.tagName === 'I') el.replaceWith(el.firstChild);
    else el.removeAttribute('data-icon');
  });
  // icon-only buttons: the tooltip doubles as the screen-reader name
  $$('button[title]:not([aria-label])', root).forEach(b => { if (!b.textContent.trim()) b.setAttribute('aria-label', b.title); });
};

// ---------------------------------------------------------------- utils
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = ms => {
  if (!Number.isFinite(ms) || ms <= 0) return '0:00';
  const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`;
};
const fmtLong = ms => { const m = Math.round(ms / 60000); return m >= 60 ? `${Math.floor(m / 60)} hr ${m % 60} min` : `${m} min`; };
const bytes = n => n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB' : n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB' : n >= 1e3 ? Math.round(n / 1e3) + ' KB' : (n || 0) + ' B';
const debounce = (f, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => f(...a), ms); }; };
const norm = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');
const shuffleArr = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const plural = (n, w, many) => `${n.toLocaleString()} ${n === 1 ? w : many || `${w}s`}`;
const el = html => { const t = document.createElement('template'); t.innerHTML = html.trim(); hydrate(t.content); return t.content.firstElementChild; };
const fail = e => toast(String(e && e.message || e), true);

// ---------------------------------------------------------------- state
const DEF = {
  name: '', theme: 'dark', accent: 'ice', animations: true, compact: false, snow: true,
  volume: 0.8, speed: 1, shuffle: false, repeat: 'off', sinkId: '',
  musicDirs: [], autoScan: true, preferTags: true,
  downloadDir: '', dlConcurrent: 2, dlAskDup: true,
  resume: true, startMax: false,
  dynamicBg: true, viz: true, vizMode: 'bars', vizIntensity: 1, vizSensitivity: 0.5,
  playerCollapsed: true, region: '', useHistory: true,
  navPos: 'side', autoUpdate: true, miniOnMinimize: true, skipVersion: '', lyricsOffset: 0, vizSpeed: 1, vizQuality: 'medium',
  vinylSize: 0.9, vinylRpm: 33, vinylLight: 0.6, vinylBg: 'deck',
  camYaw: -12, camTilt: 24, camPersp: 0.55, vinylShadow: 0.6, camAuto: false,
  libFilters: null, libSortSaved: null, filterPresets: [], libView: 'list',
  // Advanced Audio (dist/dsp.js): preset name or 'custom', effect amounts, limiter ceiling in dBFS
  // mini player: corner of the screen, monitor it was last dropped on, layout
  miniEnabled: true, miniOnTop: true, miniCorner: 'br', miniMonitor: '', miniRemember: true, miniMode: 'standard',
  audioPreset: 'neutral', dspBass: 0, dspWidth: 1, dspXfeed: 0, limiter: true, limCeiling: -0.3, dspBypass: false,
  // equalizer: ten band gains in dB (31 Hz … 16 kHz), all 0 = off
  dspEq: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  // when the queue runs out, keep playing similar songs (dist/radio.js)
  autoplay: true, autoplayLists: false,
  // look: base palette (or 'custom' with the two colours below), colours from the playing song's cover,
  // and how strong the tint, glow, colour, frosted glass, snowfall and decorative motion are (1 = default)
  palette: 'frost', dynColors: true, accentCustom: '#7dd3fc', accent2Custom: '#a78bfa',
  tintK: 1, glowK: 1, satK: 1, glassK: 1, bgFx: true, snowK: 1, animK: 1, motion: 'system',
  // visualizer look: colour source, backdrop, glow, response per range, particles, size, placement
  vizColor: 'album', vizBgA: 0.5, vizGlow: 1, vizBass: 1, vizMid: 1, vizTreble: 1, vizParticles: 1, vizScale: 1,
  vizAlign: 'bottom', vizFull: 'show',
};
const S = {
  settings: { ...DEF },
  tracks: new Map(),       // id -> LibTrack
  all: [],                 // every row, newest first
  playlists: [],
  queue: [], qi: -1, orig: null,
  route: { v: 'home', a: null }, back: [],
  info: {}, audioBase: '',
  jobs: new Map(),
  history: [],
  lyr: { key: '', status: 'idle', data: null },
  libTab: 'songs', libSort: { k: 'added', d: -1 }, libText: '',
  searchQ: '', searchFilter: 'all', searchSrc: 'all', searchYear: { min: '', max: '' }, online: new Map(), dlSearch: new Map(), avail: new Map(), failed: new Set(), toldReplaced: new Set(),
  discoverQ: '', dups: null, scanning: false, loadToken: 0, pendingStart: 0,
  muted: false, libF: null,
};
// a streamed song's cover is read from disk once Frost has saved it (thumbs_cached), so it shows offline
const artOf = t => !t || !t.art ? '' : t.kind !== 'yt' ? fileSrc(t.art) : S.thumbs && S.thumbs.has(t.path) ? fileSrc(S.thumbs.get(t.path)) : t.art;
// an image that can't load (offline, removed) is hidden instead of showing a broken-image icon
document.addEventListener('error', e => { if (e.target && e.target.tagName === 'IMG') e.target.style.visibility = 'hidden'; }, true);
/** The right-sized variant of a catalogue image: small for rows and cards, large for heroes and the player. */
function artSize(url, px) {
  if (!url) return '';
  if (/dzcdn\.net\/images\//.test(url)) { const n = px > 500 ? 1000 : px > 250 ? 500 : 250; return url.replace(/\/\d+x\d+-/, `/${n}x${n}-`); }
  if (/mzstatic\.com\//.test(url)) { const n = px > 300 ? 600 : 300; return url.replace(/\/\d+x\d+(bb|cc)?\.(jpg|png|webp)$/, `/${n}x${n}bb.jpg`); }
  const yt = /^https?:\/\/i\d?\.ytimg\.com\/vi(?:_webp)?\/([\w-]{11})\//.exec(url);
  if (yt) return `https://i.ytimg.com/vi/${yt[1]}/${px > 320 ? 'maxresdefault' : 'mqdefault'}.jpg`;
  // Google image server (YouTube Music covers, also behind Piped proxies): size is in the URL
  if (/googleusercontent\.com|[?&]host=yt3\.googleusercontent/.test(url) && /=w\d+-h\d+/.test(url)) { const n = px > 300 ? 720 : 240; return url.replace(/=w\d+-h\d+/, `=w${n}-h${n}`); }
  return url;
}
/** <img> markup with a quiet fallback chain for YouTube covers (not every video has a maxres frame). */
function imgTag(url, px, cls = '') {
  if (!url) return '';
  const src = artSize(url, px);
  const yt = /ytimg\.com\/vi\/([\w-]{11})\/maxresdefault/.exec(src);
  const fb = yt ? ` data-fb="https://i.ytimg.com/vi/${yt[1]}/hq720.jpg|https://i.ytimg.com/vi/${yt[1]}/mqdefault.jpg"` : '';
  return `<img class="fade ${cls}" src="${esc(src)}"${fb} alt="" loading="lazy" decoding="async" draggable="false">`;
}
function nextFallback(im) {
  const [nx, ...rest] = im.dataset.fb.split('|');
  if (rest.length) im.dataset.fb = rest.join('|'); else delete im.dataset.fb;
  im.src = nx;
}
document.addEventListener('error', e => { if (e.target.tagName === 'IMG' && e.target.dataset.fb) nextFallback(e.target); }, true);
document.addEventListener('load', e => {
  const im = e.target;
  if (im.tagName !== 'IMG') return;
  // YouTube answers a missing maxres frame with a 120x90 placeholder
  if (im.dataset.fb && im.naturalWidth <= 121) { nextFallback(im); return; }
  im.classList.add('ok');
}, true);
/** The library: your files, liked songs, and streamed songs in one of your playlists. */
function libSongs() {
  const listed = new Set(S.playlists.flatMap(p => p.tracks));
  return S.all.filter(t => t.kind === 'file' || t.fav || listed.has(t.id));
}
const cur = () => S.tracks.get(S.queue[S.qi]);
const albumKey = t => (t.album_artist || t.artist || '').toLowerCase() + '\u0000' + t.album.toLowerCase();

let saveTimer;
function saveSettings() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => invoke('state_set', { key: 'settings', value: JSON.stringify(S.settings) }).catch(fail), 300);
}
const saveQueue = debounce(() => {
  nativeSync();
  invoke('state_set', { key: 'queue', value: JSON.stringify({ ids: S.queue, auto: S.queue.filter(id => S.auto.has(id)), manual: S.queue.filter(id => S.manual.has(id)), mode: S.qmode, qi: S.qi, pos: audio.currentTime || S.pendingStart || 0 }) }).catch(() => {});
}, 600);
function set(k, v) { S.settings[k] = v; saveSettings(); }
/** The visualizer reads the sound out of the page's audio graph; the phones' native player isn't in it. */
const vizOn = () => S.settings.viz && !NATIVE;

function applyAppearance() {
  const r = document.documentElement, s = S.settings;
  r.classList.toggle('light', s.theme === 'light');
  r.classList.toggle('compact', !!s.compact);
  r.classList.toggle('no-anim', !s.animations || reduceMotion());
  r.classList.toggle('no-bgfx', !s.bgFx);
  const nav = MOBILE ? 'bottom' : s.navPos;   // phones have one layout; the setting (synced) stays as it is
  r.dataset.nav = nav || 'top';
  // the navigation buttons move to where the user wants them: header, a side rail, or the bottom bar
  const tabs = $('#tabs'), where = { side: $('#main'), bottom: $('#bottom') }[nav] || $('#top');
  if (tabs.parentElement !== where) where.prepend(tabs);
  r.dataset.accent = s.accent;
  if (ANDROID) invoke('plugin:frost-player|bars', s.theme === 'light' ? { color: '#e3ecf8', light: true } : { color: '#030814', light: false }).catch(() => {});
  applyTheme();
  if (typeof snowSync === 'function') snowSync();
}

// ---------------------------------------------------------------- theme: palettes, song colours, intensities
// The midnight-navy surfaces never change; the accents (buttons, highlights, glow, tint, visualizer) come
// from the chosen palette or, with song colours on, from the playing song's cover. Colours are kept in a
// band that stays readable on navy (or on the light theme), and change with a CSS transition.
const PALETTES = {
  frost: { name: 'Frost Blue', a: '#7dd3fc', b: '#a78bfa' },
  arctic: { name: 'Arctic Cyan', a: '#67e8f9', b: '#38bdf8' },
  aurora: { name: 'Aurora Purple', a: '#c4b5fd', b: '#f0abfc' },
  midnight: { name: 'Midnight', a: '#9db0ff', b: '#7b88e6' },
  glacier: { name: 'Glacier', a: '#b9e6f6', b: '#93b9d8' },
  borealis: { name: 'Aurora Borealis', a: '#5eead4', b: '#a78bfa' },
};
const VIZ_SCHEMES = { ice: { a: '#bfe9ff', b: '#7dd3fc' }, aurora: { a: '#5eead4', b: '#c084fc' } };
const reduceMotion = () => S.settings.motion === 'reduce' || (S.settings.motion !== 'full' && matchMedia('(prefers-reduced-motion: reduce)').matches);
let songPal = null, palToken = 0;
const FC = FrostArt.color;
const mixRgb = (x, y, t) => x.map((v, i) => v + (y[i] - v) * t);
// one accent colour, kept in a readable lightness band and scaled by the colour-saturation setting
function tuneColor(c, light, minL, maxL) {
  const [h, sat, l] = FC.hsl(c), k = S.settings.satK;
  const s2 = Math.max(0, Math.min(1, Math.min(0.82, sat) * k));
  return FC.rgb([h, s2, light ? Math.max(0.3, Math.min(0.44, l)) : Math.max(minL, Math.min(maxL, l))]);
}
function basePalette() {
  const s = S.settings;
  return s.palette === 'custom' ? { a: s.accentCustom, b: s.accent2Custom } : PALETTES[s.palette] || PALETTES.frost;
}
function themeColors(useSong = true) {
  const light = S.settings.theme === 'light', src = useSong && S.settings.dynColors && songPal ? songPal : basePalette();
  const a = tuneColor(FC.parse(src.a) || [125, 211, 252], light, 0.66, 0.8), b = tuneColor(FC.parse(src.b) || [167, 139, 250], light, 0.62, 0.78);
  return { a, b, c: light ? mixRgb(a, [255, 255, 255], 0.35) : mixRgb(a, [255, 255, 255], 0.62) };
}
function vizColorsFor(p) {
  const m = S.settings.vizColor;
  if (m === 'theme') return themeColors(false);
  if (VIZ_SCHEMES[m]) { const v = VIZ_SCHEMES[m], a = FC.parse(v.a), b = FC.parse(v.b); return { a, b, c: mixRgb(a, [255, 255, 255], 0.6) }; }
  return p;
}
// the visualizer blends to new colours over the same time as the page (1.1 s)
let vizPal = { from: null, to: null, t0: 0 };
const easeOut = x => 1 - Math.pow(1 - Math.max(0, Math.min(1, x)), 3);
function vizColorsNow(now) {
  const { from, to, t0 } = vizPal;
  if (!to) return null;
  const k = easeOut((now - t0) / 1100);
  return k >= 1 || !from ? to : { a: mixRgb(from.a, to.a, k), b: mixRgb(from.b, to.b, k), c: mixRgb(from.c, to.c, k) };
}
function applyTheme() {
  const st = document.documentElement.style, s = S.settings, p = themeColors(), now = performance.now();
  st.setProperty('--accent', FC.hex(p.a)); st.setProperty('--accent-2', FC.hex(p.b)); st.setProperty('--accent-3', FC.hex(p.c));
  st.setProperty('--viz-a', FC.hex(p.a)); st.setProperty('--viz-b', FC.hex(p.b));
  st.setProperty('--glow', `rgba(${p.a.map(Math.round).join(',')},${Math.min(0.8, 0.35 * s.glowK).toFixed(3)})`);
  st.setProperty('--tint-c', FC.hex(p.a)); st.setProperty('--tint-k', String(s.tintK));
  st.setProperty('--glass-k', String(s.glassK)); st.setProperty('--glow-k', String(s.glowK));
  st.setProperty('--dyn', p.a.map(Math.round).join(', '));
  // text on an accent button: dark ink on a light accent, white on a dark one
  st.setProperty('--accent-ink', FC.contrast(p.a, [4, 17, 29]) >= 4.5 ? '#04111d' : '#ffffff');
  const vp = vizColorsFor(p), cur0 = vizColorsNow(now);
  if (!vizPal.to || ['a', 'b', 'c'].some(k => vp[k].some((v, i) => Math.abs(v - vizPal.to[k][i]) > 0.5))) vizPal = { from: cur0 || vp, to: vp, t0: now };
  if (typeof vizKick === 'function') vizKick();
  if (typeof sendMini === 'function') sendMini();
}

// ---------------------------------------------------------------- library data
async function reloadLibrary() {
  const [rows, pls] = await Promise.all([invoke('library_all'), invoke('playlist_list')]);
  S.all = rows;
  S.tracks = new Map(rows.map(t => [t.id, t]));
  for (const t of rows) t.hay = norm(`${t.title} ${t.artist} ${t.album} ${t.album_artist} ${t.genre}`);
  S.playlists = pls;
  S.dups = null;
  const before = cur();
  S.queue = S.queue.filter(id => S.tracks.has(id));
  if (before) S.qi = S.queue.indexOf(before.id);
  if (S.qi >= S.queue.length) S.qi = S.queue.length - 1;
  renderPlayer();
  nativeSync();
}
const refreshSoon = debounce(async () => { await reloadLibrary().catch(fail); rerender(); }, 400);

function albums() {
  const m = new Map();
  for (const t of libSongs()) {
    if (!t.album) continue;
    const k = albumKey(t);
    let a = m.get(k);
    if (!a) m.set(k, a = { key: k, name: t.album, artist: t.album_artist || t.artist, year: t.year, art: '', ids: [], added: 0 });
    a.ids.push(t.id);
    if (!a.art && t.art) a.art = artOf(t);
    if (!a.year && t.year) a.year = t.year;
    a.added = Math.max(a.added, t.added);
  }
  for (const a of m.values()) a.ids.sort((x, y) => (S.tracks.get(x).track_no || 999) - (S.tracks.get(y).track_no || 999));
  return [...m.values()];
}
function artists() {
  const m = new Map();
  for (const t of libSongs()) {
    const name = (t.album_artist || t.artist || 'Unknown artist').trim();
    const k = name.toLowerCase();
    let a = m.get(k);
    if (!a) m.set(k, a = { key: k, name, art: '', ids: [], plays: 0 });
    a.ids.push(t.id);
    a.plays += t.plays;
    if (!a.art && t.art) a.art = artOf(t);
  }
  return [...m.values()];
}

// ---------------------------------------------------------------- player
let lastCounted = null, loadFails = 0;
// ---- offline: what can play with no network (offline_status). Only the user's files and the
// temporary streamed-audio cache play offline; Frost keeps no other copies of streamed songs.
S.net = true;
S.auto = new Set();  // queue entries autoplay added (always after the songs you queued)
S.manual = new Set();  // songs you queued yourself: they play next, before the rest of a collection
// 'song': one song started on its own (search, Discover, home, menus); autoplay keeps it going.
// 'list': a playlist, album, Liked songs or another ordered collection; its order is kept and it ends with the collection.
S.qmode = 'list';
S.off = new Map();      // path -> device | missing | saved | downloading | failed | none | cached | online
S.offInfo = new Map();  // path -> { state, path (offline copy), note, job, wanted, kept }
S.offLists = new Set(); // playlists marked "available offline"
async function refreshOffline(list = S.all) {
  for (let i = 0; i < list.length; i += 400) {
    const part = list.slice(i, i + 400);
    const r = await invoke('offline_status', { tracks: part.map(t => [t.id, t.kind, t.path]) }).catch(() => null);
    if (r) part.forEach((t, j) => { S.off.set(t.path, r[j].state); S.offInfo.set(t.path, r[j]); });
  }
}
// saved: Frost's own licensed copy · cached: the temporary stream cache, which may drop it any time
const needsNet = t => !!t && t.kind === 'yt' && !['cached', 'saved'].includes(S.off.get(t.path));
const keptOffline = t => !!t && (t.kind === 'yt' ? S.off.get(t.path) === 'saved' : S.off.get(t.path) !== 'missing');
/** Per-song offline status for playlist rows: what it is, and the reason on hover. */
function offChip(t) {
  const i = S.offInfo.get(t.path) || {}, st = i.state || (t.kind === 'yt' ? 'online' : 'device');
  const j = i.job && S.jobs.get(i.job), pct = j && j.total ? ` ${Math.floor(j.got / j.total * 100)} %` : '';
  const [cls, label, tip] = {
    device: ['ok', 'Available offline', 'Your own file'],
    saved: ['ok', 'Available offline', `Offline copy: ${i.note || ''}`],
    downloading: ['dl', `Downloading${pct}`, `Downloading an openly licensed copy: ${i.note || ''}`],
    failed: ['bad', 'Failed', i.note || 'The offline copy could not be made'],
    missing: ['bad', 'Failed', 'The file is missing from disk'],
    none: ['net', 'Needs internet', `No authorized offline version of this recording was found (${i.note || 'none'}). YouTube audio isn't kept offline.`],
    cached: ['net', 'Needs internet', `${i.note ? `No authorized offline version (${i.note}). ` : ''}In the temporary stream cache right now, so it may still play offline, but the cache can drop it at any time.`],
    online: ['net', 'Needs internet', 'Streamed from YouTube. Frost doesn’t keep YouTube audio offline.'],
  }[st] || ['net', 'Needs internet', ''];
  return `<span class="offst ${cls}" title="${esc(tip)}">${label}</span>`;
}
const offlineCount = ids => ids.filter(i => { const t = S.tracks.get(i); return t && (t.kind === 'yt' ? S.off.get(t.path) === 'cached' : S.off.get(t.path) !== 'missing'); }).length;
// ---- the connection (dist/net.js decides; this shows it). S.net: whether online songs are worth trying.
let netStrip = null, netTold = false;
const net = FrostNet.create({ probe: () => invoke('net_check'), link: () => navigator.onLine, onChange: netChanged });
const checkNet = byUser => net.check(byUser === true);
async function netChanged(state, was) {
  const had = S.net;
  S.net = net.usable;
  document.body.classList.toggle('offline', !S.net);
  if (had && !S.net) { netTold = true; await refreshOffline(); }
  renderNet();
  if (state === 'online' && netTold) {
    netTold = false; toast('Back online');
    if (window.netBack) window.netBack();   // account, sync (dist/account.js)
    if (S.lyr.status === 'err' && cur()) fetchLyrics(cur());
    if ($('.note.err', view) && ['search', 'home', 'genre', 'cartist', 'calbum', 'cplaylist', 'chart'].includes(S.route.v)) rerender();
  }
  if (had !== S.net || was === 'connecting') { rerenderLists(); nativeSync(); }
  const wait = S.waitNet;
  if (S.net && wait) { S.waitNet = null; if (wait.token === S.loadToken && Date.now() < wait.until && S.queue[S.qi] === wait.id) load(wait.id); }
}
/** One line above the player while there is no connection. It blocks nothing, and once closed it stays
 *  closed until the connection has come back and been lost again. */
function renderNet() {
  const st = net.state;
  if (st === 'online' || !netTold) { if (netStrip) netStrip.remove(); netStrip = null; return; }
  if (netStrip === false) return;
  if (!netStrip) {
    netStrip = el(`<div id="net" role="status">${icon('cloud')}<span></span><button data-n="retry">Retry</button><button class="ib xs" data-n="close" title="Dismiss">${icon('x')}</button></div>`);
    netStrip.onclick = e => {
      const a = e.target.closest('[data-n]')?.dataset.n;
      if (a === 'retry') checkNet(true);
      if (a === 'close') { netStrip.remove(); netStrip = false; }
    };
    document.body.append(netStrip);
  }
  const busy = st === 'connecting' || st === 'reconnecting', n = offlineCount(S.all.map(t => t.id));
  $('span', netStrip).textContent = busy ? 'Connecting…' : `${st === 'offline' ? 'You’re offline' : 'Can’t reach the internet'} · ${n ? `${plural(n, 'song')} can still play` : 'your library stays open'}`;
  $('[data-n="retry"]', netStrip).disabled = busy;
}

// ---- phones: the native player's copy of the queue
S.vids = new Map();   // streamed song -> the upload that plays for it (audio_play may pick another)
let nativeSig = '';
const nativeItem = id => {
  const t = S.tracks.get(id), copy = S.offInfo.get(t.path);
  const url = t.kind !== 'yt' ? t.path : copy && copy.state === 'saved' && (!S.net || !S.audioBase) ? copy.path : `${S.audioBase}/${S.vids.get(t.path) || t.path}`;
  return { url, title: t.title || '', artist: t.artist || '', album: t.album || '', art: t.art ? artSize(t.art, 600) : '' };
};
const nativeWindow = () => FrostNative.windowOf(S.queue, S.qi, S.settings.repeat, id => { const t = S.tracks.get(id); return !!t && (t.kind !== 'yt' || (!!S.audioBase && (S.net || !needsNet(t)))); });
const sigOf = w => `${w.repeat}|${w.index}|${w.entries.map(e => `${e.i}:${nativeItem(e.id).url}`).join('|')}`;
/** Sends the queue again if what follows (or precedes) the current song is no longer what the player has. */
function nativeSync() {
  if (!NATIVE || !audio.src || !cur() || audio.dataset.id !== String(S.queue[S.qi])) return;
  const w = nativeWindow(), sig = sigOf(w);
  if (sig === nativeSig) return;
  nativeSig = sig;
  audio.update(w, nativeItem).catch(() => { nativeSig = ''; });
}
function nativeStart(at, play) { const w = nativeWindow(); nativeSig = sigOf(w); return audio.start(w, nativeItem, at, play); }
function wireNative() {
  // the phone went on to another song by itself, or from the lock screen
  audio.addEventListener('transition', e => {
    const i = FrostNative.locate(S.queue, S.qi, e.detail);
    if (i < 0 || (i === S.qi && audio.dataset.id === String(S.queue[i]))) return;
    S.qi = i; S.pendingStart = 0; S.loadToken++;
    const t = cur();
    audio.dataset.id = String(t.id);
    resetLyricsView();
    if (S.lyr.key !== lyrKey(t)) fetchLyrics(t);
    renderPlayer(); rerenderLists(); tick();
    if (typeof radioPlayed === 'function') { radioPlayed(t); radioTick(); }
    prefetchNext(); saveQueue();
  });
  audio.addEventListener('started', e => { for (const id of e.detail) countPlay(S.tracks.get(id)); });
  audio.addEventListener('failed', e => {
    const names = e.detail.ids.map(id => S.tracks.get(id)).filter(Boolean);
    if (names.length) toast(names.length > 1 ? `${names.length} songs couldn't be played` : `Couldn't play “${names[0].title}”`, true);
    if (names.some(t => t.kind === 'yt')) checkNet();
  });
  audio.addEventListener('sleepdone', () => { setSleep('off', false); toast('Sleep timer: playback paused'); });
}
function countPlay(t) {
  if (!t) return;
  invoke('track_played', { id: t.id }).then(() => { t.plays++; t.last_played = Date.now() / 1000 | 0; }).catch(() => {});
}

async function load(id, autoplay = true, startAt = 0) {
  const t = S.tracks.get(id);
  if (!t) return;
  if (!S.net && t.kind === 'yt') {
    if (!S.off.has(t.path)) await refreshOffline([t]);
    if (needsNet(t)) {
      // offline: hop to the next song in the queue that can play, instead of failing on this one
      const j = S.queue.findIndex((q, k) => k > S.qi && !needsNet(S.tracks.get(q)));
      toast(`“${t.title}” needs the internet${j >= 0 ? ', so it was skipped' : autoplay ? '. It starts when you’re back online.' : '. Nothing after it in the queue plays offline.'}`, true);
      if (j >= 0 && S.queue[S.qi] === id) { S.qi = j; rerenderLists(); return load(S.queue[j], autoplay, 0); }
      if (autoplay) S.waitNet = { id, token: S.loadToken, until: Date.now() + 15 * 60000 };
      return;
    }
  }
  const token = ++S.loadToken;
  S.pendingStart = 0;
  // a new song silences the old one immediately, so nothing plays under the new title while it resolves
  if (audio.dataset.id !== String(id) && audio.getAttribute('src')) { audio.pause(); audio.removeAttribute('src'); audio.load(); }
  audio.dataset.id = id;
  renderPlayer();
  // lyrics don't wait for the audio: they load while the stream resolves
  if (S.lyr.key !== lyrKey(t)) fetchLyrics(t);
  $('#b-play').classList.add('loading'); sendMini();
  try {
    let src;
    if (t.kind === 'yt') {
      const copy = S.offInfo.get(t.path);
      if (copy && copy.state === 'saved' && (!S.net || !S.audioBase)) {
        src = fileSrc(copy.path);   // the licensed offline copy
      } else {
        if (!S.audioBase) throw new Error('streaming is unavailable on this device.');
        // resolving first surfaces errors and warms the relay; playback goes through the relay,
        // which sends CORS headers so the visualizer's Web Audio graph can read the stream
        // an upload YouTube no longer serves here plays from another upload of the same recording;
        // the song keeps its own title, artist, likes and playlists (see audio_play)
        const r = await invoke('audio_play', { vid: t.path, title: t.title, artist: t.artist || '', dur: t.dur || 0, retry: S.failed.has(t.path) });
        S.failed.delete(t.path);
        setAvail(t.path, r.state);
        if (r.state === 'replaced' && !S.toldReplaced.has(t.path)) { S.toldReplaced.add(t.path); toast(`The original upload of “${t.title}” isn't playable here, so Frost is playing another upload of the same recording (${r.confidence}% match).`); }
        S.vids.set(t.path, r.vid);
        src = `${S.audioBase}/${r.vid}`;
      }
    } else {
      src = fileSrc(t.path);
    }
    if (token !== S.loadToken) return;
    if (NATIVE) await nativeStart(startAt, autoplay);
    else {
    if (ensureGraph() && dspReady) { await dspReady; if (token !== S.loadToken) return; }
    audio.src = src;
    audio.playbackRate = S.settings.speed;
    if (startAt > 0) audio.currentTime = startAt;
    if (autoplay) {
      await audio.play();
      if (lastCounted !== token) { lastCounted = token; countPlay(t); }
    }
    }
  } catch (e) {
    if (token !== S.loadToken) return;
    if (e && e.name === 'AbortError') return;
    const msg = String(e && e.message || e);
    if (t.kind === 'yt') { S.failed.add(t.path); setAvail(t.path, msg.startsWith('temporary:') ? 'temporary' : 'unavailable'); checkNet(); }
    toast(`Couldn't play “${t.title}”: ${msg.replace(/^(temporary|unavailable): /, '')}`, true);
    // one song that can't be had doesn't end the queue; several in a row mean something bigger is wrong
    if (autoplay && ++loadFails < 4 && S.qi + 1 < S.queue.length) setTimeout(() => { if (token === S.loadToken) next(); }, 1200);
  } finally {
    if (token === S.loadToken) { $('#b-play').classList.remove('loading'); sendMini(); }
  }
  if (token !== S.loadToken) return;   // a newer selection owns the queue and prefetch now
  if (audio.getAttribute('src')) loadFails = 0;
  if (typeof radioPlayed === 'function') { radioPlayed(t); radioTick(); }
  prefetchNext();
  saveQueue();
}
/** Settles the sources of the songs that follow (a replacement search, if an upload is gone) and readies the
 *  next one, so it starts at once. A phone stops this page when its screen is off: it looks further ahead. */
async function prefetchNext() {
  const token = S.loadToken;
  for (let k = 1; k <= (NATIVE ? 6 : 1); k++) {
    const n = S.tracks.get(S.queue[S.qi + k]);
    if (!n || n.kind !== 'yt' || !S.audioBase || !S.net) continue;
    if (!S.avail.has(n.path)) {
      const r = await invoke('audio_play', { vid: n.path, title: n.title, artist: n.artist || '', dur: n.dur || 0 }).catch(() => null);
      if (r) { setAvail(n.path, r.state); S.vids.set(n.path, r.vid); nativeSync(); }
      if (token !== S.loadToken) return;
      if (!r) continue;
    } else if (!NATIVE) continue;
    if (k === 1) fetch(`${S.audioBase}/pre?ids=${encodeURIComponent(S.vids.get(n.path) || n.path)}`).catch(() => {});
  }
}
/** Starts a new queue. mode 'song' for one song started on its own (autoplay follows it), 'list' for a collection. */
function playList(ids, i = 0, mode = 'list') {
  if (!ids.length) return;
  S.qmode = mode === 'song' ? 'song' : 'list';
  S.auto.clear(); S.manual.clear(); if (typeof radioReset === 'function') radioReset();
  S.queue = ids.slice();
  S.qi = Math.max(0, Math.min(i, ids.length - 1));
  S.orig = null;
  if (S.settings.shuffle) shuffleRest();
  load(S.queue[S.qi]);
  rerenderLists();
}
// sleep timer: off → 15 → 30 → 60 min → end of this song → off. Fades out over 8 s before pausing.
const SLEEP_STEPS = ['off', 15, 30, 60, 'end'];
const sleep = { i: 0, at: 0, timer: 0, end: false };
function setSleep(step, tell = true) {
  clearTimeout(sleep.timer); sleep.timer = 0; sleep.at = 0; sleep.end = step === 'end'; sleep.i = SLEEP_STEPS.indexOf(step);
  if (typeof step === 'number') { sleep.at = Date.now() + step * 60e3; if (!NATIVE) sleep.timer = setTimeout(sleepFade, step * 60e3 - 8000); }
  if (NATIVE && tell) audio.sleep(typeof step === 'number' ? step * 60 : 0, step === 'end').catch(fail);
  renderSleep();
}
function sleepFade() {
  const t0 = performance.now();
  const iv = setInterval(() => {
    const k = Math.min(1, (performance.now() - t0) / 8000); fade = 1 - k; applyVolume();
    if (k >= 1) { clearInterval(iv); audio.pause(); fade = 1; applyVolume(); setSleep('off'); toast('Sleep timer: playback paused'); }
  }, 100);
}
function renderSleep() {
  const b = $('#mb-more'); if (!b) return;
  const st = SLEEP_STEPS[sleep.i], left = sleep.at ? Math.max(1, Math.round((sleep.at - Date.now()) / 60e3)) : 0;
  b.classList.toggle('on', st !== 'off');
  b.dataset.badge = st === 'end' ? 'end' : left ? `${left}` : '';
  b.dataset.sleep = st === 'off' ? 'Sleep timer: off' : st === 'end' ? 'Sleep timer: stop after this song' : `Sleep timer: ${left} min left`;
  b.title = st === 'off' ? 'More: lyrics, sleep timer, mini player…' : b.dataset.sleep;
}
setInterval(() => { if (sleep.at) renderSleep(); }, 30e3);
function togglePlay() {
  if (S.qi < 0) { const ids = libSongs().map(t => t.id); if (ids.length) playList(ids, 0); return; }
  if (!audio.src) { load(S.queue[S.qi], true, S.pendingStart); return; }
  if (audio.paused) audio.play().catch(fail); else audio.pause();
}
let nextWaiting = false;
function next(auto = false) {
  if (S.qi < 0) return;
  if (!auto && typeof noteSkip === 'function') noteSkip(cur(), audio.currentTime);
  if (auto && sleep.end) { setSleep('off'); audio.pause(); toast('Sleep timer: stopped at the end of the song'); return; }
  if (auto && S.settings.repeat === 'one') { audio.currentTime = 0; audio.play().catch(() => {}); return; }
  if (S.qi + 1 < S.queue.length) S.qi++;
  else if (S.settings.repeat === 'all' && S.queue.length) S.qi = 0;
  else if (typeof radioActive === 'function' && radioActive()) {
    // autoplay has no song ready yet: ask it now and wait (bounded); it says itself when it finds nothing.
    // One wait at a time: each extra press would otherwise skip one more of the songs it finds, unheard
    if (nextWaiting) return;
    nextWaiting = true;
    const from = S.queue[S.qi];
    if (!auto) toast('Autoplay is finding the next song…');
    radioEnsure().catch(() => false).then(ok => {
      nextWaiting = false;
      if (S.queue[S.qi] !== from) return;   // something else was played meanwhile
      if (ok && S.qi + 1 < S.queue.length) next(); else if (auto) { audio.pause(); audio.currentTime = 0; renderPlayer(); }
    });
    return;
  }
  else { if (auto) { audio.pause(); audio.currentTime = 0; renderPlayer(); } return; }
  load(S.queue[S.qi]);
  rerenderLists();
}
function prev() {
  if (S.qi < 0) return;
  if (audio.currentTime > 3 || S.qi === 0) { audio.currentTime = 0; return; }
  S.qi--;
  load(S.queue[S.qi]);
  rerenderLists();
}
function shuffleRest() {
  S.orig = S.queue.slice();
  const head = S.queue.slice(0, S.qi + 1), rest = shuffleArr(S.queue.slice(S.qi + 1));
  S.queue = head.concat(rest);
}
function toggleShuffle() {
  set('shuffle', !S.settings.shuffle);
  if (S.settings.shuffle) { if (S.qi >= 0) shuffleRest(); }
  else if (S.orig && S.orig.length === S.queue.length) {
    const id = S.queue[S.qi];
    S.queue = S.orig; S.qi = S.queue.indexOf(id); S.orig = null;
  }
  renderPlayer(); rerenderLists(); saveQueue();
}
function cycleRepeat() {
  set('repeat', { off: 'all', all: 'one', one: 'off' }[S.settings.repeat] || 'off');
  renderPlayer(); nativeSync();
}
function queueChanged() { S.orig = null; saveQueue(); rerenderLists(); renderPlayer(); }
/** Where the next queued song goes: after the current one and the songs you queued before it, ahead of the
 *  rest of a playlist or album and of anything autoplay picked. */
function nextUpIndex() {
  let k = S.qi + 1;
  while (k < S.queue.length && S.manual.has(S.queue[k]) && !S.auto.has(S.queue[k])) k++;
  return k;
}
function addToQueue(ids) {
  if (S.qi < 0) { playList(ids, 0, ids.length === 1 ? 'song' : 'list'); return; }
  ids.forEach(id => { S.manual.add(id); S.auto.delete(id); });
  S.queue.splice(nextUpIndex(), 0, ...ids); queueChanged(); toast(ids.length > 1 ? `Added ${ids.length} songs to the queue` : 'Added to queue');
}
function playNext(ids) {
  if (S.qi < 0) { playList(ids, 0, ids.length === 1 ? 'song' : 'list'); return; }
  ids.forEach(id => S.manual.add(id));
  S.queue.splice(S.qi + 1, 0, ...ids); queueChanged(); toast('Playing next');
}
function removeFromQueue(i) {
  if (i === S.qi) return;
  S.auto.delete(S.queue[i]); S.manual.delete(S.queue[i]);
  S.queue.splice(i, 1);
  if (i < S.qi) S.qi--;
  queueChanged();
}
function moveInQueue(from, to) {
  if (from === to) return;
  const id = S.queue.splice(from, 1)[0];
  if (to > from) to--;
  S.queue.splice(to, 0, id);
  if (from === S.qi) S.qi = to;
  else if (from < S.qi && to >= S.qi) S.qi--;
  else if (from > S.qi && to <= S.qi) S.qi++;
  queueChanged();
}
function clearQueue() {
  if (S.qi < 0) return;
  S.queue = [S.queue[S.qi]]; S.qi = 0; S.auto.clear(); S.manual.clear(); queueChanged();
}
async function toggleFav(id) {
  const t = S.tracks.get(id);
  if (!t) return;
  const fav = !t.fav;
  try {
    await invoke('track_fav', { id, fav });
    t.fav = fav;
    renderPlayer(); rerenderLists();
    if (S.route.v === 'home' || (S.route.v === 'library' && libF().fav)) rerender();
  } catch (e) { fail(e); }
}
/** Streamed search results become library rows so they can be queued, liked and counted. */
async function remoteRow(track) {
  const t = await invoke('track_remote', { track });
  t.hay = norm(`${t.title} ${t.artist}`);
  const old = S.tracks.get(t.id);
  if (old) Object.assign(old, t); else { S.tracks.set(t.id, t); S.all.unshift(t); }
  return S.tracks.get(t.id);
}

// player panel
// what the home page's "On the platter" card shows: the current song and whether it's paused
const heroKey = () => `${cur() ? cur().id : ''}|${audio.paused}`;
function renderPlayer() {
  const t = cur(), s = S.settings;
  // the song changed (or paused/resumed): the home card follows it
  const room = $('.room[data-hero]');
  if (room && S.route.v === 'home' && room.dataset.hero !== heroKey()) rerender();
  // Now playing follows the song too (it used to keep the first song's title until the page was reopened)
  const now = S.route.v === 'now' && $('.now[data-id]');
  if (now) { if (!t) rerender(); else if (now.dataset.id !== String(t.id)) fillNow(now, t); }
  const p = $('#player');
  p.classList.toggle('has-track', !!t);
  p.classList.toggle('playing', !!t && !audio.paused);
  p.classList.toggle('paused', !t || audio.paused);
  document.body.classList.toggle('paused', audio.paused);
  const art = artOf(t);
  const box = $('#art');
  const want = t ? (art ? `img:${art}` : `ph:${t.id}`) : 'empty';
  if (box.dataset.k !== want) {
    box.dataset.k = want;
    // the old cover stays underneath while the new one fades in
    const old = box.querySelector('img.ok');
    box.innerHTML = !t
      ? `<div class="empty"><div>${icon('flake', 'flake')}<b>Frost</b><span>Pick something to play</span></div></div>`
      : art ? imgTag(art, 600, 'cover-img') : `<div class="empty">${icon('music', 'flake')}</div>`;
    if (old && art) { old.classList.add('leaving'); box.prepend(old); setTimeout(() => old.remove(), 600); }
    $('#ambient').style.backgroundImage = art ? `url("${artSize(art, 300).replace(/"/g, '%22')}")` : 'none';
    applyDynamicColor(art);
  }
  $('#np-title').textContent = t ? t.title : 'Nothing playing';
  $('#np-artist').textContent = t ? (t.artist || 'Unknown artist') : 'Your music, beautifully cold.';
  $('#np-album').textContent = t ? (t.album || (t.kind === 'yt' ? 'Streaming' : '')) : '';
  $('#np-state').textContent = t ? (audio.paused ? 'Paused' : 'Now playing') : '';
  $('#b-play').innerHTML = icon(!t || audio.paused ? 'play' : 'pause');
  $('#b-shuffle').classList.toggle('on', s.shuffle);
  const rp = $('#b-repeat');
  rp.classList.toggle('on', s.repeat !== 'off');
  rp.innerHTML = icon('repeat') + (s.repeat === 'one' ? '<span class="badge">1</span>' : '');
  rp.title = `Repeat: ${s.repeat}`;
  const fav = $('#b-fav');
  fav.classList.toggle('on', !!(t && t.fav));
  fav.innerHTML = icon('heart', t && t.fav ? 'fill' : '');
  fav.disabled = !t;
  $('#b-speed').textContent = `${s.speed}×`;
  $('#b-mute').innerHTML = icon(isMuted() ? 'mute' : 'volume');
  $('#seek').disabled = !t;
  document.title = t ? `${t.title} · ${t.artist || 'Frost'}` : 'Frost Music Player';
  if (!NATIVE && 'mediaSession' in navigator) {
    navigator.mediaSession.metadata = t ? new MediaMetadata({ title: t.title, artist: t.artist, album: t.album, artwork: art ? [{ src: art, sizes: '512x512' }] : [] }) : null;
    navigator.mediaSession.playbackState = !t ? 'none' : audio.paused ? 'paused' : 'playing';
  }
  if (!t) { $('#t-cur').textContent = '0:00'; $('#t-dur').textContent = '0:00'; setRange($('#seek'), 0); }
  renderMini();
  sendMini();
  vizKick();
  refreshLyricsFull();
}
function setRange(r, frac) { r.value = Math.round(frac * Number(r.max)); r.style.setProperty('--p', `${(frac * 100).toFixed(2)}%`); }
let seeking = false;
function tick() {
  const t = cur();
  if (!t || seeking) return;
  const d = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : t.dur / 1000;
  const c = audio.src ? audio.currentTime : S.pendingStart;
  $('#t-cur').textContent = fmt(c * 1000);
  $('#t-dur').textContent = fmt(d * 1000);
  setRange($('#seek'), d ? Math.min(1, c / d) : 0);
  const frac = d ? Math.min(1, c / d) : 0;
  $('#mini-bar .mb-prog i').style.width = `${frac * 100}%`;
  $('#mb-cur').textContent = fmt(c * 1000); $('#mb-dur').textContent = fmt(d * 1000);
  const lf = $('#lyr-full .lf-bar i'); if (lf) { lf.style.width = `${frac * 100}%`; $('#lf-cur').textContent = fmt(c * 1000); $('#lf-dur').textContent = fmt(d * 1000); }
  const xs = $('#mx-seek');
  if (xs && !mxSeeking) { setRange(xs, frac); $('#mx-cur').textContent = fmt(c * 1000); $('#mx-dur').textContent = fmt(d * 1000); }
  renderMiniLyric();
  if (miniOpen && performance.now() - lastMiniPos > 900) { lastMiniPos = performance.now(); sendMini(); }
}
let lastMiniPos = 0, mxSeeking = false;

// ---------------------------------------------------------------- audio graph: volume, output, analysis
/* One graph for the whole session: <audio> → analyser (visualizer) → frost-dsp (effects, master
   volume, limiter; dist/dsp.js on the audio thread) → output device. The analyser sits before the
   volume so the picture doesn't shrink with it. The browser engine decodes each track and converts
   it to the context's rate (the output device's) once; there is no other resampling in Frost.
   Until the processor has loaded, or if it can't, a gain node carries the volume instead. */
let actx = null, analyser = null, gainNode = null, dspNode = null, dspReady = null, dspMeter = null, fade = 1;
audio.crossOrigin = 'anonymous';
function ensureGraph() {
  if (NATIVE) return false;
  if (actx) return true;
  try {
    actx = new AudioContext({ latencyHint: 'playback' });
    const src = actx.createMediaElementSource(audio);
    analyser = actx.createAnalyser();
    analyser.fftSize = 2048;
    gainNode = actx.createGain();
    src.connect(analyser); analyser.connect(gainNode); gainNode.connect(actx.destination);
    applySensitivity();
    if (S.settings.sinkId && actx.setSinkId) actx.setSinkId(S.settings.sinkId).catch(() => {});
    applyVolume();
    if (!audio.paused) actx.resume().catch(() => {});
    dspReady = attachDsp();
    return true;
  } catch (e) { actx = null; console.warn('audio graph unavailable', e); return false; }
}
async function attachDsp() {
  try {
    await actx.audioWorklet.addModule('dsp.js');
    const node = new AudioWorkletNode(actx, 'frost-dsp', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCountMode: 'max' });
    node.port.onmessage = e => { dspMeter = e.data; renderAudioDiag(); };
    dspNode = node;
    applyDsp(); applyVolume();
    analyser.disconnect(); analyser.connect(node); node.connect(actx.destination);
    gainNode.disconnect(); gainNode = null;
  } catch (e) { dspNode = null; console.warn('audio processing unavailable, playing without it', e); }
}
function dspParams() {
  const s = S.settings;
  return { bass: s.dspBass, width: s.dspWidth, xfeed: s.dspXfeed, eq: s.dspEq, limiter: s.limiter, ceiling: s.limCeiling, bypass: s.dspBypass, meter: !!$('.adiag-wrap[open] [data-adiag]') };
}
function applyDsp() { if (dspNode) dspNode.port.postMessage(dspParams()); }
function applySensitivity() {
  if (!analyser) return;
  const s = S.settings.vizSensitivity;   // 0 calm .. 1 jumpy
  analyser.smoothingTimeConstant = 0.88 - s * 0.38;
  analyser.minDecibels = -96 + s * 26;
  analyser.maxDecibels = -18;
}
// the one master-volume stage: slider position → gain on FrostAudio's dB curve, applied once
function applyVolume() {
  if (NATIVE) { audio.volume = S.muted ? 0 : 1; return; }   // a phone's volume buttons are its volume
  const g = S.muted ? 0 : FrostAudio.volumeGain(S.settings.volume) * fade;
  if (actx) { audio.volume = 1; audio.muted = false; }
  if (dspNode) dspNode.port.postMessage({ volume: g });
  else if (gainNode) gainNode.gain.setTargetAtTime(g, actx.currentTime, 0.015);
  else { audio.volume = g; audio.muted = false; }
}
function setVolume(v) { S.muted = false; set('volume', Math.max(0, Math.min(1, v))); applyVolume(); setRange($('#vol'), S.settings.volume); const mv = $('#mb-vol'); if (mv) setRange(mv, S.settings.volume); renderPlayer(); }
function toggleMute() { S.muted = !S.muted; applyVolume(); renderPlayer(); }
const isMuted = () => S.muted || (!NATIVE && S.settings.volume === 0);

// ---------------------------------------------------------------- visualizer loop
const vizTargets = new Set();   // canvases currently on screen
let vizRaf = 0, vizIdle = 0, freqBuf = null, waveBuf = null, lastVizSend = 0, lastVizDraw = 0;
// Frame rate and resolution by quality. Each frame is a full-window composite, so Medium (30 fps) is the
// default: 60 fps doubles the cost for little visible gain.
const VIZ_Q = { low: { fps: 20, dpr: 1 }, medium: { fps: 30, dpr: 1.5 }, high: { fps: 60, dpr: 2 } };
const vizQ = () => VIZ_Q[S.settings.vizQuality] || VIZ_Q.medium;
let VIZ_FRAME = 1000 / 30;
// an unseen window needs no animation frames (a hidden page gets none, a minimised one still would at the
// screen's rate); a timer at the visualizer's own rate keeps the floating player fed
// on screen: wait for the next frame to be due, then ask for one animation frame (asking every vsync and
// skipping most kept the render pipeline at the screen's rate, 180 Hz here, for a 30 fps visualizer)
const vizNext = () => {
  if (offScreen()) return setTimeout(() => vizFrame(performance.now()), VIZ_FRAME);
  const wait = VIZ_FRAME - (performance.now() - lastVizDraw) - 3;
  return wait > 1 ? setTimeout(() => { vizRaf = requestAnimationFrame(vizFrame); }, wait) : requestAnimationFrame(vizFrame);
};
// WebView2 keeps the page "visible" (and animating) while the window is minimized, so ask the window
let winMin = false, winHidden = false;
const offScreen = () => document.hidden || winMin || winHidden;
// nothing is drawn into a hidden window; only the floating player keeps the loop alive then
function vizWanted() { return vizOn() && ((!offScreen() && vizTargets.size > 0) || (miniOpen && miniViz)); }
document.addEventListener('visibilitychange', () => { vizKick(); resumeLyricSync(); });
function vizKick() {
  vizIdle = 0;   // a fresh still frame (paused track change, style change) gets drawn too
  if (vizRaf || !vizWanted()) return;
  if (!ensureGraph()) return;
  vizRaf = vizNext();
}
function vizFrame(now) {
  vizRaf = 0;
  for (const c of vizTargets) if (!c.isConnected) vizTargets.delete(c);
  if (!vizWanted()) return;
  const q = vizQ(); VIZ_FRAME = 1000 / q.fps;
  if (!offScreen() && now - lastVizDraw < VIZ_FRAME - 2) { vizRaf = vizNext(); return; }
  lastVizDraw = now;
  if (!freqBuf) { freqBuf = new Uint8Array(analyser.frequencyBinCount); waveBuf = new Uint8Array(analyser.fftSize); }
  const playing = !audio.paused;
  if (playing) { analyser.getByteFrequencyData(freqBuf); analyser.getByteTimeDomainData(waveBuf); vizIdle = 0; }
  else { freqBuf.fill(0); waveBuf.fill(128); vizIdle++; }
  let e = null;
  if (!offScreen() && vizTargets.size) {
    const s = S.settings, t = cur(), art = t ? artOf(t) : '';
    const o = vizOpts(now, playing, q);
    o.art = art ? artSize(art, 600) : ''; o.label = t ? (t.artist || t.title) : ''; o.sub = t && t.artist ? t.title : '';
    o.progress = audio.duration > 0 ? audio.currentTime / audio.duration : 0;
    for (const c of vizTargets) {
      const mode = c.dataset.mode || s.vizMode, cam = cam3d(c, mode, now);
      e = FrostViz.draw(c, { ...o, mode, size: c.dataset.mode ? 0.92 : o.size, camYaw: cam.yaw, camTilt: cam.tilt, bgA: c.classList.contains('field') || c.classList.contains('backdrop') ? o.bgA * 0.8 : o.bgA });
    }
  }
  // set on the pulsing elements only: a variable on :root restyles the whole document every frame
  // the glow behind the lyrics breathes with the bass, as strongly as the animation-intensity setting allows
  if (e) { const k = Math.min(1.5, S.settings.animK), g = (0.3 + Math.min(1, e.bass * S.settings.vizIntensity) * 0.7 * k).toFixed(3); document.querySelectorAll('.beat-glow').forEach(n => { n.style.opacity = g; }); }
  if (miniOpen && miniViz && now - lastVizSend > 33) {
    lastVizSend = now;
    const f = FrostViz.bins(freqBuf, 48), w = [];
    for (let i = 0; i < 64; i++) w.push(waveBuf[Math.floor(i * waveBuf.length / 64)]);
    T.event.emitTo('mini', 'mini-viz', { f: Array.from(f, x => Math.round(x * 255)), w }).catch(() => {});
  }
  // after a pause, keep drawing a little longer so every style settles to rest instead of freezing mid-motion
  if (playing || vizIdle < 75) vizRaf = vizNext();
}
// everything a style needs besides the audio: shared by every canvas, the settings preview and the mini player
function vizOpts(now, playing, q) {
  const s = S.settings;
  return {
    intensity: s.vizIntensity, speed: s.vizSpeed, freq: freqBuf, wave: waveBuf, t: now, dpr: Math.min(q.dpr, devicePixelRatio || 1), playing,
    colors: vizColorsNow(now), bass: s.vizBass, mid: s.vizMid, treble: s.vizTreble, glow: s.vizGlow, scale: s.vizScale,
    particles: s.vizParticles * (q.fps < 30 ? 0.6 : 1), bgA: s.vizBgA, align: s.vizAlign, calm: reduceMotion(),
    rpm: s.vinylRpm, size: s.vinylSize, light: s.vinylLight, bg: s.vinylBg, shadow: s.vinylShadow,
  };
}
// ---------------------------------------------------------------- 3D vinyl camera
// The record keeps spinning inside the canvas; the camera is a CSS 3D transform on the canvas itself, so the
// two never interfere and the compositor does the perspective for free.
const CAM_DEF = { camYaw: -12, camTilt: 24 };
const camLim = { camYaw: [-45, 45], camTilt: [0, 60] };
const clampCam = (k, v) => Math.max(camLim[k][0], Math.min(camLim[k][1], Math.round(v)));
function cam3d(c, mode, now) {
  const s = S.settings, on = mode === 'vinyl';
  if (c.classList.contains('v3') !== on) {
    c.classList.toggle('v3', on);
    if (on) { c.tabIndex = 0; c.setAttribute('role', 'img'); c.setAttribute('aria-label', 'Turntable. Drag or use the arrow keys to change the angle, double-click or press 0 to reset, Ctrl+wheel to zoom.'); }
    else { c.removeAttribute('tabindex'); c.removeAttribute('role'); c.removeAttribute('aria-label'); c.style.transform = ''; }
  }
  if (!on) return { yaw: 0, tilt: 0 };
  const sway = s.camAuto && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  const yaw = s.camYaw + (sway ? Math.sin(now / 4000) * 10 : 0), tilt = Math.max(0, s.camTilt + (sway ? Math.sin(now / 5300) * 5 : 0));
  const w = c.width / Math.min(vizQ().dpr, devicePixelRatio || 1) || 400, persp = Math.round(w * (4.2 - 3 * s.camPersp));
  const tf = `perspective(${persp}px) rotateX(${tilt.toFixed(2)}deg) rotateY(${yaw.toFixed(2)}deg) scale(${(c._zoom || 1).toFixed(3)})`;
  if (c._tf !== tf) { c._tf = tf; c.style.transform = tf; }
  return { yaw, tilt };
}
function camChanged(keys) {
  for (const k of keys) $$(`[data-num="${k}"]`).forEach(box => {
    const d = NUMS[k], v = S.settings[k], r = box.querySelector('.range'), nb = box.querySelector('input[type=number]');
    if (r) { r.value = v; r.style.setProperty('--p', `${((v - d.min) / (d.max - d.min) * 100).toFixed(1)}%`); }
    if (nb && document.activeElement !== nb) nb.value = v;
  });
  for (const c of vizTargets) if (c.classList.contains('v3')) cam3d(c, 'vinyl', performance.now());
  vizKick();
}
function camReset() {
  for (const x of vizTargets) { x._zoom = 1; x.classList.add('ease'); setTimeout(() => x.classList.remove('ease'), 500); }   // glide back, don't jump
  set('camYaw', CAM_DEF.camYaw); set('camTilt', CAM_DEF.camTilt); camChanged(['camYaw', 'camTilt']);
}
// drag: horizontal turns, vertical tilts. Values live in memory while dragging and are saved once on release.
document.addEventListener('pointerdown', e => {
  const c = e.target.closest('canvas.viz.v3'); if (!c || e.button !== 0) return;
  // preventDefault stops text selection and page drag; mouse focus is not taken, so no keyboard ring appears
  e.preventDefault(); try { c.setPointerCapture(e.pointerId); } catch { } c.classList.add('grabbing');
  const x0 = e.clientX, y0 = e.clientY, yaw0 = S.settings.camYaw, tilt0 = S.settings.camTilt;
  const move = ev => {
    S.settings.camYaw = clampCam('camYaw', yaw0 + (ev.clientX - x0) * 0.25);
    S.settings.camTilt = clampCam('camTilt', tilt0 - (ev.clientY - y0) * 0.25);
    camChanged(['camYaw', 'camTilt']);
  };
  const up = () => {
    c.removeEventListener('pointermove', move); c.removeEventListener('pointerup', up); c.removeEventListener('pointercancel', up);
    c.removeEventListener('lostpointercapture', up); window.removeEventListener('blur', up);
    if (!c.classList.contains('grabbing')) return;
    c.classList.remove('grabbing'); set('camYaw', S.settings.camYaw); set('camTilt', S.settings.camTilt);
  };
  // released outside the window, capture lost, or the window lost focus: the drag always ends
  c.addEventListener('pointermove', move); c.addEventListener('pointerup', up); c.addEventListener('pointercancel', up);
  c.addEventListener('lostpointercapture', up); window.addEventListener('blur', up);
});
document.addEventListener('dblclick', e => { const c = e.target.closest('canvas.viz.v3'); if (c) camReset(); });
// The wheel (or a touchpad pinch) over the turntable zooms it and never scrolls the page behind it.
// Outside the turntable's own shape the page scrolls as usual: the event target is the transformed canvas.
document.addEventListener('wheel', e => {
  const c = e.target.closest('canvas.viz.v3'); if (!c) return;
  e.preventDefault(); c._zoom = Math.max(0.7, Math.min(1.25, (c._zoom || 1) * Math.exp(-e.deltaY * 0.002))); camChanged([]);
}, { passive: false });
document.addEventListener('keydown', e => {
  const c = e.target.closest && e.target.closest('canvas.viz.v3'); if (!c) return;
  const step = e.shiftKey ? 10 : 3, k = { ArrowLeft: ['camYaw', -step], ArrowRight: ['camYaw', step], ArrowUp: ['camTilt', step], ArrowDown: ['camTilt', -step] }[e.key];
  if (k) { e.preventDefault(); e.stopPropagation(); set(k[0], clampCam(k[0], S.settings[k[0]] + k[1])); camChanged([k[0]]); }
  else if (e.key === '0' || e.key === 'Home') { e.preventDefault(); e.stopPropagation(); camReset(); }
}, true);

const vizKind = () => FrostViz.KIND[FrostViz.modeOf(S.settings.vizMode)];
// the style changed: places that are open now rebuild their canvas (the kind of place may differ)
function vizRelayout() {
  if (!$('#mini-x').hidden) toggleMiniX(true);
  if ($('#lyr-full')) fillLfViz($('#lyr-full'));
  if (['now', 'lyrics'].includes(S.route.v)) rerender();
}
function vizCanvas(mode, cls = '') {
  const c = el(`<canvas class="viz ${cls}" ${mode ? `data-mode="${mode}"` : ''}></canvas>`);
  if (vizOn()) { vizTargets.add(c); requestAnimationFrame(vizKick); }
  return c;
}

// ---------------------------------------------------------------- song colours from the artwork
// The cover is read once (artwork.js: palette and letterbox in one pass, cached). A newer song always wins:
// an older cover that finishes reading late is ignored. Until the new palette is known the old one stays,
// so the colours move once, smoothly, instead of flashing through the default.
async function applyDynamicColor(art) {
  // the room takes its light from the record: a heavily blurred copy of the cover behind everything (static, so free)
  const amb = $('#ambient-bg'), want = S.settings.bgFx && art ? artSize(art, 300) : '';
  if (amb.dataset.k !== want) { amb.dataset.k = want; amb.classList.remove('on'); if (want) { const im = new Image(); im.onload = () => { if (amb.dataset.k === want) { amb.style.backgroundImage = `url("${want}")`; amb.classList.add('on'); } }; im.src = want; } }
  const tok = ++palToken;
  if (!art) { songPal = null; applyTheme(); return; }
  const v = await FrostArt.analyse(artSize(art, 300)).catch(() => null);
  if (tok !== palToken) return;
  songPal = v && v.pal ? v.pal : null;
  applyTheme();
}

// ---------------------------------------------------------------- mini player (in the window)
function renderMini() {
  const t = cur(), bar = $('#mini-bar');
  if (!bar) return;
  const art = artOf(t);
  const cv = $('.mb-art', bar);
  if (cv.dataset.k !== art) { cv.dataset.k = art; cv.innerHTML = art ? imgTag(art, 120) : icon('music'); }
  $('.mb-t', bar).textContent = t ? t.title : 'Nothing playing';
  $('.mb-a', bar).textContent = t ? (t.artist || 'Unknown artist') : 'Frost';
  $('#mb-play').innerHTML = icon(!t || audio.paused ? 'play' : 'pause');
  const fav = $('#mb-fav'); fav.innerHTML = icon('heart', t && t.fav ? 'fill' : ''); fav.classList.toggle('on', !!(t && t.fav)); fav.disabled = !t;
  $('#mb-mute').innerHTML = icon(isMuted() ? 'mute' : 'volume');
  $('#mb-shuffle').classList.toggle('on', !!S.settings.shuffle);
  $('#mb-repeat').classList.toggle('on', S.settings.repeat !== 'off'); $('#mb-repeat').classList.toggle('one', S.settings.repeat === 'one');
  bar.classList.toggle('playing', !!t && !audio.paused);
  const x = $('#mini-x');
  if (!x || x.hidden) return;
  const big = $('.mx-art', x);
  if (big.dataset.k !== art) {
    big.dataset.k = art;
    const old = big.querySelector('img.ok');
    big.innerHTML = art ? imgTag(art, 600) : icon('music');
    if (old && art) { old.classList.add('leaving'); big.prepend(old); setTimeout(() => old.remove(), 600); }
  }
  $('.mx-t', x).textContent = t ? t.title : 'Nothing playing';
  $('.mx-a', x).textContent = t ? [t.artist, t.album].filter(Boolean).join(' · ') : '';
  $('#mx-play').innerHTML = icon(!t || audio.paused ? 'play' : 'pause');
  $('#mx-shuffle').classList.toggle('on', S.settings.shuffle);
  const rp = $('#mx-repeat'); rp.classList.toggle('on', S.settings.repeat !== 'off'); rp.innerHTML = icon('repeat') + (S.settings.repeat === 'one' ? '<span class="badge">1</span>' : '');
  $('#mx-speed').textContent = `${S.settings.speed}×`;
  const xf = $('#mx-fav'); xf.innerHTML = icon('heart', t && t.fav ? 'fill' : ''); xf.classList.toggle('on', !!(t && t.fav));
  renderMiniLyric(true);
}
let lastMiniLine = -2;
function renderMiniLyric(force = false) {
  const box = $('#mx-lyric');
  if (!box || $('#mini-x').hidden) return;
  const L = S.lyr, t = cur();
  if (!t || L.key !== lyrKey(t) || L.status !== 'ok') {
    if (force || lastMiniLine !== -1) { lastMiniLine = -1; box.innerHTML = `<span class="faint">${!t ? '' : L.status === 'loading' ? 'Looking for lyrics…' : 'No lyrics for this song'}</span>`; }
    return;
  }
  const d = L.data, now = playPos() + 0.15;
  let i = 0;
  if (d.synced) { i = -1; for (let k = 0; k < d.lines.length; k++) { if (d.lines[k].t <= now) i = k; else break; } }
  if (!force && i === lastMiniLine) return;
  lastMiniLine = i;
  const line = k => d.lines[k] ? esc(d.lines[k].tx || '♪') : '';
  box.innerHTML = d.synced ? `<div class="cur">${i < 0 ? '♪' : line(i)}</div><div class="nx">${line(i + 1)}</div>` : `<div class="cur">${line(0)}</div><div class="nx">${line(1)}</div>`;
}
function toggleMiniX(show) {
  const x = $('#mini-x');
  x.hidden = show === undefined ? !x.hidden : !show;
  const box = $('.mx-viz', x);
  box.innerHTML = '';
  if (!x.hidden && vizOn()) box.append(vizCanvas(vizKind() === 'band' ? '' : 'bars', 'band'));
  box.hidden = !vizOn();
  renderMini(); tick();
  const t = cur(); if (!x.hidden && t && S.lyr.key !== lyrKey(t)) fetchLyrics(t);
}
function setCollapsed(v) {
  set('playerCollapsed', v);
  $('#app').classList.toggle('collapsed', v);
  lists.forEach(l => l.render(true));
}

// ---------------------------------------------------------------- floating mini player window
let miniOpen = false, miniViz = false, miniAuto = false;   // miniAuto: opened by minimizing, so restoring closes it
function miniState() {
  const t = cur(), s = S.settings, d = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (t ? t.dur / 1000 : 0);
  return {
    has: !!t, title: t ? t.title : 'Nothing playing', artist: t ? (t.artist || '') : '', art: t ? artSize(artOf(t), 600) : '',
    playing: !!t && !audio.paused, pos: audio.src ? audio.currentTime : S.pendingStart, dur: d, fav: !!(t && t.fav),
    shuffle: s.shuffle, repeat: s.repeat, theme: s.theme, accent: s.accent, viz: s.viz, vizMode: s.vizMode, intensity: s.vizIntensity, speed: s.vizSpeed,
    vo: { bass: s.vizBass, mid: s.vizMid, treble: s.vizTreble, glow: s.vizGlow, particles: s.vizParticles, scale: s.vizScale, bgA: s.vizBgA, align: s.vizAlign, calm: reduceMotion() },
    label: t ? (t.artist || t.title) : '', sub: t && t.artist ? t.title : '', rpm: s.vinylRpm, light: s.vinylLight, shadow: s.vinylShadow,
    mode: s.miniMode, onTop: s.miniOnTop, loading: $('#b-play').classList.contains('loading'),
    volume: s.volume, muted: S.muted, colors: vizPal.to, accents: (() => { const c = themeColors(); return { a: FC.hex(c.a), b: FC.hex(c.b), c: FC.hex(c.c) }; })(),
  };
}
const miniCfg = () => { const s = S.settings; return { corner: s.miniCorner, monitor: s.miniRemember ? s.miniMonitor : '', onTop: s.miniOnTop, mode: s.miniMode, remember: s.miniRemember }; };
function openMini(auto = false) {
  if (!S.settings.miniEnabled) { if (!auto) toast('The mini player is turned off in Settings'); return Promise.resolve(); }
  return invoke('mini_open', { cfg: miniCfg() });
}
// a mini-player setting changed: the open window moves, resizes or changes layout at once
function miniChanged() { if (miniOpen) { invoke('mini_config', { cfg: miniCfg() }).catch(() => {}); sendMini(); } applyMiniButtons(); }
function applyMiniButtons() { for (const id of ['#b-mini', '#mx-pop']) { const b = $(id); if (b) b.hidden = !S.settings.miniEnabled; } }
function sendMini() { if (miniOpen) T.event.emitTo('mini', 'mini-state', miniState()).catch(() => {}); }
function onMiniCommand({ cmd, v }) {
  const t = cur();
  if (cmd === 'hello') { miniOpen = true; miniViz = !!v; sendMini(); if (miniAuto) T.event.emitTo('mini', 'mini-auto', true).catch(() => {}); vizKick(); }
  else if (cmd === 'bye') { miniOpen = false; miniViz = false; miniAuto = false; }
  else if (cmd === 'viz') { miniViz = !!v; vizKick(); }
  else if (cmd === 'toggle') togglePlay();
  else if (cmd === 'next') next();
  else if (cmd === 'prev') prev();
  else if (cmd === 'fav' && t) toggleFav(t.id);
  else if (cmd === 'seek' && t) { const d = miniState().dur; if (d) { if (audio.src) audio.currentTime = v * d; else S.pendingStart = v * d; tick(); } }
  else if (cmd === 'volume') setVolume(v);
  else if (cmd === 'mute') toggleMute();
  else if (cmd === 'shuffle') toggleShuffle();
  else if (cmd === 'repeat') cycleRepeat();
  else if (cmd === 'ontop') { set('miniOnTop', !!v); miniChanged(); $$('[data-tg="miniOnTop"]').forEach(b => { b.classList.toggle('on', !!v); b.setAttribute('aria-checked', !!v); }); }
  else if (cmd === 'show') { const w = T.window.getCurrentWindow(); w.unminimize().catch(() => {}).then(() => w.setFocus()).catch(() => {}); }
}

// ---------------------------------------------------------------- router
const VIEWS = {};
let lists = [];
function go(v, a = null, push = true) {
  if (MOBILE && v === 'now') return toggleMiniX(true);   // phones: the full-screen player
  if (v === 'discover') v = 'search';   // Search and Discover are one page now: Explore
  if (push && (S.route.v !== v || S.route.a !== a)) S.back.push(S.route);
  if (S.back.length > 40) S.back.shift();
  S.route = { v, a };
  rerender(true);
}
function goBack() { const r = S.back.pop(); if (r) { S.route = r; rerender(true); } else go('home', null, false); }
function rerender(fresh = false) {
  const { v, a } = S.route;
  const keep = fresh ? 0 : view.scrollTop;
  lists = [];
  stopLyricSync();
  view.innerHTML = '';
  const page = (VIEWS[v] || VIEWS.home)(a);
  // a re-render of the same page (data changed) must not look like navigating: no entrance animation
  if (!fresh) page.classList.add('still');
  view.append(page);
  view.scrollTop = keep;
  lists.forEach(l => l.render(true));
  const top = { artist: 'library', album: 'library', playlist: 'library', import: 'library', item: 'search', genre: 'search', cartist: 'search', calbum: 'search', cplaylist: 'search', chart: 'search', downloads: 'search', now: 'now' }[v] ?? v;
  $$('#tabs .tab').forEach(b => b.classList.toggle('on', b.dataset.go === top));
  const bottom = ['now', 'lyrics', 'queue'].includes(v) ? 'now' : ['library', 'artist', 'album', 'playlist', 'import'].includes(v) ? 'library' : ['search', 'item', 'downloads', 'genre', 'cartist', 'calbum', 'cplaylist', 'chart'].includes(v) ? 'search' : '';
  $$('#bottom button').forEach(b => b.classList.toggle('on', b.dataset.go === bottom));
  $$('#top > [data-go]').forEach(b => b.classList.toggle('on', b.dataset.go === v));
  if (v === 'lyrics' || v === 'now' || $('#lyr-full')) startLyricSync();
}
function rerenderLists() { lists.forEach(l => l.render(true)); $$('.jump .j').forEach(j => j.classList.toggle('cur', Number(j.dataset.id) === S.queue[S.qi])); }
view.addEventListener('scroll', () => lists.forEach(l => l.scroller === view && l.render()), { passive: true });
window.addEventListener('resize', debounce(() => lists.forEach(l => l.render(true)), 100));

// ---------------------------------------------------------------- components
function page(html) { return el(`<div class="page">${html}</div>`); }
function cover(src, ph = 'music') { return src ? `<img src="${esc(src)}" alt="" loading="lazy" draggable="false">` : `<div class="ph">${icon(ph)}</div>`; }
function emptyState(ic, title, text, btns = '') {
  return `<div class="empty-state"><div class="big">${icon(ic)}</div><h3>${esc(title)}</h3><p>${esc(text)}</p><div class="btns">${btns}</div></div>`;
}
function cardHTML({ id, img, title, sub, round, act, ph }) {
  return `<div class="card ${round ? 'round' : ''}" data-act="${esc(act)}" data-id="${esc(id)}">
    <div class="cover">${cover(img, ph)}<button class="hover-play" data-play="1" title="Play">${icon('play')}</button></div>
    <div class="ct">${esc(title)}</div><div class="cs">${esc(sub)}</div></div>`;
}
const trackCard = t => cardHTML({ id: t.id, img: artOf(t), title: t.title, sub: t.artist || 'Unknown artist', act: 'track' });
const albumCard = a => cardHTML({ id: a.key, img: a.art, title: a.name, sub: `${a.artist}${a.year ? ' · ' + a.year : ''}`, act: 'album', ph: 'disc' });
const artistCard = a => cardHTML({ id: a.key, img: a.art, title: a.name, sub: plural(a.ids.length, 'song'), act: 'artist', round: true, ph: 'user' });
const playlistCard = p => cardHTML({ id: p.id, img: plArt(p), title: p.name, sub: plural(p.tracks.length, 'song'), act: 'playlist', ph: 'queue' });
const plArt = p => { for (const id of p.tracks) { const a = artOf(S.tracks.get(id)); if (a) return a; } return ''; };

/** Click handling for cards: open, or play from the hover button. `ctx` gives the list a track card plays within. */
function wireCards(root, ctx = {}) {
  root.addEventListener('click', e => {
    const c = e.target.closest('.card');
    if (!c) return;
    const play = !!e.target.closest('[data-play]');
    const { act, id } = c.dataset;
    if (act === 'track') {
      // Liked songs and the library grid are collections (kept in order); the other shelves are single picks
      const key = c.closest('[data-ctx]')?.dataset.ctx, list = ctx[key];
      if (list && (key === 'Liked songs' || key === 'lib')) playList(list, Math.max(0, list.indexOf(Number(id))), 'list');
      else playList([Number(id)], 0, 'song');
    } else if (act === 'album') { const a = albums().find(x => x.key === id); if (!a) return; play ? playList(a.ids) : go('album', id); }
    else if (act === 'artist') { const a = artists().find(x => x.key === id); if (!a) return; play ? playList(a.ids) : go('artist', id); }
    else if (act === 'playlist') { const p = S.playlists.find(x => x.id === Number(id)); if (!p) return; play ? playList(p.tracks) : go('playlist', p.id); }
  });
  root.addEventListener('contextmenu', e => {
    const c = e.target.closest('.card[data-act="track"]');
    if (!c) return;
    e.preventDefault();
    trackMenu(e.clientX, e.clientY, Number(c.dataset.id));
  });
}

/**
 * Virtualized song table. `ids` are library ids.
 * o: { album, onPlay(i), onReorder(from,to), onRemove(i), removeLabel, scroller, numbered, isCurrent(i) }
 */
function songList(ids, o = {}) {
  const sortable = !!o.sort;
  const hd = (k, label) => sortable ? `<button data-sort="${k}" class="${S.libSort.k === k ? 'sorted' : ''}">${label}${S.libSort.k === k ? (S.libSort.d > 0 ? ' ↑' : ' ↓') : ''}</button>` : `<span>${label}</span>`;
  const root = el(`<div class="songs ${o.album === false ? 'no-album' : ''}">
    <div class="head"><span style="text-align:center">#</span>${hd('title', 'Title')}<span class="c-al">${sortable ? hd('album', 'Album') : 'Album'}</span>${hd('dur', `${icon('clock')}`)}<span></span><span></span></div>
    <div class="body" style="position:relative"></div></div>`);
  const body = root.lastElementChild;
  const scroller = o.scroller || view;
  let a0 = -1, b0 = -1, sel = -1, dragFrom = -1;
  const R = () => (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--row')) || 52) + 2;
  const isCur = o.isCurrent || (i => ids[i] === S.queue[S.qi]);
  function row(i, rh) {
    const t = S.tracks.get(ids[i]);
    if (!t) return '';
    const c = isCur(i), art = artOf(t);
    const num = c ? `<span class="num"><span class="eq ${audio.paused ? 'still' : ''}"><i></i><i></i><i></i></span></span>` : `<span class="num">${o.onReorder ? icon('grip', 'grip') : i + 1}</span>`;
    const badge = t.kind === 'yt' ? '<span class="src">STREAM</span>' : t.source === 'download' ? '<span class="src">FREE</span>' : '';
    const nonet = !S.net && needsNet(t);
    return `<div class="r ${c ? 'cur' : ''} ${i === sel ? 'sel' : ''} ${nonet ? 'nonet' : ''}" data-i="${i}" style="top:${i * rh}px" ${o.onReorder ? 'draggable="true"' : ''} ${nonet ? 'title="Needs the internet"' : ''}>
      <div class="n">${num}<button class="pl" data-a="play" title="Play">${icon(c && !audio.paused ? 'pause' : 'play')}</button></div>
      <div class="ti"><div class="th">${art ? `<img src="${esc(art)}" alt="" loading="lazy" draggable="false">` : icon('music')}</div>
        <div style="min-width:0"><div class="tt">${esc(t.title)}</div><div class="ta">${badge}${o.status ? o.status(t) : ''}${esc(t.artist || 'Unknown artist')}</div></div></div>
      <div class="c-al">${esc(t.album)}</div>
      <div class="d">${fmt(t.dur)}</div>
      <button class="ib fav ${t.fav ? 'on' : ''}" data-a="fav" title="${t.fav ? 'Unlike' : 'Like'}">${icon('heart', t.fav ? 'fill' : '')}</button>
      <button class="ib" data-a="more" title="More">${icon('more')}</button></div>`;
  }
  function render(force = false) {
    if (!root.isConnected) return;
    const rh = R();
    body.style.height = `${ids.length * rh}px`;
    const vr = scroller.getBoundingClientRect(), br = body.getBoundingClientRect();
    const top = vr.top - br.top;
    const a = Math.max(0, Math.floor(top / rh) - 10), b = Math.min(ids.length, Math.ceil((top + vr.height) / rh) + 10);
    if (!force && a === a0 && b === b0) return;
    a0 = a; b0 = b;
    let html = '';
    for (let i = a; i < b; i++) html += row(i, rh);
    body.innerHTML = html;
  }
  const idx = e => { const r = e.target.closest('.r'); return r ? Number(r.dataset.i) : -1; };
  const lowerHalf = (e, r) => { const b = r.getBoundingClientRect(); return e.clientY > b.top + b.height / 2; };
  const play = i => o.onPlay ? o.onPlay(i) : (isCur(i) ? togglePlay() : o.single ? playList([ids[i]], 0, 'song') : playList(ids, i, 'list'));
  body.addEventListener('click', e => {
    const i = idx(e);
    if (i < 0) return;
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (a === 'play') play(i);
    else if (a === 'fav') { toggleFav(ids[i]); const b = e.target.closest('.ib'); b && b.classList.add('heart-pop'); }
    else if (a === 'more') { const r = e.target.closest('.ib').getBoundingClientRect(); trackMenu(r.left - 170, r.bottom + 4, ids[i], { i, list: { ...o, count: () => ids.length } }); }
    else if (MOBILE) { if (isCur(i) && audio.src) toggleMiniX(true); else play(i); }   // touch has no double-click
    else { sel = i; render(true); }
  });
  body.addEventListener('dblclick', e => { const i = idx(e); if (i >= 0 && !e.target.closest('[data-a]')) play(i); });
  body.addEventListener('contextmenu', e => { const i = idx(e); if (i < 0) return; e.preventDefault(); sel = i; render(true); trackMenu(e.clientX, e.clientY, ids[i], { i, list: { ...o, count: () => ids.length } }); });
  if (o.sort) root.firstElementChild.addEventListener('click', e => { const b = e.target.closest('[data-sort]'); if (b) o.sort(b.dataset.sort); });
  if (o.onReorder) {
    body.addEventListener('dragstart', e => { dragFrom = idx(e); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(dragFrom)); });
    body.addEventListener('dragover', e => {
      if (dragFrom < 0) return;
      e.preventDefault();
      $$('.drop-before, .drop-after', body).forEach(r => r.classList.remove('drop-before', 'drop-after'));
      const r = e.target.closest('.r');
      if (r) r.classList.add(lowerHalf(e, r) ? 'drop-after' : 'drop-before');
    });
    body.addEventListener('drop', e => {
      e.preventDefault();
      const r = e.target.closest('.r');
      if (dragFrom >= 0 && r) o.onReorder(dragFrom, Number(r.dataset.i) + (lowerHalf(e, r) ? 1 : 0));
      dragFrom = -1;
    });
    body.addEventListener('dragend', () => { dragFrom = -1; $$('.drop-before, .drop-after', body).forEach(r => r.classList.remove('drop-before', 'drop-after')); });
  }
  const api = { render, scroller, root };
  lists.push(api);
  return root;
}

// menus ----------------------------------------------------------
let openMenu = null;
function closeMenu() { if (openMenu) { openMenu.remove(); openMenu = null; } }
function menu(x, y, items) {
  closeMenu();
  const m = el(`<div class="menu"></div>`);
  for (const it of items) {
    if (it === '-') { m.append(el('<hr>')); continue; }
    if (it.label && !it.run) { m.append(el(`<div class="label">${esc(it.label)}</div>`)); continue; }
    const b = el(`<button class="${it.danger ? 'danger' : ''} ${it.on ? 'on' : ''}">${it.icon ? icon(it.icon) : ''}<span>${esc(it.text)}</span></button>`);
    b.onclick = () => { closeMenu(); it.run(); };
    m.append(b);
  }
  document.body.append(m);
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.max(8, Math.min(x, innerWidth - r.width - 8))}px`;
  m.style.top = `${Math.max(8, Math.min(y, innerHeight - r.height - 8))}px`;
  openMenu = m;
}
document.addEventListener('mousedown', e => { if (openMenu && !openMenu.contains(e.target)) closeMenu(); }, true);
window.addEventListener('blur', closeMenu);

function trackMenu(x, y, id, ctx = {}) {
  const t = S.tracks.get(id);
  if (!t) return;
  const items = [
    { icon: 'play', text: 'Play now', run: () => ctx.list?.onPlay ? ctx.list.onPlay(ctx.i) : playList([id], 0, 'song') },
    { icon: 'playnext', text: 'Play next', run: () => playNext([id]) },
    { icon: 'addq', text: 'Add to queue', run: () => addToQueue([id]) },
    { icon: 'plus', text: 'Add to playlist…', run: () => playlistPicker(x, y, [id]) },
    '-',
    { icon: 'heart', text: t.fav ? 'Remove from Liked' : 'Like', run: () => toggleFav(id) },
  ];
  items.push({ icon: 'lyrics', text: 'My lyrics…', run: () => editLyrics(t) });
  if (t.artist) items.push({ icon: 'user', text: 'Go to artist', run: () => go('artist', (t.album_artist || t.artist).trim().toLowerCase()) });
  if (t.album && libSongs().includes(t)) items.push({ icon: 'disc', text: 'Go to album', run: () => go('album', albumKey(t)) });
  if (t.kind === 'file' && !MOBILE) items.push({ icon: 'folder', text: 'Show in folder', run: () => invoke('reveal', { path: t.path }).catch(fail) });
  if (t.kind === 'yt') {
    const kept = S.offInfo.get(t.path)?.kept;
    items.push({ icon: 'download', text: kept ? 'Stop keeping offline' : 'Keep offline if allowed', run: async () => {
      try { await invoke('offline_keep', { id, on: !kept }); await refreshOffline([t]); toast(kept ? 'No longer kept offline (copies a playlist needs stay)' : 'Looking for an openly licensed copy of this recording…'); rerenderLists(); } catch (e) { fail(e); }
    } });
  }
  if (MOBILE && ctx.list?.onReorder) {   // touch can't drag rows
    if (ctx.i > 0) items.push('-', { icon: 'sort', text: 'Move up', run: () => ctx.list.onReorder(ctx.i, ctx.i - 1) }, { icon: 'sort', text: 'Move to the top', run: () => ctx.list.onReorder(ctx.i, 0) });
    if (ctx.i + 1 < ctx.list.count()) items.push({ icon: 'sort', text: 'Move down', run: () => ctx.list.onReorder(ctx.i, ctx.i + 2) });
  }
  if (ctx.list?.onRemove) items.push('-', { icon: 'x', text: ctx.list.removeLabel || 'Remove', run: () => ctx.list.onRemove(ctx.i), danger: true });
  if (t.kind === 'file') items.push('-', { icon: 'trash', text: 'Remove from library', danger: true, run: () => removeTracks([id]) });
  menu(x, y, items);
}
function playlistPicker(x, y, ids) {
  menu(x, y, [
    { icon: 'plus', text: 'New playlist…', run: () => newPlaylist(ids) },
    ...(S.playlists.length ? ['-'] : []),
    ...S.playlists.map(p => ({ icon: 'queue', text: p.name, run: () => addToPlaylist(p.id, ids) })),
  ]);
}
async function removeTracks(ids) {
  const ok = await confirmBox('Remove from library?', `${plural(ids.length, 'song')} will be removed from Frost. The files stay on your disk.`, 'Remove', true);
  if (!ok) return;
  try { await invoke('library_remove', { ids }); await reloadLibrary(); rerender(); toast('Removed from library'); } catch (e) { fail(e); }
}

// modal + toast ----------------------------------------------------
const modals = [], modalQueue = [];   // open dialogs, newest last · ones waiting for the screen to be free
/** For dialogs nobody asked for (an update, a startup scan's report): never on top of another one. */
function whenFree(f) { if (modals.length) modalQueue.push(f); else f(); }
function modal(html, onReady) {
  return new Promise(res => {
    const s = el(`<div class="scrim"><div class="modal" role="dialog" aria-modal="true">${html}</div></div>`);
    const done = v => {
      if (!s.isConnected) return;
      s.remove(); modals.splice(modals.indexOf(done), 1); document.removeEventListener('keydown', key, true); res(v);
      if (!modals.length && modalQueue.length) modalQueue.shift()();
    };
    const key = e => { if (e.key === 'Escape' && modals[modals.length - 1] === done) { e.stopPropagation(); done(null); } };
    modals.push(done);
    document.addEventListener('keydown', key, true);
    s.addEventListener('mousedown', e => { if (e.target === s) done(null); });
    document.body.append(s);
    onReady(s.firstElementChild, done);
  });
}
function askText(title, text, value = '', ok = 'Save') {
  return modal(`<h3>${esc(title)}</h3><p>${esc(text)}</p><input class="field" value="${esc(value)}" spellcheck="false"><div class="btns"><button class="btn" data-x>Cancel</button><button class="btn primary" data-ok>${esc(ok)}</button></div>`, (m, done) => {
    const inp = $('input', m);
    inp.focus(); inp.select();
    const submit = () => inp.value.trim() && done(inp.value.trim());
    inp.onkeydown = e => { if (e.key === 'Enter') submit(); };
    $('[data-ok]', m).onclick = submit;
    $('[data-x]', m).onclick = () => done(null);
  });
}
function confirmBox(title, text, ok = 'OK', danger = false) {
  return modal(`<h3>${esc(title)}</h3><p>${esc(text)}</p><div class="btns"><button class="btn" data-x>Cancel</button><button class="btn ${danger ? 'danger' : 'primary'}" data-ok>${esc(ok)}</button></div>`, (m, done) => {
    $('[data-ok]', m).onclick = () => done(true);
    $('[data-x]', m).onclick = () => done(false);
    $('[data-ok]', m).focus();
  }).then(v => !!v);
}
function infoBox(title, html) {
  return modal(`<h3>${esc(title)}</h3>${html}<div class="btns"><button class="btn primary" data-ok>OK</button></div>`, (m, done) => { $('[data-ok]', m).onclick = () => done(true); });
}
function toast(msg, err = false) {
  // the same message again, or a burst of them, must not pile up over the page
  const up = $$('#toasts .toast:not(.out)');
  if (up.some(x => x.dataset.msg === String(msg))) return;
  if (up.length >= 3) up[0].remove();
  const t = el(`<div class="toast ${err ? 'err' : ''}">${icon(err ? 'alert' : 'check')}<span>${esc(msg)}</span></div>`);
  t.dataset.msg = String(msg);
  t.onclick = () => t.remove();
  $('#toasts').append(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 300); }, err ? 6000 : 2600);
}
let progEl;
function progress(frac) {
  if (!progEl) { progEl = el('<div class="progress-line"></div>'); document.body.append(progEl); }
  progEl.style.opacity = frac == null ? '0' : '1';
  progEl.style.width = `${Math.round((frac || 0) * 100)}%`;
}

// playlists --------------------------------------------------------
async function newPlaylist(ids = []) {
  const name = await askText('New playlist', 'Give it a name.', '', 'Create');
  if (!name) return;
  try { const id = await invoke('playlist_create', { name, tracks: ids }); S.playlists = await invoke('playlist_list'); toast(`Created “${name}”`); go('playlist', id); } catch (e) { fail(e); }
}
async function addToPlaylist(pid, ids) {
  const p = S.playlists.find(x => x.id === pid);
  if (!p) return;
  const have = new Set(p.tracks), add = ids.filter(i => !have.has(i));
  if (!add.length) { toast('Already in that playlist'); return; }
  try { await invoke('playlist_set', { id: pid, tracks: p.tracks.concat(add) }); p.tracks = p.tracks.concat(add); toast(`Added to “${p.name}”`); } catch (e) { fail(e); }
}
async function savePlaylist(p, tracks) {
  try { await invoke('playlist_set', { id: p.id, tracks }); p.tracks = tracks; rerender(); } catch (e) { fail(e); }
}
async function exportPlaylist(p) {
  const safe = p.name.replace(/[<>:"/\\|?*]/g, '_');
  const path = await invoke('pick_save', { name: `${safe}.m3u8` }).catch(fail);
  if (!path) return;
  try { const n = await invoke('playlist_export', { id: p.id, path }); toast(`Exported ${plural(n, 'song')}`); } catch (e) { fail(e); }
}

// library import ----------------------------------------------------
const ADD_FOLDER = MOBILE ? 'Find my music' : 'Add folder';
/** Phones have no folder picker: Android lists the phone's music, iOS what was put in Frost's folder in Files. */
async function addDeviceMusic(pick) {
  const r = await invoke(`plugin:frost-player|${pick ? 'pick_audio' : 'device_music'}`).catch(fail);
  if (!r) return;
  if (!r.paths.length) { if (!pick) toast(ANDROID ? 'No music was found on this phone' : 'Nothing there yet. Put songs in Frost’s folder in the Files app, then try again.'); return; }
  importPaths(r.paths);
}
async function addFolder() {
  if (MOBILE) return addDeviceMusic(false);
  const dir = await invoke('pick_folder').catch(fail);
  if (!dir) return;
  if (!S.settings.musicDirs.includes(dir)) set('musicDirs', S.settings.musicDirs.concat(dir));
  scan([dir]);
}
async function addFiles() {
  if (MOBILE) return addDeviceMusic(true);
  const paths = await invoke('pick_files', { kind: 'audio' }).catch(fail);
  if (!paths || !paths.length) return;
  importPaths(paths);
}
/** Playlist files for Universal import. A phone's picker hands out addresses, not paths, so the native side copies them. */
const pickPlaylists = () => (MOBILE ? invoke('plugin:frost-player|pick_audio', { playlist: true }).then(r => r.paths) : invoke('pick_files', { kind: 'playlist' })).catch(fail);
async function importPaths(paths) {
  try {
    const r = await invoke('library_import_files', { paths, preferTags: S.settings.preferTags });
    await reloadLibrary(); rerender();
    toast(`Imported ${plural(r.added, 'song')}`, !r.added && (r.skipped + r.failed) > 0); showImportReport(r);
  } catch (e) { fail(e); }
}
async function scan(dirs = S.settings.musicDirs, quiet = false) {
  if (S.scanning || !dirs.length) return;
  S.scanning = true; progress(0.02); rerenderIf('library', 'settings', 'home');
  try {
    const r = await invoke('library_scan', { dirs, preferTags: S.settings.preferTags });
    await reloadLibrary();
    if (!quiet || r.added || r.removed) toast(`Library scanned: ${r.added} new, ${r.updated} updated, ${r.removed} removed`);
    if (!quiet || r.added) { if (quiet) whenFree(() => showImportReport(r)); else showImportReport(r); }
  } catch (e) { fail(e); }
  S.scanning = false; progress(null); rerender();
}
/** After a scan or import: if any file was left out, say how many and why, file by file. */
function showImportReport(r) {
  const left = r.skipped + r.failed;
  if (!left) return;
  const rows = r.issues.slice(0, 300).map(i => `<tr><td>${i.kind === 'skipped' ? 'Skipped' : 'Failed'}</td><td>${esc(i.reason)}</td><td title="${esc(i.path)}">${esc(i.path.split(/[\\/]/).slice(-2).join(' › '))}</td></tr>`).join('');
  modal(`<h3>Import report</h3><p>${r.found} audio files found · ${r.added} imported · ${r.updated} updated · <b>${r.skipped} skipped</b> (Frost can’t play them) · <b>${r.failed} failed</b> (couldn’t be read).</p>
    <div class="report-list"><table>${rows}</table></div>${left > 300 ? `<p class="faint">${left - 300} more are in the full report.</p>` : ''}
    <div class="btns"><button class="btn" data-full>Open full report</button><button class="btn primary" data-ok>OK</button></div>`, (m, done) => {
    $('[data-ok]', m).onclick = () => done(true);
    $('[data-full]', m).onclick = () => invoke('import_report').catch(fail);
  });
}
async function renderEngine() {
  const n = $('[data-engine]'); if (!n) return;
  const s = await invoke('engine_status').catch(() => null);
  n.textContent = !s ? '' : s.state === 'ready' ? 'Ready.' : s.state === 'provisioning' ? 'Setting up (first run download, about 24 MB)…' : (s.problem || 'Not set up.');
  if (s && s.state === 'provisioning') setTimeout(renderEngine, 1500);
}
// ---- updates from Frost's GitHub releases. Automatic: downloaded and verified in the background, then installed
// when Frost closes (computers) or is out of sight and silent (Android). An iPhone app can't replace itself.
const RELEASES_PAGE = 'https://github.com/azizisnotme/frost-music-player/releases/latest';   // same repository as plugins.updater.endpoints
let upd = null, updBusy = false;   // the downloaded update: { version, notes, path }
const why = e => String(e && e.message || e);   // the phone player answers with an object
const onQuit = () => { if (!MOBILE) invoke('update_on_quit', { on: !!upd && S.settings.autoUpdate }).catch(() => {}); };
async function autoUpdate() {
  if (!S.settings.autoUpdate || updBusy) return;
  updBusy = true;
  try {
    const r = await invoke('update_check');
    if (!r || r.version === S.settings.skipVersion || upd && upd.version === r.version) return;
    if (MOBILE && !ANDROID) { upd = r; whenFree(() => offerUpdate(r)); return; }
    try { r.path = await invoke('update_download'); }
    catch (e) { if (why(e).startsWith('signature:')) whenFree(() => offerUpdate(r)); return; }
    upd = r; onQuit();
    if (S.settings.autoUpdate) toast(`Frost ${r.version} is downloaded. It installs ${MOBILE ? 'while you’re not using Frost' : 'when you close Frost'}.`);
  } catch { } finally { updBusy = false; }   // no connection: the next round asks again
}
if (ANDROID) document.addEventListener('visibilitychange', () => {
  const r = upd;
  if (document.hidden && r && S.settings.autoUpdate && !activeJobs()) invoke('plugin:frost-player|install_update', { path: r.path, quiet: true })
    .catch(e => { if (!/busy/.test(why(e)) && upd === r && !$('.upd-prog')) whenFree(() => offerUpdate(r)); });   // Android wants a yes for this one
});
async function checkUpdate() {
  let r;
  try { r = await invoke('update_check'); } catch (e) { toast(`Couldn't check for updates: ${why(e)}`, true); return; }
  if (r) offerUpdate(r); else toast(`Frost ${S.info.version} is the latest version`);
}
function offerUpdate(r) {
  const page = MOBILE && !ANDROID;
  modal(`<h3>Frost ${esc(r.version)} is available</h3><p>You have ${esc(S.info.version)}. Your library, playlists and settings stay as they are.${ANDROID ? ' Frost closes to update; open it again afterwards. The first time, Android asks you to allow Frost to install apps.' : page ? ' Apple doesn’t let an app replace itself: download the new file and sign it the way you did before.' : ''}</p>
    ${r.notes ? `<div class="report-list"><pre style="white-space:pre-wrap;margin:0;font:inherit">${esc(r.notes)}</pre></div>` : ''}
    <div class="upd-prog" hidden><div class="mb-prog"><i style="width:0%"></i></div><span class="faint"></span></div>
    <div class="btns"><button class="btn" data-skip>Skip this version</button><button class="btn" data-x>Later</button><button class="btn primary" data-ok>${page ? 'Open download page' : ANDROID ? 'Install' : 'Install and restart'}</button></div>`, (m, done) => {
    const toPage = () => { openUrl(RELEASES_PAGE); done(false); };
    $('[data-x]', m).onclick = () => done(false);
    $('[data-skip]', m).onclick = () => { set('skipVersion', r.version); upd = null; onQuit(); done(false); };
    $('[data-ok]', m).onclick = page ? toPage : async () => {
      const btns = $$('.btns button', m), bar = $('.upd-prog', m), fill = $('.upd-prog i', m), txt = $('.upd-prog span', m);
      btns.forEach(b => { b.disabled = true; }); bar.hidden = false; txt.textContent = 'Downloading…';
      saveQueueNow();
      const off = await T.event.listen('update-progress', e => { const [got, total] = e.payload; fill.style.width = total ? `${(got / total * 100).toFixed(1)}%` : '30%'; txt.textContent = total ? `${bytes(got)} of ${bytes(total)}` : bytes(got); });
      try {
        if (!upd || upd.version !== r.version) { r.path = await invoke('update_download'); upd = r; }
        fill.style.width = '100%'; txt.textContent = MOBILE ? 'Installing…' : 'Installing… Frost restarts by itself.';
        if (MOBILE) btns.forEach(b => { b.disabled = false; });   // Android's own question may never be answered
        await (MOBILE ? invoke('plugin:frost-player|install_update', { path: r.path || upd.path, quiet: false }) : invoke('update_install'));
      } catch (e) {
        btns.forEach(b => { b.disabled = false; });
        if (why(e).startsWith('signature:')) {
          // neither built-in key verifies this release: never install it silently, hand over to the release page
          txt.textContent = 'This update can’t be verified automatically, so nothing was installed. Download the installer from the official release page and run it: your library and settings stay as they are.';
          $('[data-ok]', m).textContent = 'Open download page';
          $('[data-ok]', m).onclick = toPage;
        } else if (/cancelled/.test(why(e))) bar.hidden = true;
        else { if (/isn't there/.test(why(e))) upd = null; txt.textContent = `Update failed: ${why(e)}. Nothing was changed; try again or download it from the releases page.`; }
      } finally { off(); }
    };
  });
}
function rerenderIf(...vs) { if (vs.includes(S.route.v)) rerender(); }

// ---------------------------------------------------------------- views
function greeting() {
  const h = new Date().getHours();
  return h < 5 ? 'Late night' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}
function shelf(title, ic, items, more) {
  if (!items.length) return '';
  return `<section class="block"><div class="block-head"><h2>${icon(ic)}${esc(title)}</h2>${more ? `<button class="more" data-more="${more}">See all</button>` : ''}</div><div class="shelf" data-ctx="${esc(title)}">${items.join('')}</div></section>`;
}
function recommend() {
  const lib = libSongs();
  if (!lib.length) return [];
  const weight = new Map(), g = new Map();
  for (const t of lib) if (t.plays) { weight.set(t.artist.toLowerCase(), (weight.get(t.artist.toLowerCase()) || 0) + t.plays + (t.fav ? 3 : 0)); if (t.genre) g.set(t.genre.toLowerCase(), (g.get(t.genre.toLowerCase()) || 0) + t.plays); }
  const week = Date.now() / 1000 - 3 * 86400;
  const scored = lib.filter(t => t.last_played < week).map(t => ({ t, s: (weight.get(t.artist.toLowerCase()) || 0) * 2 + (g.get(t.genre.toLowerCase()) || 0) + (t.plays ? 0 : 1.5) + Math.random() * 2 }));
  return scored.sort((a, b) => b.s - a.s).slice(0, 20).map(x => x.t);
}
VIEWS.home = () => {
  const lib = libSongs();
  const name = S.settings.name ? `, ${esc(S.settings.name)}` : '';
  if (!lib.length && !S.all.some(t => t.plays)) {
    const p = page(`<h1><span class="grad">${greeting()}${name}</span></h1><p class="lead">Welcome to Frost.</p>
      ${emptyState('flake', 'Your library is empty', (MOBILE ? 'Find the music on this phone, import some files' : 'Add a folder of music, import some files') + ', or find openly licensed music to download.',
        `<button class="btn primary" data-do="folder">${icon('folder')}${MOBILE ? 'Find my music' : 'Add a music folder'}</button><button class="btn" data-do="import">${icon('import')}Import playlists</button><button class="btn" data-do="files">${icon('file')}Import files</button><button class="btn" data-do="discover">${icon('compass')}Discover</button>`)}`);
    p.addEventListener('click', e => { const d = e.target.closest('[data-do]')?.dataset.do; if (d === 'folder') addFolder(); if (d === 'files') addFiles(); if (d === 'discover') go('discover'); if (d === 'import') go('import'); });
    return p;
  }
  const played = S.all.filter(t => t.last_played).sort((a, b) => b.last_played - a.last_played);
  const liked = S.all.filter(t => t.fav).sort((a, b) => b.added - a.added);
  const added = lib.slice().sort((a, b) => b.added - a.added);
  const freq = S.all.filter(t => t.plays > 1).sort((a, b) => b.plays - a.plays);
  const recs = recommend();
  const recentPls = S.playlists.slice().sort((a, b) => b.created - a.created).slice(0, 12);
  const jump = played.slice(0, 6);
  const ctx = {
    'Recently played': played.slice(0, 20).map(t => t.id), 'Liked songs': liked.map(t => t.id), 'Recently added': added.slice(0, 20).map(t => t.id),
    'Recommended for you': recs.map(t => t.id), 'Frequently played': freq.slice(0, 20).map(t => t.id),
  };
  const heroT = cur() || played[0] || added[0], heroArt = artOf(heroT);
  const weekAgo = Date.now() / 1000 - 7 * 86400, weekSongs = S.all.filter(t => t.last_played > weekAgo).length;
  const topA = S.settings.useHistory ? topArtists(1)[0] : '';
  const p = page(`<section class="room" data-hero="${heroKey()}">
      ${heroArt ? `<div class="room-bg" style="background-image:url('${esc(artSize(heroArt, 300))}')"></div>` : ''}
      <div class="room-sleeve"><div class="sleeve-disc"><i>${heroArt ? `<img src="${esc(artSize(heroArt, 300))}" alt="">` : ''}</i></div><div class="sleeve-cover">${heroArt ? imgTag(heroArt, 600) : icon('disc')}</div></div>
      <div class="room-info"><span class="kicker">${greeting()}${name}</span>
        <h1>${cur() ? 'On the platter' : 'Pick up where you left off'}</h1>
        <div class="room-track"><b>${esc(heroT ? heroT.title : '')}</b><span>${esc(heroT ? heroT.artist || '' : '')}</span></div>
        <div class="room-acts"><button class="btn primary lg" data-r="play">${icon(cur() && !audio.paused ? 'pause' : 'play')}${cur() ? (audio.paused ? 'Resume' : 'Pause') : 'Play'}</button>
          <button class="btn" data-r="shuffle">${icon('shuffle')}Shuffle my library</button><button class="btn" data-r="now">${icon('disc')}Turntable</button></div></div>
      <div class="room-stats"><div><b>${weekSongs}</b><span>${weekSongs === 1 ? 'song' : 'songs'} played this week</span></div><div><b>${lib.length}</b><span>in your library</span></div>${topA ? `<div><b>${esc(topA)}</b><span>your most played artist</span></div>` : `<div><b>${S.playlists.length}</b><span>playlists</span></div>`}</div>
    </section>
    ${jump.length ? `<section><div class="block-head"><h2>${icon('refresh')}Jump back in</h2></div><div class="jump">${jump.map(t => `<div class="j ${t.id === S.queue[S.qi] ? 'cur' : ''}" data-id="${t.id}"><div class="cv">${artOf(t) ? `<img src="${esc(artOf(t))}" alt="" loading="lazy">` : icon('music')}</div><div><b>${esc(t.title)}</b><span>${esc(t.artist)}</span></div></div>`).join('')}</div></section>` : ''}
    ${shelf('Recently played', 'clock', played.slice(0, 20).map(trackCard))}
    ${shelf('Liked songs', 'heart', liked.slice(0, 20).map(trackCard), 'liked')}
    ${shelf('Recently added', 'plus', added.slice(0, 20).map(trackCard), 'added')}
    ${shelf('Recommended for you', 'sparkle', recs.map(trackCard))}
    ${shelf('Frequently played', 'music', freq.slice(0, 20).map(trackCard))}
    ${shelf('Recently imported', 'download', recentPls.map(playlistCard), 'playlists')}`);
  wireCards(p, ctx);
  p.addEventListener('click', e => {
    const r = e.target.closest('[data-r]')?.dataset.r;
    if (r === 'play') { if (cur()) { togglePlay(); rerender(); } else if (heroT) playList([heroT.id], 0, 'song'); }
    if (r === 'shuffle') { const ids = lib.map(t => t.id); for (let i = ids.length - 1; i > 0; i--) { const k = Math.random() * (i + 1) | 0; [ids[i], ids[k]] = [ids[k], ids[i]]; } if (ids.length) playList(ids, 0); }
    if (r === 'now') go('now');
    const j = e.target.closest('.j');
    if (j) playList([Number(j.dataset.id)], 0, 'song');
    const m = e.target.closest('[data-more]')?.dataset.more;
    if (m === 'liked') { S.libTab = 'songs'; S.libF = { ...LF0(), fav: true }; saveLibF(); go('library'); }
    if (m === 'added') { S.libTab = 'songs'; S.libF = LF0(); saveLibF(); S.libSort = { k: 'added', d: -1 }; go('library'); }
    if (m === 'playlists') { S.libTab = 'playlists'; go('library'); }
  });
  p.addEventListener('contextmenu', e => { const j = e.target.closest('.j'); if (j) { e.preventDefault(); trackMenu(e.clientX, e.clientY, Number(j.dataset.id)); } });
  return p;
};

// library -----------------------------------------------------------
const LF0 = () => ({ sources: [], fav: false, genres: [], artists: [], albums: [], formats: [], yearMin: '', yearMax: '', durMin: '', durMax: '', playsMin: '', recent: 0 });
function libF() { if (!S.libF) S.libF = { ...LF0(), ...(S.settings.libFilters || {}) }; return S.libF; }
function saveLibF() { set('libFilters', S.libF); }
const fmtOf = t => t.kind === 'yt' ? 'stream' : (t.path.split('.').pop() || '').toLowerCase();
const srcOf = t => t.kind === 'yt' ? 'stream' : t.source === 'download' ? 'download' : 'local';
const SRC_LABEL = { local: 'Local files', download: 'Downloaded', stream: 'Streamed' };
const RECENT = [[1, '24 hours'], [7, '7 days'], [30, '30 days'], [90, '90 days']];
const SORTS = [['added', 'Recently added', -1], ['played', 'Recently played', -1], ['plays', 'Most played', -1], ['liked', 'Most liked', -1], ['title', 'Title (A–Z)', 1], ['artist', 'Artist', 1], ['album', 'Album', 1], ['year', 'Release date', -1], ['dur', 'Duration', 1]];
/** Every active filter as a removable chip. */
function activeFilters(f) {
  const out = [], drop = (k, v) => () => { f[k] = Array.isArray(f[k]) ? f[k].filter(x => x !== v) : LF0()[k]; saveLibF(); rerender(); };
  f.sources.forEach(v => out.push({ label: SRC_LABEL[v], clear: drop('sources', v) }));
  if (f.fav) out.push({ label: 'Liked', clear: drop('fav') });
  if (f.recent) out.push({ label: `Added in the last ${RECENT.find(r => r[0] === f.recent)?.[1] || f.recent + ' days'}`, clear: drop('recent') });
  f.genres.forEach(v => out.push({ label: v, clear: drop('genres', v) }));
  f.artists.forEach(v => out.push({ label: v, clear: drop('artists', v) }));
  f.albums.forEach(v => out.push({ label: v, clear: drop('albums', v) }));
  f.formats.forEach(v => out.push({ label: v.toUpperCase(), clear: drop('formats', v) }));
  if (f.yearMin || f.yearMax) out.push({ label: `Released ${f.yearMin || '…'}–${f.yearMax || '…'}`, clear: () => { f.yearMin = f.yearMax = ''; saveLibF(); rerender(); } });
  if (f.durMin || f.durMax) out.push({ label: `${f.durMin || 0}–${f.durMax || '∞'} min`, clear: () => { f.durMin = f.durMax = ''; saveLibF(); rerender(); } });
  if (f.playsMin) out.push({ label: `Played ${f.playsMin}+ times`, clear: drop('playsMin') });
  return out;
}
function matchesFilters(t, f) {
  if (f.sources.length && !f.sources.includes(srcOf(t))) return false;
  if (f.fav && !t.fav) return false;
  if (f.recent && t.added < Date.now() / 1000 - f.recent * 86400) return false;
  if (f.genres.length && !f.genres.some(g => g.toLowerCase() === (t.genre || '').toLowerCase())) return false;
  if (f.artists.length && !f.artists.some(a => a.toLowerCase() === (t.album_artist || t.artist || '').toLowerCase() || a.toLowerCase() === (t.artist || '').toLowerCase())) return false;
  if (f.albums.length && !f.albums.includes(t.album)) return false;
  if (f.formats.length && !f.formats.includes(fmtOf(t))) return false;
  if (f.yearMin && !(t.year >= Number(f.yearMin))) return false;
  if (f.yearMax && !(t.year && t.year <= Number(f.yearMax))) return false;
  if (f.durMin && t.dur < Number(f.durMin) * 60000) return false;
  if (f.durMax && t.dur > Number(f.durMax) * 60000) return false;
  if (f.playsMin && t.plays < Number(f.playsMin)) return false;
  return true;
}
function librarySongs() {
  const f = libF(), q = norm(S.libText).split(/\s+/).filter(Boolean);
  const rows = libSongs().filter(t => matchesFilters(t, f) && q.every(w => t.hay.includes(w)));
  const { k, d } = S.libSort;
  const key = { title: t => norm(t.title), artist: t => norm(t.artist) + norm(t.album) + String(t.track_no).padStart(4, '0'), album: t => norm(t.album) + String(t.track_no).padStart(4, '0'), dur: t => t.dur, added: t => t.added, plays: t => t.plays, played: t => t.last_played, liked: t => (t.fav ? 1e9 : 0) + t.plays, year: t => t.year || 0 }[k] || (t => t.added);
  rows.sort((a, b) => { const x = key(a), y = key(b); return (x < y ? -1 : x > y ? 1 : 0) * d || b.added - a.added; });
  return rows.map(t => t.id);
}
function facets(rows) {
  const count = (fn) => { const m = new Map(); for (const t of rows) { const v = fn(t); if (v) m.set(v, (m.get(v) || 0) + 1); } return [...m.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)); };
  return { sources: count(srcOf), genres: count(t => t.genre && t.genre.trim()), artists: count(t => (t.album_artist || t.artist || '').trim()), albums: count(t => t.album), formats: count(fmtOf) };
}
function filterPanel(f) {
  const lib = libSongs(), fc = facets(lib), fq = norm(S.fpQ || '');
  const show = label => !fq || norm(label).includes(fq);
  const chip = (group, v, label, n) => `<button class="chip ${(Array.isArray(f[group]) ? f[group].includes(v) : f[group] === v) ? 'on' : ''}" data-fg="${group}" data-fv="${esc(v)}">${esc(label)}${n != null ? `<small>${n}</small>` : ''}</button>`;
  const sec = (title, body, always) => (always || show(title)) ? `<div class="fsec"><h4>${title}</h4>${body}</div>` : '';
  const listSec = (group, title, items) => {
    const sq = norm(S['fpq_' + group] || ''), shown = items.filter(([v]) => (!sq || norm(v).includes(sq)) && (!fq || show(title) || norm(v).includes(fq))).slice(0, 60);
    if (!show(title) && !shown.length) return '';
    return `<div class="fsec"><h4>${title}${f[group].length ? `<small>${f[group].length} selected</small>` : ''}</h4>
      ${items.length > 8 ? `<input class="field sm" id="fpq-${group}" data-fq="${group}" placeholder="Search ${title.toLowerCase()}…" value="${esc(S['fpq_' + group] || '')}">` : ''}
      <div class="fopts">${shown.map(([v, n]) => `<label class="fopt"><input type="checkbox" data-fg="${group}" data-fv="${esc(v)}" ${f[group].includes(v) ? 'checked' : ''}><span>${esc(v)}</span><small>${n}</small></label>`).join('') || '<div class="faint" style="font-size:12px">No matches</div>'}</div></div>`;
  };
  const presets = S.settings.filterPresets;
  return `<aside class="fpanel glass">
    <div class="fp-head"><b>${icon('filter')}Filters</b><span class="spacer"></span><button class="more" data-fp="clear">Clear all</button><button class="ib sm" data-fp="close" title="Close">${icon('x')}</button></div>
    <input class="field" id="fp-q" placeholder="Find a filter…" value="${esc(S.fpQ || '')}">
    <div class="fp-body">
      ${sec('Presets', `<div class="chips">${presets.map((p, i) => `<span class="chip preset" data-preset="${i}">${esc(p.name)}<button data-delpreset="${i}" title="Delete preset">${icon('x')}</button></span>`).join('')}<button class="chip" data-fp="save">${icon('plus')}Save current</button></div>`)}
      ${sec('Source', `<div class="chips">${fc.sources.map(([v, n]) => chip('sources', v, SRC_LABEL[v], n)).join('')}</div>`)}
      ${sec('Favorites', `<div class="chips"><button class="chip ${f.fav ? 'on' : ''}" data-fp="fav">${icon('heart')}Liked only</button></div>`)}
      ${sec('Recently imported', `<div class="chips">${RECENT.map(([d, l]) => `<button class="chip ${f.recent === d ? 'on' : ''}" data-recent="${d}">${l}</button>`).join('')}</div>`)}
      ${fc.genres.length ? sec('Genre', `<div class="chips">${fc.genres.slice(0, 40).filter(([v]) => !fq || show('Genre') || norm(v).includes(fq)).map(([v, n]) => chip('genres', v, v, n)).join('')}</div>`) : ''}
      ${listSec('artists', 'Artist', fc.artists)}
      ${fc.albums.length ? listSec('albums', 'Album', fc.albums) : ''}
      ${sec('Audio format', `<div class="chips">${fc.formats.map(([v, n]) => chip('formats', v, v === 'stream' ? 'Stream' : v.toUpperCase(), n)).join('')}</div>`)}
      ${sec('Release year', `<div class="range2"><input class="field sm" type="number" id="f-yearMin" data-fn="yearMin" placeholder="From" value="${esc(f.yearMin)}"><span>–</span><input class="field sm" type="number" id="f-yearMax" data-fn="yearMax" placeholder="To" value="${esc(f.yearMax)}"></div>`)}
      ${sec('Duration', `<div class="range2"><input class="field sm" type="number" min="0" id="f-durMin" data-fn="durMin" placeholder="Min" value="${esc(f.durMin)}"><span>–</span><input class="field sm" type="number" min="0" id="f-durMax" data-fn="durMax" placeholder="Max" value="${esc(f.durMax)}"><span class="faint">minutes</span></div>`)}
      ${sec('Play count', `<div class="range2"><span class="faint">At least</span><input class="field sm" type="number" min="0" id="f-playsMin" data-fn="playsMin" placeholder="0" value="${esc(f.playsMin)}"><span class="faint">plays</span></div>`)}
    </div></aside>`;
}
function refocus(id) { requestAnimationFrame(() => { const n = document.getElementById(id); if (n) { n.focus(); const v = n.value; if (n.type !== 'number') n.setSelectionRange(v.length, v.length); } }); }
function wireFilterPanel(p) {
  const f = libF(), changed = () => { saveLibF(); rerender(); };
  p.addEventListener('click', async e => {
    const g = e.target.closest('button[data-fg]');
    if (g) { const { fg, fv } = g.dataset; f[fg] = f[fg].includes(fv) ? f[fg].filter(x => x !== fv) : f[fg].concat(fv); changed(); return; }
    const r = e.target.closest('[data-recent]'); if (r) { const d = Number(r.dataset.recent); f.recent = f.recent === d ? 0 : d; changed(); return; }
    const del = e.target.closest('[data-delpreset]'); if (del) { e.stopPropagation(); const ps = S.settings.filterPresets.slice(); ps.splice(Number(del.dataset.delpreset), 1); set('filterPresets', ps); rerender(); return; }
    const pr = e.target.closest('[data-preset]'); if (pr) { const ps = S.settings.filterPresets[Number(pr.dataset.preset)]; if (ps) { S.libF = { ...LF0(), ...ps.f }; if (ps.sort) S.libSort = ps.sort; changed(); } return; }
    const a = e.target.closest('[data-fp]')?.dataset.fp;
    if (a === 'close') { S.fpOpen = false; rerender(); }
    if (a === 'clear') { S.libF = LF0(); S.fpQ = ''; changed(); }
    if (a === 'fav') { f.fav = !f.fav; changed(); }
    if (a === 'save') { const name = await askText('Save filter preset', 'Name this combination of filters and sort order.', '', 'Save'); if (name) { set('filterPresets', S.settings.filterPresets.concat({ name, f: JSON.parse(JSON.stringify(f)), sort: S.libSort })); rerender(); } }
  });
  p.addEventListener('change', e => { const c = e.target.closest('input[type=checkbox][data-fg]'); if (c) { const { fg, fv } = c.dataset; f[fg] = c.checked ? f[fg].concat(fv) : f[fg].filter(x => x !== fv); changed(); } });
  p.addEventListener('input', debounce(e => {
    const n = e.target;
    if (n.id === 'fp-q') { S.fpQ = n.value; rerender(); refocus('fp-q'); }
    else if (n.dataset.fq) { S['fpq_' + n.dataset.fq] = n.value; rerender(); refocus(n.id); }
    else if (n.dataset.fn) { f[n.dataset.fn] = n.value.trim(); saveLibF(); rerender(); refocus(n.id); }
  }, 250));
}
VIEWS.library = () => {
  const tabs = [['songs', 'Songs'], ['artists', 'Artists'], ['albums', 'Albums'], ['playlists', 'Playlists'], ['dups', 'Duplicates']];
  const p = page(`<div class="page-head"><div class="grow"><h1>Library</h1></div>
      <button class="btn" data-do="import">${icon('import')}Import playlists</button>
      <button class="btn" data-do="files">${icon('file')}Import files</button>
      <button class="btn" data-do="folder">${icon('folder')}${ADD_FOLDER}</button>
      <button class="btn" data-do="scan" ${S.scanning || !S.settings.musicDirs.length ? 'disabled' : ''}>${S.scanning ? '<span class="spinner"></span>Scanning…' : `${icon('refresh')}Rescan`}</button></div>
    <div class="toolbar"><div class="seg">${tabs.map(([k, l]) => `<button data-tab="${k}" class="${S.libTab === k ? 'on' : ''}">${l}</button>`).join('')}</div><div class="spacer"></div><div id="lib-tools" style="display:flex;gap:8px;align-items:center"></div></div>
    <div id="lib-body"></div>`);
  p.addEventListener('click', e => {
    const t = e.target.closest('[data-tab]');
    if (t) { S.libTab = t.dataset.tab; rerender(true); }
    const d = e.target.closest('[data-do]')?.dataset.do;
    if (d === 'files') addFiles(); if (d === 'folder') addFolder(); if (d === 'scan') scan(); if (d === 'import') go('import');
  });
  const body = $('#lib-body', p), tools = $('#lib-tools', p);
  const lib = libSongs();
  if (!lib.length && S.libTab !== 'playlists') {
    body.innerHTML = emptyState('library', 'No music yet', MOBILE ? 'Find the music on this phone, import some files, or make a playlist from songs you find in Search.' : 'Point Frost at your music folder. It reads tags and cover art, and keeps watching that folder on every launch.',
      `<button class="btn primary" data-do="folder">${icon('folder')}${MOBILE ? 'Find my music' : 'Add a music folder'}</button><button class="btn" data-do="files">${icon('file')}Import files</button>`);
    return p;
  }
  if (S.libTab === 'songs') {
    const f = libF(), act = activeFilters(f), so = SORTS.find(x => x[0] === S.libSort.k) || SORTS[0];
    tools.innerHTML = `<input class="field" id="lib-filter" placeholder="Search in library" value="${esc(S.libText)}" style="width:180px">
      <button class="btn sm" data-lt="sort">${icon('sort')}${esc(so[1])}<span class="faint">${S.libSort.d > 0 ? '↑' : '↓'}</span></button>
      <button class="btn sm ${S.fpOpen || act.length ? 'primary' : ''}" data-lt="filters">${icon('filter')}Filters${act.length ? `<span class="count">${act.length}</span>` : ''}</button>
      <div class="seg sm"><button data-lt="list" class="${S.settings.libView !== 'grid' ? 'on' : ''}" title="List">${icon('list')}</button><button data-lt="grid" class="${S.settings.libView === 'grid' ? 'on' : ''}" title="Artwork grid">${icon('grid')}</button></div>`;
    const ids = librarySongs();
    const wrap = el(`<div class="lib-wrap ${S.fpOpen ? 'with-panel' : ''}"><div class="lib-main"></div></div>`);
    const main = wrap.firstElementChild;
    if (act.length) {
      const bar = el(`<div class="active-filters"><span class="faint">${plural(ids.length, 'song')} match</span>${act.map((a, i) => `<span class="chip on">${esc(a.label)}<button data-af="${i}" title="Remove">${icon('x')}</button></span>`).join('')}<button class="more" data-af="all">Clear all</button></div>`);
      bar.addEventListener('click', e => { const b = e.target.closest('[data-af]'); if (!b) return; if (b.dataset.af === 'all') { S.libF = LF0(); saveLibF(); rerender(); } else act[Number(b.dataset.af)].clear(); });
      main.append(bar);
    } else main.append(el(`<div class="faint" style="margin:-4px 0 10px;font-size:12.5px">${plural(ids.length, 'song')} · ${fmtLong(ids.reduce((s, i) => s + S.tracks.get(i).dur, 0))}</div>`));
    if (!ids.length) main.append(el(`<div class="note">Nothing matches these filters.${act.length ? ' <button class="more" data-af2>Clear filters</button>' : ''}</div>`));
    else if (S.settings.libView === 'grid') {
      const n = S.gridN || 120;
      const g = el(`<div><div class="grid" data-ctx="lib">${ids.slice(0, n).map(i => trackCard(S.tracks.get(i))).join('')}</div>${ids.length > n ? `<div style="text-align:center;margin:16px 0"><button class="btn" data-more-grid>Show ${Math.min(120, ids.length - n)} more</button></div>` : ''}</div>`);
      wireCards(g, { lib: ids });
      g.addEventListener('click', e => { if (e.target.closest('[data-more-grid]')) { S.gridN = n + 120; rerender(); } });
      main.append(g);
    } else main.append(songList(ids, { sort: k => { S.libSort = { k, d: S.libSort.k === k ? -S.libSort.d : (SORTS.find(x => x[0] === k)?.[2] || 1) }; set('libSortSaved', S.libSort); rerender(); } }));
    main.addEventListener('click', e => { if (e.target.closest('[data-af2]')) { S.libF = LF0(); saveLibF(); rerender(); } });
    if (S.fpOpen) { const fp = el(filterPanel(f)); wireFilterPanel(fp); wrap.append(fp); }
    body.append(wrap);
    tools.addEventListener('click', e => {
      const a = e.target.closest('[data-lt]')?.dataset.lt;
      if (a === 'filters') { S.fpOpen = !S.fpOpen; rerender(); }
      if (a === 'list' || a === 'grid') { set('libView', a); rerender(); }
      if (a === 'sort') {
        const r = e.target.closest('button').getBoundingClientRect();
        menu(r.left, r.bottom + 6, [{ label: 'Sort by' }, ...SORTS.map(([k, l, d]) => ({ text: l, on: S.libSort.k === k, run: () => { S.libSort = { k, d }; set('libSortSaved', S.libSort); rerender(); } })), '-',
          { icon: 'sort', text: S.libSort.d > 0 ? 'Descending' : 'Ascending', run: () => { S.libSort = { ...S.libSort, d: -S.libSort.d }; set('libSortSaved', S.libSort); rerender(); } }]);
      }
    });
    const fi = $('#lib-filter', tools);
    fi.oninput = debounce(() => { S.libText = fi.value; rerender(); refocus('lib-filter'); }, 180);
  } else if (S.libTab === 'artists') {
    const list = artists().sort((a, b) => norm(a.name) < norm(b.name) ? -1 : 1);
    body.append(el(`<div class="grid">${list.map(artistCard).join('')}</div>`));
    wireCards(body);
  } else if (S.libTab === 'albums') {
    tools.innerHTML = `<select class="field" id="al-sort"><option value="name">Name</option><option value="artist">Artist</option><option value="added">Recently added</option><option value="year">Year</option></select>`;
    const sortBy = S.albumSort || 'name';
    $('#al-sort', tools).value = sortBy;
    $('#al-sort', tools).onchange = e => { S.albumSort = e.target.value; rerender(); };
    const list = albums().sort((a, b) => sortBy === 'added' ? b.added - a.added : sortBy === 'year' ? (b.year || 0) - (a.year || 0) : norm(a[sortBy]) < norm(b[sortBy]) ? -1 : 1);
    body.append(list.length ? el(`<div class="grid">${list.map(albumCard).join('')}</div>`) : el(`<div class="note">No album tags found in your library.</div>`));
    wireCards(body);
  } else if (S.libTab === 'playlists') {
    tools.innerHTML = `<button class="btn sm" data-p="import">${icon('import')}Universal import</button><button class="btn sm primary" data-p="new">${icon('plus')}New playlist</button>`;
    tools.addEventListener('click', e => { const a = e.target.closest('[data-p]')?.dataset.p; if (a === 'new') newPlaylist(); if (a === 'import') go('import'); });
    body.innerHTML = S.playlists.length ? `<div class="grid">${S.playlists.map(playlistCard).join('')}</div>`
      : emptyState('queue', 'No playlists', 'Create one, or bring playlists over from another music app with Universal import.', `<button class="btn primary" data-p2="new">${icon('plus')}New playlist</button><button class="btn" data-p2="import">${icon('download')}Import</button>`);
    body.addEventListener('click', e => { const a = e.target.closest('[data-p2]')?.dataset.p2; if (a === 'new') newPlaylist(); if (a === 'import') go('import'); });
    wireCards(body);
  } else if (S.libTab === 'dups') {
    const draw = () => {
      body.innerHTML = '';
      const groups = S.dups.filter(g => g.every(id => S.tracks.has(id)));
      if (!groups.length) { body.innerHTML = emptyState('copy', 'No duplicates', 'No two local files share a title, artist and length (within 2 seconds).'); return; }
      body.append(el(`<p class="muted" style="margin-top:0">${plural(groups.length, 'group')} of songs that look the same. Removing one only takes it out of the library; the file stays on disk.</p>`));
      for (const g of groups) {
        const box = el(`<div class="glass" style="padding:10px 14px;margin-bottom:12px"><div style="font-weight:600;margin-bottom:6px">${esc(S.tracks.get(g[0]).title)} <span class="muted">· ${esc(S.tracks.get(g[0]).artist)}</span></div></div>`);
        for (const id of g) {
          const t = S.tracks.get(id);
          const r = el(`<div style="display:flex;align-items:center;gap:10px;padding:6px 0;border-top:1px solid var(--line)"><span class="faint" style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px">${esc(t.path)}</span><span class="faint">${fmt(t.dur)}</span><button class="btn sm" data-play>${icon('play')}Play</button><button class="btn sm danger" data-rm>${icon('trash')}Remove</button></div>`);
          $('[data-play]', r).onclick = () => playList([id], 0, 'song');
          $('[data-rm]', r).onclick = () => removeTracks([id]);
          box.append(r);
        }
        body.append(box);
      }
    };
    if (S.dups) draw();
    else { body.innerHTML = '<div class="note"><span class="spinner"></span> Looking for duplicates…</div>'; invoke('library_duplicates').then(d => { S.dups = d; if (S.libTab === 'dups' && body.isConnected) draw(); }).catch(fail); }
  }
  return p;
};

function heroHTML({ kind, title, sub, img, round, ph, actions }) {
  return `<button class="back" data-back>${icon('back')}Back</button>
  <div class="hero"><div class="cover ${round ? 'round' : ''}">${img ? `<img src="${esc(img)}" alt="">` : icon(ph)}</div>
  <div style="min-width:0"><div class="kind">${esc(kind)}</div><h1>${esc(title)}</h1><div class="muted">${sub}</div><div class="actions">${actions}</div></div></div>`;
}
function wireHero(p, ids) {
  p.addEventListener('click', e => {
    if (e.target.closest('[data-back]')) goBack();
    const a = e.target.closest('[data-h]')?.dataset.h;
    if (a === 'play') playList(ids);
    if (a === 'shuffle') { const s = shuffleArr(ids.slice()); playList(s); }
    if (a === 'queue') addToQueue(ids);
    if (a === 'more') {   // phones: the actions app.css leaves out of the row
      const r = e.target.closest('[data-h]').getBoundingClientRect();
      menu(r.left, r.bottom + 6, $$('.hero .actions [data-ic]', p).filter(b => !b.disabled).map(b => ({ icon: b.dataset.ic, text: b.textContent, on: b.classList.contains('on'), danger: b.classList.contains('danger'), run: () => b.click() })));
    }
  });
}
const heroBtns = (ids, extra = '') => `<button class="btn primary" data-h="play" ${ids.length ? '' : 'disabled'}>${icon('play')}Play</button><button class="btn" data-h="shuffle" ${ids.length ? '' : 'disabled'}>${icon('shuffle')}Shuffle</button><button class="btn" data-h="queue" data-ic="addq" ${ids.length ? '' : 'disabled'}>${icon('addq')}Add to queue</button>${extra}${MOBILE ? `<button class="btn" data-h="more" aria-label="More">${icon('more')}</button>` : ''}`;

VIEWS.album = key => {
  const a = albums().find(x => x.key === key);
  if (!a) return page(`<button class="back" data-back>${icon('back')}Back</button><div class="note">This album is no longer in your library.</div>`);
  const total = a.ids.reduce((s, i) => s + S.tracks.get(i).dur, 0);
  const p = page(heroHTML({ kind: 'Album', title: a.name, sub: `${esc(a.artist)}${a.year ? ' · ' + a.year : ''} · ${plural(a.ids.length, 'song')} · ${fmtLong(total)}`, img: a.art, ph: 'disc', actions: heroBtns(a.ids) }));
  p.append(songList(a.ids, { album: false }));
  wireHero(p, a.ids);
  return p;
};
VIEWS.artist = key => {
  const a = artists().find(x => x.key === key);
  const streamed = S.all.filter(t => t.kind === 'yt' && !t.fav && (t.artist || '').toLowerCase() === key);
  if (!a && !streamed.length) return page(`<button class="back" data-back>${icon('back')}Back</button><div class="note">No songs by this artist in your library.</div>`);
  const ids = a ? a.ids.slice().sort((x, y) => S.tracks.get(y).plays - S.tracks.get(x).plays) : streamed.map(t => t.id);
  const name = a ? a.name : streamed[0].artist;
  const albs = albums().filter(al => al.artist.toLowerCase() === key);
  const p = page(heroHTML({ kind: 'Artist', title: name, sub: `${plural(ids.length, 'song')}${albs.length ? ` · ${plural(albs.length, 'album')}` : ''}`, img: a ? a.art : artOf(streamed[0]), round: true, ph: 'user', actions: heroBtns(ids) }));
  p.append(el(`<div class="block-head"><h2>Songs</h2></div>`));
  p.append(songList(ids));
  if (albs.length) { const s = el(`<section class="block"><div class="block-head"><h2>Albums</h2></div><div class="grid">${albs.map(albumCard).join('')}</div></section>`); wireCards(s); p.append(s); }
  wireHero(p, ids);
  artistExtras(name, p);
  return p;
};
VIEWS.playlist = id => {
  const pl = S.playlists.find(x => x.id === id);
  if (!pl) return page(`<button class="back" data-back>${icon('back')}Back</button><div class="note">This playlist was deleted.</div>`);
  const ids = pl.tracks.filter(i => S.tracks.has(i));
  const total = ids.reduce((s, i) => s + S.tracks.get(i).dur, 0);
  const mark = S.offLists.has(id), tr = ids.map(i => S.tracks.get(i));
  const known = tr.every(t => S.off.has(t.path));
  const avail = tr.filter(keptOffline).length;
  const extra = `<button class="btn ${mark ? 'on' : ''}" data-pl="offline" data-ic="download" aria-pressed="${mark}">${icon('download')}${mark ? 'Offline on' : 'Make available offline'}</button><button class="btn" data-pl="rename" data-ic="edit">${icon('edit')}Rename</button><button class="btn" data-pl="export">${icon('export')}Export</button><button class="btn danger" data-pl="delete" data-ic="trash">${icon('trash')}Delete</button>`;
  const p = page(heroHTML({ kind: 'Playlist', title: pl.name, sub: `${plural(ids.length, 'song')} · ${fmtLong(total)}${(mark || !S.net) && known ? ` · ${avail} of ${ids.length} available offline` : ''}`, img: plArt(pl), ph: 'queue', actions: heroBtns(ids, extra) }));
  if (mark && known && ids.length) p.append(el(offSummary(tr)));
  if (!ids.length) p.append(el(emptyState('music', 'This playlist is empty', `${MOBILE ? 'Tap ⋯ next to' : 'Right-click'} any song and choose “Add to playlist”.`)));
  else p.append(songList(ids, {
    status: mark || !S.net ? offChip : null,
    onReorder: (from, to) => { const t = ids.slice(); const [x] = t.splice(from, 1); t.splice(to > from ? to - 1 : to, 0, x); savePlaylist(pl, t); },
    onRemove: i => { const t = ids.slice(); t.splice(i, 1); savePlaylist(pl, t); },
    removeLabel: 'Remove from playlist',
  }));
  wireHero(p, ids);
  // statuses come from Rust after the page shows; it redraws once when they first arrive
  if ((mark || !S.net) && !known) refreshOffline(tr).then(() => { if (S.route.v === 'playlist' && S.route.a === id) rerender(); });
  p.addEventListener('click', async e => {
    const a = e.target.closest('[data-pl]')?.dataset.pl;
    if (a === 'rename') { const n = await askText('Rename playlist', '', pl.name); if (n) { try { await invoke('playlist_rename', { id: pl.id, name: n }); pl.name = n; rerender(); } catch (er) { fail(er); } } }
    if (a === 'export') exportPlaylist(pl);
    if (a === 'offline') {
      if (mark && !await confirmBox('Stop keeping this playlist offline?', 'Offline copies made for it are deleted, unless another offline playlist or a song you kept offline still needs them. Your own files are never touched.', 'Stop', true)) return;
      try { await invoke('offline_playlist', { id: pl.id, on: !mark }); if (mark) S.offLists.delete(pl.id); else S.offLists.add(pl.id); await refreshOffline(tr); rerender(); } catch (er) { fail(er); }
    }
    if (a === 'retry') { invoke('offline_retry', { ids: tr.filter(t => ['failed', 'none'].includes(S.off.get(t.path))).map(t => t.id) }).catch(fail); toast('Searching again'); }
    if (a === 'delete' && await confirmBox(`Delete “${pl.name}”?`, `The playlist is removed. Your files and liked songs stay in your library.${mark ? ' Offline copies only this playlist needed are deleted.' : ''}`, 'Delete', true)) {
      try { await invoke('playlist_delete', { id: pl.id }); S.playlists = S.playlists.filter(x => x.id !== pl.id); toast('Playlist deleted'); goBack(); } catch (er) { fail(er); }
    }
  });
  return p;
};

/** Counts by status for an offline playlist: what plays offline, what won't, and why. */
function offSummary(tr) {
  const c = {}; for (const t of tr) { const st = S.off.get(t.path); c[st] = (c[st] || 0) + 1; }
  const ok = (c.device || 0) + (c.saved || 0), skip = (c.online || 0) + (c.none || 0), bad = (c.failed || 0) + (c.missing || 0);
  const parts = [ok === tr.length ? `All ${tr.length} songs are available offline.` : `${ok} of ${tr.length} songs are available offline.`];
  if (c.downloading) parts.push(`${c.downloading} downloading.`);
  if (skip) parts.push(`${skip === 1 ? '1 song' : `${skip} songs`} will be skipped without the internet: ${c.online ? 'not searched yet, or ' : ''}no authorized offline version exists, and YouTube audio isn’t kept offline.`);
  if (c.cached) parts.push(`${c.cached === 1 ? '1 more needs' : `${c.cached} more need`} the internet too, but ${c.cached === 1 ? 'is' : 'are'} in the temporary stream cache right now, so ${c.cached === 1 ? 'it' : 'they'} may still play offline until the cache drops ${c.cached === 1 ? 'it' : 'them'}.`);
  if (bad) parts.push(`${bad} failed.`);
  return `<div class="note offsum">${parts.join(' ')}${bad || c.none ? ' <button class="btn sm" data-pl="retry">Search again</button>' : ''}</div>`;
}

// queue --------------------------------------------------------------
VIEWS.queue = () => {
  const t = cur();
  const p = page(`<div class="page-head"><div class="grow"><h1>Queue</h1><div class="muted">${S.queue.length ? `${plural(S.queue.length, 'song')} · ${fmtLong(S.queue.reduce((s, i) => s + (S.tracks.get(i)?.dur || 0), 0))}` : ''}</div></div>
    <button class="btn" data-q="shuffle" ${S.queue.length > 1 ? '' : 'disabled'}>${icon('shuffle')}${S.settings.shuffle ? 'Unshuffle' : 'Shuffle'}</button>
    <button class="btn danger" data-q="clear" ${S.queue.length > 1 ? '' : 'disabled'}>${icon('trash')}Clear upcoming</button></div>`);
  p.addEventListener('click', e => { const a = e.target.closest('[data-q]')?.dataset.q; if (a === 'shuffle') { toggleShuffle(); rerender(); } if (a === 'clear') { clearQueue(); rerender(); } });
  if (!t) { p.append(el(emptyState('queue', 'The queue is empty', 'Play a song, album or playlist and it lands here.'))); return p; }
  p.append(el(`<div class="block-head"><h2>Now playing</h2></div>`));
  p.append(songList([t.id], { onPlay: () => togglePlay(), isCurrent: () => true }));
  p.append(el(`<section class="block"><div class="block-head"><h2>Up next</h2><span class="faint" style="font-size:12px">${MOBILE ? '' : 'Drag to reorder'}</span></div></section>`));
  const all = S.queue.slice(S.qi + 1), cut = all.findIndex(id => S.auto.has(id));
  const upcoming = cut < 0 ? all : all.slice(0, cut), autos = cut < 0 ? [] : all.slice(cut);
  if (!upcoming.length) p.append(el(`<div class="note">Nothing queued after this song.${S.settings.repeat === 'all' ? ' Repeat is on, so the queue starts over.' : typeof radioActive === 'function' && radioActive() ? ' Autoplay continues below.' : ''}</div>`));
  else p.append(songList(upcoming, {
    isCurrent: () => false,
    onPlay: i => { S.qi = S.qi + 1 + i; load(S.queue[S.qi]); rerender(); },
    onReorder: (from, to) => { moveInQueue(S.qi + 1 + from, S.qi + 1 + to); rerender(); },
    onRemove: i => { removeFromQueue(S.qi + 1 + i); rerender(); },
    removeLabel: 'Remove from queue',
  }));
  p.append(radioSection(t, S.qi + 1 + upcoming.length, autos));
  return p;
};
function autoplaySet(on) {
  set('autoplay', on);
  if (on) radioTick();
  else { S.queue = S.queue.filter((q, j) => j <= S.qi || !S.auto.has(q)); S.auto.clear(); queueChanged(); }
}
/** The queue's autoplay part: what's coming, why, and ways to steer it. */
function radioSection(t, base, autos) {
  const s = S.settings, st = typeof radioStatus === 'function' ? radioStatus() : { status: 'idle', active: false }, seed = st.seed;
  const list = S.qmode === 'list';
  const why = !s.autoplay ? 'Off. Turn it on to keep a song you play on its own going with similar songs.'
    : s.repeat === 'all' ? 'Paused while Repeat all is on.'
    : list && !s.autoplayLists ? 'This queue is a playlist, album or collection: it plays in order and stops at its end. (Settings › Playback › Continue after playlists and albums.)'
    : seed ? `Similar to “${esc(seed.title)}” by ${esc(seed.artist || 'unknown artist')}${seed.genre ? ` · ${esc(seed.genre)}` : ''}` : 'Starts as soon as a song plays on its own.';
  const note = !st.active ? '' : st.status === 'finding' ? '<div class="note">Finding similar songs…</div>'
    : st.status === 'failed' && !autos.length ? `<div class="note">Couldn’t find a similar song yet (${esc(st.why || 'no match')}). Trying again shortly. <button class="btn sm" data-radio="retry">Try now</button></div>` : '';
  const sec = el(`<section class="block radio"><div class="block-head"><h2>${icon('sparkle')}Autoplay</h2><span class="faint" style="font-size:12px">${why}</span><div class="grow"></div>
    <button class="toggle ${s.autoplay ? 'on' : ''}" data-radio="toggle" role="switch" aria-checked="${!!s.autoplay}" aria-label="Autoplay"></button></div>
    ${autos.map((id, i) => { const x = S.tracks.get(id); return x ? `<div class="radio-row ${!S.net && needsNet(x) ? 'nonet' : ''}" data-ri="${i}">
      <span class="chip">${i === 0 && base === S.qi + 1 ? 'Up next' : 'Radio'}</span><div class="grow"><b>${esc(x.title)}</b><small>${esc(x.artist || '')}</small></div>
      <button class="btn sm" data-radio="play">Play</button><button class="btn sm" data-radio="more">More like this</button>
      <button class="btn sm" data-radio="no">Not interested</button><button class="ib sm" data-radio="rm" title="Remove from queue" aria-label="Remove ${esc(x.title)} from queue">${icon('x')}</button></div>` : ''; }).join('')}
    ${note}</section>`);
  sec.addEventListener('click', e => {
    const a = e.target.closest('[data-radio]')?.dataset.radio; if (!a) return;
    if (a === 'toggle') { autoplaySet(!s.autoplay); rerender(); return; }
    if (a === 'retry') { radioTick(); rerender(); return; }
    const i = +e.target.closest('[data-ri]').dataset.ri, id = autos[i];
    if (a === 'play') { S.qi = base + i; load(S.queue[S.qi]); rerender(); }
    if (a === 'more') moreLike(id).then(rerender);
    if (a === 'no') { notInterested(id); rerender(); }
    if (a === 'rm') { removeFromQueue(base + i); rerender(); }
  });
  return sec;
}

// lyrics -------------------------------------------------------------
const lyrKey = t => t ? `${t.kind}:${t.path}` : '';
const getJSON = async (url, signal, ms) => {
  const c = new AbortController(), timer = setTimeout(() => c.abort(), ms || 9000);
  if (signal) signal.addEventListener('abort', () => c.abort());
  try {
    const r = await fetch(url, { signal: c.signal });
    if (!r.ok) throw new Error('http ' + r.status);
    return await r.json();
  } finally { clearTimeout(timer); }
};
let lyrAbort = null;
async function fetchLyrics(t, tries = 0) {
  if (lyrAbort) lyrAbort.abort();
  const key = lyrKey(t);
  S.lyr = { key, status: 'loading', data: null };
  rerenderLyrics();
  const ctl = lyrAbort = new AbortController();
  const q = { vid: t.kind === 'yt' ? t.path : undefined, title: t.title, artist: t.artist, dur: t.dur };
  let data = null, status = 'none';
  try {
    data = await ownLyrics(t) || (t.kind === 'file' ? await localLyrics(t) : null);
    if (!data) data = await FosLyrics.find(q, ctl.signal, getJSON);
  } catch (e) {
    if (ctl.signal.aborted) return;
    try { data = await invoke('music_lyrics', { title: t.title, artist: t.artist, vid: q.vid || '', dur: t.dur }); } catch { }
    if (!data) status = 'err';   // the services didn't answer: that isn't "no lyrics"
  }
  if (S.lyr.key !== key) return;
  if (data && data.instrumental) status = 'inst';
  else if (data && data.lines && data.lines.length) status = 'ok';
  S.lyr = { key, status, data };
  rerenderLyrics();
  if (status === 'err' && tries < 3) setTimeout(() => { if (S.lyr.key === key && S.lyr.status === 'err' && S.net) fetchLyrics(t, tries + 1); }, 15000 * (tries + 1));
}
/** Lyrics as text, timed (.lrc) or plain, in the player's form. */
function textLyrics(raw, src) {
  if (!raw || !raw.trim()) return null;
  const timed = FosLyrics.parseLRC(raw).filter(l => l.tx || l.t > 0);
  if (timed.length > 2) return { lines: timed, synced: true, src };
  const lines = raw.split(/\r?\n/).map(x => x.replace(/\[[^\]]*\]/g, '').trim()).filter((x, i, a) => x || (a[i - 1] && a[i - 1].trim())).map(tx => ({ t: 0, tx }));
  return lines.length ? { lines, synced: false, src } : null;
}
const ownKey = t => `lyrics:${t.id}`;
const ownLyrics = async t => textLyrics(await invoke('state_get', { key: ownKey(t) }).catch(() => null), 'you');
/** Paste lyrics or open an .lrc or .txt file; they win over every other source for this song. */
async function editLyrics(t) {
  const had = await invoke('state_get', { key: ownKey(t) }).catch(() => null) || '';
  const text = await modal(`<h3>Your lyrics</h3><p>For “${esc(t.title)}”. Paste the words, or open a .lrc or .txt file. With [mm:ss] times they follow the song.</p>
    <textarea class="field own-lyrics" rows="10" spellcheck="false" aria-label="Lyrics" placeholder="[00:12.50] First line">${esc(had)}</textarea><input type="file" hidden>
    <div class="btns"><button class="btn" data-file>Open file</button>${had ? '<button class="btn danger" data-del>Remove</button>' : ''}<button class="btn" data-x>Cancel</button><button class="btn primary" data-ok>Save</button></div>`, (m, done) => {
    const box = $('textarea', m), file = $('input', m);
    $('[data-file]', m).onclick = () => file.click();
    file.onchange = async () => {
      const f = file.files[0]; file.value = '';
      if (!f) return;
      const s = f.size < 512 * 1024 ? await f.text().catch(() => '') : '';
      if (textLyrics(s, '') && !s.includes('\0')) box.value = s; else toast('That file has no lyrics Frost can read', true);
    };
    $('[data-ok]', m).onclick = () => done(box.value.trim());
    $('[data-x]', m).onclick = () => done(null);
    if (had) $('[data-del]', m).onclick = () => done('');
  });
  if (text == null || text === had) return;
  try { await invoke('state_set', { key: ownKey(t), value: text }); } catch (e) { return fail(e); }
  toast(text ? 'Lyrics saved' : 'Your lyrics were removed');
  if (cur() && cur().id === t.id) fetchLyrics(cur());
}
/** An .lrc or .txt with the same name as the audio file, else the lyrics stored inside it. */
async function localLyrics(t) {
  const raw = await invoke('lyrics_local', { path: t.path }).catch(() => null);
  return textLyrics(raw, 'your music files');
}
function lyricsHTML() {
  const t = cur(), L = S.lyr;
  if (!t) return emptyState('lyrics', 'Nothing playing', 'Lyrics show up here, in sync with the music when the source has timings.');
  if (L.key !== lyrKey(t) || L.status === 'loading') return `<div class="lyrics">${[70, 50, 85, 60, 40].map(w => `<div class="skeleton" style="height:28px;width:${w}%;margin-bottom:22px"></div>`).join('')}</div>`;
  if (L.status === 'inst') return emptyState('music', 'Instrumental', 'This one has no words. Enjoy the music.');
  if (L.status !== 'ok') return emptyState('lyrics', L.status === 'err' ? 'Lyrics are unavailable right now' : 'No lyrics found', L.status === 'err' ? 'The lyrics services could not be reached. Try again later.' : `None of the lyrics sources has “${t.title}”.`, `<button class="btn" data-ly="retry">${icon('refresh')}Try again</button><button class="btn" data-ly="own">${icon('plus')}Add lyrics</button>`);
  const d = L.data;
  const lines = d.lines.map((l, i) => {
    const inner = l.w ? l.w.map((w, k) => `<span class="w" data-k="${k}">${esc(w.tx)}</span>`).join('') : esc(l.tx || '♪');
    return `<p class="ln${l.w ? ' wl' : ''}" data-i="${i}">${inner}</p>`;
  }).join('');
  return `<div class="lyrics ${hasWords(d) ? 'synced' : 'plain'}">${lines}<div class="credit">Lyrics from ${esc(d.src)}${d.synced ? ' · synced' : ''} · <button class="linkish" data-ly="own">${d.src === 'you' ? 'Edit' : 'Use my own'}</button></div></div>${d.synced ? `<button class="follow" data-ly="follow" hidden>${icon('lyrics')}Back to the current line</button>` : ''}`;
}
function wireLyrics(box) {
  box.classList.add('lyr-box');
  box.addEventListener('click', e => {
    if (e.target.closest('[data-ly="retry"]')) { const t = cur(); if (t) { try { localStorage.removeItem('fos-lyr2'); } catch { } fetchLyrics(t); } }
    if (e.target.closest('[data-ly="own"]')) { if (cur()) editLyrics(cur()); return; }
    if (e.target.closest('[data-ly="follow"]')) { userScrolledAt = 0; lastLine = -1; return; }
    const ln = e.target.closest('.lyrics.synced .ln');
    if (ln && S.lyr.data) { const l = S.lyr.data.lines[Number(ln.dataset.i)]; if (l && audio.src) { audio.currentTime = l.t; userScrolledAt = 0; lastLine = -1; } }
  });
  // reading ahead pauses following; the pill (or 8 s of stillness) brings it back
  const sc = () => box.closest('.np-lyrics, .lf-scroll') || view;
  const manual = () => { userScrolledAt = performance.now(); };
  box.addEventListener('wheel', manual, { passive: true });
  box.addEventListener('touchmove', manual, { passive: true });
  // the page's own scroller (#view) lives for the whole session: one listener for it below, never one per
  // visit, or every Lyrics page ever shown stays in memory through that listener
  setTimeout(() => { const s = sc(); if (s !== view) s.addEventListener('keydown', e => { if (SCROLL_KEYS.includes(e.key)) manual(); }); }, 0);
}
const SCROLL_KEYS = ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'];
view.addEventListener('keydown', e => { if (SCROLL_KEYS.includes(e.key) && view.querySelector('.lyr-box')) userScrolledAt = performance.now(); });
function rerenderLyrics() {
  $$('.lyr-box').forEach(box => { box.innerHTML = lyricsHTML(); hydrate(box); });
  lastLine = -1;
  rerenderLyricsHead();
  renderMiniLyric(true);
}
VIEWS.lyrics = () => {
  const t = cur();
  const art = t ? artOf(t) : '';
  const p = el(`<div class="lyrics-page"><div class="lp-bg" style="${art ? `background-image:url('${esc(artSize(art, 600))}')` : ''}"></div><div class="beat-glow"></div><div class="lp-head"><div style="min-width:0"><b style="font:600 16px var(--font-display)">${t ? esc(t.title) : 'Lyrics'}</b><div class="muted" style="font-size:12.5px">${t ? esc(t.artist) : ''}</div></div><div class="spacer"></div>${offsetCtl()}<span class="faint lyr-src" style="font-size:12px"></span><button class="ib sm" data-full title="Full-screen lyrics (L)">${icon('expand')}</button></div><div class="lp-stage"><div class="lp-viz"></div><div class="lp-scroll"><div id="lyr-box"></div></div></div></div>`);
  // a round style stands beside the words, a band gets its own strip under them, the nebula fills the page
  if (vizOn()) {
    const kind = vizKind();
    if (kind === 'stage') { p.classList.add('lp-side'); $('.lp-viz', p).append(vizCanvas('')); }
    else if (kind === 'band') { p.append(el('<div class="lp-band"></div>')); $('.lp-band', p).append(vizCanvas('', 'band')); }
    else { p.prepend(el('<div class="lp-field"></div>')); $('.lp-field', p).append(vizCanvas('', 'field')); }
  }
  $('[data-full]', p).onclick = () => toggleLyricsFull(true);
  const box = $('#lyr-box', p);
  box.innerHTML = lyricsHTML(); hydrate(box);
  wireLyrics(box);
  if (t && S.lyr.key !== lyrKey(t)) fetchLyrics(t);
  setTimeout(rerenderLyricsHead, 0);
  return p;
};
/** Word-synced only when the source really has per-word times; otherwise say it is line-synced. */
// only real per-word timestamps are highlighted; line timing is shown as plain text, not faked
const hasWords = d => !!(d && d.synced && d.lines.some(l => l.w));
const lyrLevel = d => !d ? '' : hasWords(d) ? 'Word-synced' : d.synced ? 'No word timing (shown unsynced)' : 'Plain';
function rerenderLyricsHead() {
  $$('.lyr-src').forEach(hd => { hd.textContent = S.lyr.status === 'ok' ? `${lyrLevel(S.lyr.data)} · ${S.lyr.data.src}` : ''; });
  $$('.lyr-off').forEach(o => { o.hidden = !(S.lyr.status === 'ok' && hasWords(S.lyr.data)); });
  renderOffsetBadges();
}
const offsetCtl = () => `<span class="lyr-off" role="group" aria-label="Lyrics timing offset" hidden><button class="ib xs" data-off="-1" title="Show lyrics earlier (0.1 s)" aria-label="Lyrics earlier">−</button><input class="off-v" type="number" step="50" min="-5000" max="5000" title="Lyrics timing offset in milliseconds. Negative shows lyrics earlier." aria-label="Lyrics timing offset in milliseconds"><button class="ib xs off-reset" data-off="0" title="Reset the offset to 0" aria-label="Reset lyrics offset">↺</button><button class="ib xs" data-off="1" title="Show lyrics later (0.1 s)" aria-label="Lyrics later">+</button></span>`;
function renderOffsetBadges() {
  const ms = S.settings.lyricsOffset || 0;
  $$('.lyr-off .off-v').forEach(b => { if (document.activeElement !== b) b.value = ms; b.classList.toggle('set', ms !== 0); });
  $$('.lyr-off .off-reset').forEach(b => { b.hidden = !ms; });
}
document.addEventListener('change', e => {
  if (!e.target.matches('.lyr-off .off-v')) return;
  const v = Number(e.target.value);
  if (!Number.isFinite(v) || e.target.value === '') { renderOffsetBadges(); return; }
  const ms = Math.max(-5000, Math.min(5000, Math.round(v)));
  if (ms !== v) toast('Lyrics offset is limited to −5000…+5000 ms');
  set('lyricsOffset', ms); lastLine = -1; e.target.value = ms; renderOffsetBadges();
});
document.addEventListener('click', e => {
  const b = e.target.closest('.lyr-off [data-off]'); if (!b) return;
  const d = Number(b.dataset.off), ms = d ? Math.max(-5000, Math.min(5000, (S.settings.lyricsOffset || 0) + d * 100)) : 0;
  set('lyricsOffset', ms); lastLine = -1; renderOffsetBadges();
});
let lyrRaf = 0, lyrTick = 0, lyrStep = null, lastLine = -1, userScrolledAt = 0;
/** Where playback is, including a position restored at startup before the audio has loaded. */
// One smooth clock for lyrics: the media clock can arrive in coarse steps, so between steps the
// position is extrapolated from the last reading; any jump (seek, stall, drift over 60 ms) re-anchors.
const lyrClock = { raw: -1, ct: 0, at: 0 };
const playPos = () => {
  if (!audio.src) return S.pendingStart || 0;
  const ct = audio.currentTime, now = performance.now();
  if (audio.paused || audio.seeking || audio.readyState < 3) { lyrClock.raw = ct; lyrClock.ct = ct; lyrClock.at = now; return ct; }
  const guess = lyrClock.ct + (now - lyrClock.at) / 1000 * audio.playbackRate;
  if (ct !== lyrClock.raw) { lyrClock.raw = ct; if (Math.abs(guess - ct) > 0.06) { lyrClock.ct = ct; lyrClock.at = now; return ct; } }
  return guess;
};
/** What the listener hears lags the media clock by the audio graph's buffering (measured ~76 ms on
 *  Windows): words must light when they are heard, not when they are decoded. */
// what you hear trails audio.currentTime by the output buffers plus the limiter's 5 ms lookahead
const heardLatency = () => actx && actx.state === 'running' ? (actx.baseLatency || 0) + (actx.outputLatency || 0) + (dspNode ? 0.005 : 0) : 0;
function startLyricSync() {
  stopLyricSync();
  let lastStep = 0;
  const step = t => {
    // an unseen window stops the loop outright; resumeLyricSync() restarts it when the window is back
    lyrRaf = 0;
    if (offScreen()) return;
    // ~60 updates a second without asking for every vsync (see vizNext)
    lyrTick = setTimeout(() => { lyrTick = 0; lyrRaf = requestAnimationFrame(step); }, 12);
    const d = S.lyr.data;
    if (S.lyr.status !== 'ok' || !hasWords(d)) return;
    // word fills at ~60 updates a second (every 3rd frame on a 180 Hz screen, so evenly spaced);
    // every frame at 180 Hz cost ~14% of a core for no visible gain
    if (t - lastStep < 15) return;
    lastStep = t;
    const boxes = $$('.lyr-box');
    if (!boxes.length) return;
    // one clock for every view: the audible position, shifted by the user's offset
    const now = playPos() - heardLatency() - (S.settings.lyricsOffset || 0) / 1000;
    const i = FosLyrics.lineAt(d.lines, now);
    const following = performance.now() - userScrolledAt > 8000;
    for (const box of boxes) {
      if (!box._ln || !box._ln[0] || !box._ln[0].isConnected) box._ln = [...box.querySelectorAll('.ln')];
      const nodes = box._ln;
      const pill = box.querySelector('.follow');
      if (pill) pill.hidden = following;
      if (i !== lastLine || (following && box.dataset.away)) {
        nodes.forEach((n, k) => { n.classList.toggle('on', k === i); n.classList.toggle('past', k < i); n.classList.toggle('near', Math.abs(k - i) === 1); });
        const n = nodes[i];
        if (i < 0 && following) { const sc = box.closest('.np-lyrics, .lf-scroll, .lp-scroll'); if (sc) sc.scrollTo({ top: 0, behavior: 'auto' }); }
        else if (n && following) {
          const sc = box.closest('.np-lyrics, .lf-scroll, .lp-scroll') || view;
          const top = n.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop - sc.clientHeight * (box.closest('.lf-scroll, .lp-scroll') ? 0.4 : 0.38);
          sc.scrollTo({ top, behavior: S.settings.animations ? 'smooth' : 'auto' });
          delete box.dataset.away;
        } else if (!following) box.dataset.away = '1';
      }
      const line = d.lines[i];
      if (line && line.w && nodes[i] && !nodes[i]._w) nodes[i]._w = [...nodes[i].querySelectorAll('.w')];
      if (line && line.w && nodes[i]) nodes[i]._w.forEach((w, k) => {
        const p = FosLyrics.wordProgress(line, k, now);
        const st = p >= 1 ? 2 : p > 0 ? 1 : 0;
        if (w._st !== st) { w._st = st; w.classList.toggle('sung', st === 2); w.classList.toggle('live', st === 1); }
        if (st === 1) w.style.setProperty('--wp', `${(p * 100).toFixed(1)}%`);
      });
    }
    lastLine = i;
  };
  lyrStep = step;
  lyrRaf = requestAnimationFrame(step);
}
function stopLyricSync() { cancelAnimationFrame(lyrRaf); clearTimeout(lyrTick); lyrRaf = lyrTick = 0; lyrStep = null; lastLine = -1; }
function resumeLyricSync() { if (lyrStep && !lyrRaf && !lyrTick && !offScreen()) lyrRaf = requestAnimationFrame(lyrStep); }
/** End of a song: no word stays lit, and every lyrics view goes back to the top for the next one. */
function resetLyricsView() {
  lastLine = -1; userScrolledAt = 0;
  $$('.lyr-box .ln').forEach(n => n.classList.remove('on', 'past', 'near'));
  $$('.lyr-box .w').forEach(w => { w._st = 0; w.classList.remove('sung', 'live'); w.style.removeProperty('--wp'); });
  $$('.np-lyrics, .lf-scroll, .lp-scroll').forEach(sc => sc.scrollTo({ top: 0, behavior: 'auto' }));
}
/** Full-screen lyrics: the whole window, artwork-tinted, large type. Esc or L closes it. */
function fillLfViz(o) {
  const box = $('.lf-viz', o);
  box.innerHTML = ''; box.classList.remove('fill', 'side', 'band', 'dim'); o.classList.remove('lf-side');
  if (!vizOn() || S.settings.vizFull === 'hide') return;
  const kind = vizKind();
  if (S.settings.vizFull === 'backdrop' || kind === 'field') { box.classList.add('fill'); box.classList.toggle('dim', kind !== 'field'); box.append(vizCanvas('', 'backdrop')); }
  else if (kind === 'stage') { box.classList.add('side'); o.classList.add('lf-side'); box.append(vizCanvas('')); }
  else { box.classList.add('band'); box.append(vizCanvas('', 'band')); }
}
function toggleLyricsFull(show) {
  let o = $('#lyr-full');
  const open = show === undefined ? !o : show;
  const win = MOBILE ? { setFullscreen: async () => {} } : T.window.getCurrentWindow();
  if (!open) {
    if (o) { o.remove(); win.setFullscreen(false).catch(() => {}); }
    rerender();
    return;
  }
  if (o) return;
  const t = cur(), art = artOf(t);
  o = el(`<div id="lyr-full"><div class="lf-bg" style="${art ? `background-image:url('${esc(artSize(art, 600))}')` : ''}"></div><div class="beat-glow"></div>
    <div class="lf-top"><div class="lf-cover">${art ? imgTag(art, 300) : icon('music')}</div><div style="min-width:0"><b class="lf-t">${t ? esc(t.title) : 'Lyrics'}</b><div class="lf-a">${t ? esc(t.artist) : ''}</div></div><span class="spacer"></span>
      <span class="faint lyr-src" style="font-size:12px"></span>${offsetCtl()}
      <button class="ib" data-lf="prev" title="Previous">${icon('prev')}</button><button class="play sm-play" data-lf="play" title="Play / pause">${icon(audio.paused ? 'play' : 'pause')}</button><button class="ib" data-lf="next" title="Next">${icon('next')}</button>
      <button class="ib" data-lf="close" title="Close (Esc)">${icon('shrink')}</button></div>
    <div class="lf-scroll" tabindex="0"><div class="lf-box"></div></div><div class="lf-viz"></div>
    <div class="lf-prog"><span id="lf-cur">0:00</span><div class="lf-bar"><i></i></div><span id="lf-dur">0:00</span></div></div>`);
  document.body.append(o);
  const box = $('.lf-box', o);
  box.innerHTML = lyricsHTML(); hydrate(box); wireLyrics(box);
  // the same visualizer as everywhere else: a record or circle sits beside the words, the rest along the bottom
  // full screen: as on the page (a round style beside the words, a band in its own strip, the nebula behind),
  // or any style as a dimmed backdrop behind the lyrics, or none (Settings › Visualizer › Full screen)
  fillLfViz(o);
  if (!$('#mini-x').hidden) toggleMiniX(false);   // full-screen lyrics stay uncluttered
  // the controls fade out after a few still seconds and come back with the mouse
  let idleT = 0;
  const wake = () => { o.classList.remove('idle'); clearTimeout(idleT); idleT = setTimeout(() => o.classList.add('idle'), 2800); };
  o.addEventListener('mousemove', wake); o.addEventListener('keydown', wake); wake();
  o.addEventListener('click', e => {
    const a = e.target.closest('[data-lf]')?.dataset.lf;
    if (a === 'close') toggleLyricsFull(false);
    if (a === 'play') togglePlay();
    if (a === 'next') next();
    if (a === 'prev') prev();
  });
  if (t && S.lyr.key !== lyrKey(t)) fetchLyrics(t);
  win.setFullscreen(true).catch(() => {});
  rerenderLyricsHead();
  $('.lf-scroll', o).focus();
  startLyricSync();
}
/** Keeps the full-screen view in step when the song changes. */
function refreshLyricsFull() {
  const o = $('#lyr-full'); if (!o) return;
  const t = cur(), art = artOf(t);
  $('.lf-t', o).textContent = t ? t.title : ''; $('.lf-a', o).textContent = t ? t.artist : '';
  $('.lf-cover', o).innerHTML = art ? imgTag(art, 300) : icon('music');
  $('.lf-bg', o).style.backgroundImage = art ? `url('${artSize(art, 600)}')` : '';
  $('[data-lf="play"]', o).innerHTML = icon(audio.paused ? 'play' : 'pause');
}

// now ----------------------------------------------------------------
VIEWS.now = () => {
  const t = cur();
  if (!t) {
    const p = page(emptyState('disc', 'Nothing playing', 'Start something from your library or Discover.', `<button class="btn primary" data-n="lib">${icon('music')}Open library</button><button class="btn" data-n="disc">${icon('compass')}Discover</button>`));
    p.addEventListener('click', e => { const a = e.target.closest('[data-n]')?.dataset.n; if (a === 'lib') go('library'); if (a === 'disc') go('discover'); });
    return p;
  }
  const art = artOf(t), kind = vizOn() ? vizKind() : '', vinyl = kind === 'stage';
  // a record, halo or crystal takes the artwork's place (the cover sits by the title); a band runs under the
  // cover; the nebula fills the page behind everything
  const p = el(`<div class="now ${vinyl ? 'vinyl' : ''}">${kind === 'field' ? '<div class="np-field"></div>' : ''}<div class="np-left">${vinyl ? '<div class="np-deck"></div>' : `<div class="np-art"></div>
    <div class="np-viz"></div>`}
    <div class="np-meta">${vinyl ? '<div class="np-thumb"></div>' : ''}<div style="min-width:0;flex:1"><div class="np-kicker">Now playing</div><h1></h1><div class="muted np-by"></div>
    <div class="np-acts"><span class="faint lyr-src" style="font-size:12px"></span>${offsetCtl()}<span class="spacer"></span><button class="btn sm" data-n="full" title="Full-screen lyrics (L)">${icon('expand')}Full-screen lyrics</button></div></div></div></div>
    <div class="np-side"><div class="np-lyrics"><div id="lyr-box"></div></div><div class="np-next"><div class="block-head"><h2 style="font-size:15px">Up next</h2><button class="more" data-n="queue">Open queue</button></div><div id="np-up"></div></div></div></div>`);
  const box = $('#lyr-box', p);
  box.innerHTML = lyricsHTML(); hydrate(box);
  wireLyrics(box);
  if (S.lyr.key !== lyrKey(t)) fetchLyrics(t);
  fillNow(p, t);
  $('.np-next', p).addEventListener('scroll', () => lists.forEach(l => l.render()), { passive: true });
  if (kind === 'stage') $('.np-deck', p).append(vizCanvas(''));
  else if (kind === 'band') $('.np-viz', p).append(vizCanvas('', 'band'));
  else if (kind === 'field') $('.np-field', p).append(vizCanvas('', 'field'));
  p.addEventListener('click', e => {
    const a = e.target.closest('[data-n]')?.dataset.n;
    if (a === 'queue') go('queue');
    if (a === 'full') toggleLyricsFull(true);
  });
  setTimeout(rerenderLyricsHead, 0);
  return p;
};

/** The parts of Now playing that belong to the song: refilled in place when the next one starts, so the
 *  visualizer canvas (and the record's crossfade between covers) keeps running. */
function fillNow(p, t) {
  const art = artOf(t);
  p.dataset.id = t.id;
  $('h1', p).textContent = t.title;
  $('.np-by', p).textContent = `${t.artist || ''}${t.album ? ' · ' + t.album : ''}`;
  const a = $('.np-art', p), th = $('.np-thumb', p);
  if (a) a.innerHTML = art ? imgTag(art, 900) : icon('music');
  if (th) th.innerHTML = art ? imgTag(art, 200) : icon('music');
  if (a || th) hydrate(p);
  const up = S.queue.slice(S.qi + 1, S.qi + 31), upBox = $('#np-up', p);
  lists = lists.filter(l => !upBox.contains(l.root));   // the old Up next list is replaced, not kept rendering
  upBox.innerHTML = '';
  if (up.length) upBox.append(songList(up, { album: false, scroller: $('.np-next', p), isCurrent: () => false, onPlay: i => { S.qi = S.qi + 1 + i; load(S.queue[S.qi]); rerender(); } }));
  else upBox.append(el(`<div class="note">Nothing queued next.</div>`));
}

// search ---------------------------------------------------------------
function localSearch(q) {
  const words = norm(q).split(/\s+/).filter(Boolean);
  if (!words.length) return { songs: [], artists: [], albums: [], playlists: [] };
  const hit = s => words.every(w => norm(s).includes(w));
  const songs = S.all.filter(t => words.every(w => t.hay.includes(w))).sort((a, b) => (b.fav - a.fav) || (b.plays - a.plays)).slice(0, 200);
  return {
    songs,
    artists: artists().filter(a => hit(a.name)).slice(0, 24),
    albums: albums().filter(a => hit(`${a.name} ${a.artist}`)).slice(0, 24),
    playlists: S.playlists.filter(p => hit(p.name)).slice(0, 24),
  };
}
function addHistory(q) {
  q = q.trim();
  if (!q) return;
  S.history = [q, ...S.history.filter(h => h.toLowerCase() !== q.toLowerCase())].slice(0, 15);
  invoke('state_set', { key: 'search_history', value: JSON.stringify(S.history) }).catch(() => {});
}
function onlineSearch(q) {
  const k = q.trim().toLowerCase();
  if (!S.online.has(k)) {
    const entry = { status: 'loading', rows: [], err: '' };
    S.online.set(k, entry);
    // the top results are resolved in the background, so the likely click starts in a fraction of a second
    invoke('music_search', { query: q }).then(r => { entry.status = 'ok'; entry.rows = r; checkRows(r.slice(0, 6)); }).catch(e => { entry.status = 'err'; entry.err = String(e); }).finally(() => searchArrived(k));
  }
  return S.online.get(k);
}
// ---- availability: is a streamed song playable here, from its own upload or a replacement?
const AVAIL = { checking: ['Checking…', 'Finding a playable source'], replaced: ['Replaced', 'The original upload isn’t playable here; another upload of the same recording plays instead'], unavailable: ['Unavailable', 'No playable upload of this song was found. Play it to try again.'], temporary: ['Retry', 'The source didn’t answer just now. Play it to try again.'] };
function setAvail(vid, state) {
  S.avail.set(vid, state);
  $$(`[data-av="${CSS.escape(vid)}"]`).forEach(n => { const a = AVAIL[state]; n.className = `avail ${a ? state : ''}`; n.textContent = a ? a[0] : ''; n.title = a ? a[1] : ''; });
}
function availHTML(vid) { const s = S.avail.get(vid), a = AVAIL[s]; return `<span class="avail ${a ? s : ''}" data-av="${esc(vid)}" title="${a ? a[1] : ''}">${a ? a[0] : ''}</span>`; }
/** Resolves the top results in the background, three at a time: the likely click then starts at once,
 *  and a result that can't play says so before it is clicked. */
async function checkRows(rows) {
  if (!S.audioBase) return;
  const todo = rows.filter(t => !S.avail.has(t.vid));
  const ready = [];
  const one = async t => {
    setAvail(t.vid, 'checking');
    try { const r = await invoke('audio_play', { vid: t.vid, title: t.title, artist: t.artist || '', dur: t.dur || 0 }); setAvail(t.vid, r.state); ready.push(r.vid); }
    catch (e) { setAvail(t.vid, String(e).startsWith('temporary:') ? 'temporary' : 'unavailable'); }
  };
  for (let i = 0; i < todo.length; i += 3) {
    await Promise.all(todo.slice(i, i + 3).map(one));
    if (i === 0 && ready.length) fetch(`${S.audioBase}/pre?ids=${ready.join(',')}`).catch(() => {});
  }
}
function freeSearch(q) {
  const k = q.trim().toLowerCase();
  if (!S.dlSearch.has(k)) {
    const entry = { status: 'loading', rows: [], err: '' };
    S.dlSearch.set(k, entry);
    invoke('dl_search', { query: q }).then(r => { entry.status = 'ok'; entry.rows = r; }).catch(e => { entry.status = 'err'; entry.err = String(e); }).finally(() => searchArrived(k));
  }
  return S.dlSearch.get(k);
}
function streamRowsHTML(entry, limit = 50) {
  if (entry.status === 'loading') return `<div>${[1, 2, 3, 4].map(() => '<div class="skeleton" style="height:44px;margin-bottom:8px"></div>').join('')}</div>`;
  if (entry.status === 'err') return `<div class="note err">Online search failed: ${esc(entry.err)}</div>`;
  if (!entry.rows.length) return `<div class="note">No streaming results.</div>`;
  return `<div class="stream-list">${entry.rows.slice(0, limit).map((t, i) => `<div class="dl-track" data-si="${i}" style="grid-template-columns:44px 1fr 64px auto">
    <div class="th" style="width:40px;height:40px;border-radius:8px;overflow:hidden;background:var(--hover)">${t.thumb ? `<img src="${esc(t.thumb)}" alt="" loading="lazy" style="width:100%;height:100%;object-fit:cover">` : ''}</div>
    <div style="min-width:0"><div class="tt">${esc(t.title)} ${availHTML(t.vid)}</div><div class="ta">${esc(t.artist)}</div></div><div class="faint" style="text-align:right">${fmt(t.dur)}</div>
    <div style="display:flex"><button class="ib sm" data-s="play" title="Play">${icon('play')}</button><button class="ib sm" data-s="next" title="Play next">${icon('playnext')}</button><button class="ib sm" data-s="queue" title="Add to queue">${icon('addq')}</button><button class="ib sm" data-s="like" title="Like">${icon('heart')}</button></div></div>`).join('')}</div>`;
}
function wireStream(root, entry) {
  root.addEventListener('click', async e => {
    const b = e.target.closest('[data-s]'), r = e.target.closest('[data-si]');
    if (!r) return;
    const tr = entry.rows[Number(r.dataset.si)];
    const act = b ? b.dataset.s : null;
    if (!act && e.detail < 2) return;
    try {
      if (act === 'play' || !act) {
        // one search result plays on its own; autoplay picks what follows
        const row = await remoteRow(tr);
        playList([row.id], 0, 'song');
      } else {
        const row = await remoteRow(tr);
        if (act === 'next') playNext([row.id]);
        if (act === 'queue') addToQueue([row.id]);
        if (act === 'like') { if (!row.fav) await toggleFav(row.id); toast('Saved to Liked songs'); }
      }
    } catch (er) { fail(er); }
  });
}
function freeItemsHTML(entry) {
  if (entry.status === 'loading') return `<div class="grid">${[1, 2, 3, 4, 5].map(() => '<div class="skeleton" style="aspect-ratio:.78"></div>').join('')}</div>`;
  if (entry.status === 'err') return `<div class="note err">Search failed: ${esc(entry.err)}</div>`;
  if (!entry.rows.length) return `<div class="note">No openly licensed audio matched.</div>`;
  return `<div class="grid">${entry.rows.map(it => `<div class="card" data-item="${esc(it.id)}"><div class="cover">${cover(it.thumb, 'disc')}</div><div class="ct">${esc(it.title || it.id)}</div><div class="cs">${esc(it.creator || 'Unknown creator')}${it.year ? ' · ' + esc(it.year) : ''}</div></div>`).join('')}</div>`;
}
function wireFree(root, entry) {
  root.addEventListener('click', e => { const c = e.target.closest('[data-item]'); if (c) { S.itemMeta = entry.rows.find(x => x.id === c.dataset.item); go('item', c.dataset.item); } });
}
const SEARCH_KINDS = [['all', 'All'], ['songs', 'Songs'], ['artists', 'Artists'], ['albums', 'Albums'], ['playlists', 'Playlists'], ['genres', 'Genres']];
VIEWS.search = () => {
  const q = S.searchQ, src = S.searchSrc || 'all', yr = S.searchYear || { min: '', max: '' };
  const p = page(`<div class="explore-hero"><div class="xh-text"><span class="kicker">Explore</span><h1>${q.trim() ? `Results for <span class="grad">${esc(q)}</span>` : 'Find something to <span class="grad">play</span>'}</h1></div>
      <form class="xh-search" id="xform"><i>${icon('search')}</i><input id="xq" value="${esc(q)}" placeholder="Songs, artists, albums, genres…" autocomplete="off" spellcheck="false" aria-label="Search" enterkeyhint="search">${q ? `<button type="button" class="ib sm" data-x="clear" title="Clear">${icon('x')}</button>` : ''}<button class="btn primary" type="submit">Search</button></form>
      <div class="xh-tools"><button class="btn sm" data-x="refresh" title="Fetch the latest charts">${icon('refresh')}Refresh charts</button><button class="btn sm" data-x="import">${icon('import')}Import</button><button class="btn sm" data-x="downloads">${icon('download')}Downloads${activeJobs() ? ` · ${activeJobs()}` : ''}</button></div></div>
    <div class="search-filters" ${q.trim() ? '' : 'hidden'}><div class="chips">${SEARCH_KINDS.map(([k, l]) => `<button class="chip ${S.searchFilter === k ? 'on' : ''}" data-sf="${k}">${l}</button>`).join('')}</div>
      <span class="spacer"></span>
      <div class="seg sm">${[['all', 'Everywhere'], ['local', 'My library'], ['online', 'Online']].map(([k, l]) => `<button data-ss="${k}" class="${src === k ? 'on' : ''}">${l}</button>`).join('')}</div>
      <div class="range2" title="Release year (your library)"><span class="faint">Year</span><input class="field sm" type="number" id="sy-min" placeholder="From" value="${esc(yr.min)}"><span>–</span><input class="field sm" type="number" id="sy-max" placeholder="To" value="${esc(yr.max)}"></div></div><div id="sr"></div>`);
  $('#xform', p).onsubmit = e => { e.preventDefault(); const v = $('#xq', p).value.trim(); if (v) runSearch(v); else clearSearch(); };
  p.addEventListener('click', e => {
    const x = e.target.closest('[data-x]')?.dataset.x;
    if (x === 'clear') clearSearch();
    if (x === 'import') go('import');
    if (x === 'downloads') go('downloads');
    if (x === 'refresh') { catMem.clear(); catFresh = true; rerender(); setTimeout(() => { catFresh = false; }, 4000); }
    const c = e.target.closest('[data-sf]'); if (c) { S.searchFilter = c.dataset.sf; rerender(); }
    const ss = e.target.closest('[data-ss]'); if (ss) { S.searchSrc = ss.dataset.ss; rerender(); }
  });
  p.addEventListener('input', debounce(e => { if (e.target.id === 'sy-min' || e.target.id === 'sy-max') { S.searchYear = { min: $('#sy-min').value, max: $('#sy-max').value }; const id = e.target.id; rerender(); refocus(id); } }, 350));
  const sr = $('#sr', p);
  if (!q.trim()) {
    if (S.history.length) sr.append(el(`<section class="block recent-q"><div class="block-head"><h2>${icon('clock')}Recent searches</h2></div><div class="chips">${S.history.map(h => `<button class="chip" data-h="${esc(h)}">${esc(h)}</button>`).join('')}</div></section>`));
    sr.addEventListener('click', e => { const h = e.target.closest('[data-h]'); if (h) runSearch(h.dataset.h); });
    discoverFeed(sr);
    return p;
  }
  const f = S.searchFilter, r = localSearch(q);
  const inYear = y => (!yr.min || y >= Number(yr.min)) && (!yr.max || (y && y <= Number(yr.max)));
  if (yr.min || yr.max) { r.songs = r.songs.filter(t => inYear(t.year)); r.albums = r.albums.filter(a => inYear(a.year)); }
  const show = k => f === 'all' || f === k;
  const local = src !== 'online', online = src !== 'local';
  if (local) {
    if (show('songs') && r.songs.length) {
      sr.append(el(`<section class="block" style="margin-top:14px"><div class="block-head"><h2>${icon('music')}Songs in your library</h2><span class="faint">${r.songs.length}</span></div></section>`));
      sr.append(songList(f === 'all' ? r.songs.slice(0, 8).map(t => t.id) : r.songs.map(t => t.id), { single: true }));
    }
    if (show('artists') && r.artists.length) { const s = el(`<section class="block"><div class="block-head"><h2>Artists</h2></div><div class="${f === 'all' ? 'shelf' : 'grid'}">${r.artists.map(artistCard).join('')}</div></section>`); wireCards(s); sr.append(s); }
    if (show('albums') && r.albums.length) { const s = el(`<section class="block"><div class="block-head"><h2>Albums</h2></div><div class="${f === 'all' ? 'shelf' : 'grid'}">${r.albums.map(albumCard).join('')}</div></section>`); wireCards(s); sr.append(s); }
    if (show('playlists') && r.playlists.length) { const s = el(`<section class="block"><div class="block-head"><h2>Playlists</h2></div><div class="${f === 'all' ? 'shelf' : 'grid'}">${r.playlists.map(playlistCard).join('')}</div></section>`); wireCards(s); sr.append(s); }
    if (show('genres')) {
      const wq = norm(q), g = [...new Set(libSongs().map(t => (t.genre || '').trim()).filter(x => x && norm(x).includes(wq)))];
      if (g.length) {
        const s = el(`<section class="block"><div class="block-head"><h2>Genres in your library</h2></div><div class="chips">${g.map(x => `<button class="chip" data-genre="${esc(x)}">${esc(x)}</button>`).join('')}</div></section>`);
        s.onclick = e => { const b = e.target.closest('[data-genre]'); if (b) { S.libTab = 'songs'; S.libF = { ...LF0(), genres: [b.dataset.genre] }; saveLibF(); go('library'); } };
        sr.append(s);
      }
    }
  }
  if (local && !online && !sr.children.length) sr.append(el(`<div class="note" style="margin-top:14px">Nothing in your library matches “${esc(q)}”${yr.min || yr.max ? ' in those years' : ''}.</div>`));
  if (online) {
    if (local && !sr.children.length) sr.append(el(`<div class="note" style="margin-top:14px">Nothing in your library matches “${esc(q)}”. Online results are below.</div>`));
    searchCatalogue(sr, q, f);
    if (f === 'all' || f === 'songs') {
      const on = onlineSearch(q);
      const s1 = el(`<section class="block"><div class="block-head"><h2>${icon('cloud')}Stream</h2><span class="faint" style="font-size:12px">YouTube, through the built-in engine</span></div>${S.audioBase ? streamRowsHTML(on, f === 'songs' ? 50 : 6) : '<div class="note">Streaming is unavailable: the yt-dlp engine was not found.</div>'}</section>`);
      wireStream(s1, on); sr.append(s1);
    }
    if (f === 'all' || f === 'albums') {
      const fr = freeSearch(q);
      const s2 = el(`<section class="block"><div class="block-head"><h2>${icon('download')}Free to download</h2><span class="faint" style="font-size:12px">Openly licensed audio from the Internet Archive</span></div>${freeItemsHTML(fr)}</section>`);
      wireFree(s2, fr); sr.append(s2);
    }
  }
  return p;
};
function clearSearch() { S.searchQ = ''; $('#q').value = ''; closeSuggest(); if (S.route.v === 'search') rerender(true); else go('search'); }
function runSearch(q) {
  q = q.trim(); if (!q) return;
  const same = S.route.v === 'search' && S.searchQ === q;
  S.searchQ = q; addHistory(q); $('#q').value = q; closeSuggest();
  if (MOBILE) document.activeElement?.blur();   // the keyboard would cover the results
  if (!same) go('search');   // the same query again: results are already on screen (and cached)
}
/** Re-render search results when an answer arrives, but only if it is still the query on screen. */
function searchArrived(k) { if (S.route.v === 'search' && S.searchQ.trim().toLowerCase() === k) rerender(); }

// discover + downloads ----------------------------------------------------
const licName = u => { const m = /licenses\/([a-z-]+)\/?([\d.]+)?/i.exec(u || ''); return m ? `CC ${m[1].toUpperCase()}${m[2] ? ' ' + m[2] : ''}` : /publicdomain|zero/i.test(u) ? 'Public domain' : 'License'; };
const openUrl = url => invoke('plugin:opener|open_url', { url }).catch(fail);
VIEWS.item = id => {
  const meta = S.itemMeta && S.itemMeta.id === id ? S.itemMeta : { id, title: id, creator: '', license: '', thumb: `https://archive.org/services/img/${id}` };
  const p = page(heroHTML({ kind: 'Free download', title: meta.title || id, sub: `${esc(meta.creator || '')} ${meta.license ? `<span class="lic" data-lic="${esc(meta.license)}">${icon('check')}${esc(licName(meta.license))}</span>` : ''}`, img: meta.thumb, ph: 'disc', actions: `<button class="btn primary" data-i="all" disabled>${icon('download')}Download all</button><button class="btn" data-i="page">${icon('link')}View source</button>` }) + `<div id="it"><div class="note"><span class="spinner"></span> Loading tracks…</div></div>`);
  p.addEventListener('click', e => {
    if (e.target.closest('[data-back]')) goBack();
    const l = e.target.closest('[data-lic]'); if (l) openUrl(l.dataset.lic);
    if (e.target.closest('[data-i="page"]')) openUrl(`https://archive.org/details/${id}`);
  });
  const box = $('#it', p);
  const draw = tracks => {
    if (!tracks.length) { box.innerHTML = '<div class="note">This item has no downloadable audio files.</div>'; return; }
    const allBtn = $('[data-i="all"]', p);
    allBtn.disabled = false;
    allBtn.onclick = () => downloadMany(tracks);
    const stateOf = t => { for (const j of S.jobs.values()) if (j.track.url === t.url && j.state !== 'canceled') return j; return null; };
    box.innerHTML = `<div class="faint" style="font-size:12.5px;margin-bottom:8px">${plural(tracks.length, 'track')} · ${esc(tracks[0].format)} · ${bytes(tracks.reduce((s, t) => s + t.size, 0))}</div>` + tracks.map((t, i) => {
      const j = stateOf(t);
      const st = !j ? `<button class="btn sm" data-dl="${i}">${icon('download')}Download</button>` : j.state === 'done' ? `<span class="faint" style="display:flex;align-items:center;gap:6px">${icon('check')}In library</span>` : j.state === 'failed' ? `<button class="btn sm" data-dl="${i}">${icon('refresh')}Retry</button>` : `<span class="faint">${j.state === 'downloading' && j.total ? Math.round(j.got / j.total * 100) + '%' : esc(j.state)}</span>`;
      return `<div class="dl-track"><span class="n">${i + 1}</span><div style="min-width:0"><div class="tt">${esc(t.title)}</div><div class="ta">${esc(t.artist)}${t.album ? ' · ' + esc(t.album) : ''}</div></div><span class="faint" style="text-align:right">${fmt(t.dur)}</span><span class="faint" style="text-align:right">${bytes(t.size)}</span>${st}</div>`;
    }).join('');
    box.onclick = e => { const b = e.target.closest('[data-dl]'); if (b) { const t = tracks[Number(b.dataset.dl)]; const j = stateOf(t); j && j.state === 'failed' ? invoke('dl_resume', { id: j.id }) : downloadMany([t]); } };
    S.itemRedraw = () => box.isConnected && draw(tracks);
  };
  if (S.itemCache && S.itemCache.id === id) draw(S.itemCache.tracks);
  else invoke('dl_item', { id }).then(tracks => { S.itemCache = { id, tracks }; if (box.isConnected) draw(tracks); }).catch(e => { box.innerHTML = `<div class="note err">${esc(String(e))}</div>`; });
  return p;
};
async function downloadMany(tracks) {
  const dest = S.settings.downloadDir;
  if (!dest) { toast('Choose a download folder in Settings first', true); return; }
  let queued = 0;
  for (const t of tracks) {
    try {
      if (S.settings.dlAskDup) {
        const c = await invoke('dl_check', { track: t, dest });
        if (c.queued) continue;
        if ((c.in_library || c.file_exists) && !await confirmBox('Already have this one?', `“${t.title}” by ${t.artist || 'unknown'} ${c.in_library ? 'is already in your library' : 'already exists in the download folder'}. Download it again? An existing file is never overwritten.`, 'Download anyway')) continue;
      }
      const j = await invoke('dl_enqueue', { track: t, dest });
      S.jobs.set(j.id, j); queued++;
    } catch (e) { fail(e); }
  }
  if (queued) toast(`Queued ${plural(queued, 'download')}`);
  S.itemRedraw && S.itemRedraw();
}
const activeJobs = () => [...S.jobs.values()].filter(j => j.state === 'downloading' || j.state === 'queued').length;
function jobHTML(j) {
  const pct = j.total ? Math.min(100, j.got / j.total * 100) : 0;
  const st = { queued: 'Waiting…', downloading: `${bytes(j.got)} of ${j.total ? bytes(j.total) : '?'} · ${pct.toFixed(0)}%`, paused: `Paused · ${pct.toFixed(0)}%`, done: `Done · ${bytes(j.total || j.got)}`, failed: j.error || 'Failed', canceled: 'Canceled' }[j.state] || j.state;
  const b = (a, ic, title) => `<button class="ib sm" data-j="${a}" title="${title}">${icon(ic)}</button>`;
  const acts = j.state === 'downloading' ? b('pause', 'pausec', 'Pause') + b('cancel', 'x', 'Cancel')
    : j.state === 'queued' ? b('pause', 'pausec', 'Pause') + b('cancel', 'x', 'Cancel')
    : j.state === 'paused' ? b('resume', 'playc', 'Resume') + b('cancel', 'x', 'Cancel')
    : j.state === 'failed' ? b('resume', 'refresh', 'Retry') + b('remove', 'trash', 'Remove from history')
    : j.state === 'done' ? (j.lib_id ? b('play', 'play', 'Play') : '') + b('folder', 'folder', 'Show in folder') + b('remove', 'x', 'Remove from history')
    : b('resume', 'refresh', 'Download again') + b('remove', 'x', 'Remove from history');
  return `<div class="job ${j.state}" data-job="${j.id}"><div class="cv">${j.track.thumb ? `<img src="${esc(j.track.thumb)}" alt="" loading="lazy">` : ''}</div>
    <div style="min-width:0"><div class="jt">${esc(j.track.title)}</div><div class="js ${j.state === 'failed' ? 'err' : ''}">${esc(j.track.artist)} · ${esc(st)}${j.offline_for ? " · offline copy" : ""}</div></div><div class="acts">${acts}</div>
    ${['downloading', 'paused', 'queued'].includes(j.state) ? `<div class="bar"><i style="width:${pct}%"></i></div>` : ''}</div>`;
}
function wireJobs(root) {
  root.addEventListener('click', e => {
    const b = e.target.closest('[data-j]'); if (!b) return;
    const id = Number(b.closest('[data-job]').dataset.job), j = S.jobs.get(id), a = b.dataset.j;
    if (a === 'pause') invoke('dl_pause', { id });
    if (a === 'resume') invoke('dl_resume', { id });
    if (a === 'cancel') invoke('dl_cancel', { id });
    if (a === 'remove') invoke('dl_clear', { id }).then(() => { S.jobs.delete(id); rerender(); });
    if (a === 'folder' && j) invoke('reveal', { path: j.file }).catch(fail);
    if (a === 'play' && j && S.tracks.has(j.lib_id)) playList([j.lib_id], 0, 'song');
  });
}
VIEWS.downloads = () => {
  const jobs = [...S.jobs.values()].sort((a, b) => b.created - a.created || b.id - a.id);
  const active = jobs.filter(j => ['downloading', 'queued', 'paused'].includes(j.state)), past = jobs.filter(j => !active.includes(j));
  const p = page(`<div class="page-head"><div class="grow"><h1>Downloads</h1><p class="lead" style="margin:0">Openly licensed audio from the Internet Archive. Finished files go straight into your library.</p></div>
    <button class="btn" data-dd="discover">${icon('compass')}Find music</button></div>
    <div class="dl-layout"><div>
      <div class="glass dl-dest" style="padding:14px 18px;margin-bottom:18px;display:flex;align-items:center;gap:12px"><div style="flex:1;min-width:0"><b>Save to</b><div class="muted" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px">${esc(S.settings.downloadDir || 'Not set')}</div></div><button class="btn sm" data-dd="dest">${icon('folder')}Change</button><button class="btn sm" data-dd="open" ${S.settings.downloadDir ? '' : 'disabled'}>Open</button></div>
      <div class="block-head"><h2>Active</h2><span class="faint">${active.length}</span></div>
      <div id="jobs-active">${active.length ? active.map(jobHTML).join('') : '<div class="note">Nothing downloading.</div>'}</div>
    </div><div class="glass dl-panel"><div class="block-head"><h2 style="font-size:15px">History</h2><button class="more" data-dd="clear" ${past.length ? '' : 'disabled'}>Clear</button></div><div id="jobs-past">${past.length ? past.map(jobHTML).join('') : '<div class="faint" style="font-size:13px">Finished downloads show up here.</div>'}</div></div></div>`);
  wireJobs(p);
  p.addEventListener('click', async e => {
    const a = e.target.closest('[data-dd]')?.dataset.dd;
    if (a === 'discover') go('discover');
    if (a === 'dest') { const d = await invoke('pick_folder').catch(fail); if (d) { set('downloadDir', d); rerender(); } }
    if (a === 'open') invoke('reveal', { path: S.settings.downloadDir }).catch(fail);
    if (a === 'clear') { await invoke('dl_clear', { id: null }); for (const j of past) S.jobs.delete(j.id); rerender(); }
  });
  return p;
};
// an offline copy moved on: statuses of the playlist on screen are re-read (at most every 700 ms)
const offlineChanged = debounce(async () => {
  if (S.route.v !== 'playlist') return;
  const pl = S.playlists.find(x => x.id === S.route.a); if (!pl) return;
  await refreshOffline(pl.tracks.map(i => S.tracks.get(i)).filter(Boolean)); rerender();
}, 700);
// after a search pass: say plainly which songs have no authorized offline version
async function offlineReport() {
  const wanted = S.all.filter(t => t.kind === 'yt' && S.offInfo.get(t.path)?.wanted);
  await refreshOffline(wanted);
  const none = wanted.filter(t => S.off.get(t.path) === 'none'), dl = wanted.filter(t => S.off.get(t.path) === 'downloading');
  if (none.length) toast(`${none.length === 1 ? `“${none[0].title}” has` : `${none.length} songs have`} no authorized offline version and will need the internet${dl.length ? `; ${dl.length} ${dl.length === 1 ? 'is' : 'are'} downloading` : ''}.`, true);
  else if (dl.length) toast(`Downloading ${plural(dl.length, 'licensed copy', 'licensed copies')} for offline listening`);
}
function onJob(j) {
  const prev = S.jobs.get(j.id);
  S.jobs.set(j.id, j);
  const row = $(`[data-job="${j.id}"]`);
  const moved = prev && prev.state !== j.state;
  if (row && !moved) row.outerHTML = jobHTML(j);
  else if (S.route.v === 'downloads') rerender();
  if (moved && S.itemRedraw) S.itemRedraw();
  if (j.offline_for) { offlineChanged(); return; }
  if (moved && j.state === 'done') { toast(`Downloaded “${j.track.title}”`); refreshSoon(); }
  if (moved && j.state === 'failed') toast(`Download failed: ${j.track.title} (${j.error})`, true);
}

// settings ---------------------------------------------------------------
const ACCENTS = { ice: '#7dd3fc', aurora: '#c4b5fd', ember: '#fb7185', mint: '#5eead4', rose: '#f9a8d4', amber: '#fcd34d' };
/* Numeric settings: one definition drives the slider, the number box, validation and the label.
   `scale` converts the stored value to what the user sees (0.8 -> 80 %). */
const NUMS = {
  volume: { min: 0, max: 100, step: 1, unit: '%', scale: 100, apply: v => setVolume(v) },
  vizIntensity: { min: 50, max: 200, step: 5, unit: '%', scale: 100, apply: () => sendMini() },
  vizSensitivity: { min: 0, max: 100, step: 1, unit: '%', scale: 100, apply: () => applySensitivity() },
  vizSpeed: { min: 25, max: 200, step: 5, unit: '%', scale: 100, apply: () => sendMini() },
  lyricsOffset: { min: -5000, max: 5000, step: 50, unit: 'ms', scale: 1, apply: () => { lastLine = -1; renderOffsetBadges(); } },
  vinylSize: { min: 60, max: 100, step: 1, unit: '%', scale: 100 },
  vinylRpm: { min: 16, max: 78, step: 1, unit: 'rpm', scale: 1 },
  vinylLight: { min: 0, max: 100, step: 5, unit: '%', scale: 100 },
  vinylShadow: { min: 0, max: 100, step: 5, unit: '%', scale: 100, apply: () => vizKick() },
  camYaw: { min: -45, max: 45, step: 1, unit: '°', scale: 1, apply: () => camChanged([]) },
  camTilt: { min: 0, max: 60, step: 1, unit: '°', scale: 1, apply: () => camChanged([]) },
  camPersp: { min: 0, max: 100, step: 5, unit: '%', scale: 100, apply: () => camChanged([]) },
  dspBass: { min: 0, max: 100, step: 5, unit: '%', scale: 100, apply: () => dspChanged() },
  dspWidth: { min: 0, max: 200, step: 5, unit: '%', scale: 100, apply: () => dspChanged() },
  dspXfeed: { min: 0, max: 100, step: 5, unit: '%', scale: 100, apply: () => dspChanged() },
  tintK: { min: 0, max: 200, step: 5, unit: '%', scale: 100, apply: () => applyTheme() },
  glowK: { min: 0, max: 200, step: 5, unit: '%', scale: 100, apply: () => applyTheme() },
  satK: { min: 0, max: 150, step: 5, unit: '%', scale: 100, apply: () => applyTheme() },
  glassK: { min: 0, max: 150, step: 5, unit: '%', scale: 100, apply: () => applyTheme() },
  snowK: { min: 10, max: 200, step: 5, unit: '%', scale: 100, apply: () => { if (typeof snowSync === 'function') snowSync(true); } },
  animK: { min: 0, max: 150, step: 5, unit: '%', scale: 100, apply: () => { if (typeof snowSync === 'function') snowSync(true); } },
  vizBgA: { min: 0, max: 100, step: 5, unit: '%', scale: 100, apply: () => vizChanged() },
  vizGlow: { min: 0, max: 200, step: 5, unit: '%', scale: 100, apply: () => vizChanged() },
  vizBass: { min: 0, max: 200, step: 5, unit: '%', scale: 100, apply: () => vizChanged() },
  vizMid: { min: 0, max: 200, step: 5, unit: '%', scale: 100, apply: () => vizChanged() },
  vizTreble: { min: 0, max: 200, step: 5, unit: '%', scale: 100, apply: () => vizChanged() },
  vizParticles: { min: 0, max: 200, step: 5, unit: '%', scale: 100, apply: () => vizChanged() },
  vizScale: { min: 50, max: 150, step: 5, unit: '%', scale: 100, apply: () => vizChanged() },
};
// the keys each reset button puts back (nothing else: playlists, music and other settings stay)
const LOOK_KEYS = ['theme', 'palette', 'dynColors', 'accentCustom', 'accent2Custom', 'tintK', 'glowK', 'satK', 'glassK', 'bgFx', 'snow', 'snowK', 'animK', 'motion', 'animations', 'compact'];
const VIZ_KEYS = ['viz', 'vizMode', 'vizQuality', 'vizIntensity', 'vizSensitivity', 'vizSpeed', 'vizColor', 'vizBgA', 'vizGlow', 'vizBass', 'vizMid', 'vizTreble', 'vizParticles', 'vizScale', 'vizAlign', 'vizFull',
  'vinylSize', 'vinylRpm', 'vinylLight', 'vinylBg', 'vinylShadow', 'camYaw', 'camTilt', 'camPersp', 'camAuto'];
function vizChanged() { vizKick(); sendMini(); }
// the settings preview's "play something" hint follows playback
for (const ev of ['play', 'pause']) audio.addEventListener(ev, () => { const n = $('.preview-note'); if (n) n.hidden = !audio.paused; });
// ---- Advanced Audio
const CEILINGS = [0, -0.1, -0.3, -0.5, -1, -2, -3];
const presetOf = s => Object.keys(FrostAudio.PRESETS).find(k => { const p = FrostAudio.PRESETS[k]; return p.bass === s.dspBass && p.width === s.dspWidth && p.xfeed === s.dspXfeed; }) || 'custom';
// an effect slider moved: the preset buttons show which preset (if any) the values still match
function dspChanged() {
  set('audioPreset', presetOf(S.settings));
  $$('[data-apreset]').forEach(b => { const on = b.dataset.apreset === S.settings.audioPreset; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
  const c = $('[data-acustom]'); if (c) c.hidden = S.settings.audioPreset !== 'custom';
  applyDsp(); renderAudioDiag();
}
function setAudio(vals) {
  Object.assign(S.settings, vals); saveSettings();
  for (const k of ['dspBass', 'dspWidth', 'dspXfeed']) $$(`[data-num="${k}"]`).forEach(box => setNum(k, Math.round(S.settings[k] * 100), box));
  $$('[data-tg="limiter"], [data-tg="dspBypass"]').forEach(t => { const on = !!S.settings[t.dataset.tg]; t.classList.toggle('on', on); t.setAttribute('aria-checked', on); });
  const c = $('[data-ceiling]'); if (c) c.value = String(S.settings.limCeiling);
  dspChanged();
}
// ---- equalizer
const eqOf = s => Object.keys(FrostAudio.EQ_PRESETS).find(k => FrostAudio.EQ_PRESETS[k].gains.every((g, i) => g === s.dspEq[i])) || 'custom';
const eqFreq = f => (f >= 1000 ? `${f / 1000}k` : String(f));
const eqLabel = g => `${g > 0 ? '+' : ''}${g}`;
function eqShow() {
  const s = S.settings, cur = eqOf(s);
  $$('[data-eqp]').forEach(b => { const on = b.dataset.eqp === cur; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
  $$('[data-eqband]').forEach(r => { const i = +r.dataset.eqband, g = s.dspEq[i]; r.value = g; r.style.setProperty('--p', `${((g + 12) / 24 * 100).toFixed(1)}%`); const v = r.parentElement.querySelector('output'); if (v) v.textContent = eqLabel(g); });
}
function setEq(gains) {
  set('dspEq', gains.map(g => Math.max(-FrostAudio.EQ_MAX, Math.min(FrostAudio.EQ_MAX, Math.round(Number(g) * 2) / 2 || 0))));
  eqShow(); applyDsp(); renderAudioDiag();
}
const dB = g => (g > 0 ? `${(20 * Math.log10(g)).toFixed(1)} dB` : '−∞ dB');
// measured values only: anything the engine doesn't report says so
function renderAudioDiag() {
  const el = $('.adiag-wrap[open] [data-adiag]');
  if (!el) { if (dspNode && dspMeter) { dspMeter = null; applyDsp(); } return; }   // page closed: stop metering
  const s = S.settings, m = dspMeter, rows = [];
  const on = [s.dspBypass && 'bypassed', !s.dspBypass && s.dspBass > 0 && `bass harmonics ${Math.round(s.dspBass * 100)} %`, !s.dspBypass && s.dspWidth !== 1 && `width ${Math.round(s.dspWidth * 100)} %`,
    !s.dspBypass && s.dspXfeed > 0 && `crossfeed ${Math.round(s.dspXfeed * 100)} %`,
    !s.dspBypass && s.dspEq.some(g => g) && `equalizer (${FrostAudio.EQ_PRESETS[eqOf(s)]?.label || 'custom'})`].filter(Boolean);
  if (!actx) rows.push(['Audio engine', 'starts with the first song']);
  else {
    rows.push(['Output sample rate', `${actx.sampleRate} Hz (the output device's; every track is converted to it once by the browser engine)`]);
    rows.push(['Source sample rate', 'not reported by the browser engine']);
    rows.push(['Buffers', `${Math.round((actx.baseLatency || 0) * 1000)} ms engine${actx.outputLatency ? `, ${Math.round(actx.outputLatency * 1000)} ms device` : ''}${dspNode ? ', 5 ms limiter lookahead' : ''}`]);
    rows.push(['Processing', dspNode ? (on.length ? on.join(', ') : 'none (neutral)') : 'unavailable: volume only']);
    rows.push(['Limiter', !dspNode ? 'unavailable' : s.limiter && !s.dspBypass ? `on, ceiling ${s.limCeiling} dBFS` : 'off']);
  }
  if (m) {
    rows.push(['Source channels', m.ch ? `${m.ch}${m.ch === 1 ? ' (played on both sides)' : m.ch > 2 ? ' (folded to stereo)' : ''}` : 'nothing playing']);
    rows.push(['Master gain', `${dB(m.vol)}${m.comp < 0.999 ? `, effects level-matched by ${dB(m.comp)}` : ''}`]);
    rows.push(['Peak before limiter', dB(m.peakIn) + (m.overs ? ` · ${m.overs} samples over full scale` : '')]);
    rows.push(['Peak at output', dB(m.peakOut)]);
    rows.push(['Limiter reduction', m.minGain < 0.9999 ? dB(m.minGain) : 'none']);
    if (m.clips || m.bad) rows.push(['Problems', `${m.clips ? `${m.clips} samples clipped` : ''}${m.clips && m.bad ? ', ' : ''}${m.bad ? `${m.bad} invalid samples replaced with silence` : ''}`]);
  } else if (dspNode) rows.push(['Levels', 'measuring…']);
  el.innerHTML = rows.map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`).join('');
}
function numCtl(k, slider = true) {
  const d = NUMS[k], v = Math.round(S.settings[k] * d.scale), frac = (v - d.min) / (d.max - d.min);
  return `<div class="num-ctl" data-num="${k}">${slider ? `<input type="range" class="range" min="${d.min}" max="${d.max}" step="${d.step}" value="${v}" style="--p:${(frac * 100).toFixed(1)}%" aria-label="${k}">` : ''}
    <label class="num"><input type="number" class="field sm" min="${d.min}" max="${d.max}" step="${d.step}" value="${v}" inputmode="numeric"><span>${d.unit}</span></label></div>`;
}
/** Stores a numeric setting from either control; out-of-range input is clamped and the limit is said once. */
function setNum(k, raw, box) {
  const d = NUMS[k], n = Number(raw);
  if (raw === '' || !Number.isFinite(n)) return false;
  const v = Math.min(d.max, Math.max(d.min, Math.round(n / d.step) * d.step));
  if (v !== n && box) toast(`Allowed range: ${d.min} to ${d.max} ${d.unit}`);
  set(k, v / d.scale);
  if (box) {
    const r = box.querySelector('.range'), nb = box.querySelector('input[type=number]');
    if (r) { r.value = v; r.style.setProperty('--p', `${((v - d.min) / (d.max - d.min) * 100).toFixed(1)}%`); }
    if (nb && document.activeElement !== nb) nb.value = v;
  }
  if (d.apply) d.apply(v / d.scale);
  return true;
}
const NAV_POS = [['top', 'Top'], ['side', 'Side'], ['bottom', 'Bottom']];
VIEWS.settings = () => {
  setTimeout(renderEngine, 0);   // fills in the streaming engine's state once the page is on screen
  const s = S.settings, info = S.info;
  const tg = k => `<button class="toggle ${s[k] ? 'on' : ''}" data-tg="${k}" role="switch" aria-checked="${!!s[k]}" aria-label="${k}"></button>`;
  const row = (title, sub, ctl, extra = '') => `<div class="set" ${extra}><div class="lbl"><b>${title}</b>${sub ? `<small>${sub}</small>` : ''}</div>${ctl}</div>`;
  const seg = (attr, cur, opts) => `<div class="seg" role="radiogroup">${opts.map(([k, l]) => `<button ${attr}="${k}" class="${cur === k ? 'on' : ''}" role="radio" aria-checked="${cur === k}">${l}</button>`).join('')}</div>`;
  const vinyl = s.vizMode === 'vinyl';
  const p = page(`<div class="settings"><h1>Settings</h1><p class="lead">Everything here is saved as you change it.</p>
  <div class="glass set-group"><h3>Appearance</h3>
    ${row('Theme', '', seg('data-theme', s.theme, [['dark', 'Dark'], ['light', 'Light']]))}
    ${row('Colour palette', 'The accent colours of buttons, highlights, glow and the visualizer', `<div class="palettes" role="radiogroup">${Object.entries(PALETTES).map(([k, v]) => `<button class="pal ${s.palette === k ? 'on' : ''}" data-palette="${k}" role="radio" aria-checked="${s.palette === k}" title="${v.name}"><i style="background:linear-gradient(135deg, ${v.a}, ${v.b})"></i><span>${v.name}</span></button>`).join('')}<button class="pal ${s.palette === 'custom' ? 'on' : ''}" data-palette="custom" role="radio" aria-checked="${s.palette === 'custom'}" title="Your own colours"><i style="background:linear-gradient(135deg, ${s.accentCustom}, ${s.accent2Custom})"></i><span>Custom</span></button><button class="pal dyn ${s.dynColors ? 'on' : ''}" data-paldyn role="switch" aria-checked="${s.dynColors}" title="Dynamic album colours"><i></i><span>Dynamic album colours</span></button></div>`)}
    ${row('Custom colours', 'Accent and secondary accent of the Custom palette', `<div class="colors"><label><input type="color" data-color="accentCustom" value="${s.accentCustom}" aria-label="Accent colour">Accent</label><label><input type="color" data-color="accent2Custom" value="${s.accent2Custom}" aria-label="Secondary accent colour">Secondary</label></div>`, `data-custom ${s.palette === 'custom' ? '' : 'hidden'}`)}
    ${row('Dynamic song colours', 'Accents follow the cover of the song that is playing; the palette above is used when a cover has no clear colour', tg('dynColors'))}
    ${row('Background tint', 'How strongly the accent colour tints the background', numCtl('tintK'))}
    ${row('Glow', 'Light around buttons, highlights and the current lyric line', numCtl('glowK'))}
    ${row('Colour saturation', 'Lower is calmer, higher is more vivid; text stays readable', numCtl('satK'))}
    ${row('Frosted glass', 'How frosted the panels are: more blur and a denser surface', numCtl('glassK'))}
    ${row('Background effects', 'The blurred cover behind the window and the crystal lines in its corners', tg('bgFx'))}
    ${row('Navigation', 'Where the Home, Search, Library, Queue and Lyrics buttons sit', seg('data-navpos', s.navPos, NAV_POS))}
    ${row('Compact mode', 'Tighter rows and smaller artwork', tg('compact'))}
    ${row('Show the player panel', 'Off: a compact player bar sits at the bottom instead', `<button class="toggle ${!s.playerCollapsed ? 'on' : ''}" data-panel role="switch" aria-checked="${!s.playerCollapsed}" aria-label="Player panel"></button>`)}
    ${row('Your name', 'Used in the home greeting', `<input class="field" data-text="name" value="${esc(s.name)}" placeholder="Optional" style="width:180px" aria-label="Your name">`)}
  </div>
  <div class="glass set-group"><h3>Motion</h3>
    ${row('Animations', 'Transitions, artwork motion and smooth lyric scrolling', tg('animations'))}
    ${row('Reduced motion', 'System follows Windows’ “Animation effects” setting. Reduced stops drifting, spinning and snowfall; the visualizer still follows the music, more calmly.', seg('data-motion', s.motion, [['system', 'System'], ['reduce', 'Reduced'], ['full', 'Full']]))}
    ${row('Animation intensity', 'How strongly decorative motion moves: snow drift and the glow that breathes with the bass', numCtl('animK'))}
    ${row('Snowfall', 'A few soft snowflakes drifting over the window. Pauses when Frost is hidden.', tg('snow'))}
    ${row('Snowfall intensity', 'How many flakes', numCtl('snowK'))}
    ${row('Reset appearance', 'Theme, palette, colours, glass and motion go back to their defaults. Nothing else changes.', '<button class="btn sm" data-lookreset>Reset appearance</button>')}
  </div>
  <div class="glass set-group"><h3>Lyrics</h3>
    ${row('Timing offset', 'Positive shows lyrics later, negative earlier. Also adjustable with the ± buttons next to the lyrics.', numCtl('lyricsOffset', false))}
  </div>
  <div class="glass set-group"><h3>Visualizer</h3>
    ${row('Live visualizer', 'Draws the frequencies of the audio that is actually playing', tg('viz'))}
    ${row('Style', '', `<select class="field" data-vizmode aria-label="Visualizer style">${FrostViz.MODES.map(([k, l]) => `<option value="${k}" ${s.vizMode === k ? 'selected' : ''}>${l}</option>`).join('')}</select>`)}
    <div class="set" style="display:block" ${s.viz ? '' : 'hidden'}><canvas class="viz preview ${vizKind() === 'band' ? '' : 'tall'}" data-preview></canvas><small class="faint preview-note" ${audio.paused ? '' : 'hidden'}>Play something to see the preview react: the visualizer only ever draws the music that is playing.</small></div>
    ${row('Colours', 'Album follows the song’s cover, Theme uses your palette', seg('data-vizcolor', s.vizColor, [['album', 'Album'], ['theme', 'Theme'], ['ice', 'Ice'], ['aurora', 'Aurora']]))}
    ${row('Quality', 'Frame rate and resolution. Low suits slower computers.', seg('data-vizq', s.vizQuality, [['low', 'Low'], ['medium', 'Medium'], ['high', 'High']]))}
    ${row('Intensity', 'How far it moves at a given loudness', numCtl('vizIntensity'))}
    ${row('Sensitivity', 'Higher reacts faster and to quieter sounds', numCtl('vizSensitivity'))}
    ${row('Bass response', '', numCtl('vizBass'))}
    ${row('Midrange response', '', numCtl('vizMid'))}
    ${row('Treble response', '', numCtl('vizTreble'))}
    ${row('Speed', 'How fast moving styles drift and spin', numCtl('vizSpeed'))}
    ${row('Glow', '', numCtl('vizGlow'))}
    ${row('Particles', 'Halo, Crystal and Nebula', numCtl('vizParticles'))}
    ${row('Size', '', numCtl('vizScale'))}
    ${row('Backdrop', 'The soft light behind the visualizer; 0 is fully transparent', numCtl('vizBgA'))}
    ${row('Position', 'Spectrum, Waveform and Aurora: rise from the bottom or open from the centre line', seg('data-vizalign', s.vizAlign, [['bottom', 'Bottom'], ['center', 'Centre']]))}
    ${row('Full-screen lyrics', 'As on the page, as a dimmed backdrop behind the words, or none', seg('data-vizfull', s.vizFull, [['show', 'As on the page'], ['backdrop', 'Backdrop'], ['hide', 'None']]))}
    ${row('Record size', '', numCtl('vinylSize'), `data-vinyl ${vinyl ? '' : 'hidden'}`)}
    ${row('Rotation speed', '33 is an LP, 45 a single', numCtl('vinylRpm'), `data-vinyl ${vinyl ? '' : 'hidden'}`)}
    ${row('Lighting', 'Reflections on the record', numCtl('vinylLight'), `data-vinyl ${vinyl ? '' : 'hidden'}`)}
    ${row('Shadow', 'How deep the shadows under the record and deck are', numCtl('vinylShadow'), `data-vinyl ${vinyl ? '' : 'hidden'}`)}
    ${row('Horizontal angle', 'Or drag the turntable sideways', numCtl('camYaw'), `data-vinyl ${vinyl ? '' : 'hidden'}`)}
    ${row('Vertical angle', 'Or drag it up and down', numCtl('camTilt'), `data-vinyl ${vinyl ? '' : 'hidden'}`)}
    ${row('Perspective', 'Higher looks closer, with stronger depth', numCtl('camPersp'), `data-vinyl ${vinyl ? '' : 'hidden'}`)}
    ${row('Automatic camera', 'Slowly drifts around your angle while music plays', tg('camAuto'), `data-vinyl ${vinyl ? '' : 'hidden'}`)}
    ${row('Camera', 'Double-click the turntable, or press 0 on it, also resets', '<button class="btn sm" data-camreset>Reset camera</button>', `data-vinyl ${vinyl ? '' : 'hidden'}`)}
    ${row('Background', '', seg('data-vinylbg', s.vinylBg, [['deck', 'Turntable'], ['glow', 'Glow'], ['none', 'None']]), `data-vinyl ${vinyl ? '' : 'hidden'}`)}
    ${row('Reset visualizer', 'Every visualizer setting goes back to its default. Nothing else changes.', '<button class="btn sm" data-vizreset>Reset visualizer</button>')}
  </div>
  <div class="glass set-group"><h3>Discover and privacy</h3>
    ${row('Region for charts', 'Apple Music chart country used for “Trending in your region”', `<select class="field" data-region aria-label="Region">${REGIONS.map(([c, n]) => `<option value="${c}" ${region() === c ? 'selected' : ''}>${n}</option>`).join('')}</select>`)}
    ${row('Use my listening for recommendations', 'Plays and likes stay on this device; only artist names are looked up on Deezer', tg('useHistory'))}
    ${row('Listening history', 'Play counts and “recently played”', `<button class="btn sm danger" data-priv="history">Clear</button>`)}
    ${row('Import history', '', `<button class="btn sm" data-priv="imports">Clear</button>`)}
  </div>
  <div class="glass set-group"><h3>Playback</h3>
    ${row('Playback speed', '', `<select class="field" data-speed aria-label="Playback speed">${[0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map(v => `<option value="${v}" ${s.speed === v ? 'selected' : ''}>${v}×</option>`).join('')}</select>`)}
    ${row('Shuffle', 'Remembered between launches', tg('shuffle'))}
    ${row('Repeat', '', seg('data-repeat', s.repeat, [['off', 'Off'], ['all', 'All'], ['one', 'One']]))}
    ${row('Autoplay', 'A song you play on its own (from search, Discover or Home) keeps going with similar songs, mostly from the same genre. Songs you queue always come first. Off while Repeat all is on.', tg('autoplay'))}
    ${row('Continue after playlists and albums', 'When a playlist, album or Liked songs ends, keep playing similar songs. Off: playback stops at the end of the collection.', tg('autoplayLists'))}
    ${row('Audio output', 'Where sound plays', `<select class="field" data-sink style="max-width:260px" aria-label="Audio output"><option value="">System default</option></select>`)}
  </div>
  <div class="glass set-group" data-agroup><h3>Advanced Audio</h3>
    ${row('Master volume', 'Follows loudness, not amplitude: every 10 % is 4.8 dB, 50 % is 24 dB below full and 0 % is silent. 100 % plays the recording at full level, never boosted.', numCtl('volume'))}
    ${row('Preset', `Sets the three effects below. <span data-acustom ${s.audioPreset === 'custom' ? '' : 'hidden'}>Your own settings are active.</span>`, seg('data-apreset', s.audioPreset, Object.entries(FrostAudio.PRESETS).map(([k, p]) => [k, p.label])))}
    ${row('Bass harmonics', 'Adds the overtones of the deepest bass notes (below 60 Hz), so small speakers and earbuds suggest bass they can’t play. The bass itself isn’t turned up.', numCtl('dspBass'))}
    ${row('Stereo width', '100 % is the recording as mixed. Wider spreads sound above 300 Hz; bass stays centred and mono playback is unaffected. The level is matched, so wider is never louder.', numCtl('dspWidth'))}
    ${row('Headphone crossfeed', 'Blends a little of each side’s lower frequencies into the other ear, as speakers do, to ease hard-panned recordings on headphones. 0 % is off.', numCtl('dspXfeed'))}
    ${row('Equalizer', 'Ten bands, ±12 dB. A boost is balanced by turning the whole signal down by the same amount, so the EQ changes the tone, never the loudness, and never drives the limiter.', seg('data-eqp', eqOf(s), Object.entries(FrostAudio.EQ_PRESETS).map(([k, p]) => [k, p.label])))}
    <div class="set eqbands" role="group" aria-label="Equalizer bands">${FrostAudio.EQ_BANDS.map((f, i) => `<label><output>${eqLabel(s.dspEq[i])}</output><input type="range" class="range" data-eqband="${i}" min="-12" max="12" step="0.5" value="${s.dspEq[i]}" style="--p:${((s.dspEq[i] + 12) / 24 * 100).toFixed(1)}%" aria-label="${eqFreq(f)}Hz band, dB"><span>${eqFreq(f)}</span></label>`).join('')}</div>
    ${row('Peak limiter', 'Stops the loudest moments from clipping at the output, using a 5 ms look-ahead and a soft knee. It only acts when a peak would cross the ceiling.', tg('limiter'))}
    ${row('Limiter ceiling', 'The highest level that reaches your device', `<select class="field" data-ceiling aria-label="Limiter ceiling">${CEILINGS.map(c => `<option value="${c}" ${s.limCeiling === c ? 'selected' : ''}>${c} dBFS</option>`).join('')}</select>`)}
    ${row('Bypass all processing', 'Plays the decoded audio with only the volume applied: no effects, no limiter', tg('dspBypass'))}
    ${row('Reset', 'Back to Neutral, flat equalizer and the limiter on. Volume is kept.', '<button class="btn sm" data-areset>Reset to defaults</button>')}
    <details class="set adiag-wrap"><summary><b>Audio diagnostics</b><small>Measured live while this section is open</small></summary><div class="adiag" data-adiag></div></details>
  </div>
  <div class="glass set-group"><h3>Storage and offline</h3>
    ${row('Playable offline', '<span data-offcount>Counting…</span>', '')}
    ${row('Streamed audio cache', `${bytes(info.stream_cache)} of at most 600 MB. Online songs you play are kept here temporarily, so they start instantly and play offline until newer ones push them out (oldest first). It is a cache, not a download: Frost doesn't keep permanent copies of streamed songs.`, `<button class="btn sm" data-cache="stream">Clear</button>`)}
    ${row('Unused cache', '<span data-orphans>Checking…</span>', `<button class="btn sm" data-orphans-rm disabled>Remove</button>`)}
    ${row('Offline copies', `${bytes(info.offline_size || 0)}. Openly licensed (Creative Commons or public domain) copies of streamed songs, from the Internet Archive, made for playlists set to “Make available offline” or songs you keep offline. A copy is deleted when nothing needs it any more.`, '')}
    ${row('Your files', 'Songs from your music folders and Internet Archive downloads are your files. Removing them from Frost, clearing a cache or deleting a playlist never deletes them from disk.', '')}
  </div>
  <div class="glass set-group"><h3>Library</h3>
    <div class="set" style="display:block"><div style="display:flex;align-items:center"><div class="lbl"><b>Music folders</b><small>Scanned for audio files (${esc(AUDIO_HINT)})</small></div><button class="btn sm" data-lib="add">${icon('plus')}Add folder</button></div>
      <div class="dirs">${s.musicDirs.length ? s.musicDirs.map((d, i) => `<div class="dir">${icon('folder')}<span>${esc(d)}</span><button class="ib sm" data-rmdir="${i}" title="Stop watching this folder" aria-label="Stop watching ${esc(d)}">${icon('x')}</button></div>`).join('') : '<div class="faint" style="font-size:13px">No folders yet.</div>'}</div></div>
    ${row('Scan on startup', 'Pick up new, changed and deleted files every launch', tg('autoScan'))}
    ${row('Prefer embedded tags', 'Off: titles come from file names (“Artist - Title.mp3”)', tg('preferTags'))}
    ${row('Rescan now', '', `<button class="btn sm" data-lib="scan" ${S.scanning || !s.musicDirs.length ? 'disabled' : ''}>${S.scanning ? '<span class="spinner"></span>Scanning…' : `${icon('refresh')}Rescan`}</button>`)}
  </div>
  <div class="glass set-group"><h3>Downloads</h3>
    ${row('Download folder', esc(s.downloadDir || 'Not set'), `<button class="btn sm" data-dl="dest">${icon('folder')}Change</button>`)}
    ${row('Simultaneous downloads', '', `<select class="field" data-conc aria-label="Simultaneous downloads">${[1, 2, 3, 4, 5, 6].map(n => `<option ${s.dlConcurrent === n ? 'selected' : ''}>${n}</option>`).join('')}</select>`)}
    ${row('Ask before downloading duplicates', 'Checks your library and the download folder first', tg('dlAskDup'))}
  </div>
  <div class="glass set-group"><h3>Mini player</h3>
    ${row('Mini player', 'A small floating player that stays in a corner of the screen. It has no taskbar button and doesn’t appear in Alt+Tab.', tg('miniEnabled'))}
    ${row('Open when Frost is minimized', 'Minimizing Frost while a song plays opens the mini player with the visualizer; restoring the window closes it again', tg('miniOnMinimize'))}
    ${row('Always on top', 'Keeps it above other windows. Also the pin button on the player.', tg('miniOnTop'))}
    ${row('Position', 'Or drag the player: it snaps to the nearest corner', seg('data-minicorner', s.miniCorner, [['tl', 'Top left'], ['tr', 'Top right'], ['bl', 'Bottom left'], ['br', 'Bottom right']]))}
    ${row('Remember position', 'Reopens on the monitor and corner you last dragged it to. Off: always the corner above, on Frost’s monitor.', tg('miniRemember'))}
    ${row('Style', '', seg('data-minimode', s.miniMode, [['standard', 'Standard'], ['compact', 'Compact'], ['artwork', 'Artwork']]))}
    ${row('Open it now', '', '<button class="btn sm" data-miniopen>Open mini player</button>')}
  </div>
  <div class="glass set-group"><h3>Application</h3>
    ${row('Resume where I left off', 'Restore the queue and position on launch', tg('resume'))}
    ${row('Start maximized', '', tg('startMax'))}
    ${row('Version', `Frost Music Player ${esc(info.version || '')}`, `<button class="btn sm" data-upd="check">Check for updates</button>`)}
    ${row(MOBILE && !ANDROID ? 'Tell me about updates' : 'Update automatically', MOBILE && !ANDROID ? 'Says so when a new Frost is out. Apple doesn’t let an app update itself outside the App Store.' : `New versions download in the background and install ${MOBILE ? 'while you’re not using Frost and nothing is playing' : 'when you close Frost'}.`, tg('autoUpdate'))}
    ${row('Streaming engine', '<span data-engine>Checking…</span> Needed only for online songs; your own music plays without it.', `<button class="btn sm" data-engine-fix>Repair</button>`)}
    ${row('Playback diagnostics', 'Songs whose original upload didn’t play: what was searched, every result considered and why, and what plays instead', `<button class="btn sm" data-pdiag>Open</button>`)}
    ${row('Last import report', 'Every file the last scan or import skipped or couldn’t read, and why', `<button class="btn sm" data-report>Open</button>`)}
    ${row('Artwork cache', `${bytes(info.art_cache)} · covers are re-read on the next scan`, `<button class="btn sm" data-cache="art">Clear</button>`)}
    ${row('Lyrics cache and search history', '', `<button class="btn sm" data-cache="lyrics">Clear</button>`)}
    ${row('App data folder', esc(info.data_dir || ''), `<button class="btn sm" data-open="data">Open</button>`)}
  </div>
  <p class="faint" style="font-size:12px">Shortcuts: <kbd>Space</kbd> play/pause · <kbd>Ctrl</kbd>+<kbd>←</kbd>/<kbd>→</kbd> previous/next · <kbd>←</kbd>/<kbd>→</kbd> seek 5s · <kbd>M</kbd> mute · <kbd>L</kbd> full-screen lyrics · <kbd>Ctrl</kbd>+<kbd>F</kbd> search</p></div>`);
  if (MOBILE) trimSettings(p); else fillSinks($('[data-sink]', p));
  const pick = (btn, attr) => $$(`[${attr}]`, btn.parentElement).forEach(b => { const on = b === btn; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
  // Every control updates itself in place: the page is not rebuilt, so nothing jumps or resets.
  p.addEventListener('click', async e => {
    const t = e.target.closest('[data-tg]');
    if (t) {
      const k = t.dataset.tg;
      if (k === 'shuffle') toggleShuffle(); else set(k, !s[k]);
      t.classList.toggle('on', !!s[k]); t.setAttribute('aria-checked', !!s[k]);
      if (k === 'bgFx') applyDynamicColor(artOf(cur()));
      if (k === 'dynColors') { const d = $('[data-paldyn]', p); d.classList.toggle('on', s.dynColors); d.setAttribute('aria-checked', s.dynColors); }
      if (k === 'viz') { if (!s.viz) vizTargets.clear(); else { vizTargets.add(pc); vizKick(); } pc.closest('.set').hidden = !s.viz; }
      if (k === 'limiter' || k === 'dspBypass') { applyDsp(); renderAudioDiag(); }
      if (k === 'miniEnabled' && !s.miniEnabled && miniOpen) T.event.emitTo('mini', 'mini-close', true).catch(() => {});
      if (k.startsWith('mini')) miniChanged();
      if (k === 'autoplay') autoplaySet(s.autoplay);
      if (k === 'autoUpdate') { onQuit(); autoUpdate(); }
      if (k === 'autoplayLists' && typeof radioTick === 'function') radioTick();
      applyAppearance(); sendMini(); return;
    }
    const pn = e.target.closest('[data-panel]');
    if (pn) { setCollapsed(!s.playerCollapsed); pn.classList.toggle('on', !s.playerCollapsed); pn.setAttribute('aria-checked', !s.playerCollapsed); return; }
    const pv = e.target.closest('[data-priv]')?.dataset.priv;
    if (pv === 'history' && await confirmBox('Clear listening history?', 'Play counts and recently played are reset for every song. Likes and playlists stay.', 'Clear', true)) {
      try { await invoke('library_clear_history'); await reloadLibrary(); toast('Listening history cleared'); } catch (er) { fail(er); }
    }
    if (pv === 'imports') { await invoke('state_set', { key: 'imports', value: '[]' }); impHistory = null; toast('Import history cleared'); }
    const th = e.target.closest('[data-theme]'); if (th) { set('theme', th.dataset.theme); pick(th, 'data-theme'); applyAppearance(); sendMini(); }
    const pl = e.target.closest('[data-palette]'); if (pl) { set('palette', pl.dataset.palette); pick(pl, 'data-palette'); $('[data-custom]', p).hidden = s.palette !== 'custom'; applyTheme(); }
    const pd = e.target.closest('[data-paldyn]'); if (pd) { set('dynColors', !s.dynColors); pd.classList.toggle('on', s.dynColors); pd.setAttribute('aria-checked', s.dynColors); const tgl = $('[data-tg="dynColors"]', p); tgl.classList.toggle('on', s.dynColors); tgl.setAttribute('aria-checked', s.dynColors); applyTheme(); }
    const mo = e.target.closest('[data-motion]'); if (mo) { set('motion', mo.dataset.motion); pick(mo, 'data-motion'); applyAppearance(); vizChanged(); }
    const vc = e.target.closest('[data-vizcolor]'); if (vc) { set('vizColor', vc.dataset.vizcolor); pick(vc, 'data-vizcolor'); applyTheme(); }
    const va = e.target.closest('[data-vizalign]'); if (va) { set('vizAlign', va.dataset.vizalign); pick(va, 'data-vizalign'); vizChanged(); }
    const vf = e.target.closest('[data-vizfull]'); if (vf) { set('vizFull', vf.dataset.vizfull); pick(vf, 'data-vizfull'); if ($('#lyr-full')) fillLfViz($('#lyr-full')); }
    const rs = e.target.closest('[data-lookreset], [data-vizreset]');
    if (rs) {
      const look = rs.hasAttribute('data-lookreset');
      if (await confirmBox(look ? 'Reset appearance?' : 'Reset the visualizer?', look ? 'Theme, palette, colours, glass, snowfall and motion go back to their defaults. Your music, playlists and other settings stay as they are.' : 'Style, colours, responses, size and the record settings go back to their defaults. Nothing else changes.', 'Reset')) {
        for (const k of look ? LOOK_KEYS : VIZ_KEYS) S.settings[k] = Array.isArray(DEF[k]) ? DEF[k].slice() : DEF[k];
        saveSettings(); applyAppearance(); if (!look) { applySensitivity(); camChanged(['camYaw', 'camTilt', 'camPersp']); }
        vizChanged(); vizRelayout(); toast(look ? 'Appearance reset' : 'Visualizer reset'); rerender();
      }
    }
    const np = e.target.closest('[data-navpos]'); if (np) { set('navPos', np.dataset.navpos); pick(np, 'data-navpos'); applyAppearance(); }
    const vq = e.target.closest('[data-vizq]'); if (vq) { set('vizQuality', vq.dataset.vizq); pick(vq, 'data-vizq'); }
    const mc = e.target.closest('[data-minicorner]'); if (mc) { S.settings.miniMonitor = ''; set('miniCorner', mc.dataset.minicorner); pick(mc, 'data-minicorner'); miniChanged(); }
    const mm = e.target.closest('[data-minimode]'); if (mm) { set('miniMode', mm.dataset.minimode); pick(mm, 'data-minimode'); miniChanged(); }
    if (e.target.closest('[data-miniopen]')) openMini().catch(fail);
    const ap = e.target.closest('[data-apreset]'); if (ap) { const p = FrostAudio.PRESETS[ap.dataset.apreset]; setAudio({ dspBass: p.bass, dspWidth: p.width, dspXfeed: p.xfeed, dspBypass: false }); }
    if (e.target.closest('[data-areset]')) { const p = FrostAudio.PRESETS.neutral, d = FrostAudio.DEFAULTS; setAudio({ dspBass: p.bass, dspWidth: p.width, dspXfeed: p.xfeed, limiter: d.limiter, limCeiling: d.ceiling, dspBypass: d.bypass }); setEq(FrostAudio.EQ_PRESETS.flat.gains); toast('Audio settings reset'); }
    const eqp = e.target.closest('[data-eqp]'); if (eqp) setEq(FrostAudio.EQ_PRESETS[eqp.dataset.eqp].gains);
    if (e.target.closest('.adiag-wrap > summary')) setTimeout(() => { applyDsp(); renderAudioDiag(); }, 0);
    if (e.target.closest('[data-upd="check"]')) checkUpdate();
    if (e.target.closest('[data-engine-fix]')) { invoke('engine_repair').then(() => { toast('Downloading a fresh copy of the streaming engine…'); setTimeout(renderEngine, 600); }).catch(fail); }
    if (e.target.closest('[data-report]')) invoke('import_report').catch(fail);
    if (e.target.closest('[data-pdiag]')) invoke('playback_report').catch(fail);
    const vb = e.target.closest('[data-vinylbg]'); if (vb) { set('vinylBg', vb.dataset.vinylbg); pick(vb, 'data-vinylbg'); vizKick(); }
    if (e.target.closest('[data-camreset]')) camReset();
    const rp = e.target.closest('[data-repeat]'); if (rp) { set('repeat', rp.dataset.repeat); pick(rp, 'data-repeat'); renderPlayer(); }
    const lib = e.target.closest('[data-lib]')?.dataset.lib; if (lib === 'add') addFolder(); if (lib === 'scan') scan();
    const rm = e.target.closest('[data-rmdir]'); if (rm) { const d = s.musicDirs[Number(rm.dataset.rmdir)]; set('musicDirs', s.musicDirs.filter(x => x !== d)); toast('Folder removed from scanning. Its songs stay until you remove them.'); rerender(); }
    if (e.target.closest('[data-dl="dest"]')) { const d = await invoke('pick_folder').catch(fail); if (d) { set('downloadDir', d); rerender(); } }
    const c = e.target.closest('[data-cache]')?.dataset.cache;
    if (c === 'lyrics') { try { localStorage.removeItem('fos-lyr2'); } catch { } S.history = []; invoke('state_set', { key: 'search_history', value: '[]' }); toast('Lyrics cache and search history cleared'); }
    else if (c === 'stream' && !await confirmBox('Clear the streamed audio cache?', `${bytes(info.stream_cache)} of temporary audio will be deleted. Online songs will need the internet again until they are re-cached by playing. Your own files are not affected.`, 'Clear', true)) return;
    else if (c) { try { const n = await invoke('cache_clear', { what: c }); S.info = await invoke('app_info'); toast(`Freed ${bytes(n)}`); if (c === 'art') await reloadLibrary(); rerender(); } catch (er) { fail(er); } }
    if (e.target.closest('[data-open="data"]')) invoke('reveal', { path: info.data_dir }).catch(fail);
    if (e.target.closest('[data-orphans-rm]')) {
      const o = await invoke('cache_orphans', { remove: false }).catch(() => null);
      if (!o || !o.count || !await confirmBox('Remove unused cache?', `${plural(o.count, 'cached song')} (${bytes(o.bytes)}) belong to no song in your library. They will be deleted.`, 'Remove', true)) return;
      try { const r = await invoke('cache_orphans', { remove: true }); S.info = await invoke('app_info'); toast(`Freed ${bytes(r.bytes)}`); rerender(); } catch (er) { fail(er); }
    }
  });
  // storage figures are read after the page shows
  (async () => {
    await refreshOffline();
    const n = { device: 0, saved: 0, cached: 0, online: 0, none: 0, downloading: 0, failed: 0, missing: 0 };
    for (const t of S.all) n[S.off.get(t.path) || 'online']++;
    const oc = $('[data-offcount]', p); if (oc) oc.textContent = `${plural(n.device, 'file')} of yours and ${plural(n.saved, 'licensed offline copy', 'licensed offline copies')} play offline. ${n.online + n.none + n.downloading + n.failed} streamed songs need the internet${n.cached ? ` (${n.cached} more are in the temporary stream cache for now)` : ''}${n.missing ? `; ${n.missing} files are missing` : ''}.`;
    const o = await invoke('cache_orphans', { remove: false }).catch(() => null), oe = $('[data-orphans]', p);
    if (oe && o) { oe.textContent = o.count ? `${plural(o.count, 'cached song')} (${bytes(o.bytes)}) belong to no song in your library` : 'None: every cached song belongs to your library'; $('[data-orphans-rm]', p).disabled = !o.count; }
  })();
  // sliders apply as they move; number boxes apply on Enter / leaving the box, and refuse junk
  p.addEventListener('input', e => {
    const box = e.target.closest('[data-num]');
    if (box && e.target.type === 'range') setNum(box.dataset.num, e.target.value, box);
    if (e.target.dataset.eqband) { const g = S.settings.dspEq.slice(); g[+e.target.dataset.eqband] = +e.target.value; setEq(g); }
  });
  p.addEventListener('change', e => {
    const box = e.target.closest('[data-num]');
    if (box && e.target.type === 'number' && !setNum(box.dataset.num, e.target.value, box)) {
      const d = NUMS[box.dataset.num]; e.target.value = Math.round(s[box.dataset.num] * d.scale); toast('Enter a number');
    }
  });
  p.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.type === 'number') e.target.blur(); });
  $('[data-speed]', p).onchange = e => setSpeed(Number(e.target.value));
  $('[data-conc]', p).onchange = e => { set('dlConcurrent', Number(e.target.value)); invoke('dl_limit', { n: S.settings.dlConcurrent }); };
  $('[data-sink]', p).onchange = e => setSink(e.target.value);
  $('[data-ceiling]', p).onchange = e => { set('limCeiling', Number(e.target.value)); applyDsp(); renderAudioDiag(); };
  $('[data-text="name"]', p).oninput = debounce(e => set('name', e.target.value.trim()), 300);
  $('[data-vizmode]', p).onchange = e => {
    set('vizMode', e.target.value); sendMini(); vizRelayout();
    const v = s.vizMode === 'vinyl'; $$('[data-vinyl]', p).forEach(r => { r.hidden = !v; }); pc.classList.toggle('tall', vizKind() !== 'band');
  };
  $('[data-region]', p).onchange = e => { set('region', e.target.value); S.disc = null; };
  const pc = $('[data-preview]', p);
  if (vizOn()) { vizTargets.add(pc); requestAnimationFrame(vizKick); }
  return p;
};
const AUDIO_HINT = 'MP3, M4A, AAC, FLAC, WAV, OGG, Opus, WebM';

// audio output + speed ----------------------------------------------
async function sinks() {
  if (!navigator.mediaDevices?.enumerateDevices || !audio.setSinkId) return [];
  try { return (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audiooutput' && d.deviceId !== 'default'); } catch { return []; }
}
async function fillSinks(sel) {
  const list = await sinks();
  if (!list.length) { sel.disabled = true; sel.title = 'This system does not expose output selection'; return; }
  list.forEach((d, i) => sel.append(new Option(d.label || `Output ${i + 1}`, d.deviceId, false, d.deviceId === S.settings.sinkId)));
}
async function setSink(id) {
  try {
    if (actx && actx.setSinkId) await actx.setSinkId(id || '');
    else await audio.setSinkId(id || '');
    set('sinkId', id || ''); toast('Audio output changed');
  } catch (e) { fail(e); }
}
function setSpeed(v) { set('speed', v); audio.playbackRate = v; renderPlayer(); }

// ---------------------------------------------------------------- search box + suggestions
const q = $('#q'), sug = $('#suggest');
let sugSel = -1, sugItems = [];
function closeSuggest() { sug.classList.remove('open'); sugSel = -1; }
function renderSuggest() {
  const v = q.value.trim();
  sugItems = [];
  let html = '';
  if (!v) {
    if (S.history.length) {
      html += `<div class="head">Recent<button data-clear>Clear</button></div>`;
      S.history.slice(0, 8).forEach(h => { sugItems.push({ kind: 'q', q: h }); html += `<div class="row" data-k="${sugItems.length - 1}">${icon('clock')}<span>${esc(h)}</span></div>`; });
    }
  } else {
    const r = localSearch(v);
    sugItems.push({ kind: 'q', q: v });
    html += `<div class="row" data-k="0">${icon('search')}<span>Search “${esc(v)}”</span></div>`;
    r.songs.slice(0, 4).forEach(t => { sugItems.push({ kind: 'track', id: t.id }); html += `<div class="row" data-k="${sugItems.length - 1}">${icon('music')}<span>${esc(t.title)}</span><small>${esc(t.artist)}</small></div>`; });
    r.artists.slice(0, 2).forEach(a => { sugItems.push({ kind: 'artist', key: a.key }); html += `<div class="row" data-k="${sugItems.length - 1}">${icon('user')}<span>${esc(a.name)}</span><small>Artist</small></div>`; });
    r.albums.slice(0, 2).forEach(a => { sugItems.push({ kind: 'album', key: a.key }); html += `<div class="row" data-k="${sugItems.length - 1}">${icon('disc')}<span>${esc(a.name)}</span><small>Album</small></div>`; });
  }
  sug.innerHTML = html;
  sug.classList.toggle('open', !!html);
  $$('.row', sug).forEach((r, i) => r.classList.toggle('sel', i === sugSel));
}
function pickSuggest(i) {
  const it = sugItems[i];
  if (!it) return;
  closeSuggest();
  if (it.kind === 'q') runSearch(it.q);
  if (it.kind === 'track') { addHistory(q.value); playList([it.id], 0, 'song'); }
  if (it.kind === 'artist') go('artist', it.key);
  if (it.kind === 'album') go('album', it.key);
  if (it.kind !== 'q') q.blur();
}
q.addEventListener('focus', renderSuggest);
q.addEventListener('input', debounce(() => {
  sugSel = -1; renderSuggest();
  // typing only updates the suggestions; Enter or the search button runs the search
  if (!q.value.trim() && S.searchQ) { S.searchQ = ''; if (S.route.v === 'search') { rerender(); requestAnimationFrame(() => q.focus()); } }
}, 120));
$('#q-go').onclick = () => { if (q.value.trim()) runSearch(q.value); else q.focus(); };
q.addEventListener('keydown', e => {
  const n = $$('.row', sug).length;
  if (e.key === 'ArrowDown') { e.preventDefault(); sugSel = Math.min(n - 1, sugSel + 1); renderSuggest(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); sugSel = Math.max(-1, sugSel - 1); renderSuggest(); }
  else if (e.key === 'Enter') { e.preventDefault(); if (sugSel >= 0) pickSuggest(sugSel); else if (q.value.trim()) runSearch(q.value); }
  else if (e.key === 'Escape') { closeSuggest(); q.blur(); }
});
sug.addEventListener('mousedown', e => {
  e.preventDefault();
  if (e.target.closest('[data-clear]')) { S.history = []; invoke('state_set', { key: 'search_history', value: '[]' }); renderSuggest(); return; }
  const r = e.target.closest('[data-k]');
  if (r) pickSuggest(Number(r.dataset.k));
});
q.addEventListener('blur', () => setTimeout(closeSuggest, 120));

// ---------------------------------------------------------------- wiring
function wireChrome() {
  const drag = e => { if (e.button === 0 && !e.target.closest('button, input')) { if (e.detail === 2) invoke('win_toggle_max'); else invoke('win_drag'); } };
  $('#drag').addEventListener('mousedown', drag);
  $('#brand').addEventListener('mousedown', drag);
  $('#top').addEventListener('mousedown', e => { if (e.target === $('#top')) drag(e); });
  $('#w-min').onclick = () => invoke('win_minimize');
  $('#w-max').onclick = () => invoke('win_toggle_max');
  $('#w-close').onclick = () => { saveQueueNow(); invoke('win_close'); };
  document.addEventListener('click', e => { const g = e.target.closest('[data-go]'); if (g) go(g.dataset.go); });

  $('#b-play').onclick = togglePlay;
  $('#b-next').onclick = () => next();
  $('#b-prev').onclick = prev;
  $('#b-shuffle').onclick = toggleShuffle;
  $('#b-repeat').onclick = cycleRepeat;
  $('#b-fav').onclick = () => { const t = cur(); if (t) { toggleFav(t.id); $('#b-fav').classList.add('heart-pop'); setTimeout(() => $('#b-fav').classList.remove('heart-pop'), 400); } };
  $('#b-queue').onclick = () => go('queue');
  $('#b-collapse').onclick = () => setCollapsed(true);
  $('#b-mini').onclick = () => openMini().catch(fail);
  // mini bar (shown when the player panel is hidden)
  const mb = $('#mini-bar');
  $('#mb-play').onclick = togglePlay;
  $('#mb-next').onclick = () => next();
  $('#mb-prev').onclick = prev;
  $('#mb-fav').onclick = () => { const t = cur(); if (t) toggleFav(t.id); };
  $('#mb-mute').onclick = toggleMute;
  $('#mb-vol').oninput = e => setVolume(e.target.value / 100);

  $('#mb-shuffle').onclick = () => { toggleShuffle(); renderPlayer(); };
  $('#mb-repeat').onclick = () => { cycleRepeat(); renderPlayer(); };
  // the rarer controls live in one menu so the bar stays calm
  $('#mb-more').onclick = e => {
    const r = e.currentTarget.getBoundingClientRect(), st = SLEEP_STEPS[sleep.i];
    const nextSleep = SLEEP_STEPS[(sleep.i + 1) % SLEEP_STEPS.length];
    menu(r.right - 230, r.top - 8, [
      { icon: 'lyrics', text: 'Full-screen lyrics', run: () => toggleLyricsFull() },
      { icon: 'disc', text: 'Turntable view', run: () => go('now') },
      '-',
      { icon: 'moon', text: st === 'off' ? 'Sleep timer: 15 min' : `Sleep timer: ${nextSleep === 'off' ? 'turn off' : nextSleep === 'end' ? 'end of this song' : nextSleep + ' min'}`, run: () => { setSleep(nextSleep); toast($('#mb-more').dataset.sleep); } },
      '-',
      { icon: 'expand', text: 'Expanded player', run: () => toggleMiniX() },
      { icon: 'popout', text: 'Floating mini player', run: () => openMini().catch(fail) },
      { icon: 'panel', text: 'Show the player panel', run: () => setCollapsed(false) },
    ]);
  };
  $('#mb-queue').onclick = () => go(S.route.v === 'queue' ? 'now' : 'queue');
  $('.mb-info', mb).onclick = () => go('now');
  $('.mb-prog', mb).onclick = e => {
    const t = cur(); if (!t) return;
    const r = e.currentTarget.getBoundingClientRect(), f = (e.clientX - r.left) / r.width;
    const d = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : t.dur / 1000;
    if (audio.src) audio.currentTime = f * d; else S.pendingStart = f * d;
    tick();
  };
  // expanded mini player
  const mx = $('#mini-x');
  $('#mx-play').onclick = togglePlay;
  $('#mx-next').onclick = () => next();
  $('#mx-prev').onclick = prev;
  $('#mx-shuffle').onclick = toggleShuffle;
  $('#mx-repeat').onclick = cycleRepeat;
  $('#mx-fav').onclick = () => { const t = cur(); if (t) toggleFav(t.id); };
  $('#mx-close').onclick = () => toggleMiniX(false);
  $('#mx-pop').onclick = () => { toggleMiniX(false); openMini().catch(fail); };
  $('#mx-queue').onclick = () => { toggleMiniX(false); go('queue'); };
  $('#mx-lyrics').onclick = () => { toggleMiniX(false); toggleLyricsFull(true); };
  $('#mx-speed').onclick = e => { const r = e.currentTarget.getBoundingClientRect(); menu(r.left, r.top - 290, [{ label: 'Playback speed' }, ...[0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map(v => ({ text: `${v}×`, on: S.settings.speed === v, run: () => setSpeed(v) }))]); };
  const xs = $('#mx-seek');
  xs.addEventListener('input', () => { mxSeeking = true; setRange(xs, xs.value / 1000); });
  xs.addEventListener('change', () => {
    mxSeeking = false; const t = cur(); if (!t) return;
    const d = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : t.dur / 1000;
    if (audio.src) audio.currentTime = xs.value / 1000 * d; else S.pendingStart = xs.value / 1000 * d;
    userScrolledAt = 0;
  });
  $('.mx-drag', mx).addEventListener('mousedown', e => {
    if (e.button !== 0 || e.target.closest('button')) return;
    const r = mx.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
    const move = ev => { mx.style.left = `${Math.max(8, Math.min(innerWidth - r.width - 8, ev.clientX - dx))}px`; mx.style.top = `${Math.max(8, Math.min(innerHeight - r.height - 8, ev.clientY - dy))}px`; mx.style.right = mx.style.bottom = 'auto'; };
    const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); };
    document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
  });
  $('#np-artist').onclick = () => { const t = cur(); if (t && t.artist) go('artist', (t.album_artist || t.artist).trim().toLowerCase()); };
  $('#b-speed').onclick = e => {
    const r = e.currentTarget.getBoundingClientRect();
    menu(r.left, r.top - 290, [{ label: 'Playback speed' }, ...[0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map(v => ({ text: `${v}×`, on: S.settings.speed === v, run: () => setSpeed(v) }))]);
  };
  $('#b-out').onclick = async e => {
    const r = e.currentTarget.getBoundingClientRect();
    const list = await sinks();
    if (!list.length) { toast('This system does not expose audio output selection', true); return; }
    menu(r.left, r.top - 60 - list.length * 36, [{ label: 'Audio output' }, { text: 'System default', on: !S.settings.sinkId, run: () => setSink('') }, ...list.map((d, i) => ({ text: d.label || `Output ${i + 1}`, on: S.settings.sinkId === d.deviceId, run: () => setSink(d.deviceId) }))]);
  };
  const vol = $('#vol');
  vol.oninput = () => setVolume(vol.value / 100);
  $('#b-mute').onclick = toggleMute;
  const seek = $('#seek');
  seek.addEventListener('input', () => {
    seeking = true;
    const t = cur(); if (!t) return;
    const d = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : t.dur / 1000;
    setRange(seek, seek.value / 1000);
    $('#t-cur').textContent = fmt(seek.value / 1000 * d * 1000);
  });
  seek.addEventListener('change', () => {
    const t = cur(); seeking = false; if (!t) return;
    const d = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : t.dur / 1000;
    const at = seek.value / 1000 * d;
    if (audio.src) audio.currentTime = at; else S.pendingStart = at;
    userScrolledAt = 0;
  });

  audio.addEventListener('timeupdate', tick);
  audio.addEventListener('durationchange', tick);
  audio.addEventListener('play', () => { if (actx) actx.resume().catch(() => {}); renderPlayer(); rerenderLists(); vizKick(); });
  audio.addEventListener('loadedmetadata', () => vizKick());
  audio.addEventListener('pause', () => { renderPlayer(); rerenderLists(); saveQueueNow(); });
  audio.addEventListener('ended', () => { resetLyricsView(); next(true); });
  audio.addEventListener('error', () => {
    const t = cur();
    if (!t || !audio.src) return;
    const code = audio.error ? audio.error.code : 0, token = S.loadToken;
    const said = why => { if (token === S.loadToken) toast(`Couldn't play “${t.title}”${why}`, true); };
    if (t.kind === 'file') invoke('media_check', { path: t.path }).then(r => said(r ? `: ${r}` : ': the audio engine could not decode it')).catch(() => said(''));
    else { said(code === 4 ? ': the stream is not available right now' : ''); checkNet(); }
    if (S.qi + 1 < S.queue.length) setTimeout(() => { if (token === S.loadToken) next(); }, 1200);
  });
  setInterval(() => { if (!audio.paused) saveQueue(); }, NATIVE ? 15000 : 5000);
  if (NATIVE) wireNative();

  if (!NATIVE && 'mediaSession' in navigator) {
    const ms = navigator.mediaSession;
    ms.setActionHandler('play', togglePlay);
    ms.setActionHandler('pause', togglePlay);
    ms.setActionHandler('nexttrack', () => next());
    ms.setActionHandler('previoustrack', prev);
    try { ms.setActionHandler('seekto', d => { audio.currentTime = d.seekTime; }); } catch { }
  }

  document.addEventListener('keydown', e => {
    const typing = e.target.closest('input, select, textarea');
    if (e.ctrlKey && e.key.toLowerCase() === 'f') { e.preventDefault(); q.focus(); q.select(); return; }
    if (typing || document.querySelector('.scrim')) return;
    if (e.key === ' ') { e.preventDefault(); togglePlay(); }
    else if (e.ctrlKey && e.key === 'ArrowRight') next();
    else if (e.ctrlKey && e.key === 'ArrowLeft') prev();
    else if (e.key === 'ArrowRight' && audio.src) audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 5);
    else if (e.key === 'ArrowLeft' && audio.src) audio.currentTime = Math.max(0, audio.currentTime - 5);
    else if (e.key.toLowerCase() === 'm') toggleMute();
    else if (e.key.toLowerCase() === 'l' && !e.ctrlKey) toggleLyricsFull();
    else if (e.key === 'Escape') { if ($('#lyr-full')) toggleLyricsFull(false); else if (!$('#mini-x').hidden) toggleMiniX(false); else closeMenu(); }
    else if (e.altKey && e.key === 'ArrowLeft') goBack();
  });
  document.addEventListener('mouseup', e => { if (e.button === 3) goBack(); });
  document.addEventListener('contextmenu', e => { if (!e.target.closest('input, textarea')) e.preventDefault(); });
  window.addEventListener('beforeunload', saveQueueNow);
  // files dropped on the window: audio joins the library, anything else goes to Universal import
  T.event.listen('tauri://drag-drop', e => {
    const paths = (e.payload && e.payload.paths) || [];
    if (!paths.length) return;
    const audioExt = /\.(mp3|m4a|aac|flac|wav|ogg|oga|opus|webm|wma|aiff?|alac|ape|mka)$/i;
    const songs = paths.filter(p => audioExt.test(p)), other = paths.filter(p => !audioExt.test(p));
    if (songs.length) invoke('library_import_files', { paths: songs, preferTags: S.settings.preferTags }).then(async r => { await reloadLibrary(); rerender(); toast(`Imported ${plural(r.added, 'song')}`); showImportReport(r); }).catch(fail);
    if (other.length) importFiles(other);
  });
  T.event.listen('mini-ctl', e => onMiniCommand(e.payload || {}));
  // the mini player was dragged and snapped to a corner: that corner (and monitor) is its place now
  T.event.listen('mini-anchor', e => {
    const [corner, monitor] = e.payload || [];
    if (!S.settings.miniRemember || !corner) return;
    S.settings.miniCorner = corner; S.settings.miniMonitor = monitor || ''; saveSettings();
    $$('[data-minicorner]').forEach(b => { const on = b.dataset.minicorner === corner; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
  });
  applyMiniButtons();
  T.event.listen('import', e => updateMatchProgress(e.payload));
}
function saveQueueNow() {
  invoke('state_set', { key: 'queue', value: JSON.stringify({ ids: S.queue, auto: S.queue.filter(id => S.auto.has(id)), manual: S.queue.filter(id => S.manual.has(id)), mode: S.qmode, qi: S.qi, pos: audio.src ? audio.currentTime : S.pendingStart }) }).catch(() => {});
}

/** Real startup steps drive the loading screen; it leaves as soon as the library is ready. */
function bootStep(frac, text) { const b = $('#boot'); if (!b) return; $('.bar i', b).style.width = `${Math.round(frac * 100)}%`; $('.st', b).textContent = text; }
function bootDone() { const b = $('#boot'); if (!b) return; b.classList.add('done'); setTimeout(() => b.remove(), 600); }
window.addEventListener('error', e => { const b = $('#boot'); if (b && !b.classList.contains('done')) { $('.err', b).textContent = `Startup problem: ${e.message}`; setTimeout(bootDone, 2500); } });
async function init() {
  bootStep(0.1, 'Starting');
  hydrate();
  wireChrome();
  setRange($('#mb-vol'), DEF.volume);
  try {
    const raw = await invoke('state_get', { key: 'settings' });
    if (raw) {
      const saved = JSON.parse(raw);
      S.settings = { ...DEF, ...saved };
      // before 2.8 the volume was a plain gain (20 % was −14 dB): keep the same loudness on the new curve
      if (!saved.volCurve) S.settings.volume = FrostAudio.volumeFromGain(S.settings.volume);
      if (!Array.isArray(S.settings.dspEq) || S.settings.dspEq.length !== 10 || !S.settings.dspEq.every(Number.isFinite)) S.settings.dspEq = DEF.dspEq.slice();
      // 2.10 look settings: the old accent swatch becomes a palette (or a custom colour), the old
      // "Dynamic background" switch becomes Background effects, and the retired Artwork pulse style becomes Crystal
      if (!('palette' in saved)) {
        const acc = saved.accent || 'ice', map = { ice: 'frost', aurora: 'aurora', mint: 'borealis' };
        if (map[acc]) S.settings.palette = map[acc]; else if (ACCENTS[acc]) { S.settings.palette = 'custom'; S.settings.accentCustom = ACCENTS[acc]; }
        if ('dynamicBg' in saved) { S.settings.bgFx = !!saved.dynamicBg; S.settings.dynColors = !!saved.dynamicBg; }
      }
      S.settings.vizMode = FrostViz.modeOf(S.settings.vizMode);
    }
    set('volCurve', 2);
  } catch { }
  // 2.6 layout: once, move to the side rail and the full-width player bar (both can be changed back in Settings)
  if (!S.settings.ui26) { S.settings.playerCollapsed = true; S.settings.navPos = 'side'; set('ui26', true); }
  applyAppearance();
  $('#app').classList.toggle('collapsed', MOBILE || !!S.settings.playerCollapsed);
  if (S.settings.libSortSaved) S.libSort = S.settings.libSortSaved;
  bootStep(0.3, 'Reading settings');
  S.info = await invoke('app_info').catch(() => ({}));
  if (S.info.recovered) infoBox('Your library was repaired', `<p>The library file couldn't be read, so Frost started a fresh one. The old file was kept here, untouched:</p><p class="faint" style="word-break:break-all">${esc(S.info.recovered)}</p><p>Your music files were not changed. Rescan your music folders to rebuild the library.</p>`);
  // a phone has one place for them, and iOS moves it with every update
  if (MOBILE) { const d = `${S.info.data_dir}/Downloads`; if (S.info.data_dir && S.settings.downloadDir !== d) set('downloadDir', d); }
  else if (!S.settings.downloadDir) set('downloadDir', (S.info.music_dir || S.info.data_dir || '') + '\\Frost Downloads');
  S.audioBase = new URLSearchParams(location.search).get('audio') || await invoke('audio_base').catch(() => '');
  try { S.history = JSON.parse(await invoke('state_get', { key: 'search_history' }) || '[]'); } catch { }
  bootStep(0.55, 'Loading your library');
  await reloadLibrary().catch(fail);
  bootStep(0.85, 'Restoring your queue');
  applyVolume();
  setRange($('#vol'), S.settings.volume);
  setRange($('#mb-vol'), S.settings.volume);
  audio.playbackRate = S.settings.speed;
  if (S.settings.sinkId && audio.setSinkId && !actx) audio.setSinkId(S.settings.sinkId).catch(() => set('sinkId', ''));
  if (S.settings.resume) {
    try {
      const qs = JSON.parse(await invoke('state_get', { key: 'queue' }) || 'null');
      if (qs && Array.isArray(qs.ids)) {
        const curId = qs.ids[qs.qi];
        S.queue = qs.ids.filter(id => S.tracks.has(id));
        S.auto = new Set((qs.auto || []).filter(id => S.queue.includes(id)));
        S.manual = new Set((qs.manual || []).filter(id => S.queue.includes(id)));
        // queues saved before 2.9 had no mode: one autoplay entry means it was a single song
        S.qmode = qs.mode === 'song' || qs.mode === 'list' ? qs.mode : S.auto.size ? 'song' : 'list';
        S.qi = S.queue.indexOf(curId);
        if (S.qi < 0 && S.queue.length) S.qi = 0;
        S.pendingStart = S.qi >= 0 && S.queue[S.qi] === curId ? Number(qs.pos) || 0 : 0;
      }
    } catch { }
  }
  if (NATIVE) {
    // Android may have rebuilt the page while the music kept playing: carry on with that song
    const k = await audio.adopt(), i = k ? FrostNative.locate(S.queue, S.qi, k) : -1;
    if (i >= 0) { S.qi = i; S.pendingStart = 0; audio.dataset.id = String(S.queue[i]); }
  }
  renderPlayer(); tick();
  try { for (const j of await invoke('dl_list')) S.jobs.set(j.id, j); } catch { }
  invoke('dl_limit', { n: S.settings.dlConcurrent }).catch(() => {});
  T.event.listen('dl', e => onJob(e.payload));
  T.event.listen('offline', e => { offlineChanged(); if (e.payload === 0) offlineReport(); });
  S.offLists = new Set(await invoke('offline_lists').catch(() => []));
  S.thumbs = new Map(Object.entries(await invoke('thumbs_cached').catch(() => ({}))));
  T.event.listen('thumb', e => S.thumbs.set(e.payload[0], e.payload[1]));
  T.event.listen('scan', e => { const { done, total } = e.payload; progress(total ? done / total : 0.05); });
  go('home', null, false);
  bootStep(1, 'Ready'); bootDone();
  addEventListener('online', () => checkNet()); addEventListener('offline', () => checkNet());
  if (MOBILE) document.addEventListener('visibilitychange', () => { if (!document.hidden) checkNet(); });
  checkNet();
  setTimeout(autoUpdate, 12000); setInterval(autoUpdate, 6 * 3600e3);
  if (MOBILE) { mobileReady(); if (S.settings.autoScan && S.settings.musicDirs.length) scan(S.settings.musicDirs, true); return; }
  if (S.settings.startMax) T.window.getCurrentWindow().maximize().catch(() => {});
  // one place decides whether the window can be seen: the visualizer, word-synced lyrics and snowfall all ask offScreen()
  { const mw = T.window.getCurrentWindow(), onWin = async () => {
    const was = winMin; winMin = await mw.isMinimized().catch(() => false);
    winHidden = !(await mw.isVisible().catch(() => true));
    if (winMin && !was && S.settings.miniOnMinimize && S.settings.miniEnabled && !miniOpen && cur() && !audio.paused) { miniAuto = true; openMini(true).catch(() => { miniAuto = false; }); }
    if (!winMin && was && miniAuto && miniOpen) { miniAuto = false; T.event.emitTo('mini', 'mini-close', true).catch(() => {}); }
    if (!offScreen()) { vizKick(); resumeLyricSync(); }
    if (typeof snowSync === 'function') snowSync();
  }; mw.onResized(onWin).catch(() => {}); mw.onFocusChanged(onWin).catch(() => {}); }
  if (S.settings.autoScan && S.settings.musicDirs.length) scan(S.settings.musicDirs, true);
}
