// What Frost remembers when the lyrics services answer, say no, or can't be reached.
// Run: node tests/lyrics-find.test.js
'use strict';
const assert = require('assert');
const store = new Map();
globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
const L = require('../dist/fos-lyrics.js');
const song = n => ({ title: n, artist: 'Someone', dur: 200000 });
const fails = why => async () => { throw new Error(why); };
const found = async u => u.includes('lrclib') && u.includes('/get?')
  ? { id: 1, trackName: 'Tunnel', artistName: 'Someone', duration: 200, syncedLyrics: '[00:01.00] a\n[00:02.00] b\n[00:03.00] c' } : null;

(async () => {
  // no connection: an error, and the next try finds the song's lyrics
  for (const why of ['Failed to fetch', 'http 503', 'http 429']) {
    store.clear();
    await assert.rejects(L.find(song('Tunnel'), undefined, fails(why)), /unreachable/, why);
    assert.ok(!/"nf":true/.test([...store.values()].join()), `${why} must not be remembered as "no lyrics"`);
  }
  const got = await L.find(song('Tunnel'), undefined, found);
  assert.ok(got.synced && got.lines.length === 3);
  // a real "not found" is remembered
  assert.strictEqual(await L.find(song('Nowhere'), undefined, fails('http 404')), null);
  assert.ok(/"nf":true/.test([...store.values()].join()));
  console.log('lyrics-find: ok');
})().catch(e => { console.error(e); process.exit(1); });
