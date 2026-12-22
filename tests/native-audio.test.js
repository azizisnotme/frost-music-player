'use strict';
// The phone player's page side: queue windows, stale events, transitions, waking up. Run: node tests/native-audio.test.js
const assert = require('assert');
const { NativeAudio, windowOf, parseKey, locate, isPhone } = require('../dist/native-audio.js');
let checks = 0;
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, ...(m ? [m] : [])); checks++; };

// ---- windows
const long = Array.from({ length: 1000 }, (_, i) => i + 1), all = () => true;
let w = windowOf([5, 6, 7], 1, 'all', all);
eq([w.entries.length, w.index, w.repeat], [3, 1, 'all'], 'a short queue goes over whole and wraps natively');
w = windowOf(long, 500, 'all', all);
eq([w.entries.length, w.index, w.entries[w.index].id, w.repeat], [171, 20, 501, 'off'], 'part of a long queue must not wrap onto itself');
w = windowOf(long, 3, 'one', all); eq([w.index, w.repeat], [3, 'one']);
w = windowOf(long, 999, 'off', all); eq([w.entries.length, w.entries[w.index].id], [21, 1000]);
w = windowOf([1, 2, 3, 4], 2, 'off', id => id === 4); eq(w.entries, [{ i: 2, id: 3 }, { i: 3, id: 4 }], 'songs that need the internet are left out, the current one stays'); eq(w.index, 0);

// ---- finding the song again after the queue changed
eq(parseKey('4:12:99'), { gen: 4, i: 12, id: 99 }); eq(parseKey(''), null);
eq(locate([1, 2, 3], 0, { i: 2, id: 3 }), 2);
eq(locate([9, 1, 2, 3], 1, { i: 2, id: 3 }), 3, 'moved by an insert');
eq(locate([3, 8, 8, 3, 8], 4, { i: 1, id: 3 }), 3, 'the nearest of two copies');
eq(locate([1], 0, { i: 0, id: 5 }), -1);

