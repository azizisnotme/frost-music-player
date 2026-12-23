'use strict';
/* Universal import: link, file, paste or folder → analyse (Rust detects the format) → match every
   track against the library and the stream catalogue → preview with confidence → confirm.
   Nothing is added until the user confirms, and no match is used without being shown. */

const SURE = 0.8, MAYBE = 0.55;
// how: what the provider actually supports; `tested` marks link readers verified against the live service
const PROVIDERS = [
  { id: 'deezer', name: 'Deezer', color: '#a238ff', how: 'link', tested: true, tab: 'link', tip: 'Paste a public playlist or album link (deezer.com/… or link.deezer.com/…).' },
  { id: 'youtube', name: 'YouTube', color: '#ff3d3d', how: 'link', tested: true, tab: 'link', tip: 'Paste a public or unlisted playlist link.' },
  { id: 'youtube-music', name: 'YouTube Music', color: '#ff4e45', how: 'link', tested: true, tab: 'link', tip: 'Paste a playlist link, or drop the playlists CSV from Google Takeout (YouTube and YouTube Music › playlists).' },
  { id: 'soundcloud', name: 'SoundCloud', color: '#ff7a1a', how: 'link', tested: true, tab: 'link', tip: 'Paste a public set (playlist) link. Large sets take a moment: SoundCloud is read one track at a time.' },
  { id: 'bandcamp', name: 'Bandcamp', color: '#2fa3c4', how: 'link', tested: true, tab: 'link', tip: 'Paste an album link.' },
  { id: 'spotify', name: 'Spotify', color: '#1ed760', how: 'signin', tab: 'link', tip: 'Spotify only shares playlists with apps registered on its developer platform. Sign in with a Spotify app of your own (its Client ID, see the Link tab) and paste playlist or album links; or request your data at spotify.com/account/privacy and drop Playlist1.json, or drop a CSV made by a playlist exporter.' },
  { id: 'transfer', name: 'Soundiiz / TuneMyMusic', color: '#38bdf8', how: 'csv', tab: 'file', tip: 'Export the playlist as CSV from Soundiiz or TuneMyMusic and drop it here: Frost reads the title, artist, album, duration, ISRC and playlist-name columns.' },
  { id: 'apple-music', name: 'Apple Music / iTunes', color: '#fa2d48', how: 'export', tab: 'file', tip: 'In Music or iTunes on a computer: select the playlist, then File › Library › Export Playlist… as XML or Unicode Text, and drop the file here. A whole Library.xml works too.' },
  { id: 'liner', name: 'Liner', color: '#f472b6', how: 'paste', tab: 'paste', tip: 'Liner has no documented playlist export. Its playlists come from public Spotify, Apple Music, Deezer, SoundCloud and YouTube links: paste the original Deezer, YouTube or SoundCloud link here (Spotify and Apple Music need their export files, see those entries), or copy the track names from Liner and paste them.' },
  { id: 'tidal', name: 'TIDAL', color: '#d9e7ff', how: 'csv', tab: 'file', tip: 'Export the playlist to CSV with a playlist transfer service, or select the tracks in TIDAL, copy them and paste here.' },
  { id: 'amazon', name: 'Amazon Music', color: '#25d1da', how: 'csv', tab: 'file', tip: 'Export to CSV with a playlist transfer service, or copy the track names and paste them.' },
  { id: 'lastfm', name: 'Last.fm', color: '#e31b23', how: 'csv', tab: 'file', tip: 'Export loved tracks or scrobbles to CSV with a Last.fm export tool and drop the file here.' },
  { id: 'files', name: 'Playlist files', color: '#7dd3fc', how: 'file', tab: 'file', tip: 'M3U, M3U8, PLS, XSPF, CSV, TSV, JSON (including Frost exports) and plain text lists.' },
  { id: 'paste', name: 'Pasted track list', color: '#c4b5fd', how: 'paste', tab: 'paste', tip: 'One song per line: “Artist - Title”, “Title by Artist”, numbered lists, durations, tab-separated columns, YouTube links.' },
  { id: 'folder', name: 'Music folder', color: '#93c5fd', how: 'folder', tab: 'folder', tip: 'Adds a folder of audio files to the library and turns it into a playlist.' },
  { id: 'web', name: 'Other website', color: '#94a3b8', how: 'auto', tab: 'link', tip: 'Any page that publishes its track list in standard structured data (schema.org MusicPlaylist) or links a playlist file. Frost says so when it finds nothing.' },
];
const HOW = { link: 'Link', signin: 'Sign-in or export', export: 'Export file', csv: 'CSV or paste', file: 'File', paste: 'Paste', folder: 'Folder', auto: 'Auto-detect' };
const SRC_NAMES = { deezer: 'Deezer', youtube: 'YouTube', 'youtube-music': 'YouTube Music', soundcloud: 'SoundCloud', bandcamp: 'Bandcamp', spotify: 'Spotify', 'apple-music': 'Apple Music' };

const IMP0 = () => ({ stage: 'start', tab: 'link', url: '', text: '', provQ: '', provSel: '', parsed: [], pi: 0, rows: [], done: 0, total: 0, filter: 'all', dups: false, error: '', origin: null, doneSets: [] });
function imp() { if (!S.imp) S.imp = IMP0(); return S.imp; }
let impHistory = null;
async function loadHistory() { if (impHistory) return impHistory; try { impHistory = JSON.parse(await invoke('state_get', { key: 'imports' }) || '[]'); } catch { impHistory = []; } return impHistory; }
function saveHistory() { invoke('state_set', { key: 'imports', value: JSON.stringify(impHistory.slice(0, 100)) }).catch(() => {}); }

