'use strict';
// Autoplay radio: song identity, duplicate prevention, scoring and variety. Run: node tests/radio.test.js
const assert = require('assert');
const R = require('../dist/radio.js');
let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };

// ---- one recording, many spellings
const numb = [
  ['Numb', 'Linkin Park'], ['Numb (Official Music Video) [4K UPGRADE]', 'Linkin Park'], ['Linkin Park - Numb', 'Linkin Park - Topic'],
  ['Numb - Remastered 2023', 'LinkinParkVEVO'], ['NUMB (feat. Someone)', 'Linkin Park, Someone'], ['Numb | Live in Texas', 'Linkin Park'],
];
for (const [t, a] of numb) ok(R.songKey(t, a) === 'linkinpark|numb', `"${t}" / "${a}" → ${R.songKey(t, a)}`);
ok(R.songKey('Beyoncé - Halo', 'Beyonce') === R.songKey('Halo', 'Beyoncé'), 'accents and the artist prefix fold together');
ok(R.songKey('Numb / Encore', 'Linkin Park') !== R.songKey('Numb', 'Linkin Park'), 'a mash-up is a different song');
ok(R.songKey('In the End', 'Linkin Park') !== R.songKey('Numb', 'Linkin Park'), 'different songs differ');
ok(R.baseTitle('Song - Remix', 'X') === 'song', 'a version suffix is dropped');
ok(R.mainArtist('Jay-Z & Linkin Park') === 'jayz', 'the first of several artists is the main one');

// ---- same-recording checks by every identity
const seed = { title: 'Numb', artist: 'Linkin Park', isrc: 'USWB10300474', dzId: 14629005, vid: 'kXYiU_JCYtU', year: 2003, gain: -6.7, bpm: 0, rank: 900000 };
ok(R.sameSong(seed, { title: 'Something else', artist: 'x', isrc: 'uswb10300474' }), 'same ISRC is the same recording, whatever the title');
ok(R.sameSong(seed, { title: 'x', artist: 'y', vid: 'kXYiU_JCYtU' }), 'same upload is the same recording');
ok(R.sameSong(seed, { title: 'x', artist: 'y', dzId: 14629005 }), 'same catalogue id is the same recording');
ok(R.sameSong(seed, { title: 'Numb (Official Video)', artist: 'Linkin Park - Topic' }), 'same title and artist after cleaning');
ok(!R.sameSong(seed, { title: 'Numb', artist: 'Marina and the Diamonds' }), 'another artist’s song with the same title is not the same');
ok(!R.sameSong(seed, { title: 'Faint', artist: 'Linkin Park', isrc: 'USWB10300475' }), 'a different song by the same artist is not the same');

// ---- eligible: the seed, heard songs, bans and duplicates never pass
const cands = [
  { title: 'Numb (Live)', artist: 'Linkin Park', weight: 1 },
  { title: 'Numb', artist: 'Linkin Park', dzId: 99, isrc: 'USWB10300474', weight: 1 },
  { title: 'Faint', artist: 'Linkin Park', weight: 0.6 },
  { title: 'Faint (Official Video)', artist: 'Linkin Park', weight: 0.6 },
  { title: 'Bring Me to Life', artist: 'Evanescence', weight: 0.9 },
  { title: 'Last Resort', artist: 'Papa Roach', weight: 0.9 },
  { title: 'Chop Suey!', artist: 'System Of A Down', weight: 0.8 },
];
const ctx = { seed, heard: [{ title: 'Chop Suey!', artist: 'System of a Down' }], banned: new Set([R.songKey('Last Resort', 'Papa Roach')]), taste: {}, recentArtists: [] };
const el = R.eligible(cands, ctx).map(c => c.title);
ok(!el.some(t => /numb/i.test(t)), 'no version of the seed is ever eligible');
ok(!el.includes('Chop Suey!'), 'a song heard this session is not eligible');
ok(!el.includes('Last Resort'), '"Not interested" songs are not eligible');
ok(el.filter(t => /faint/i.test(t)).length === 1, 'two uploads of one song count once');
ok(el.includes('Bring Me to Life'), 'a fitting song is eligible');

// ---- scoring: era, loudness, taste, variety
const base = { title: 'A', artist: 'Band A', weight: 0.8 };
ok(R.score({ ...base, year: 2002 }, ctx) > R.score({ ...base, year: 1975 }, ctx), 'a song from the same era scores higher');
ok(R.score({ ...base, year: 2003, gain: -7 }, ctx) > R.score({ ...base, year: 2003, gain: -16 }, ctx), 'similar loudness scores higher');
ok(R.score(base, { ...ctx, taste: { liked: { banda: 1 } } }) > R.score(base, ctx), 'liked artists score higher');
ok(R.score(base, { ...ctx, taste: { skips: { banda: 3 } } }) < R.score(base, ctx), 'often-skipped artists score lower');
ok(R.score(base, { ...ctx, recentArtists: ['banda'] }) < R.score(base, ctx) / 3, 'the artist just played waits');
ok(R.score({ ...base, artist: 'Linkin Park' }, ctx) < R.score(base, ctx), 'the seed artist is held back for variety');