eq(isPhone({ userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 8)' }), true);
eq(isPhone({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)', maxTouchPoints: 5 }), true, 'iPads call themselves Macs');
eq(isPhone({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/140', maxTouchPoints: 10 }), false, 'a Windows touch screen is not a phone');

// ---- a fake native side
function rig() {
  const r = { t: 0, sent: [], log: [], state: { active: false, key: '', playing: false, pos: 0, dur: 200, speed: 1 }, wait: null };
  r.a = new NativeAudio(async (cmd, args) => {
    r.sent.push(cmd);
    if (cmd === 'set_queue') Object.assign(r.state, { active: true, key: args.items[args.index].key, playing: args.play, pos: args.pos, ended: false });
    if (cmd === 'update_queue') r.state.key = args.items[args.index].key;
    if (cmd === 'pause') r.state.playing = false;
    if (cmd === 'play') r.state.playing = true;
    if (cmd === 'seek') r.state.pos = args.pos;
    if (r.wait) await r.wait;
    if (cmd === 'state' && !(args && args.peek)) { const s = { ...r.state, started: r.started || [], failed: r.failed || [] }; r.started = r.failed = []; return s; }
    return cmd === 'set_options' ? undefined : { ...r.state };
  }, () => r.t);
  for (const e of ['play', 'pause', 'ended', 'transition', 'started', 'failed', 'sleepdone']) r.a.addEventListener(e, x => r.log.push(x.detail ? `${e}:${JSON.stringify(x.detail.id ?? x.detail)}` : e));
  return r;
}
const make = id => ({ url: `u${id}` });
const tickle = () => new Promise(r => setImmediate(r));

(async () => {
  let r = rig(), a = r.a;
  eq([a.src, a.paused, Number.isNaN(a.duration)], ['', true, true]);
  await a.start(windowOf([10, 11, 12], 0, 'off', all), make, 5, true);
  eq([a.src, a.paused, a.currentTime, a.duration], ['native', false, 5, 200]); eq(r.log, ['play']);
  r.t = 3000; eq(a.currentTime, 8, 'time runs between reports'); a.playbackRate = 2; r.t = 4000; eq(a.currentTime, 10);
  a.pause(); eq(a.paused, true); await tickle(); r.t = 9000; eq(a.currentTime, 0 + a.pos); eq(r.log, ['play', 'pause']);

  // the native side moves on by itself
  r.log.length = 0;
  a.apply({ ...r.state, playing: true, key: '1:1:11', pos: 0.1 }); eq(r.log, ['transition:11', 'play']);
  // an edit of the queue gives the same song a new key: not a transition
  r.log.length = 0; Object.assign(r.state, { playing: true, key: '1:1:11' });
  await a.update(windowOf([10, 11, 13, 12], 1, 'off', all), make); eq(r.log, []); eq(parseKey(a.key).gen, 2);

  // a new selection: what the old song still reports is ignored
  r.log.length = 0;
  await a.start(windowOf([50, 51], 0, 'off', all), make, 0, true);
  a.apply({ ...r.state, key: '1:2:12', playing: false }); eq([a.paused, r.log], [false, []]);
  // and an event that arrives while a command is on its way doesn't undo it
  let go; r.wait = new Promise(x => { go = x; });
  a.pause(); a.apply({ ...r.state, playing: true, key: a.key }); eq(a.paused, true); go(); r.wait = null; await tickle(); eq(a.paused, true);

  // the end of the queue, seen live and found out after sleeping
  r.log.length = 0; a.play(); await tickle();
  const end = { ...r.state, key: a.key, playing: false, ended: true };
  a.apply(end); a.apply(end); eq(r.log, ['play', 'pause', 'ended'], 'once');
  r = rig(); a = r.a; await a.start(windowOf([1, 2], 0, 'off', all), make, 0, true); r.log.length = 0;
  a.apply({ ...r.state, key: '1:1:2', playing: false, ended: true }, true); eq(r.log, ['transition:2', 'pause'], 'opening the app must not start music');

  // play counts and failures collected while the page slept are handed over once
  r.started = ['1:0:1', '1:1:2']; r.failed = ['1:1:2']; r.log.length = 0;
  a.apply({ ...r.state, key: '1:1:2', playing: false, pending: 3, ended: true }); await tickle(); await tickle();
  eq(r.log, ['started:[1,2]', 'failed:{"ids":[2],"error":""}']);

  // the sleep timer, and the service being closed
  r.log.length = 0; Object.assign(r.state, { sleepLeft: 60, key: '1:1:2' }); await a.sleep(60, false);
  a.apply({ ...r.state, sleepLeft: 0, playing: false, ended: true }); eq(r.log.includes('sleepdone'), true);
  a.apply({ active: false, key: '' }); eq([a.src, a.paused], ['', true]);

  // "playing" arrives before the older answer "loading": the newer one wins, or the progress bar stands still
  r = rig(); await r.a.start(windowOf([1, 2], 0, 'off', all), make, 0, true);
  r.state.buffering = false; const native = r.a.call;
  r.a.call = async (cmd, args) => {
    if (cmd !== 'play') return native(cmd, args);
    const old = { ...r.state, buffering: true };
    r.a.apply({ ...r.state });
    return old;
  };
  await r.a.play(); await new Promise(res => setTimeout(res, 5));
  eq(r.a.buffering, false); eq(r.sent.at(-1), 'state', 'asks again after an event it had to leave out');

  // like a real element's: the queue is only sent again when the ids compare equal as text
  a.dataset.id = 7; eq(a.dataset.id, '7');

  // a reloaded page takes over a player that kept going
  r = rig(); Object.assign(r.state, { active: true, key: '7:3:42', playing: true, pos: 30 });
  eq(await r.a.adopt(), { gen: 7, i: 3, id: 42 }); eq([r.a.src, r.a.paused, r.a.currentTime], ['native', false, 30]);
  r.log.length = 0; await r.a.start(windowOf([42, 43], 1, 'off', all), make, 0, true); eq(parseKey(r.a.key).gen, 8);
  console.log(`native-audio: all ${checks} checks passed`);
})().catch(e => { console.error(e); process.exit(1); });