/** Entry points used elsewhere: Discover cards, drag-drop. */
function openImport(origin) { S.imp = IMP0(); go('import'); if (origin) analyze(origin); }
function importFiles(paths) { S.imp = IMP0(); go('import'); analyze({ kind: 'file', value: paths[0] }); if (paths.length > 1) toast('One playlist file at a time: the first one is open now', true); }

async function analyze(origin) {
  const st = imp();
  Object.assign(st, { stage: 'analyzing', error: '', origin, parsed: [], rows: [], doneSets: [] });
  rerenderIf('import');
  try {
    const parsed = await invoke('import_analyze', { kind: origin.kind, value: origin.value });
    if (S.imp !== st) return;
    st.parsed = parsed;
    const readable = parsed.filter(p => p.tracks.length);
    if (!readable.length) { st.stage = 'help'; rerenderIf('import'); return; }
    if (parsed.length > 1) { st.stage = 'pick'; rerenderIf('import'); return; }
    await matchSet(0);
  } catch (e) {
    if (S.imp !== st) return;
    st.stage = 'start'; st.error = String(e && e.message || e);
    record({ name: origin.kind === 'file' ? origin.value.split(/[\\/]/).pop() : origin.kind === 'url' ? origin.value : 'Pasted list', source: '', label: '', total: 0, imported: 0, status: 'failed', failed: [], warnings: [st.error], origin });
    rerenderIf('import');
  }
}
async function matchSet(i) {
  const st = imp(), p = st.parsed[i];
  Object.assign(st, { stage: 'matching', pi: i, rows: [], done: 0, total: p.tracks.length, filter: 'all', tally: null });
  openSession(st, p);
  rerenderIf('import');
  const ms = await invoke('import_match', { tracks: p.tracks }).catch(e => { toast(String(e), true); return null; });
  if (S.imp !== st) return;
  if (!ms) { st.stage = st.parsed.length > 1 ? 'pick' : 'start'; rerenderIf('import'); return; }
  const cancelled = ms.length < p.tracks.length || ms.some(m => m.status === 'none' && /^cancel/i.test(m.note || ''));
  st.rows = ms.map((m, k) => ({ m, include: m.status !== 'none', want: m.want && (m.want.title || m.want.artist || m.want.isrc) ? m.want : p.tracks[k] }));
  // anything the matcher didn't reach (cancelled) is listed as not matched, never dropped
  for (let k = ms.length; k < p.tracks.length; k++) st.rows.push({ m: { status: 'none', confidence: 0, candidates: [], note: 'cancelled' }, include: false, want: p.tracks[k] });
  st.cancelled = cancelled;
  await reloadLibrary();
  markDups(st);
  st.stage = 'preview';
  rerenderIf('import');
}
const keyOf = r => r.m.status === 'local' ? `l${r.m.lib_id}` : r.m.status === 'stream' ? `s${r.m.track.vid}` : null;
function markDups(st) {
  const seen = new Set();
  for (const r of st.rows) {
    const k = keyOf(r) || `w${norm(r.want.artist)}|${norm(r.want.title)}`;
    r.dup = seen.has(k); seen.add(k);
  }
}
function band(r) { return r.m.status === 'none' ? 'none' : r.m.confidence >= SURE ? 'high' : 'check'; }

function record(h) {
  loadHistory().then(list => {
    const origin = h.origin && h.origin.kind === 'text' && h.origin.value.length > 200000 ? null : h.origin;
    if (h.replaces) { const k = list.findIndex(x => x.id === h.replaces); if (k >= 0) list.splice(k, 1); delete h.replaces; }
    list.unshift({ id: Date.now(), at: Date.now(), ...h, origin });
    saveHistory();
    rerenderIf('import');
  });
}

/** An import in progress is kept in the history as "Interrupted" until it is saved or dismissed, so
 *  closing Frost (or leaving the page) mid-way leaves a way back: Run again. */
function openSession(st, p) {
  if (st.retryOf) return;
  const id = st.histId || (st.histId = Date.now());
  loadHistory().then(list => {
    const k = list.findIndex(x => x.id === id); if (k >= 0) list.splice(k, 1);
    const origin = st.origin && st.origin.kind === 'text' && st.origin.value.length > 200000 ? null : st.origin;
    list.unshift({ id, at: Date.now(), name: p.name || 'Playlist', source: p.source, label: p.label, total: p.tracks.length, imported: 0, status: 'interrupted', failed: [], warnings: [], origin });
    saveHistory();
  });
}
function closeSession(st) {
  if (!st.histId) return;
  const id = st.histId; st.histId = null;
  loadHistory().then(list => { const k = list.findIndex(x => x.id === id); if (k >= 0) { list.splice(k, 1); saveHistory(); } });
}
const isRetry = r => r.m.status === 'none' && /^(search failed|cancel)/i.test(r.m.note || '');
/** Matches the failed and unchecked rows again, in place: order, choices and the rest are kept. */
async function retryRows(st) {
  const idx = st.rows.map((r, i) => isRetry(r) ? i : -1).filter(i => i >= 0);
  if (!idx.length) return;
  const back = { filter: st.filter };
  Object.assign(st, { stage: 'matching', done: 0, total: idx.length, tally: null });
  rerenderIf('import');
  const ms = await invoke('import_match', { tracks: idx.map(i => st.rows[i].want) }).catch(e => { toast(String(e), true); return null; });
  if (S.imp !== st) return;
  (ms || []).forEach((m, k) => { const r = st.rows[idx[k]]; r.m = m; r.include = m.status !== 'none'; r.manual = false; });
  st.cancelled = st.rows.some(r => r.m.status === 'none' && /^cancel/i.test(r.m.note || ''));
  await reloadLibrary();
  markDups(st);
  Object.assign(st, back, { stage: 'preview' });
  rerenderIf('import');
}
/** Same name as a playlist that exists: a separate copy, or add the new songs to that playlist. */
function clashChoice(name) {
  return modal(`<h3>“${esc(name)}” already exists</h3><p>Frost never overwrites a playlist. Add the songs that aren't in it yet to the end of the existing one (its order and songs stay as they are), or create a separate copy.</p>
    <div class="btns"><button class="btn" data-x>Cancel</button><button class="btn" data-copy>Create a copy</button><button class="btn primary" data-merge>Add to existing</button></div>`, (m, done) => {
    $('[data-x]', m).onclick = () => done(null);
    $('[data-copy]', m).onclick = () => done('copy');
    $('[data-merge]', m).onclick = () => done('merge');
    $('[data-merge]', m).focus();
  });
}

