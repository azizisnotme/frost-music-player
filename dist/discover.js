'use strict';
/* Discover: catalogue data from Deezer's public API and Apple's RSS charts, plus what Frost knows
   from your own listening. Every section says where its data comes from; nothing is invented.
   Catalogue tracks play by being matched to the library or to a stream (catalog_resolve). */

const DZ = 'https://api.deezer.com/';
const catMem = new Map();
let catFresh = false;   // set by Refresh: the next requests skip the on-disk cache once
function catUrl(url) {
  if (!catMem.has(url)) catMem.set(url, invoke('catalog_get', { url, fresh: catFresh }).catch(e => { catMem.delete(url); throw e; }));
  return catMem.get(url);
}
const cat = path => catUrl(DZ + path);
const enc = encodeURIComponent;

const REGIONS = [['us', 'United States'], ['gb', 'United Kingdom'], ['ca', 'Canada'], ['au', 'Australia'], ['nz', 'New Zealand'], ['ie', 'Ireland'], ['de', 'Germany'], ['at', 'Austria'], ['ch', 'Switzerland'], ['fr', 'France'], ['be', 'Belgium'], ['nl', 'Netherlands'], ['es', 'Spain'], ['pt', 'Portugal'], ['it', 'Italy'], ['se', 'Sweden'], ['no', 'Norway'], ['dk', 'Denmark'], ['fi', 'Finland'], ['pl', 'Poland'], ['tr', 'Türkiye'], ['br', 'Brazil'], ['mx', 'Mexico'], ['ar', 'Argentina'], ['co', 'Colombia'], ['cl', 'Chile'], ['jp', 'Japan'], ['kr', 'South Korea'], ['in', 'India'], ['id', 'Indonesia'], ['ph', 'Philippines'], ['th', 'Thailand'], ['vn', 'Vietnam'], ['za', 'South Africa'], ['ng', 'Nigeria'], ['eg', 'Egypt'], ['sa', 'Saudi Arabia'], ['ae', 'United Arab Emirates']];
function region() {
  const r = (S.settings.region || (navigator.language.split('-')[1] || 'us')).toLowerCase();
  return REGIONS.some(x => x[0] === r) ? r : 'us';
}
const regionName = () => REGIONS.find(r => r[0] === region())[1];
const appleChart = kind => catUrl(`https://rss.marketingtools.apple.com/api/v2/${region()}/music/most-played/50/${kind}.json`);

// ---------------------------------------------------------------- normalised catalogue items
const dzT = t => ({ title: t.title, artist: t.artist?.name || '', album: t.album?.title || '', dur: (t.duration || 0) * 1000, art: t.album?.cover_xl || t.album?.cover_big || t.album?.cover_medium || '', explicit: !!t.explicit_lyrics, isrc: t.isrc || '', artistId: t.artist?.id, albumId: t.album?.id, pos: t.track_position });
const apT = x => ({ title: x.name, artist: x.artistName, album: '', dur: 0, art: x.artworkUrl100 || '', explicit: x.contentAdvisoryRating === 'Explicit' || x.contentAdvisoryRating === 'Explict', release: x.releaseDate, genre: (x.genres || []).find(g => g.name !== 'Music')?.name || '' });
const year = d => (d || '').slice(0, 4);
const TYPE = { album: 'Album', single: 'Single', ep: 'EP', compile: 'Compilation' };
const fans = n => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n || 0);

// ---------------------------------------------------------------- playing catalogue tracks
const resolved = new Map();
function resolveCat(t) {
  const key = norm(`${t.artist}|${t.title}`);
  if (!resolved.has(key)) {
    resolved.set(key, (async () => {
      const m = await invoke('catalog_resolve', { track: { title: t.title, artist: t.artist, album: t.album || '', dur: t.dur || 0, isrc: t.isrc || '' } });
      if (m.status === 'local' && m.lib_id != null) { if (!S.tracks.has(m.lib_id)) await reloadLibrary(); return m.lib_id; }
      if (m.status === 'stream' && m.track) {
        // a confident match keeps the catalogue's clean title and square cover
        // (an upload with no artist of its own keeps the artist it was matched against)
        const sure = m.confidence >= 0.8;
        const row = await remoteRow({ ...m.track, title: sure ? t.title : m.track.title, artist: sure ? t.artist : (m.track.artist || t.artist), thumb: sure && t.art ? artSize(t.art, 1000) : m.track.thumb });
        return row.id;
      }
      return null;
    })().catch(e => { resolved.delete(key); throw e; }));
  }
  return resolved.get(key);
}
function limiter(n) {
  let active = 0; const waiting = [];
  const next = () => { if (active >= n || !waiting.length) return; active++; const [fn, res, rej] = waiting.shift(); fn().then(res, rej).finally(() => { active--; next(); }); };
  return fn => new Promise((res, rej) => { waiting.push([fn, res, rej]); next(); });
}
let catToken = 0;
/** Plays catalogue songs. mode 'song' (a song picked from a chart, search or Discover): that song alone, and
 *  autoplay follows it. mode 'list' (an album or playlist): its songs in order, as a collection. */
