// Karaoke sync checks against real word-timed lyrics (LRCMux, saved in tests/data).
// Run: node tests/lyrics-sync.test.js
'use strict';
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const L = require('../dist/fos-lyrics.js');

function load(file) {
  const j = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', file), 'utf8'));
  const tr = j.track || {};
  return L.fromMux(j, [tr.title || ''], tr.duration).lines;
}

for (const file of fs.readdirSync(path.join(__dirname, 'data'))) {
  const lines = load(file);
  assert.ok(lines.length > 10 && lines.every(l => l.w), `${file}: every line has word timing`);
  const end = lines[lines.length - 1].e + 1;
  let lastI = -1, lastDone = -1;
  // walk the whole song at 60 updates a second, as the player does
  for (let now = 0; now < end; now += 1 / 60) {
    const i = L.lineAt(lines, now);
    assert.ok(i >= lastI, `${file}: line index never goes backwards while playing (${now.toFixed(2)}s)`);
    if (i !== lastI) lastDone = -1;
    lastI = i;
    if (i < 0) continue;
    const line = lines[i];
    const p = line.w.map((_, k) => L.wordProgress(line, k, now));
    // never more than one word partly sung, and everything before it is complete
    const live = p.filter(x => x > 0 && x < 1).length;
    assert.ok(live <= 1, `${file}: at most one live word at ${now.toFixed(2)}s`);
    const firstNotDone = p.findIndex(x => x < 1);
    if (firstNotDone >= 0) p.slice(firstNotDone + 1).forEach((x, k) => assert.strictEqual(x, 0, `${file}: words after the live one are upcoming (${now.toFixed(2)}s, word ${firstNotDone + 1 + k})`));
    // completed words stay completed: the count only grows within a line
    const done = p.filter(x => x >= 1).length;
    assert.ok(done >= lastDone, `${file}: a completed word never resets (${now.toFixed(2)}s)`);
    lastDone = done;
    // the whole line is never lit before its last word is actually reached
    if (now < line.w[line.w.length - 1].t) assert.ok(done < line.w.length, `${file}: whole line not lit early`);
  }
  // seeking backwards and forwards gives the same answer as playing through
  const mid = lines[Math.floor(lines.length / 2)], t = (mid.w[1].t + L.wordEnd(mid, 1)) / 2;
  assert.strictEqual(lines[L.lineAt(lines, t)], mid, `${file}: seek lands on the right line`);
  assert.ok(L.wordProgress(mid, 1, t) > 0.4 && L.wordProgress(mid, 1, t) < 0.6, `${file}: seek lands mid-word`);
  assert.strictEqual(L.wordProgress(mid, 0, t), 1, `${file}: earlier word complete after a seek`);
  assert.strictEqual(L.wordProgress(mid, 2, t), 0, `${file}: later word upcoming after a seek`);
  console.log(`ok  ${file}: ${lines.length} lines, ${lines.reduce((a, l) => a + l.w.length, 0)} words`);
}