async function confirmImport() {
  const st = imp(), p = st.parsed[st.pi];
  const name0 = (st.name ?? p.name ?? '').trim() || 'Imported playlist';
  if (st.retryOf) st.name = st.retryOf.name;
  const taken = new Set(S.playlists.map(x => x.name.toLowerCase()));
  const same = !st.retryOf && S.playlists.find(x => x.name.toLowerCase() === name0.toLowerCase());
  const how = same ? await clashChoice(same.name) : 'copy';
  if (!how) return;
  let name = name0, n = 2; while (how === 'copy' && taken.has(name.toLowerCase())) name = `${name0} (${n++})`;
  st.stage = 'saving'; rerenderIf('import');
  const ids = [], failed = [], seen = new Set();
  for (const r of st.rows) {
    if (!r.include || r.m.status === 'none') { if (r.m.status === 'none' || !r.include) failed.push({ title: r.want.title, artist: r.want.artist, album: r.want.album, dur: r.want.dur, isrc: r.want.isrc, skipped: r.m.status !== 'none' }); continue; }
    try {
      let id;
      if (r.m.status === 'local') id = r.m.lib_id;
      else {
        const sure = r.m.confidence >= SURE && !r.manual;
        const row = await remoteRow({ ...r.m.track, title: sure && r.want.title ? r.want.title : r.m.track.title, artist: sure && r.want.artist ? r.want.artist : r.m.track.artist });
        id = row.id;
      }
      if (!st.dups && seen.has(id)) continue;
      seen.add(id); ids.push(id);
    } catch (e) { failed.push({ title: r.want.title, artist: r.want.artist, error: String(e) }); }
  }
  try {
    // a retry of unmatched songs tops up the playlist it came from, when that still exists
    const into = st.retryOf ? S.playlists.find(x => x.id === st.retryOf.playlistId) : how === 'merge' ? same : null;
    if (into && ids.length) await invoke('playlist_set', { id: into.id, tracks: into.tracks.concat(ids.filter(i => !into.tracks.includes(i))) });
    const pid = into ? into.id : ids.length ? await invoke('playlist_create', { name, tracks: ids }) : null;
    S.playlists = await invoke('playlist_list');
    const missing = failed.filter(f => !f.skipped).length;
    if (into) name = into.name;
    record({ replaces: st.histId, name, source: p.source, label: p.label, total: p.tracks.length, imported: ids.length, status: !ids.length ? 'failed' : missing || st.cancelled ? 'partial' : 'done', failed, warnings: p.warnings, origin: st.origin, playlistId: pid });
    st.histId = null;
    st.doneSets.push(st.pi);
    if (st.parsed.length > 1 && st.doneSets.length < st.parsed.filter(x => x.tracks.length).length) { st.stage = 'pick'; toast(`Created “${name}” with ${plural(ids.length, 'song')}`); rerenderIf('import'); return; }
    S.imp = null;
    if (pid != null) { toast(into ? `Added ${plural(ids.filter(i => !into.tracks.includes(i)).length, 'new song')} to “${name}”` : `Created “${name}” with ${plural(ids.length, 'song')}`); go('playlist', pid); }
    else { toast('Nothing was imported', true); rerender(); }
  } catch (e) { st.stage = 'preview'; fail(e); rerenderIf('import'); }
}

async function retryHistory(h, failedOnly) {
  if (!failedOnly) {
    if (!h.origin) { toast('This import has no saved source to retry', true); return; }
    S.imp = IMP0(); if (h.status === 'interrupted') S.imp.histId = h.id;   // resuming takes over its own entry
    go('import'); analyze(h.origin); return;
  }
  const tracks = h.failed.filter(f => !f.skipped).map(f => ({ title: f.title || '', artist: f.artist || '', album: f.album || '', dur: f.dur || 0, isrc: f.isrc || '' }));
  if (!tracks.length) return;
  S.imp = IMP0();
  const st = imp();
  st.origin = h.origin; st.parsed = [{ name: h.name, source: h.source, label: `${h.label || 'Import'} · retry of unmatched songs`, art: '', tracks, warnings: [], help: '' }];
  st.retryOf = h;
  go('import');
  await matchSet(0);
}

// ---------------------------------------------------------------- view
VIEWS.import = () => {
  const st = imp();
  const p = page(`${S.back.length ? `<button class="back" data-back>${icon('back')}Back</button>` : ''}<div class="page-head"><div class="grow"><h1><span class="grad">Universal import</span></h1>
    <p class="lead" style="margin:0">Bring playlists from other music apps. Frost reads the list, finds each song, and shows you every match before anything is added.</p></div></div><div id="imp-body"></div>`);
  p.addEventListener('click', e => { if (e.target.closest('[data-back]')) { if (st.stage === 'matching') invoke('import_cancel'); goBack(); } });
  const body = $('#imp-body', p);
  const stage = { start: startView, analyzing: busyView, matching: busyView, saving: busyView, help: helpView, pick: pickView, preview: previewView }[st.stage] || startView;
  body.append(stage(st));
  return p;
};