async function playCatalog(list, i = 0, mode = 'song') {
  if (!list.length) return;
  const token = ++catToken;
  progress(0.15);
  let j = i, id = null;
  // a single song is that song or nothing; a collection may start at the next playable one
  for (; j < list.length && j < i + (mode === 'list' ? 4 : 1); j++) {
    id = await resolveCat(list[j]).catch(() => null);
    if (token !== catToken) return;
    if (id != null) break;
    toast(`No playable version of “${list[j].title}” was found`, true);
  }
  progress(null);
  if (id == null) return;
  playList([id], 0, mode);
  if (mode !== 'list') return;
  // the rest of the collection joins the queue in order as each one is found
  const lim = limiter(3);
  const rest = list.slice(j + 1, j + 51).map(t => lim(() => resolveCat(t)));
  for (const pr of rest) {
    const rid = await pr.catch(() => null);
    if (token !== catToken || !S.queue.includes(id)) return;
    if (rid != null && !S.queue.includes(rid)) {
      // in order at the collection's end: after the songs you queued, before anything autoplay added
      const k = S.queue.findIndex((q, j) => j > S.qi && S.auto.has(q));
      S.queue.splice(k < 0 ? S.queue.length : k, 0, rid); saveQueue(); rerenderLists();
    }
  }
}
async function resolveAll(list, verb) {
  const lim = limiter(4); let done = 0;
  progress(0.05);
  const ids = await Promise.all(list.map(t => lim(async () => { const r = await resolveCat(t).catch(() => null); progress(++done / list.length); return r; })));
  progress(null);
  const ok = ids.filter(x => x != null), miss = list.length - ok.length;
  if (miss) toast(`${plural(miss, 'song')} had no playable match and ${miss === 1 ? 'was' : 'were'} left out${verb ? ` of ${verb}` : ''}`, true);
  return ok;
}
async function catAction(list, act, x, y) {
  if (act === 'play') return playCatalog(list, 0, 'list');
  if (act === 'shuffle') return playCatalog(shuffleArr(list.slice()), 0, 'list');
  const ids = await resolveAll(list, act === 'playlist' ? 'the playlist' : act === 'like' ? 'Liked songs' : 'the queue');
  if (!ids.length) return;
  if (act === 'queue') addToQueue(ids);
  if (act === 'next') playNext(ids);
  if (act === 'playlist') playlistPicker(x, y, ids);
  if (act === 'like') { for (const id of ids) { const t = S.tracks.get(id); if (t && !t.fav) { await invoke('track_fav', { id, fav: true }); t.fav = true; } } toast(`Saved ${plural(ids.length, 'song')} to Liked songs`); renderPlayer(); }
}