// ---- a radio session: twenty picks, never a repeat, never the same artist twice in a row
{
  let s = 7; const rng = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const artists = ['Evanescence', 'Papa Roach', 'Three Days Grace', 'Breaking Benjamin', 'Sum 41', 'Disturbed', 'Chevelle', 'Linkin Park'];
  const pool = [];
  artists.forEach((a, i) => { for (let k = 0; k < 6; k++) { pool.push({ title: `Song ${k}`, artist: a, weight: 0.9 - i * 0.03, year: 2000 + k }); pool.push({ title: `Song ${k} (Official Video)`, artist: `${a} - Topic`, weight: 0.85 }); } });
  pool.push({ title: 'Numb', artist: 'Linkin Park', weight: 2 }, { title: 'Numb (Live)', artist: 'Linkin Park', weight: 2 });
  const c = { seed, heard: [], banned: new Set(), taste: {}, recentArtists: ['linkinpark'] }, got = [];
  for (let i = 0; i < 20; i++) {
    const { pick } = R.choose(pool, c, rng);
    ok(pick, `pick ${i + 1} found`);
    pool.splice(pool.indexOf(pick), 1);
    c.heard.push(pick); c.recentArtists.push(R.mainArtist(pick.artist)); got.push(pick);
  }
  const keys = got.map(p => R.songKey(p.title, p.artist));
  ok(new Set(keys).size === keys.length, 'twenty picks, twenty different songs');
  ok(!keys.includes('linkinpark|numb'), 'the seed never comes back');
  ok(got.every((p, i) => !i || R.mainArtist(p.artist) !== R.mainArtist(got[i - 1].artist)), 'never the same artist twice in a row');
  ok(new Set(got.map(p => R.mainArtist(p.artist))).size >= 6, `variety: ${new Set(got.map(p => R.mainArtist(p.artist))).size} artists in twenty songs`);
}
ok(R.choose([{ title: 'Numb', artist: 'Linkin Park', weight: 1 }], ctx).pick === null, 'nothing eligible: no pick, nothing invented');
// ---- genres: tags and Apple genres map onto Deezer's, the most specific words first
const G = [['Alternative Rock', 'Alternative'], ['Nu Metal', 'Metal'], ['Heavy Metal', 'Metal'], ['Post-Hardcore', 'Alternative'], ['Pop Punk', 'Alternative'],
  ['Hip-Hop/Rap', 'Rap/Hip Hop'], ['R&B/Soul', 'R&B'], ['Electronic', 'Electro'], ['Deep House', 'Electro'], ['Garage Rock', 'Rock'], ['Hard Rock', 'Rock'],
  ['Dance', 'Dance'], ['K-Pop', 'Pop'], ['Pop', 'Pop'], ['Classical', 'Classical'], ['Singer/Songwriter', 'Folk'], ['Soundtrack', 'Films/Games'], ['Rock', 'Rock'], ['', ''], ['Spoken Word', '']];
for (const [tag, want] of G) ok(R.genreOf(tag) === want, `genre "${tag}" → "${R.genreOf(tag)}", want "${want}"`);
ok(R.genreNear('Rock', 'Metal') && R.genreNear('Alternative', 'Rock') && !R.genreNear('Rock', 'Rap/Hip Hop'), 'Rock, Alternative and Metal are neighbours; Rap is not');
ok(R.genreNeighbours('Metal').includes('Rock') && !R.genreNeighbours('Metal').includes('Metal'), 'neighbours of a genre exclude itself');
{
  const seedG = { title: 'Numb', artist: 'Linkin Park', genre: 'Alternative', sub: 'Alternative Rock' };
  const base = { weight: 0.8, title: 'x', artist: 'Someone' };
  const same = R.score({ ...base, genre: 'Alternative' }, { seed: seedG }), near = R.score({ ...base, genre: 'Rock' }, { seed: seedG });
  const other = R.score({ ...base, genre: 'Pop' }, { seed: seedG }), unknown = R.score({ ...base, genre: '' }, { seed: seedG });
  ok(same > near && near > unknown && unknown > other, `same genre > neighbour > unknown > other genre (${[same, near, unknown, other].map(x => x.toFixed(2))})`);
  // a weaker same-genre candidate still beats a stronger one from another genre
  ok(R.score({ ...base, weight: 0.5, genre: 'Alternative' }, { seed: seedG }) > R.score({ ...base, weight: 1, genre: 'Pop' }, { seed: seedG }), 'genre outweighs the source weight');
  const g = { seed: seedG }, pool = [{ ...base, title: 'Pop hit', artist: 'P', weight: 1, genre: 'Pop' }, { ...base, title: 'Rock one', artist: 'Q', weight: 0.6, genre: 'Alternative' }];
  let rockFirst = 0; for (let i = 0; i < 50; i++) if (R.choose(pool, g, () => i / 50).ranked[0].c.genre === 'Alternative') rockFirst++;
  ok(rockFirst === 50, 'the same-genre candidate ranks first every time');
}

// a leading "The" is not part of an artist's identity (channel names often drop it)
ok(R.mainArtist('Smashing Pumpkins') === R.mainArtist('The Smashing Pumpkins'), '"The" does not split an artist');
ok(R.mainArtist('The The') !== '' && R.mainArtist('Theory of a Deadman') === R.mainArtist('Theory Of A Deadman'), 'only a separate leading "The" is dropped');

console.log(`radio: ${checks} checks passed`);