function startView(st) {
  const prov = PROVIDERS.find(x => x.id === st.provSel);
  const q = norm(st.provQ);
  const list = PROVIDERS.filter(x => (!MOBILE || x.id !== 'folder') && (!q || norm(x.name + ' ' + HOW[x.how]).includes(q)));
  const n = el(`<div><div class="imp">
    <div class="imp-main glass">
      <div class="seg imp-tabs">${[['link', 'link', 'Link'], ['file', 'file', 'File'], ['paste', 'lyrics', 'Paste'], ...(MOBILE ? [] : [['folder', 'folder', 'Folder']])].map(([k, ic, l]) => `<button data-tab="${k}" class="${st.tab === k ? 'on' : ''}">${icon(ic)}${l}</button>`).join('')}</div>
      ${st.error ? `<div class="note err" style="margin:12px 0 0">${esc(st.error)}</div>` : ''}
      <div class="imp-pane">${{
        link: `<label class="faint">Playlist or album link</label><div class="row"><input class="field" id="imp-url" placeholder="https://…" value="${esc(st.url)}" spellcheck="false"><button class="btn primary" data-go-url>${icon('search')}Read</button></div>
          <div class="detect" id="imp-detect">${detectLine(st.url)}</div><div id="imp-sp"></div>`,
        file: `<div class="drop" data-pick>${icon('import')}<b>${MOBILE ? 'Choose a playlist file' : 'Drop a playlist file anywhere in Frost'}</b><span class="faint">${MOBILE ? '' : 'or click to choose one: '}M3U, M3U8, PLS, XSPF, CSV, TSV, JSON, XML, TXT</span></div>`,
        paste: `<label class="faint">One song per line</label><textarea class="field" id="imp-text" rows="9" placeholder="Daft Punk - One More Time&#10;Bohemian Rhapsody by Queen&#10;1. Massive Attack – Teardrop 5:29&#10;https://youtu.be/…">${esc(st.text)}</textarea>
          <div class="row" style="justify-content:space-between"><span class="faint" id="imp-count">${plural(st.text.split('\n').filter(l => l.trim()).length, 'line')}</span><button class="btn primary" data-go-text>${icon('search')}Find these songs</button></div>`,
        folder: `<div class="drop" data-folder>${icon('folder')}<b>Choose a folder of music</b><span class="faint">Its audio files join your library (nothing is moved or copied) and become a playlist named after the folder.</span></div>`,
      }[st.tab]}</div>
      ${prov ? `<div class="prov-tip"><span class="mono" style="background:${prov.color}">${esc(prov.name[0])}</span><div><b>${esc(prov.name)}</b><p>${esc(prov.tip)}</p></div></div>` : ''}
    </div>
    <div class="imp-side">
      <div class="block-head" style="margin:0 0 8px"><h2 style="font-size:15px">Apps and formats</h2></div>
      <input class="field sm" id="imp-pq" placeholder="Find an app…" value="${esc(st.provQ)}" style="width:100%;margin-bottom:8px">
      <div class="provs">${list.map(x => `<button class="prov ${st.provSel === x.id ? 'on' : ''}" data-prov="${x.id}"><span class="mono" style="background:${x.color}">${esc(x.name[0])}</span><span class="pn">${esc(x.name)}</span><span class="how ${x.tested ? 'ok' : ''}" title="${x.tested ? 'Link reading tested against the live service' : ''}">${HOW[x.how]}${x.tested ? ' ✓' : ''}</span></button>`).join('') || '<div class="faint">No match. Try “Other website”, a file or paste.</div>'}</div>
      <p class="faint" style="font-size:11.5px;margin-top:10px">No passwords are ever asked for. Services without a public playlist API are imported from their own export files.</p>
    </div>
  </div>
  <div id="imp-hist"></div></div>`);
  n.addEventListener('click', async e => {
    const t = e.target.closest('[data-tab]'); if (t) { st.tab = t.dataset.tab; st.error = ''; rerender(); return; }
    const pv = e.target.closest('[data-prov]'); if (pv) { const x = PROVIDERS.find(z => z.id === pv.dataset.prov); st.provSel = x.id; st.tab = x.tab; rerender(); return; }
    if (e.target.closest('[data-go-url]')) goUrl();
    if (e.target.closest('[data-go-text]')) goText();
    if (e.target.closest('[data-pick]')) { const f = await pickPlaylists(); if (f && f.length) importFiles(f); }
    if (e.target.closest('[data-folder]')) importFolder();
  });
  const goUrl = () => { const v = $('#imp-url', n).value.trim(); st.url = v; if (!/^https?:\/\//i.test(v)) { st.error = 'Paste a full link starting with https://'; rerender(); return; } analyze({ kind: 'url', value: v }); };
  const goText = () => { const v = $('#imp-text', n).value; st.text = v; if (!v.trim()) return; analyze({ kind: 'text', value: v }); };
  const url = $('#imp-url', n);
  if (url) { url.onkeydown = e => { if (e.key === 'Enter') goUrl(); }; url.oninput = () => { st.url = url.value; $('#imp-detect', n).innerHTML = detectLine(url.value); spotifyPanel($('#imp-sp', n), st); }; url.onpaste = () => setTimeout(() => { st.url = url.value.trim(); spotifyPanel($('#imp-sp', n), st); if (/^https?:\/\/\S+$/i.test(st.url) && (spotifyOn || !/spotify\.(com|link)/i.test(st.url))) goUrl(); }, 0); }
  const ta = $('#imp-text', n);
  if (ta) ta.oninput = () => { st.text = ta.value; $('#imp-count', n).textContent = plural(ta.value.split('\n').filter(l => l.trim()).length, 'line'); };
  $('#imp-pq', n).oninput = debounce(e => { st.provQ = e.target.value; rerender(); refocus('imp-pq'); }, 150);
  historyBlock($('#imp-hist', n));
  const sp = $('#imp-sp', n);
  if (sp) spotifyPanel(sp, st);
  return n;
}
/** Spotify sign-in: shown on the Link tab once Spotify is chosen or a Spotify link is pasted. */
let spotifyOn = false;
function spotifyPanel(box, st) {
  const want = st.provSel === 'spotify' || /spotify\.(com|link)|^spotify:/i.test(st.url || '');
  invoke('spotify_status').then(on => {
    const changed = on !== spotifyOn; spotifyOn = on;
    if (changed) { const d = $('#imp-detect'); if (d) d.innerHTML = detectLine(st.url); }
    if (!box.isConnected) return;
    if (!want && !on) { box.innerHTML = ''; return; }
    box.innerHTML = on
      ? `<div class="sp-box"><span class="ok-dot"></span><span>Signed in to Spotify for this session: playlist and album links are read through Spotify.</span><span class="spacer"></span><button class="btn sm" data-sp-out>Sign out</button></div>`
      : `<div class="sp-box col"><b>Read Spotify links with your own Spotify app</b>
        <div class="row"><input class="field" id="sp-id" placeholder="Client ID (32 characters)" value="${esc(S.settings.spotifyClientId || '')}" spellcheck="false" autocomplete="off"><button class="btn primary" data-sp-in>Sign in with Spotify</button></div>
        <details><summary class="faint">How to get a Client ID</summary><ol class="faint">
          <li>Open developer.spotify.com/dashboard and create an app (Web API).</li>
          <li>Add the redirect URI <code>http://127.0.0.1:43219/callback</code>.</li>
          <li>Under User Management, add the Spotify account you'll sign in with. Spotify's Personal tier allows up to 5 accounts per app and needs Premium on the app owner's account.</li>
          <li>Copy the Client ID here and sign in. Sign-in happens on Spotify's own page: Frost never sees your password, needs no client secret, and forgets the sign-in when it closes.</li></ol>
          <p class="faint">Spotify doesn't share its own editorial or personalised playlists (Discover Weekly, Daily Mix…) with other apps: use your data export for those.</p></details></div>`;
    const inb = $('[data-sp-in]', box), outb = $('[data-sp-out]', box);
    if (inb) inb.onclick = async () => {
      const id = $('#sp-id', box).value.trim();
      if (/^[0-9a-f]{32}$/i.test(id)) { S.settings.spotifyClientId = id; saveSettings(); }
      inb.disabled = true; inb.textContent = 'Waiting for Spotify…';
      try { await invoke('spotify_connect', { clientId: id }); toast('Signed in to Spotify'); }
      catch (e) { toast(String(e && e.message || e), true); }
      rerenderIf('import');
    };
    if (outb) outb.onclick = async () => { await invoke('spotify_disconnect').catch(fail); rerenderIf('import'); };
  }).catch(() => {});
}
/** Client-side hint only; the backend decides for real. */
function detectLine(u) {
  u = (u || '').trim(); if (!u) return '<span class="faint">Paste a link: Frost works out which app it comes from.</span>';
  let host = ''; try { host = new URL(u).hostname.replace(/^www\./, ''); } catch { return '<span class="faint">That doesn\'t look like a link yet.</span>'; }
  const map = [[/deezer\.(com|page\.link)/, 'deezer'], [/music\.youtube\.com/, 'youtube-music'], [/(youtube\.com|youtu\.be)/, 'youtube'], [/soundcloud\.com/, 'soundcloud'], [/bandcamp\.com/, 'bandcamp'], [/spotify\.(com|link)/, 'spotify'], [/music\.apple\.com|itunes\.apple\.com/, 'apple-music'], [/tidal\.com/, 'tidal'], [/music\.amazon\./, 'amazon'], [/last\.fm/, 'lastfm']];
  const id = (map.find(([re]) => re.test(host)) || [])[1];
  const x = PROVIDERS.find(p => p.id === id);
  if (!x) return `<span class="faint">${esc(host)}: Frost will look for a track list on the page.</span>`;
  if (x.id === 'spotify') return spotifyOn ? '<span class="ok-dot"></span>Spotify link: Frost reads it through your Spotify sign-in.' : '<span class="warn-dot"></span>Spotify: sign in with your own Spotify app below to read this link, or import Spotify\'s export file.';
  return x.how === 'link' ? `<span class="ok-dot"></span>${esc(x.name)} link: Frost can read this directly.` : `<span class="warn-dot"></span>${esc(x.name)}: links can't be read by other apps. ${esc(x.tip)}`;
}
async function importFolder() {
  const dir = await invoke('pick_folder').catch(fail);
  if (!dir) return;
  const st = imp();
  st.stage = 'analyzing'; rerenderIf('import');
  try {
    await invoke('library_scan', { dirs: [dir], preferTags: S.settings.preferTags });
    await reloadLibrary();
    const sep = dir.endsWith('\\') || dir.endsWith('/') ? '' : (dir.includes('\\') ? '\\' : '/');
    const pre = (dir + sep).toLowerCase();
    const rows = S.all.filter(t => t.kind !== 'yt' && t.path.toLowerCase().startsWith(pre)).sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
    if (!rows.length) { st.stage = 'start'; st.error = 'No playable audio files were found in that folder.'; rerenderIf('import'); return; }
    st.origin = null;
    st.parsed = [{ name: dir.split(/[\\/]/).filter(Boolean).pop() || 'Folder', source: 'folder', label: 'Music folder', art: '', tracks: rows.map(t => ({ title: t.title, artist: t.artist, album: t.album, dur: t.dur, isrc: '', vid: '', path: t.path })), warnings: [], help: '' }];
    await matchSet(0);
  } catch (e) { st.stage = 'start'; st.error = String(e); rerenderIf('import'); }
}

function busyView(st) {
  const label = { analyzing: 'Reading the playlist…', matching: 'Finding your songs…', saving: 'Creating the playlist…' }[st.stage];
  const p = st.parsed[st.pi], frac = st.total ? st.done / st.total : 0;
  const n = el(`<div class="glass imp-busy">
    <div class="spinner"></div><h3>${label}</h3>
    ${st.stage === 'matching' ? `<p class="muted">${esc(p.name || 'Playlist')} · ${esc(p.label)}</p><div class="bar"><i style="width:${Math.round(frac * 100)}%"></i></div><div class="faint" id="imp-prog">${st.done} of ${st.total}</div><div class="stats imp-tally" id="imp-tally">${tallyHtml(st.tally)}</div>
      <p class="faint" style="font-size:12px">Each song is checked against your library first, then the streaming catalogue.</p><button class="btn" data-cancel>${icon('x')}Stop</button>` : ''}
    ${st.stage === 'analyzing' && st.origin && st.origin.kind === 'url' ? `<p class="faint">${esc(st.origin.value)}</p>` : ''}</div>`);
  n.addEventListener('click', e => { if (e.target.closest('[data-cancel]')) invoke('import_cancel'); });
  return n;
}
function tallyHtml(t) {
  t = t || { sure: 0, check: 0, none: 0, failed: 0 };
  return `<span class="s-high"><b>${t.sure}</b> matched</span><span class="s-check"><b>${t.check}</b> to check</span><span class="s-none"><b>${t.none}</b> not found</span><span><b>${t.failed}</b> failed or stopped</span>`;
}
function updateMatchProgress(t) {
  const st = S.imp; if (!st || st.stage !== 'matching') return;
  const { done, total } = t;
  st.done = done; st.total = total; st.tally = t;
  const tl = $('#imp-tally'); if (tl) tl.innerHTML = tallyHtml(t);
  const pr = $('#imp-prog'); if (!pr) return;
  pr.textContent = `${done} of ${total}`;
  const bar = $('.imp-busy .bar i'); if (bar) bar.style.width = `${Math.round(done / Math.max(1, total) * 100)}%`;
}

function helpView(st) {
  const p = st.parsed[0] || {};
  const n = el(`<div class="glass imp-help"><div class="prov-tip big"><span class="mono" style="background:${(PROVIDERS.find(x => x.id === p.source) || {}).color || '#94a3b8'}">${esc((p.label || '?')[0])}</span>
    <div><b>${esc(p.name || p.label || 'This link')}</b>${p.label ? `<div class="faint">${esc(p.label)}</div>` : ''}<p>${esc(p.help || 'No track list was found.')}</p>
    ${(p.warnings || []).map(w => `<div class="note">${esc(w)}</div>`).join('')}
    <div class="btns"><button class="btn primary" data-t="file">${icon('file')}Choose an export file</button><button class="btn" data-t="paste">${icon('lyrics')}Paste track names</button><button class="btn" data-t="back">Try another link</button></div></div></div></div>`);
  n.addEventListener('click', async e => {
    const t = e.target.closest('[data-t]')?.dataset.t; if (!t) return;
    st.stage = 'start'; st.tab = t === 'back' ? 'link' : t;
    if (t === 'file') { const f = await pickPlaylists(); if (f && f.length) { importFiles(f); return; } }
    rerender();
  });
  return n;
}

function pickView(st) {
  const n = el(`<div class="glass imp-pick"><h3>${plural(st.parsed.length, 'playlist')} found</h3><p class="muted">${esc(st.parsed[0].label)} · choose one to review and import. Come back here for the next.</p>
    <div class="pick-list">${st.parsed.map((p, i) => `<div class="pick ${st.doneSets.includes(i) ? 'done' : ''}"><div><b>${esc(p.name || 'Untitled')}</b><div class="faint">${p.tracks.length ? plural(p.tracks.length, 'song') : esc(p.help || 'No songs')}</div></div><span class="spacer"></span>
      ${st.doneSets.includes(i) ? `<span class="badge ok">Imported</span>` : p.tracks.length ? `<button class="btn sm primary" data-pk="${i}">Review</button>` : ''}</div>`).join('')}</div>
    <div class="btns"><button class="btn" data-pk-done>Done</button></div></div>`);
  n.addEventListener('click', e => {
    const b = e.target.closest('[data-pk]'); if (b) matchSet(Number(b.dataset.pk));
    if (e.target.closest('[data-pk-done]')) { S.imp = null; go('library'); }
  });
  return n;
}

function previewView(st) {
  const p = st.parsed[st.pi], rows = st.rows;
  const c = { high: 0, check: 0, none: 0, dup: 0, local: 0, stream: 0, retry: 0 };
  rows.forEach(r => { c[band(r)]++; if (r.dup) c.dup++; if (r.m.status === 'local') c.local++; if (r.m.status === 'stream') c.stream++; if (isRetry(r)) c.retry++; });
  const willAdd = rows.filter(r => r.include && r.m.status !== 'none' && (st.dups || !r.dup)).length;
  const art = p.art || rows.map(r => r.m.track && r.m.track.thumb || (r.m.lib_id != null && artOf(S.tracks.get(r.m.lib_id)))).find(Boolean) || '';
  const shown = rows.map((r, i) => [r, i]).filter(([r]) => st.filter === 'all' || (st.filter === 'dup' ? r.dup : st.filter === 'retry' ? isRetry(r) : band(r) === st.filter));
  const n = el(`<div class="imp-prev">
    <div class="hero chero glass" style="padding:18px">${art ? `<div class="hero-bg" style="background-image:url('${esc(artSize(art, 300))}')"></div>` : ''}
      <div class="cover">${art ? imgTag(art, 600) : icon('queue')}</div>
      <div style="min-width:0;position:relative;flex:1"><div class="kind">${esc(p.label)}</div>
        <input class="field title-edit" id="imp-name" value="${esc(st.name ?? p.name ?? '')}" placeholder="Playlist name" spellcheck="false">
        <div class="stats">
          <span><b>${rows.length}</b> songs</span><span class="s-high"><b>${c.high}</b> matched</span><span class="s-check"><b>${c.check}</b> to check</span><span class="s-none"><b>${c.none}</b> not found</span><span><b>${c.dup}</b> duplicates</span>
          <span class="faint">${c.local} from your library · ${c.stream} streamed</span></div>
        ${st.cancelled ? '<div class="note">Matching was stopped: the remaining songs are listed as not checked.</div>' : ''}
        ${c.retry ? `<div class="row" style="margin-top:8px"><button class="btn sm" data-retry>${icon('refresh')}Retry ${plural(c.retry, 'failed or unchecked song')}</button></div>` : ''}
        ${(p.warnings || []).length ? `<details class="warn"><summary>${plural(p.warnings.length, 'warning')}</summary>${p.warnings.map(w => `<div>${esc(w)}</div>`).join('')}</details>` : ''}
      </div></div>
    <div class="toolbar imp-tools"><div class="chips">${[['all', 'All', rows.length], ['high', 'Matched', c.high], ['check', 'To check', c.check], ['none', 'Not found', c.none], ['dup', 'Duplicates', c.dup], ['retry', 'Failed', c.retry]].map(([k, l, k2]) => `<button class="chip ${st.filter === k ? 'on' : ''}" data-f="${k}">${l}<small>${k2}</small></button>`).join('')}</div>
      <span class="spacer"></span><label class="check"><input type="checkbox" id="imp-dups" ${st.dups ? 'checked' : ''}>Keep duplicates</label></div>
    <div class="imp-rows">${shown.map(([r, i]) => impRow(r, i)).join('') || '<div class="note">Nothing in this group.</div>'}</div>
    <div class="imp-foot glass"><span class="muted">${plural(willAdd, 'song')} will be added${c.none ? ` · ${c.none} not found ${c.none === 1 ? 'is' : 'are'} kept in the import history for a retry` : ''}</span><span class="spacer"></span>
      <button class="btn" data-x>Cancel</button><button class="btn primary" data-ok ${willAdd ? '' : 'disabled'}>${icon('check')}Import playlist</button></div></div>`);
  n.addEventListener('click', e => {
    const f = e.target.closest('[data-f]'); if (f) { st.filter = f.dataset.f; rerender(); return; }
    if (e.target.closest('[data-ok]')) { st.name = $('#imp-name', n).value; confirmImport(); return; }
    if (e.target.closest('[data-x]')) { closeSession(st); S.imp = null; rerender(); return; }
    if (e.target.closest('[data-retry]')) { retryRows(st); return; }
    const row = e.target.closest('[data-r]'); if (!row) return;
    const r = rows[Number(row.dataset.r)];
    if (e.target.closest('[data-inc]')) { r.include = e.target.closest('[data-inc]').checked; rerender(); return; }
    if (e.target.closest('[data-fix]')) { resolveRow(r); return; }
    if (e.target.closest('[data-prev]')) previewMatch(r);
  });
  $('#imp-dups', n).onchange = e => { st.dups = e.target.checked; rerender(); };
  $('#imp-name', n).oninput = e => { st.name = e.target.value; };
  return n;
}
function matchInfo(r) {
  const m = r.m;
  if (m.status === 'local') { const t = S.tracks.get(m.lib_id); return t ? { art: artOf(t), title: t.title, artist: t.artist, dur: t.dur, where: m.note === 'file' ? 'File on disk' : 'Your library' } : null; }
  if (m.status === 'stream') return { art: m.track.thumb, title: m.track.title, artist: m.track.artist, dur: m.track.dur, where: 'Stream' };
  return null;
}
function impRow(r, i) {
  const b = band(r), x = matchInfo(r), w = r.want;
  const badge = { high: `<span class="conf high" title="Confidence ${Math.round(r.m.confidence * 100)}%">${icon('check')}${Math.round(r.m.confidence * 100)}%</span>`, check: `<span class="conf check" title="Close but not certain: check it${r.m.note ? ` (${esc(r.m.note)})` : ''}">${Math.round(r.m.confidence * 100)}% · check</span>`, none: `<span class="conf none">Not found</span>` }[b];
  return `<div class="ir ${b} ${r.include ? '' : 'off'}" data-r="${i}">
    <input type="checkbox" data-inc ${r.include ? 'checked' : ''} ${r.m.status === 'none' ? 'disabled' : ''} title="Include">
    <span class="irn">${i + 1}</span>
    <div class="irw"><div class="tt">${esc(w.title || '(no title)')}</div><div class="ta">${esc(w.artist || '')}${w.album ? ` · ${esc(w.album)}` : ''}${w.dur ? ` · ${fmt(w.dur)}` : ''}</div></div>
    <span class="arrow">${icon('next')}</span>
    ${x ? `<div class="irm" data-prev title="Play a preview"><div class="th">${x.art ? `<img src="${esc(x.art)}" alt="" loading="lazy">` : icon('music')}</div><div style="min-width:0"><div class="tt">${esc(x.title)}</div><div class="ta">${esc(x.artist)} · ${x.dur ? fmt(x.dur) : ''} · ${x.where}${r.manual ? ' · chosen by you' : ''}</div></div></div>` : `<div class="irm empty faint" title="${esc(r.m.note || '')}">${/^cancel/i.test(r.m.note || '') ? 'Not checked' : r.m.note ? esc(r.m.note) : 'No version found'}</div>`}
    ${badge}${r.dup ? '<span class="conf dup">Duplicate</span>' : ''}
    <button class="btn sm" data-fix>${r.m.status === 'none' ? 'Search' : 'Change'}</button></div>`;
}
async function previewMatch(r) {
  try {
    if (r.m.status === 'local') { playList([r.m.lib_id], 0); return; }
    if (r.m.status === 'stream') { const row = await remoteRow(r.m.track); playList([row.id], 0); }
  } catch (e) { fail(e); }
}
/** Manual resolution: the matcher's runners-up, a search box, or leave it out. */
function resolveRow(r) {
  const st = imp();
  const w = r.want;
  let results = r.m.candidates.map(c => ({ ...c.track, score: c.score }));
  const html = () => `<h3>Choose a version</h3><p class="muted">${esc(w.title)}${w.artist ? ` · ${esc(w.artist)}` : ''}${w.dur ? ` · ${fmt(w.dur)}` : ''}</p>
    <div class="row"><input class="field" id="rs-q" value="${esc(`${w.artist} ${w.title}`.trim())}" spellcheck="false"><button class="btn" data-rs-go>${icon('search')}Search</button></div>
    <div class="rs-list">${results.length ? results.map((t, i) => `<button class="rs" data-rs="${i}"><div class="th">${t.thumb ? `<img src="${esc(t.thumb)}" alt="">` : ''}</div><div style="min-width:0;text-align:left"><div class="tt">${esc(t.title)}</div><div class="ta">${esc(t.artist)} · ${fmt(t.dur)}</div></div>${t.score != null ? `<span class="faint">${Math.round(t.score * 100)}%</span>` : ''}</button>`).join('') : '<div class="faint" style="padding:10px">No candidates. Search for it above.</div>'}</div>
    <div class="btns"><button class="btn" data-rs-skip>Leave it out</button><button class="btn" data-rs-x>Cancel</button></div>`;
  modal(html(), (m, done) => {
    const wire = () => {
      const q = $('#rs-q', m);
      const search = async () => { const v = q.value.trim(); if (!v) return; $('.rs-list', m).innerHTML = '<div class="skeleton" style="height:48px"></div>'; try { results = (await invoke('music_search', { query: v })).slice(0, 12).map(t => ({ ...t, score: null })); } catch (e) { results = []; toast(String(e), true); } m.innerHTML = html(); wire(); };
      q.onkeydown = e => { if (e.key === 'Enter') search(); };
      $('[data-rs-go]', m).onclick = search;
      $('[data-rs-x]', m).onclick = () => done(null);
      $('[data-rs-skip]', m).onclick = () => { r.include = false; done(true); };
      m.querySelectorAll('[data-rs]').forEach(b => b.onclick = () => {
        const t = results[Number(b.dataset.rs)];
        r.m = { ...r.m, status: 'stream', track: { vid: t.vid, title: t.title, artist: t.artist, dur: t.dur, thumb: t.thumb }, confidence: Math.max(r.m.confidence, SURE), lib_id: null };
        r.manual = true; r.include = true; done(true);
      });
    };
    wire();
  }).then(v => { if (v) { markDups(st); rerender(); } });
}

async function historyBlock(box) {
  const list = await loadHistory();
  if (!list.length || !box.isConnected) return;
  const ST = { done: ['ok', 'Imported'], partial: ['warn', 'Partly imported'], failed: ['err', 'Failed'], interrupted: ['warn', 'Interrupted'] };
  box.append(el(`<section class="block"><div class="block-head"><h2>${icon('clock')}Import history</h2><span class="spacer"></span><button class="more" data-hclear>Clear</button></div>
    <div class="hist">${list.slice(0, 30).map((h, i) => `<div class="hrow" data-h="${i}"><div style="min-width:0"><b>${esc(h.name)}</b><div class="faint">${esc(h.label || SRC_NAMES[h.source] || h.source || '')} · ${new Date(h.at).toLocaleString()} · ${h.imported} of ${h.total} songs</div>
      ${h.warnings && h.warnings.length ? `<div class="faint hw">${esc(h.warnings.slice(0, 2).join(' · '))}</div>` : ''}</div><span class="spacer"></span><span class="badge ${ST[h.status][0]}">${ST[h.status][1]}</span>
      ${h.failed && h.failed.filter(f => !f.skipped).length ? `<button class="btn sm" data-hfail title="${esc(h.failed.filter(f => !f.skipped).slice(0, 8).map(f => `${f.artist} - ${f.title}`).join('\n'))}">${h.failed.filter(f => !f.skipped).length} not found · retry</button>` : ''}
      ${h.origin ? `<button class="btn sm" data-hre>${icon('refresh')}Run again</button>` : ''}${h.playlistId != null && S.playlists.some(p => p.id === h.playlistId) ? `<button class="btn sm" data-hopen>Open</button>` : ''}</div>`).join('')}</div></section>`));
  box.addEventListener('click', async e => {
    if (e.target.closest('[data-hclear]')) { impHistory = []; saveHistory(); box.innerHTML = ''; return; }
    const r = e.target.closest('[data-h]'); if (!r) return;
    const h = list[Number(r.dataset.h)];
    if (e.target.closest('[data-hre]')) retryHistory(h, false);
    if (e.target.closest('[data-hfail]')) retryHistory(h, true);
    if (e.target.closest('[data-hopen]')) go('playlist', h.playlistId);
  });
}