// ---------------------------------------------------------------- components
const expl = t => t.explicit ? '<span class="exp" title="Explicit">E</span>' : '';
/** Numbered catalogue track rows. o: { cols: 1|2, rank: bool, album: bool } */
function catRows(list, o = {}) {
  const root = el(`<div class="cat-rows ${o.cols === 2 ? 'two' : ''}">${list.map((t, i) => `<div class="cr" data-i="${i}">
    <span class="crn">${o.rank === false ? (t.pos || i + 1) : i + 1}</span>
    <div class="crc">${t.art ? imgTag(t.art, 120) : icon('music')}<button class="crp" data-a="play" title="Play">${icon('play')}</button></div>
    <div class="crt"><div class="tt">${esc(t.title)}${expl(t)}</div><div class="ta">${t.artistId ? `<a data-artist="${t.artistId}">${esc(t.artist)}</a>` : esc(t.artist)}</div></div>
    ${o.album !== false && o.cols !== 2 ? `<div class="cra">${t.albumId ? `<a data-album="${t.albumId}">${esc(t.album)}</a>` : esc(t.album || t.genre || '')}</div>` : ''}
    <span class="crd">${t.dur ? fmt(t.dur) : t.release ? esc(year(t.release)) : ''}</span>
    <button class="ib sm" data-a="like" title="Save to Liked songs">${icon('heart')}</button><button class="ib sm" data-a="more" title="More">${icon('more')}</button></div>`).join('')}</div>`);
  root.addEventListener('click', e => {
    const ar = e.target.closest('[data-artist]'); if (ar) { go('cartist', Number(ar.dataset.artist)); return; }
    const al = e.target.closest('[data-album]'); if (al) { go('calbum', Number(al.dataset.album)); return; }
    const r = e.target.closest('.cr'); if (!r) return;
    const i = Number(r.dataset.i), t = list[i], a = e.target.closest('[data-a]')?.dataset.a;
    if (a === 'like') { catAction([t], 'like'); e.target.closest('.ib').classList.add('on', 'heart-pop'); return; }
    if (a === 'more') { const b = e.target.closest('.ib').getBoundingClientRect(); catTrackMenu(b.left - 170, b.bottom + 4, list, i); return; }
    if (a === 'play' || e.detail === 2 || o.singleClick !== false) playCatalog(list, i, o.list ? 'list' : 'song');
  });
  root.addEventListener('contextmenu', e => { const r = e.target.closest('.cr'); if (!r) return; e.preventDefault(); catTrackMenu(e.clientX, e.clientY, list, Number(r.dataset.i)); });
  return root;
}
function catTrackMenu(x, y, list, i) {
  const t = list[i];
  const items = [
    { icon: 'play', text: 'Play', run: () => playCatalog(list, i, 'song') },
    { icon: 'playnext', text: 'Play next', run: () => catAction([t], 'next') },
    { icon: 'addq', text: 'Add to queue', run: () => catAction([t], 'queue') },
    { icon: 'plus', text: 'Add to playlist…', run: () => catAction([t], 'playlist', x, y) },
    { icon: 'heart', text: 'Save to Liked songs', run: () => catAction([t], 'like') },
  ];
  if (t.artistId) items.push('-', { icon: 'user', text: 'Go to artist', run: () => go('cartist', t.artistId) });
  else if (t.artist) items.push('-', { icon: 'user', text: 'Find artist', run: () => openArtistByName(t.artist) });
  if (t.albumId) items.push({ icon: 'disc', text: 'Go to album', run: () => go('calbum', t.albumId) });
  menu(x, y, items);
}
/** Catalogue cards: album, artist, playlist, genre, or an Apple chart album (looked up on Deezer when opened). */
function catCard(kind, x, extra = {}) {
  const c = {
    album: () => ({ id: x.id, img: x.cover_xl || x.cover_big || x.cover_medium, title: x.title, sub: [x.artist?.name, year(x.release_date), TYPE[x.record_type]].filter(Boolean).join(' · '), badge: x.explicit_lyrics ? 'E' : '' }),
    artist: () => ({ id: x.id, img: x.picture_xl || x.picture_big || x.picture_medium, title: x.name, sub: x.nb_fan ? `${fans(x.nb_fan)} fans` : 'Artist', round: true }),
    playlist: () => ({ id: x.id, img: x.picture_xl || x.picture_big || x.picture_medium, title: x.title, sub: [x.user?.name || x.creator?.name, x.nb_tracks ? plural(x.nb_tracks, 'track') : ''].filter(Boolean).join(' · ') }),
    genre: () => ({ id: x.id, img: x.picture_xl || x.picture_big || x.picture_medium, title: x.name, sub: '' }),
    apple: () => { const a = apT(x); return { id: x.id, img: a.art, title: a.title, sub: [a.artist, a.release ? new Date(a.release).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : ''].filter(Boolean).join(' · '), badge: a.explicit ? 'E' : '' }; },
  }[kind]();
  return `<div class="card ccard ${c.round ? 'round' : ''} ${kind === 'genre' ? 'genre' : ''}" data-ck="${kind}" data-id="${esc(c.id)}" ${extra.idx != null ? `data-idx="${extra.idx}"` : ''}>
    <div class="cover">${c.img ? imgTag(c.img, 300) : `<div class="ph">${icon(kind === 'artist' ? 'user' : 'disc')}</div>`}${kind !== 'genre' && kind !== 'artist' ? `<button class="hover-play" data-play="1" title="Play">${icon('play')}</button>` : ''}${kind === 'genre' ? `<span class="gname">${esc(c.title)}</span>` : ''}</div>
    ${kind === 'genre' ? '' : `<div class="ct">${esc(c.title)}${c.badge ? '<span class="exp">E</span>' : ''}</div><div class="cs">${esc(c.sub)}</div>`}</div>`;
}
async function albumTracks(id) { const [a, tr] = await Promise.all([cat(`album/${id}`), cat(`album/${id}/tracks?limit=500`)]); return (tr.data || []).map(t => ({ ...dzT({ ...t, album: { id, title: a.title, cover_xl: a.cover_xl } }) })); }
async function playlistTracks(id) { const tr = await cat(`playlist/${id}/tracks?limit=100`); return (tr.data || []).map(dzT); }
async function appleAlbumId(x) {
  const a = apT(x);
  const r = await cat(`search/album?q=${enc(`artist:"${a.artist}" album:"${a.title}"`)}&limit=5`).catch(() => ({ data: [] }));
  const best = (r.data || []).find(d => norm(d.title) === norm(a.title)) || (r.data || [])[0];
  return best ? best.id : null;
}
function wireCat(root, apple = []) {
  const open = async (kind, id, play) => {
    try {
      if (kind === 'apple') { const x = apple.find(a => String(a.id) === id); const did = x && await appleAlbumId(x); if (!did) { toast('That album is not in the Deezer catalogue', true); return; } kind = 'album'; id = did; }
      if (kind === 'album') play ? playCatalog(await albumTracks(id), 0, 'list') : go('calbum', Number(id));
      if (kind === 'artist') go('cartist', Number(id));
      if (kind === 'playlist') play ? playCatalog(await playlistTracks(id), 0, 'list') : go('cplaylist', Number(id));
      if (kind === 'genre') go('genre', Number(id));
    } catch (e) { fail(e); }
  };
  root.addEventListener('click', e => { const c = e.target.closest('.ccard'); if (c) open(c.dataset.ck, c.dataset.id, !!e.target.closest('[data-play]')); });
  root.addEventListener('contextmenu', e => {
    const c = e.target.closest('.ccard'); if (!c) return;
    e.preventDefault();
    const { ck, id } = c.dataset, x = e.clientX, y = e.clientY;
    if (ck === 'album' || ck === 'playlist' || ck === 'apple') {
      const tracks = async () => {
        let k = ck, i = id;
        if (k === 'apple') { const a = apple.find(z => String(z.id) === id); i = a && await appleAlbumId(a); k = 'album'; if (!i) throw new Error('That album is not in the Deezer catalogue'); }
        return k === 'album' ? albumTracks(i) : playlistTracks(i);
      };
      const run = act => async () => { try { catAction(await tracks(), act, x, y); } catch (er) { fail(er); } };
      const items = [{ icon: 'play', text: 'Play', run: run('play') }, { icon: 'shuffle', text: 'Shuffle', run: run('shuffle') }, { icon: 'addq', text: 'Add to queue', run: run('queue') }, { icon: 'plus', text: 'Add to playlist…', run: run('playlist') }];
      if (ck === 'playlist') items.push('-', { icon: 'import', text: 'Import as a Frost playlist', run: () => openImport({ kind: 'url', value: `https://www.deezer.com/playlist/${id}` }) });
      if (ck === 'album') items.push('-', { icon: 'import', text: 'Save as a Frost playlist', run: () => openImport({ kind: 'url', value: `https://www.deezer.com/album/${id}` }) });
      menu(x, y, items);
    } else open(ck, id);
  });
}
async function openArtistByName(name) {
  const r = await cat(`search/artist?q=${enc(name)}&limit=5`).catch(() => ({ data: [] }));
  const best = (r.data || []).find(a => norm(a.name) === norm(name)) || (r.data || [])[0];
  if (best) go('cartist', best.id); else toast(`“${name}” is not in the catalogue`, true);
}

