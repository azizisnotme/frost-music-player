'use strict';
/* Autoplay radio: when the queue runs out, Frost keeps playing songs similar to the one that started it.
   Genre first: the seed's genre comes from its Deezer album (else Apple's song genre, else the file's tag),
   and every candidate's genre is read from its own Deezer album before it counts, so a same-genre song
   leads, a neighbouring genre (Alternative and Metal next to Rock) follows, and another genre is a last
   resort. Candidates come from Deezer's public API (the seed artist's radio mix, related artists' top
   songs, the seed's genre chart) and from your library; when they run out, the neighbouring genres'
   charts, then the overall chart and the whole library. Every candidate is also scored on release year,
   loudness, tempo, popularity, your likes, plays and skips, and artist variety. A pick is only queued after it has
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
    // "Smashing Pumpkins" (a channel name) and "The Smashing Pumpkins" (the catalogue) are one artist
    s = s.replace(/^\s*the\s+/, '');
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

  // ---- genres, by Deezer's genre names. A file tag or Apple genre ("Alternative Rock", "Hip-Hop/Rap") maps onto
  // them; the most specific words are tried first, so "nu metal" is Metal and "pop punk" is Alternative.
  const GENRE_WORDS = [
    [/metal|deathcore|djent|thrash|grindcore|\bdoom\b/, 'Metal'],
    [/alternative|alt[ -]rock|indie|grunge|emo\b|post[ -]?hardcore|post[ -]?punk|shoegaze|punk/, 'Alternative'],
    [/hip[ -]?hop|\brap\b|trap|drill|grime/, 'Rap/Hip Hop'],
    [/r&b|rnb|rhythm and blues/, 'R&B'],
    [/brazil|\bmpb\b|samba|bossa|sertanejo|funk carioca|pagode/, 'Brazilian Music'],
    [/soul|funk|motown/, 'Soul & Funk'],
    [/reggaeton|urbano/, 'Reggaeton'], [/salsa/, 'Salsa'], [/cumbia/, 'Cumbia'],
    [/latin|latino|bachata|regional mexican|banda|corrido|mariachi/, 'Latin Music'],
    [/rock/, 'Rock'],
    [/house|techno|trance|dubstep|drum ?(?:and|&|n|'n') ?bass|\bdnb\b|edm|electro|electronic|synth|ambient|idm|garage|downtempo|chill|lo-?fi/, 'Electro'],
    [/dance|disco/, 'Dance'],
    [/k-?pop|j-?pop|pop/, 'Pop'],
    [/country|americana|bluegrass/, 'Country'], [/folk|singer.?songwriter|acoustic/, 'Folk'], [/blues/, 'Blues'],
    [/jazz|swing|bebop/, 'Jazz'], [/reggae|dancehall|\bska\b/, 'Reggae'],
    [/classical|orchestral|opera|baroque|symphon|chamber/, 'Classical'],
    [/soundtrack|score|film|game|anime/, 'Films/Games'], [/christian|gospel|worship/, 'Christian'],
    [/kids|children/, 'Kids'], [/afro|african|amapiano|highlife/, 'African Music'], [/bollywood|indian|filmi/, 'Indian Music'],
  ];
  const GENRE_NAMES = new Set(GENRE_WORDS.map(x => x[1]));
  /** A genre name or tag as one of Deezer's genres; '' when it isn't one. */
  function genreOf(tag) {
    if (!tag || tag === '-') return '';
    if (GENRE_NAMES.has(tag)) return tag;
    const s = fold(tag);
    return (GENRE_WORDS.find(([re]) => re.test(s)) || [])[1] || '';
  }
  // genres that sit close together (a subgenre and its parent, or neighbours)
  const GENRE_NEAR = [['Rock', 'Alternative', 'Metal'], ['Electro', 'Dance'], ['Rap/Hip Hop', 'R&B'], ['R&B', 'Soul & Funk'], ['Pop', 'Dance'], ['Pop', 'R&B'],
    ['Latin Music', 'Reggaeton', 'Salsa', 'Cumbia'], ['Country', 'Folk'], ['Folk', 'Blues'], ['Jazz', 'Blues', 'Soul & Funk'], ['Classical', 'Films/Games']];
  const genreNear = (a, b) => !!a && !!b && (a === b || GENRE_NEAR.some(g => g.includes(a) && g.includes(b)));
  const genreNeighbours = g => [...new Set(GENRE_NEAR.filter(x => x.includes(g)).flat())].filter(x => x !== g);
  /** How a candidate's genre counts: the same genre leads, a neighbour is fine, another genre is a last resort. */
  function genreFit(seed, c) {
    const sg = genreOf(seed.genre), cg = genreOf(c.genre);
    if (!sg) return 1;
    if (!cg) return 0.75;
    if (sg === cg) return 1.6 * (seed.sub && c.sub && fold(seed.sub) === fold(c.sub) ? 1.15 : 1);
    return genreNear(sg, cg) ? 1.1 : 0.3;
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
    s *= genreFit(seed, c);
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

  const api = { mainArtist, baseTitle, songKey, sameSong, score, eligible, choose, genreOf, genreFit, genreNear, genreNeighbours };
  if (typeof module === 'object' && module.exports) { module.exports = api; return; }
  globalThis.FrostRadio = api;

  // ------------------------------------------------------------------ the radio in the app
  // songs kept ready after the current one. A phone stops this page while its screen is off: Android's player
  // wakes it for each song, iOS plays what is there
  const AHEAD = !NATIVE ? 3 : ANDROID ? 8 : 15;
  const PICK_MS = 20000, PASS_MS = 75000, ENSURE_MS = 30000, RETRY_S = [10, 30, 60, 120];
  const R = {
    seed: null,          // { title, artist, dzId, artistId, isrc, year, gain, bpm, rank, dur, genre, sub, vid }
    seedFor: null,       // library id the seed was built from
    pool: null,          // candidates for this seed (Promise)
    heard: [],           // identities played or queued this session
    recentArtists: [],
    busy: null,
    learn: { banned: [], skips: {} },
    gen: 0,              // bumped when a new queue starts or the seed changes: older passes are dropped
    pinned: false,       // "More like this" keeps its seed until a new queue starts
    status: 'idle',      // idle | finding | ready | failed (what the queue shows; never "finding" when nothing runs)
    why: '', retry: 0, retryN: 0, widened: 0,
  };
  const ident = t => ({ title: t.title, artist: t.artist, vid: t.kind === 'yt' ? t.path : '', dzId: t.dzId, isrc: t.isrc });
  invoke('state_get', { key: 'radio' }).then(v => { try { const o = JSON.parse(v || '{}'); R.learn = { banned: o.banned || [], skips: o.skips || {} }; } catch { } }).catch(() => {});
  const saveLearn = () => invoke('state_set', { key: 'radio', value: JSON.stringify({ banned: R.learn.banned.slice(-500), skips: R.learn.skips }) }).catch(() => {});
  const within = (p, ms, what) => { let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} took too long`)), ms); })]).finally(() => clearTimeout(t)); };
  const SEASONAL = /christmas|xmas|navidad|no[eë]l|weihnacht|santa|jingle|sleigh|mistletoe|rudolph|snowman/i;

  function setStatus(st, why = '') {
    if (R.status === st && R.why === why) return;
    R.status = st; R.why = why;
    if (S.route && S.route.v === 'queue' && typeof rerenderLists === 'function') rerenderLists();
  }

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
    title: t.title, artist: t.artist?.name || '', album: t.album?.title || '', albumId: t.album?.id || 0, dur: (t.duration || 0) * 1000, art: t.album?.cover_xl || t.album?.cover_big || '',
    isrc: t.isrc || '', dzId: t.id, artistId: t.artist?.id, rank: t.rank || 0, weight, via, genre: '',
  });

  // ---- genres: Deezer's album genre is the truth for catalogue songs; Apple's song genre and the file's own tag fill in
  let genreIds = null;
  async function genreId(name) {
    if (!name) return 0;
    if (!genreIds) genreIds = cat('genre').then(r => new Map((r.data || []).filter(g => g.id > 0).map(g => [g.name, g.id]))).catch(() => { genreIds = null; return new Map(); });
    return (await genreIds).get(name) || 0;
  }
  async function albumGenre(albumId) {
    if (!albumId) return '';
    const a = await cat(`album/${albumId}`).catch(() => null);
    const gs = a?.genres?.data || [];
    return (gs.find(g => g.id === a.genre_id) || gs[0])?.name || '';
  }
  /** The song's genre on Apple's public search (and, when the song itself isn't there, its artist's). */
  async function appleGenre(t) {
    const want = baseTitle(t.title, t.artist), wa = mainArtist(t.artist);
    if (!wa) return '';
    const r = await catUrl(`https://itunes.apple.com/search?term=${enc(`${t.artist} ${want}`)}&entity=song&limit=15`).catch(() => null);
    const rows = (r?.results || []).filter(x => mainArtist(x.artistName) === wa);
    return (rows.find(x => baseTitle(x.trackName, x.artistName) === want) || rows[0])?.primaryGenreName || '';
  }

  /** The seed: the song on Deezer when it is there, its genre from the best source, and its artist when that
   *  artist is the right one. Never null: with only a genre (or nothing) the genre charts and library still work. */
  async function findSeed(t) {
    const want = baseTitle(t.title, t.artist), wa = mainArtist(t.artist);
    const appleP = appleGenre(t).catch(() => '');
    const tag = t.genre || '';
    const tries = [`search?q=${enc(`artist:"${t.artist}" track:"${want}"`)}&limit=10`, `search?q=${enc(`${t.artist} ${want}`)}&limit=10`, `search?q=${enc(want)}&limit=15`];
    for (const q of tries) {
      const r = await cat(q).catch(() => null);
      const hit = (r?.data || []).find(x => baseTitle(x.title, x.artist?.name) === want && (!wa || mainArtist(x.artist?.name) === wa || wa.includes(mainArtist(x.artist?.name)))
        && (!t.dur || !x.duration || Math.abs(x.duration * 1000 - t.dur) < 20000));
      if (hit) {
        const full = await cat(`track/${hit.id}`).catch(() => hit);
        const apple = await appleP;
        const genre = await albumGenre(full.album?.id) || genreOf(apple) || genreOf(tag);
        return { ...dzCand(full, 1, 'seed'), year: +String(full.release_date || '').slice(0, 4) || 0, gain: full.gain ?? null, bpm: full.bpm || 0, vid: t.kind === 'yt' ? t.path : '', genre, sub: tag || apple || genre };
      }
    }
    // not in Deezer's catalogue: the genre still comes from Apple or the file
    const apple = await appleP;
    const seed = { title: t.title, artist: t.artist, dur: t.dur, year: t.year || 0, genre: genreOf(apple) || genreOf(tag), sub: tag || apple, vid: t.kind === 'yt' ? t.path : '', gain: null, bpm: 0, rank: 0 };
    const a = t.artist ? await cat(`search/artist?q=${enc(t.artist)}&limit=5`).then(r => (r.data || []).find(x => mainArtist(x.name) === wa) || null).catch(() => null) : null;
    if (a) {
      // a name alone can be another act with the same name: keep it only when its music is in the same family
      const top = await cat(`artist/${a.id}/top?limit=3`).catch(() => null);
      const ag = await albumGenre(top?.data?.[0]?.album?.id);
      if (!seed.genre || !ag || genreNear(seed.genre, ag)) { seed.artistId = a.id; if (!seed.genre) seed.genre = ag; }
    }
    if (!seed.sub) seed.sub = seed.genre;
    return seed;
  }

  // library songs that fit: related artists, the same artist, or the same genre (any era)
  function libraryCands(seed, related, any = false) {
    const rel = new Set(related.map(mainArtist)), sa = mainArtist(seed.artist);
    const out = [];
    for (const t of S.all) {
      const a = mainArtist(t.artist), g = genreOf(t.genre);
      let w = 0;
      if (rel.has(a)) w = 0.8;
      else if (a === sa) w = 0.5;
      else if (seed.genre && g && genreNear(seed.genre, g)) w = g === seed.genre ? 0.6 : 0.4;
      else if (any) w = 0.15;
      if (!w || (!S.net && needsNet(t))) continue;
      out.push({ title: t.title, artist: t.artist, dur: t.dur, year: t.year || 0, genre: g, sub: t.genre || '', lib: t.id, vid: t.kind === 'yt' ? t.path : '', weight: w, via: 'library' });
    }
    return out;
  }

  const chartCands = async (name, weight) => {
    const id = await genreId(name); if (!id) return [];
    const r = await cat(`chart/${id}/tracks?limit=100`).catch(() => null);
    // a genre chart is only a list of candidates: each one's genre is checked on its own album before it counts
    return (r?.data || []).map((t, i) => dzCand(t, weight * (1 - i * 0.002), `chart:${name}`));
  };

  async function buildPool(seed) {
    const out = [], related = [];
    // offline, the catalogue answers from Frost's cache when it has the pages; otherwise only the library
    const jobs = [];
    if (seed.artistId) jobs.push((async () => {
      const [radio, rel, top] = await Promise.all([cat(`artist/${seed.artistId}/radio?limit=50`), cat(`artist/${seed.artistId}/related?limit=10`), cat(`artist/${seed.artistId}/top?limit=10`)].map(p => p.catch(() => null)));
      (radio?.data || []).forEach((t, i) => out.push(dzCand(t, 1 - i * 0.004, 'radio')));
      (top?.data || []).forEach((t, i) => out.push(dzCand(t, 0.5 - i * 0.02, 'artist')));
      const rels = (rel?.data || []).slice(0, 8);
      related.push(...rels.map(a => a.name));
      const tops = await Promise.all(rels.map(a => cat(`artist/${a.id}/top?limit=5`).catch(() => null)));
      tops.forEach((r, j) => (r?.data || []).forEach((t, i) => out.push(dzCand(t, (0.85 - j * 0.03) * (1 - i * 0.05), 'related'))));
    })());
    if (seed.genre) jobs.push(chartCands(seed.genre, 0.7).then(c => out.push(...c)));
    await Promise.all(jobs);
    out.push(...libraryCands(seed, related));
    return out.filter(c => !SEASONAL.test(`${c.title} ${c.album || ''}`) || SEASONAL.test(seed.title || ''));
  }

  /** When the pool runs dry: first the neighbouring genres, then the overall chart and the whole library. */
  async function widen(pool) {
    const seed = R.seed || {};
    R.widened++;
    let add = [];
    if (R.widened === 1 && seed.genre) {
      const near = genreNeighbours(seed.genre);
      add = (await Promise.all(near.map(g => chartCands(g, 0.45)))).flat();
    } else if (R.widened <= 2) {
      const r = await cat('chart/0/tracks?limit=100').catch(() => null);
      add = (r?.data || []).map((t, i) => dzCand(t, 0.25 * (1 - i * 0.002), 'chart'));
      add.push(...libraryCands(seed, [], true));
      R.widened = 2;
    } else return false;
    add = add.filter(c => !SEASONAL.test(`${c.title} ${c.album || ''}`));
    pool.push(...add);
    return add.length > 0;
  }

  // year, loudness, tempo and the album's genre for the strongest candidates (cached requests)
  async function enrich(cands) {
    await Promise.all(cands.filter(c => c.dzId && (c.year == null || !c.genre)).map(async c => {
      if (c.year == null) {
        const f = await cat(`track/${c.dzId}`).catch(() => null);
        c.year = +String(f?.release_date || '').slice(0, 4) || 0; c.gain = f?.gain ?? null; c.bpm = f?.bpm || 0; c.isrc = c.isrc || f?.isrc || '';
        if (!c.albumId) c.albumId = f?.album?.id || 0;
      }
      if (!c.genre) c.genre = await albumGenre(c.albumId) || '-';
    }));
  }

  function seedFrom(t) {
    return (async () => {
      const found = await within(findSeed(t), 15000, 'Looking up the song').catch(() => null);
      return found || { title: t.title, artist: t.artist, dur: t.dur, year: t.year || 0, genre: genreOf(t.genre), sub: t.genre || '', vid: t.kind === 'yt' ? t.path : '', gain: null, bpm: 0, rank: 0 };
    })();
  }

  /** Starts (or restarts) the radio from a song: "More like this", or the end of a manual queue. */
  async function reseed(t) {
    R.seedFor = t.id; R.seed = null; R.widened = 0; R.recentArtists = [mainArtist(t.artist)];
    R.pool = seedFrom(t).then(async seed => { R.seed = seed; return buildPool(seed); });
    R.heard.push(ident(t));
    return R.pool;
  }

  /** One more song after the queue's end; resolves to a library id, or null when nothing fits. */
  async function nextPick(gen) {
    const pool = await R.pool;
    const queued = S.queue.slice(S.qi).map(id => S.tracks.get(id)).filter(Boolean).map(ident);
    const tst = taste(), banned = new Set(R.learn.banned);
    const ctx = () => ({ seed: R.seed, heard: R.heard.concat(queued), banned, taste: tst, recentArtists: R.recentArtists });
    let first = null;
    for (let tries = 0; tries < 12; tries++) {
      if (gen !== R.gen) return null;
      if (!first) {
        // enrich only what could win: the best 24 by the cheap signals
        first = eligible(pool, ctx()).map(c => ({ c, s: score(c, ctx()) })).sort((a, b) => b.s - a.s).slice(0, 24).map(x => x.c);
        await within(enrich(first), 12000, 'Reading genres').catch(() => {});
      }
      const { pick } = choose(first.length ? first.concat(pool) : pool, ctx());
      if (!pick) { if (await widen(pool).catch(() => false)) { first = null; continue; } return null; }
      for (const list of [pool, first]) { const i = list.indexOf(pick); if (i >= 0) list.splice(i, 1); }
      let id = pick.lib ?? null;
      if (id == null) {
        // offline nothing new can be matched: only a song already in the library that plays offline
        id = S.net ? await within(resolveCat(pick), PICK_MS, 'Matching a song').catch(() => null) : S.all.find(r => !needsNet(r) && sameSong(ident(r), pick))?.id ?? null;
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

  /** Whether autoplay may add songs to this queue: on, not repeating, and a single song (or collections allowed). */
  function radioActive() {
    return !!S.settings.autoplay && S.settings.repeat !== 'all' && S.qi >= 0 && (S.qmode === 'song' || !!S.settings.autoplayLists);
  }

  function scheduleRetry(gen, id) {
    clearTimeout(R.retry);
    if (R.retryN >= RETRY_S.length) return;
    const wait = RETRY_S[R.retryN++] * 1000;
    R.retry = setTimeout(() => {
      if (gen !== R.gen || S.queue[S.qi] !== id) return;
      // start over: the network may be back, or the catalogue may answer this time
      R.pool = null;
      radioTick();
    }, wait);
  }

  /** Keeps a few songs ready after the current one, found as soon as a song starts. */
  function radioTick() {
    if (!radioActive() || R.busy) { if (!radioActive()) setStatus('idle'); return; }
    const t = S.tracks.get(S.queue[S.qi]); if (!t) return;
    if (S.queue.length - 1 - S.qi >= AHEAD) { setStatus('ready'); return; }
    clearTimeout(R.retry);
    const gen = R.gen;
    setStatus('finding');
    R.busy = within((async () => {
      // the radio keeps its seed while it plays its own songs; a song you chose becomes the new seed
      if (!R.pool || (!R.pinned && !S.auto.has(t.id) && R.seedFor !== t.id)) await reseed(t);
      for (let k = S.queue.length - 1 - S.qi; k < AHEAD; k++) {
        const id = await nextPick(gen);
        if (gen !== R.gen || S.queue[S.qi] !== t.id) return;
        if (id == null) break;
        if (!S.queue.includes(id)) { S.queue.push(id); S.auto.add(id); saveQueue(); rerenderLists(); }
      }
      if (S.queue.length - 1 - S.qi <= 0) throw new Error(S.net ? 'no playable match yet' : 'offline, and no similar song in your library plays offline');
    })(), PASS_MS, 'Finding similar songs')
      .then(() => { if (gen === R.gen) { if (NATIVE) prefetchNext(); R.retryN = 0; setStatus(S.queue.length - 1 > S.qi ? 'ready' : 'idle'); } })
      .catch(e => { if (gen === R.gen) { console.warn('autoplay', e); setStatus('failed', e.message || String(e)); scheduleRetry(gen, t.id); } })
      .finally(() => { R.busy = null; if (gen !== R.gen) radioTick(); });
  }

  /** At the end of the queue: makes sure a next song exists if autoplay can find one (bounded wait). */
  async function radioEnsure() {
    if (!radioActive()) return false;
    if (S.queue.length - 1 > S.qi) return true;
    if (!R.busy) { R.retryN = 0; radioTick(); }
    await within(Promise.resolve(R.busy), ENSURE_MS, 'x').catch(() => {});
    if (S.queue.length - 1 > S.qi) return true;
    toast(`Autoplay couldn't find a song to play next${R.why ? ` (${R.why})` : ''}. It tries again when you play something.`, true);
    return false;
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
    // make this song the seed and refill from it: picks before it stay, so it keeps its place, and only the
    // radio songs after it make way for the new ones
    const at = S.queue.indexOf(id);
    S.queue = S.queue.filter((q, k) => k <= Math.max(S.qi, at) || !S.auto.has(q));
    if (!radioActive()) S.qmode = 'song';
    R.gen++; R.pinned = true; R.retryN = 0; clearTimeout(R.retry);
    await reseed(t); saveQueue(); rerenderLists();
    toast(`Autoplay now follows “${t.title}”`);
    radioTick();
  }
  /** A radio song skipped early teaches the radio a little about the artist. */
  function noteSkip(t, at) {
    if (!t || !S.auto.has(t.id) || at > 30 || (t.dur && at * 1000 > t.dur / 2)) return;
    const a = mainArtist(t.artist); R.learn.skips[a] = (R.learn.skips[a] || 0) + 1; saveLearn();
  }
  const radioSeed = () => R.seed;
  const radioStatus = () => ({ status: R.status, why: R.why, seed: R.seed, active: radioActive() });
  /** Every song that starts playing counts as heard, so the radio never brings it back this session. */
  function radioPlayed(t) { if (t) { R.heard.push(ident(t)); if (R.heard.length > 2000) R.heard.splice(0, 500); } }
  function radioReset() { R.gen++; clearTimeout(R.retry); R.retryN = 0; R.seed = null; R.seedFor = null; R.pool = null; R.pinned = false; R.recentArtists = []; R.widened = 0; R.status = 'idle'; R.why = ''; }
  const radioWait = () => R.busy;
  Object.assign(globalThis, { radioWait, radioTick, radioReset, radioSeed, radioStatus, radioActive, radioEnsure, radioPlayed, notInterested, moreLike, noteSkip });
})();
