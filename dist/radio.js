'use strict';
/* Autoplay radio: when the queue runs out, Frost keeps playing songs similar to the one that started it.
   Candidates come from Deezer's public API (the seed artist's radio mix, related artists' top songs, the
   seed artist's own top songs) and from your library (related artists, same genre and era, playable
   offline). Every candidate is scored on several signals: where it came from, release year, loudness,
   tempo, popularity, your likes, plays and skips, and artist variety. A pick is only queued after it has
   been matched to something Frost can actually play, and never when it is the same recording as the
   seed or anything already heard this session (stable id, ISRC, normalised title and artist, the
   upload it plays from).
   The pure functions at the top are exported for node tests (tests/radio.test.js). */
(function () {
  const fold = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');
  const words = s => s.replace(/&/g, ' and ').replace(/[^a-z0-9À-￿]+/g, ' ').replace(/\s+/g, ' ').trim();

  /** The main artist as a compact key, without uploader decorations ("Artist - Topic", "ArtistVEVO") or guests. */
  function mainArtist(a) {
    let s = fold(a).replace(/\s*-\s*topic$/, '').replace(/vevo$/, '').replace(/\bofficial\b/g, '');
    s = s.split(/\s*(?:,|;|\/|\bfeat\.?|\bft\.?|\bfeaturing\b|\bx\b|\s&\s|\bwith\b|\band\b)\s*/)[0];
    // spaces dropped: "LinkinParkVEVO" and "Linkin Park" are one artist
    return words(s).replace(/ /g, '');
  }

  /** The song's own title: no "(Official Video)", "[Live]", "- 2011 Remaster", "feat." or "Artist - " prefix. */
  function baseTitle(title, artist = '') {
    let s = fold(title);
    const parts = s.split(/\s+[-–—|]\s+/);
    if (parts.length > 1) {
      const a = mainArtist(artist), first = words(parts[0]).replace(/ /g, '');
      // "Artist - Song (Official Video)": the song is the second part; "Song - Remastered": the first
      s = a && (first === a || first.includes(a) || a.includes(first)) ? parts[1] : parts[0];
    }
    s = s.replace(/[([{][^)\]}]*[)\]}]/g, ' ').replace(/\b(?:feat|ft|featuring)\b.*$/, ' ');
    return words(s);
  }

  /** One key per recording-and-its-versions: a live take or remaster of the same song counts as a repeat. */
  const songKey = (title, artist) => `${mainArtist(artist)}|${baseTitle(title, artist)}`;

  /** Whether two songs are the same recording (or a version of it), by every identity Frost has. */
  function sameSong(a, b) {
    if (!a || !b) return false;
    if (a.dzId && b.dzId && a.dzId === b.dzId) return true;
    if (a.isrc && b.isrc && a.isrc.toUpperCase() === b.isrc.toUpperCase()) return true;
    if (a.vid && b.vid && a.vid === b.vid) return true;
    const ta = baseTitle(a.title, a.artist), tb = baseTitle(b.title, b.artist);
    if (!ta || ta !== tb) return false;
    const aa = mainArtist(a.artist), ab = mainArtist(b.artist);
    return !aa || !ab || aa === ab || aa.includes(ab) || ab.includes(aa);
  }

  /** Similarity score of a candidate to the seed; 0 means "never pick". */
  function score(c, ctx) {
    const seed = ctx.seed;
    let s = c.weight || 0.5;
    if (seed.year && c.year) s *= 0.6 + 0.4 * Math.exp(-Math.abs(seed.year - c.year) / 8);
    else s *= 0.85;
    if (seed.gain != null && c.gain != null) s *= 1 - Math.min(0.3, Math.abs(seed.gain - c.gain) / 20);
    if (seed.bpm > 0 && c.bpm > 0) {
      // half and double time feel the same
      const r = Math.max(seed.bpm, c.bpm) / Math.min(seed.bpm, c.bpm), d = Math.min(Math.abs(r - 1), Math.abs(r - 2));
      s *= 1 - Math.min(0.3, d);
    }
    if (seed.rank > 0 && c.rank > 0) s *= 1 - Math.min(0.3, Math.abs(Math.log10(c.rank / seed.rank)) / 5);
    if (seed.genre && c.genre) s *= fold(seed.genre) === fold(c.genre) ? 1.1 : 0.9;
    const a = mainArtist(c.artist), taste = ctx.taste || {};
    s *= 1 + 0.2 * Math.min(1, (taste.liked && taste.liked[a]) || 0) + 0.04 * Math.min(5, (taste.plays && taste.plays[a]) || 0);
    s *= 1 - 0.15 * Math.min(4, (taste.skips && taste.skips[a]) || 0);
    // variety: the artist of a recent pick waits, the seed artist comes back now and then
    const recent = (ctx.recentArtists || []).slice(-3);
    if (recent.includes(a)) s *= 0.25;
    if (a === mainArtist(seed.artist)) s *= 0.6;
    return Math.max(0, s);
  }

  /** Candidates still allowed: not banned, not the seed, not heard this session, not queued. */
  function eligible(cands, ctx) {
    const seen = ctx.heard || [], banned = ctx.banned || new Set();
    const out = [], keys = new Set();
    for (const c of cands) {
      const k = songKey(c.title, c.artist);
      if (!c.title || banned.has(k) || keys.has(k)) continue;
      if (sameSong(c, ctx.seed) || seen.some(h => sameSong(c, h))) continue;
      keys.add(k); out.push(c);
    }
    return out;
  }

  /** Ranks eligible candidates; picks among the best three, weighted by score (rng for tests). */
  function choose(cands, ctx, rng = Math.random) {
    const ranked = eligible(cands, ctx).map(c => ({ c, s: score(c, ctx) })).filter(x => x.s > 0).sort((x, y) => y.s - x.s);
    const top = ranked.slice(0, 3), sum = top.reduce((t, x) => t + x.s, 0);
    let r = rng() * sum;
    for (const x of top) { if ((r -= x.s) <= 0) return { pick: x.c, ranked }; }
    return { pick: top.length ? top[top.length - 1].c : null, ranked };
  }

  const api = { mainArtist, baseTitle, songKey, sameSong, score, eligible, choose };
  if (typeof module === 'object' && module.exports) { module.exports = api; return; }
  globalThis.FrostRadio = api;

  // ------------------------------------------------------------------ the radio in the app
  const R = {
    seed: null,          // { title, artist, dzId, artistId, isrc, year, gain, bpm, rank, dur, genre, vid }
    seedFor: null,       // library id the seed was built from
    pool: null,          // candidates for this seed (Promise)
    heard: [],           // identities played or queued this session
    recentArtists: [],
    busy: null,
    learn: { banned: [], skips: {} },
    gen: 0,              // bumped when a new queue starts: a pass still running for the old one is dropped
  };
  const ident = t => ({ title: t.title, artist: t.artist, vid: t.kind === 'yt' ? t.path : '', dzId: t.dzId, isrc: t.isrc });
  invoke('state_get', { key: 'radio' }).then(v => { try { const o = JSON.parse(v || '{}'); R.learn = { banned: o.banned || [], skips: o.skips || {} }; } catch { } }).catch(() => {});
  const saveLearn = () => invoke('state_set', { key: 'radio', value: JSON.stringify({ banned: R.learn.banned.slice(-500), skips: R.learn.skips }) }).catch(() => {});

  function taste() {
    const liked = {}, plays = {};
    for (const t of S.all) {
      const a = mainArtist(t.artist); if (!a) continue;
      if (t.fav) liked[a] = 1;
      if (t.plays) plays[a] = (plays[a] || 0) + t.plays;
    }
    return { liked, plays, skips: R.learn.skips };
  }

  const dzCand = (t, weight, via) => ({
    title: t.title, artist: t.artist?.name || '', album: t.album?.title || '', dur: (t.duration || 0) * 1000, art: t.album?.cover_xl || t.album?.cover_big || '',
    isrc: t.isrc || '', dzId: t.id, artistId: t.artist?.id, rank: t.rank || 0, weight, via,
  });

  /** The seed on Deezer: an exact search first, then looser ones; null when nothing matches. */
  async function findSeed(t) {
    const want = baseTitle(t.title, t.artist), wa = mainArtist(t.artist);
    const tries = [`search?q=${enc(`artist:"${t.artist}" track:"${want}"`)}&limit=10`, `search?q=${enc(`${wa} ${want}`)}&limit=10`, `search?q=${enc(want)}&limit=15`];
    for (const q of tries) {
      const r = await cat(q).catch(() => null);
      const hit = (r?.data || []).find(x => baseTitle(x.title, x.artist?.name) === want && (!wa || mainArtist(x.artist?.name) === wa || wa.includes(mainArtist(x.artist?.name)))
        && (!t.dur || !x.duration || Math.abs(x.duration * 1000 - t.dur) < 20000));
      if (hit) {
        const full = await cat(`track/${hit.id}`).catch(() => hit);
        return { ...dzCand(full, 1, 'seed'), year: +String(full.release_date || '').slice(0, 4) || 0, gain: full.gain ?? null, bpm: full.bpm || 0, vid: t.kind === 'yt' ? t.path : '', genre: t.genre || '' };
      }
    }
    // the song isn't in the catalogue: its artist still gives related artists and a radio mix
    const a = t.artist ? await dzArtistByName(t.artist).catch(() => null) : null;
    return a ? { title: t.title, artist: t.artist, dur: t.dur, artistId: a.id, year: t.year || 0, genre: t.genre || '', vid: t.kind === 'yt' ? t.path : '', gain: null, bpm: 0, rank: 0 } : null;
  }

  // library songs that fit: related artists, or the same genre within a few years; playable offline when files
  function libraryCands(seed, related) {
    const rel = new Set(related.map(mainArtist)), sa = mainArtist(seed.artist), g = fold(seed.genre);
    const out = [];
    for (const t of S.all) {
      const a = mainArtist(t.artist);
      let w = 0;
      if (rel.has(a)) w = 0.8;
      else if (a === sa) w = 0.5;
      else if (g && fold(t.genre) === g && (!seed.year || !t.year || Math.abs(seed.year - t.year) <= 6)) w = 0.55;
      if (!w || (!S.net && needsNet(t))) continue;
      out.push({ title: t.title, artist: t.artist, dur: t.dur, year: t.year || 0, genre: t.genre, lib: t.id, vid: t.kind === 'yt' ? t.path : '', weight: w, via: 'library' });
    }
    return out;
  }

  async function buildPool(seed) {
    const out = [], related = [];
    // offline, the catalogue answers from Frost's cache when it has the pages; otherwise only the library
    if (seed.artistId) {
      const [radio, rel, top] = await Promise.all([cat(`artist/${seed.artistId}/radio?limit=50`), cat(`artist/${seed.artistId}/related?limit=8`), cat(`artist/${seed.artistId}/top?limit=10`)].map(p => p.catch(() => null)));
      (radio?.data || []).forEach((t, i) => out.push(dzCand(t, 1 - i * 0.004, 'radio')));
      (top?.data || []).forEach((t, i) => out.push(dzCand(t, 0.55 - i * 0.02, 'artist')));
      const rels = (rel?.data || []).slice(0, 6);
      related.push(...rels.map(a => a.name));
      const tops = await Promise.all(rels.map(a => cat(`artist/${a.id}/top?limit=5`).catch(() => null)));
      tops.forEach((r, j) => (r?.data || []).forEach((t, i) => out.push(dzCand(t, (0.85 - j * 0.04) * (1 - i * 0.05), 'related'))));
    }
    out.push(...libraryCands(seed, related));
    return out;
  }

  // year, loudness and tempo for the strongest candidates (one cached request each)
  async function enrich(cands) {
    await Promise.all(cands.filter(c => c.dzId && c.year == null).map(async c => {
      const f = await cat(`track/${c.dzId}`).catch(() => null);
      c.year = +String(f?.release_date || '').slice(0, 4) || 0; c.gain = f?.gain ?? null; c.bpm = f?.bpm || 0; c.isrc = c.isrc || f?.isrc || '';
    }));
  }

  function seedFrom(t) {
    return (async () => {
      const found = await findSeed(t).catch(() => null);
      return found || { title: t.title, artist: t.artist, dur: t.dur, year: t.year || 0, genre: t.genre || '', vid: t.kind === 'yt' ? t.path : '', gain: null, bpm: 0, rank: 0 };
    })();
  }

  /** Starts (or restarts) the radio from a song: "More like this", or the end of a manual queue. */
  async function reseed(t) {
    R.seedFor = t.id; R.seed = null; R.recentArtists = [mainArtist(t.artist)];
    R.pool = seedFrom(t).then(async seed => { R.seed = seed; return buildPool(seed); });
    R.heard.push(ident(t));
    return R.pool;
  }

  /** One more song after the queue's end; resolves to a library id, or null when nothing fits. */
  async function nextPick() {
    const pool = await R.pool;
    const queued = S.queue.slice(S.qi).map(id => S.tracks.get(id)).filter(Boolean).map(ident);
    const tst = taste(), banned = new Set(R.learn.banned);
    const ctx = () => ({ seed: R.seed, heard: R.heard.concat(queued), banned, taste: tst, recentArtists: R.recentArtists });
    // enrich only what could win: the best 15 by the cheap signals
    const first = eligible(pool, ctx()).map(c => ({ c, s: score(c, ctx()) })).sort((a, b) => b.s - a.s).slice(0, 15).map(x => x.c);
    await enrich(first);
    for (let tries = 0; tries < 8; tries++) {
      const { pick } = choose(first.length ? first.concat(pool) : pool, ctx());
      if (!pick) return null;
      for (const list of [pool, first]) { const i = list.indexOf(pick); if (i >= 0) list.splice(i, 1); }
      let id = pick.lib ?? null;
      if (id == null) {
        // offline nothing new can be matched: only a song already in the library that plays offline
        id = S.net ? await resolveCat(pick).catch(() => null) : S.all.find(r => !needsNet(r) && sameSong(ident(r), pick))?.id ?? null;
      }
      const row = id != null && S.tracks.get(id);
      // the playable row is checked again: a match may land on an upload of something already heard
      if (!row || (!S.net && needsNet(row)) || sameSong(ident(row), R.seed) || R.heard.concat(queued).some(h => sameSong(ident(row), h))) continue;
      R.heard.push(ident(row), { title: pick.title, artist: pick.artist, isrc: pick.isrc, dzId: pick.dzId });
      R.recentArtists.push(mainArtist(pick.artist)); R.recentArtists = R.recentArtists.slice(-6);
      return id;
    }
    return null;
  }

  /** Keeps two radio songs ready after the current one, so the next is always queued before this ends. */
  function radioTick() {
    if (!S.settings.autoplay || S.settings.repeat === 'all' || S.qi < 0 || R.busy) return;
    const ahead = S.queue.length - 1 - S.qi;
    if (ahead >= 2) return;
    const t = S.tracks.get(S.queue[S.qi]); if (!t) return;
    const gen = R.gen;
    R.busy = (async () => {
      // the radio keeps its seed while it plays its own songs; a manual song at the end becomes the new seed
      // ("More like this" pins its seed until a new queue starts)
      if (!R.pool || (!R.pinned && !S.auto.has(t.id) && R.seedFor !== t.id)) await reseed(t);
      for (let k = S.queue.length - 1 - S.qi; k < 2; k++) {
        const id = await nextPick();
        if (gen !== R.gen || S.queue[S.qi] !== t.id) break;
        if (id == null) { if (k === 0 && S.queue.length - 1 === S.qi) toast('Autoplay found no more similar songs to play', true); break; }
        if (!S.queue.includes(id)) { S.queue.push(id); S.auto.add(id); saveQueue(); rerenderLists(); }
      }
    })().catch(e => console.warn('autoplay', e)).finally(() => { R.busy = null; if (gen !== R.gen) radioTick(); });
  }

  function notInterested(id) {
    const t = S.tracks.get(id); if (!t) return;
    R.learn.banned.push(songKey(t.title, t.artist));
    const a = mainArtist(t.artist); R.learn.skips[a] = (R.learn.skips[a] || 0) + 2; saveLearn();
    const i = S.queue.indexOf(id);
    if (i > S.qi) { S.queue.splice(i, 1); S.auto.delete(id); saveQueue(); }
    toast(`Autoplay won't pick “${t.title}” again, and will play less like it`);
    radioTick();
  }
  async function moreLike(id) {
    const t = S.tracks.get(id); if (!t) return;
    // drop the radio songs still ahead and refill from the new seed
    S.queue = S.queue.filter((q, k) => k <= S.qi || !S.auto.has(q) || q === id);
    R.pinned = true; await reseed(t); saveQueue(); rerenderLists();
    toast(`Autoplay now follows “${t.title}”`);
    radioTick();
  }
  /** A radio song skipped early teaches the radio a little about the artist. */
  function noteSkip(t, at) {
    if (!t || !S.auto.has(t.id) || at > 30 || (t.dur && at * 1000 > t.dur / 2)) return;
    const a = mainArtist(t.artist); R.learn.skips[a] = (R.learn.skips[a] || 0) + 1; saveLearn();
  }
  const radioSeed = () => R.seed;
  /** Every song that starts playing counts as heard, so the radio never brings it back this session. */
  function radioPlayed(t) { if (t) { R.heard.push(ident(t)); if (R.heard.length > 2000) R.heard.splice(0, 500); } }
  function radioReset() { R.gen++; R.seed = null; R.seedFor = null; R.pool = null; R.pinned = false; R.recentArtists = []; }
  const radioWait = () => R.busy;
  Object.assign(globalThis, { radioWait, radioTick, radioReset, radioSeed, radioPlayed, notInterested, moreLike, noteSkip });
})();