/** A section that fills itself in; it disappears when the source has nothing, and says so when offline. */
function lazySection(title, ic, sub, load, cls = '') {
  const s = el(`<section class="block ${cls}"><div class="block-head"><h2>${icon(ic)}${esc(title)}</h2><span class="src-note">${sub}</span><span class="spacer"></span><span class="sec-acts"></span></div><div class="sec-body"><div class="shelf">${'<div class="skeleton" style="width:164px;aspect-ratio:.8;flex:none"></div>'.repeat(6)}</div></div></section>`);
  const body = $('.sec-body', s);
  Promise.resolve().then(load).then(r => {
    if (!s.isConnected && !body) return;
    if (!r) { s.remove(); return; }
    body.innerHTML = '';
    body.append(r.node || r);
    if (r.acts) $('.sec-acts', s).append(r.acts);
  }).catch(e => {
    body.innerHTML = `<div class="note err-soft">Couldn't load this right now: ${esc(String(e && e.message || e))}. <button class="more" data-retry>Try again</button></div>`;
    $('[data-retry]', body).onclick = () => s.replaceWith(lazySection(title, ic, sub, load, cls));
  });
  return s;
}
const shelfOf = (html, apple) => { const n = el(`<div class="shelf">${html}</div>`); wireCat(n, apple); return n; };
const actsFor = (list, extra = '') => {
  const a = el(`<div style="display:flex;gap:6px"><button class="btn sm primary" data-ca="play">${icon('play')}Play</button><button class="btn sm" data-ca="shuffle">${icon('shuffle')}</button>${extra}</div>`);
  a.addEventListener('click', e => { const b = e.target.closest('[data-ca]'); if (b && list.length) { if (b.dataset.ca === 'import') openImport({ kind: 'url', value: b.dataset.url }); else catAction(list, b.dataset.ca, e.clientX, e.clientY); } });
  return a;
};

// ---------------------------------------------------------------- listening profile (local data only)
function topArtists(n = 3) {
  const m = new Map();
  for (const t of S.all) {
    const w = t.plays + (t.fav ? 3 : 0) + (t.last_played > Date.now() / 1000 - 14 * 86400 ? 2 : 0);
    if (!w || !t.artist) continue;
    const k = t.artist.trim(); m.set(k, (m.get(k) || 0) + w);
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(x => x[0]);
}
async function dzArtistByName(name) {
  const r = await cat(`search/artist?q=${enc(name)}&limit=5`);
  return (r.data || []).find(a => norm(a.name) === norm(name)) || null;
}

// ---------------------------------------------------------------- Discover page
/** The browse feed under Explore when no search is typed: the most popular songs, charts, genres and recommendations. */
function discoverFeed(dr) {
  // 1. most popular: Deezer's overall chart in its own order, plus your own most-played songs (real counts only)
  dr.append(lazySection('Most popular', 'trend', 'Deezer’s overall chart right now, in its order', async () => {
    const r = await cat('chart/0/tracks?limit=50'); const list = (r.data || []).map(dzT);
    if (!list.length) return null;
    const f = list[0];
    const card = (t, i) => `<div class="pop-card" data-i="${i}"><div class="pop-art">${t.art ? imgTag(t.art, 500) : icon('music')}<span class="pop-n">${i + 1}</span><button class="crp" data-a="play" title="Play" aria-label="Play ${esc(t.title)}">${icon('play')}</button></div>
      <div class="pop-t">${esc(t.title)}${expl(t)}</div><div class="pop-a">${t.artistId ? `<a data-artist="${t.artistId}">${esc(t.artist)}</a>` : esc(t.artist)}</div></div>`;
    const n = el(`<div class="popular"><div class="pop-hero" data-i="0"><div class="ph-art">${imgTag(f.art, 1000)}</div>
      <div class="ph-info"><span class="kind">No. 1 on Deezer right now</span><h2>${esc(f.title)}${expl(f)}</h2><div class="muted">${f.artistId ? `<a class="link" data-artist="${f.artistId}">${esc(f.artist)}</a>` : esc(f.artist)}${f.album ? ` · ${esc(f.album)}` : ''}</div>
      <div class="actions"><button class="btn primary" data-a="play">${icon('play')}Play</button><button class="btn" data-a="all">${icon('queue')}Play the chart</button></div></div>
      <div class="ph-bg" style="background-image:url('${esc(artSize(f.art, 300))}')"></div></div>
      <div class="pop-grid">${list.slice(1, 13).map((t, k) => card(t, k + 1)).join('')}</div></div>`);
    n.addEventListener('click', e => {
      const ar = e.target.closest('[data-artist]'); if (ar) { go('cartist', Number(ar.dataset.artist)); return; }
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a === 'all') { playCatalog(list, 0, 'list'); return; }
      const c = e.target.closest('[data-i]'); if (!c) return;
      if (a === 'play' || e.target.closest('.pop-art, .ph-art') || e.detail === 2) playCatalog(list, Number(c.dataset.i), 'song');
    });
    n.addEventListener('contextmenu', e => { const c = e.target.closest('[data-i]'); if (!c) return; e.preventDefault(); catTrackMenu(e.clientX, e.clientY, list, Number(c.dataset.i)); });
    const mine = S.all.filter(t => t.plays > 0).sort((a, b) => b.plays - a.plays).slice(0, 8);
    if (mine.length) {
      const m = el(`<div class="pop-mine"><h3>Your most played</h3><div class="pop-mine-row">${mine.map(t => `<button class="pm" data-id="${t.id}" title="Play ${esc(t.title)}">
        <span class="pm-art">${artOf(t) ? `<img src="${esc(artSize(artOf(t), 120))}" alt="" loading="lazy">` : icon('music')}</span><span class="pm-tx"><b>${esc(t.title)}</b><small>${esc(t.artist || '')} · ${plural(t.plays, 'play')}</small></span></button>`).join('')}</div></div>`);
      m.addEventListener('click', e => { const b = e.target.closest('[data-id]'); if (b) playList([Number(b.dataset.id)], 0, 'song'); });
      n.append(m);
    }
    return { node: n, acts: actsFor(list) };
  }));
  // 2. trending worldwide
  dr.append(lazySection('Trending worldwide', 'globe', "Deezer's Top Worldwide chart", async () => {
    const r = await cat('playlist/3155776842/tracks?limit=20'); const list = (r.data || []).map(dzT);
    if (!list.length) return null;
    return { node: catRows(list, { cols: 2 }), acts: actsFor(list, `<button class="btn sm" data-ca="import" data-url="https://www.deezer.com/playlist/3155776842">${icon('import')}Import</button>`) };
  }));
  // 3. trending in your region
  dr.append(lazySection(`Trending in ${regionName()}`, 'trend', `Apple Music · most played in ${regionName()}`, async () => {
    const r = await appleChart('songs'); const list = (r.feed?.results || []).slice(0, 20).map(apT);
    if (!list.length) return null;
    const n = el('<div></div>'); n.append(catRows(list, { cols: 2 }));
    if (r.feed?.updated) n.append(el(`<div class="faint" style="font-size:11.5px;margin-top:6px">Chart updated ${esc(new Date(r.feed.updated).toLocaleString())}. Change the region in Settings.</div>`));
    return { node: n, acts: actsFor(list) };
  }));
  // 4. genres
  dr.append(lazySection('Browse genres', 'compass', 'Deezer genres with their own charts', async () => {
    const r = await cat('genre'); const list = (r.data || []).filter(g => g.id !== 0);
    if (!list.length) return null;
    const n = el(`<div class="genre-grid">${list.map(g => catCard('genre', g)).join('')}</div>`); wireCat(n); return n;
  }));
  // 5. recently released (dates from the chart itself)
  dr.append(lazySection(`New and noteworthy in ${regionName()}`, 'clock', 'Albums on the Apple Music chart released in the last 90 days', async () => {
    const r = await appleChart('albums');
    const cutoff = Date.now() - 90 * 86400e3;
    const list = (r.feed?.results || []).filter(x => x.releaseDate && Date.parse(x.releaseDate) >= cutoff).sort((a, b) => Date.parse(b.releaseDate) - Date.parse(a.releaseDate));
    return list.length ? shelfOf(list.slice(0, 20).map(x => catCard('apple', x)).join(''), list) : null;
  }));
  // 6-8. charts
  dr.append(lazySection('Popular albums', 'disc', 'Deezer chart', async () => { const r = await cat('chart/0/albums?limit=20'); return (r.data || []).length ? shelfOf(r.data.map(a => catCard('album', a)).join('')) : null; }));
  dr.append(lazySection('Popular artists', 'user', 'Deezer chart', async () => { const r = await cat('chart/0/artists?limit=20'); return (r.data || []).length ? shelfOf(r.data.map(a => catCard('artist', a)).join('')) : null; }));
  dr.append(lazySection('Popular playlists', 'queue', 'Deezer chart', async () => { const r = await cat('chart/0/playlists?limit=20'); return (r.data || []).length ? shelfOf(r.data.map(a => catCard('playlist', a)).join('')) : null; }));
  // 9-11. personal
  if (S.settings.useHistory) {
    const tops = topArtists(3);
    if (tops.length) {
      dr.append(lazySection('Recommended artists', 'sparkle', `From Deezer, related to ${tops.map(esc).join(', ')} (artists you play most)`, async () => {
        const seen = new Set(tops.map(norm)), out = [];
        for (const name of tops) {
          const a = await dzArtistByName(name).catch(() => null); if (!a) continue;
          const rel = await cat(`artist/${a.id}/related?limit=10`).catch(() => ({ data: [] }));
          for (const x of rel.data || []) if (!seen.has(norm(x.name))) { seen.add(norm(x.name)); out.push(x); }
        }
        return out.length ? shelfOf(out.slice(0, 20).map(a => catCard('artist', a)).join('')) : null;
      }));
      dr.append(lazySection('Songs you might like', 'music', `From Deezer: popular tracks by artists related to ${esc(tops[0])}`, async () => {
        const a = await dzArtistByName(tops[0]); if (!a) return null;
        const rel = (await cat(`artist/${a.id}/related?limit=6`)).data || [];
        const have = new Set(S.all.map(t => norm(`${t.artist}|${t.title}`)));
        const lists = await Promise.all(rel.slice(0, 5).map(x => cat(`artist/${x.id}/top?limit=3`).then(r => r.data || []).catch(() => [])));
        const list = lists.flat().map(dzT).filter(t => !have.has(norm(`${t.artist}|${t.title}`)));
        return list.length ? { node: catRows(list.slice(0, 14), { cols: 2 }), acts: actsFor(list) } : null;
      }));
    }
    const last = S.all.filter(t => t.last_played).sort((a, b) => b.last_played - a.last_played)[0];
    if (last && last.artist && (!tops.length || norm(last.artist) !== norm(tops[0]))) {
      dr.append(lazySection(`Similar to ${last.artist}`, 'refresh', `From Deezer, because you recently played “${esc(last.title)}”`, async () => {
        const a = await dzArtistByName(last.artist); if (!a) return null;
        const rel = (await cat(`artist/${a.id}/related?limit=12`)).data || [];
        return rel.length ? shelfOf(rel.map(x => catCard('artist', x)).join('')) : null;
      }));
    }
    const local = recommend();
    if (local.length) {
      const s = el(`<section class="block"><div class="block-head"><h2>${icon('library')}From your library</h2><span class="src-note">Picked on this ${MOBILE ? 'phone' : 'computer'} from your plays, likes and genres</span></div><div class="shelf" data-ctx="rec">${local.map(trackCard).join('')}</div></section>`);
      wireCards(s, { rec: local.map(t => t.id) }); dr.append(s);
    }
    const disc = S.all.filter(t => t.kind === 'yt' && t.plays > 0 && t.added > Date.now() / 1000 - 21 * 86400).sort((a, b) => b.last_played - a.last_played).slice(0, 20);
    if (disc.length) {
      const s = el(`<section class="block"><div class="block-head"><h2>${icon('cloud')}Recently discovered</h2><span class="src-note">Streams you played for the first time in the last three weeks</span></div><div class="shelf" data-ctx="disc">${disc.map(trackCard).join('')}</div></section>`);
      wireCards(s, { disc: disc.map(t => t.id) }); dr.append(s);
    }
  }
  const free = el(`<section class="block"><div class="block-head"><h2>${icon('download')}Free to keep</h2><span class="src-note">Openly licensed music from the Internet Archive</span></div><div class="chips">${['lofi', 'jazz', 'classical', 'ambient', 'electronic', 'piano', 'folk', 'blues', 'synthwave', 'chiptune'].map(g => `<button class="chip" data-free="${g}">${g}</button>`).join('')}</div></section>`);
  dr.append(free);
  dr.append(el(`<p class="faint attribution">Charts and catalogue from Deezer and Apple Music. Playback comes from your library or the built-in streaming engine.</p>`));
  dr.addEventListener('click', e => { const g = e.target.closest('[data-free]'); if (g) runSearch(g.dataset.free); });
}

/** Catalogue search results (Deezer), used by Search and Discover. */
function searchCatalogue(sr, q, f) {
  const want = k => f === 'all' || f === k;
  if (want('songs')) sr.append(lazySection('Songs', 'music', 'Catalogue · Deezer', async () => {
    const r = await cat(`search?q=${enc(q)}&limit=${f === 'songs' ? 40 : 10}`); const list = (r.data || []).map(dzT);
    return list.length ? { node: catRows(list, { cols: f === 'songs' ? 1 : 2 }), acts: actsFor(list) } : null;
  }));
  if (want('artists')) sr.append(lazySection('Artists', 'user', 'Catalogue · Deezer', async () => { const r = await cat(`search/artist?q=${enc(q)}&limit=16`); return (r.data || []).length ? shelfOf(r.data.map(a => catCard('artist', a)).join('')) : null; }));
  if (want('albums')) sr.append(lazySection('Albums', 'disc', 'Catalogue · Deezer', async () => { const r = await cat(`search/album?q=${enc(q)}&limit=20`); return (r.data || []).length ? shelfOf(r.data.map(a => catCard('album', a)).join('')) : null; }));
  if (want('playlists')) sr.append(lazySection('Playlists', 'queue', 'Catalogue · Deezer', async () => { const r = await cat(`search/playlist?q=${enc(q)}&limit=16`); return (r.data || []).length ? shelfOf(r.data.map(a => catCard('playlist', a)).join('')) : null; }));
  if (f === 'genres') sr.append(lazySection('Genres', 'compass', 'Catalogue · Deezer', async () => {
    const r = await cat('genre'); const list = (r.data || []).filter(g => g.id && norm(g.name).includes(norm(q)));
    if (!list.length) return null; const n = el(`<div class="genre-grid">${list.map(g => catCard('genre', g)).join('')}</div>`); wireCat(n); return n;
  }));
}

// ---------------------------------------------------------------- catalogue pages
function backBtn() { return `<button class="back" data-back>${icon('back')}Back</button>`; }
function catHero({ kind, title, sub, img, round, actions, bg }) {
  return `${backBtn()}<div class="hero chero">${bg ? `<div class="hero-bg" style="background-image:url('${esc(artSize(bg, 300))}')"></div>` : ''}<div class="cover ${round ? 'round' : ''}">${img ? imgTag(img, 600) : icon(round ? 'user' : 'disc')}</div>
    <div style="min-width:0;position:relative"><div class="kind">${esc(kind)}</div><h1>${esc(title)}</h1><div class="muted">${sub}</div><div class="actions">${actions}</div></div></div>`;
}
function loadingPage() { return `${backBtn()}<div class="hero"><div class="cover skeleton"></div><div style="flex:1"><div class="skeleton" style="height:22px;width:120px;margin-bottom:12px"></div><div class="skeleton" style="height:44px;width:60%"></div></div></div>`; }
function catPage(build) {
  const p = page(loadingPage());
  p.addEventListener('click', e => { if (e.target.closest('[data-back]')) goBack(); });
  build().then(parts => {
    if (!p.isConnected) return;
    p.innerHTML = '';
    for (const x of parts) if (x) p.append(typeof x === 'string' ? el(x) : x);
    hydrate(p);
  }).catch(e => { p.innerHTML = `${backBtn()}<div class="note err">${esc(String(e && e.message || e))}</div>`; hydrate(p); });
  return p;
}
const heroActs = (list, extra = '') => {
  const n = el(`<div style="display:contents"><button class="btn primary" data-ca="play" ${list.length ? '' : 'disabled'}>${icon('play')}Play</button><button class="btn" data-ca="shuffle" ${list.length ? '' : 'disabled'}>${icon('shuffle')}Shuffle</button><button class="btn" data-ca="queue" ${list.length ? '' : 'disabled'}>${icon('addq')}Add to queue</button><button class="btn" data-ca="playlist" ${list.length ? '' : 'disabled'}>${icon('plus')}Add to playlist</button>${extra}</div>`);
  return n.innerHTML;
};
function wireHeroActs(node, list, opts = {}) {
  node.addEventListener('click', e => {
    const b = e.target.closest('[data-ca]'); if (!b) return;
    const a = b.dataset.ca;
    if (a === 'import') openImport({ kind: 'url', value: opts.url });
    else if (a === 'library') catAction(list, 'like');
    else if (a === 'artist') go('cartist', opts.artistId);
    else catAction(list, a, e.clientX, e.clientY);
  });
}

VIEWS.calbum = id => catPage(async () => {
  const [a, list] = await Promise.all([cat(`album/${id}`), albumTracks(id)]);
  const total = list.reduce((s, t) => s + t.dur, 0);
  const date = a.release_date ? new Date(a.release_date).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }) : '';
  const head = el(`<div>${catHero({ kind: TYPE[a.record_type] || 'Album', title: a.title, img: a.cover_xl, bg: a.cover_xl,
    sub: `<a class="link" data-ca="artist">${esc(a.artist?.name || '')}</a>${date ? ` · ${esc(date)}` : ''} · ${plural(list.length, 'song')} · ${fmtLong(total)}${a.explicit_lyrics ? ' · <span class="exp">E</span>' : ''}`,
    actions: heroActs(list, `<button class="btn" data-ca="library">${icon('heart')}Add to library</button><button class="btn" data-ca="import">${icon('import')}Save as playlist</button>`) })}</div>`);
  wireHeroActs(head, list, { url: `https://www.deezer.com/album/${id}`, artistId: a.artist?.id });
  const rows = catRows(list, { rank: false, album: false, list: true });
  const foot = el(`<p class="faint attribution">${a.label ? `${esc(a.label)} · ` : ''}${(a.genres?.data || []).map(g => esc(g.name)).join(', ')}${a.genres?.data?.length ? ' · ' : ''}Data from Deezer</p>`);
  const more = a.artist?.id ? lazySection(`More by ${a.artist.name}`, 'disc', 'Deezer', async () => {
    const r = await cat(`artist/${a.artist.id}/albums?limit=30`); const l = (r.data || []).filter(x => x.id !== Number(id));
    return l.length ? shelfOf(l.slice(0, 16).map(x => catCard('album', { ...x, artist: a.artist })).join('')) : null;
  }) : null;
  return [head, rows, foot, more];
});

VIEWS.cartist = id => catPage(async () => {
  const [a, top, albs] = await Promise.all([cat(`artist/${id}`), cat(`artist/${id}/top?limit=10`), cat(`artist/${id}/albums?limit=100`)]);
  const list = (top.data || []).map(dzT);
  const all = (albs.data || []).map(x => ({ ...x, artist: { id: a.id, name: a.name } })).sort((x, y) => (y.release_date || '').localeCompare(x.release_date || ''));
  const local = artists().find(x => norm(x.name) === norm(a.name));
  const head = el(`<div>${catHero({ kind: 'Artist', title: a.name, img: a.picture_xl, bg: a.picture_xl, round: true,
    sub: `${fans(a.nb_fan)} fans on Deezer · ${plural(a.nb_album || all.length, 'release')}${local ? ` · ${plural(local.ids.length, 'song')} in your library` : ''}`,
    actions: heroActs(list, local ? `<button class="btn" data-local>${icon('library')}In your library</button>` : '') })}</div>`);
  wireHeroActs(head, list);
  head.addEventListener('click', e => { if (e.target.closest('[data-local]')) go('artist', local.key); });
  const parts = [head];
  if (list.length) { const s = el(`<section class="block"><div class="block-head"><h2>${icon('trend')}Popular</h2><span class="src-note">Deezer</span></div></section>`); s.append(catRows(list, { album: true })); parts.push(s); }
  const latest = all[0];
  if (latest && latest.release_date && Date.parse(latest.release_date) > Date.now() - 365 * 86400e3) {
    const s = el(`<section class="block"><div class="block-head"><h2>${icon('clock')}Latest release</h2></div><div class="latest ccard" data-ck="album" data-id="${latest.id}"><div class="cover">${imgTag(latest.cover_xl || latest.cover_big, 300)}</div><div><div class="kind">${esc(TYPE[latest.record_type] || 'Album')}</div><h3>${esc(latest.title)}</h3><div class="muted">${esc(new Date(latest.release_date).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }))}</div><button class="btn sm primary" data-play="1" style="margin-top:10px">${icon('play')}Play</button></div></div></section>`);
    wireCat(s); parts.push(s);
  }
  const group = (title, ic, types) => { const l = all.filter(x => types.includes(x.record_type)); if (!l.length) return null; const s = el(`<section class="block"><div class="block-head"><h2>${icon(ic)}${title}</h2><span class="faint">${l.length}</span></div><div class="grid">${l.map(x => catCard('album', x)).join('')}</div></section>`); wireCat(s); return s; };
  parts.push(group('Albums', 'disc', ['album']), group('Singles and EPs', 'music', ['single', 'ep']), group('Compilations', 'library', ['compile']));
  parts.push(lazySection('Similar artists', 'user', 'Deezer', async () => { const r = await cat(`artist/${id}/related?limit=16`); return (r.data || []).length ? shelfOf(r.data.map(x => catCard('artist', x)).join('')) : null; }));
  parts.push(lazySection('Playlists featuring ' + a.name, 'queue', 'Deezer', async () => { const r = await cat(`artist/${id}/playlists?limit=12`); return (r.data || []).length ? shelfOf(r.data.map(x => catCard('playlist', x)).join('')) : null; }));
  parts.push(el('<p class="faint attribution">Data from Deezer</p>'));
  return parts;
});

VIEWS.cplaylist = id => catPage(async () => {
  const [pl, list] = await Promise.all([cat(`playlist/${id}`), playlistTracks(id)]);
  const head = el(`<div>${catHero({ kind: 'Playlist', title: pl.title, img: pl.picture_xl, bg: pl.picture_xl,
    sub: `${esc(pl.creator?.name || '')} · ${plural(pl.nb_tracks || list.length, 'track')}${pl.fans ? ` · ${fans(pl.fans)} fans` : ''}${pl.nb_tracks > list.length ? ` · showing the first ${list.length}` : ''}`,
    actions: heroActs(list, `<button class="btn" data-ca="import">${icon('import')}Import to Frost</button>`) })}</div>`);
  wireHeroActs(head, list, { url: `https://www.deezer.com/playlist/${id}` });
  if (pl.description) head.append(el(`<p class="muted" style="max-width:720px;margin-top:-6px">${esc(pl.description)}</p>`));
  return [head, catRows(list, { list: true }), el('<p class="faint attribution">Data from Deezer</p>')];
});

VIEWS.genre = id => catPage(async () => {
  const g = await cat(`genre/${id}`);
  const head = el(`<div>${catHero({ kind: 'Genre', title: g.name, img: g.picture_xl, bg: g.picture_xl, sub: 'Charts for this genre from Deezer', actions: '' })}</div>`);
  const tracks = lazySection('Top tracks', 'trend', 'Deezer genre chart', async () => { const r = await cat(`chart/${id}/tracks?limit=30`); const l = (r.data || []).map(dzT); return l.length ? { node: catRows(l, { cols: 2 }), acts: actsFor(l) } : null; });
  const albs = lazySection('Top albums', 'disc', 'Deezer genre chart', async () => { const r = await cat(`chart/${id}/albums?limit=20`); return (r.data || []).length ? shelfOf(r.data.map(x => catCard('album', x)).join('')) : null; });
  const arts = lazySection('Top artists', 'user', 'Deezer genre chart', async () => { const r = await cat(`chart/${id}/artists?limit=20`); return (r.data || []).length ? shelfOf(r.data.map(x => catCard('artist', x)).join('')) : null; });
  const pls = lazySection('Playlists', 'queue', 'Deezer genre chart', async () => { const r = await cat(`chart/${id}/playlists?limit=16`); return (r.data || []).length ? shelfOf(r.data.map(x => catCard('playlist', x)).join('')) : null; });
  return [head, tracks, albs, arts, pls];
});

/** Catalogue information under a library artist page. */
function artistExtras(name, p) {
  if (!name) return;
  const box = el('<div></div>');
  p.append(box);
  dzArtistByName(name).then(a => {
    if (!a || !box.isConnected) return;
    box.append(el(`<div class="block-head" style="margin-top:28px"><h2>${icon('globe')}${esc(a.name)} in the catalogue</h2><span class="src-note">Deezer · ${fans(a.nb_fan)} fans</span><span class="spacer"></span><button class="btn sm" data-go-cat>Open artist page</button></div>`));
    box.querySelector('[data-go-cat]').onclick = () => go('cartist', a.id);
    box.append(lazySection('Popular', 'trend', '', async () => { const r = await cat(`artist/${a.id}/top?limit=5`); const l = (r.data || []).map(dzT); return l.length ? catRows(l) : null; }));
    box.append(lazySection('Similar artists', 'user', '', async () => { const r = await cat(`artist/${a.id}/related?limit=12`); return (r.data || []).length ? shelfOf(r.data.map(x => catCard('artist', x)).join('')) : null; }));
    hydrate(box);
  }).catch(() => {});
}
