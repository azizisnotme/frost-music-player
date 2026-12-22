'use strict';
// Connectivity states: one lost request isn't offline, checks always end, retries slow down. Run: node tests/net.test.js
const assert = require('assert');
const { create, limited, LIMITS } = require('../dist/net.js');
let checks = 0;
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, ...(m ? [m] : [])); checks++; };

// a hand-driven clock
function rig({ answers = [], link = true } = {}) {
  const timers = []; let n = 0;
  const r = { seen: [], link, answers, waits: [], probes: 0 };
  r.net = create({
    probe: () => { r.probes++; const a = r.answers.length ? r.answers.shift() : false; return a === 'hang' ? new Promise(() => { }) : a === 'throw' ? Promise.reject(new Error('x')) : Promise.resolve(a); },
    link: () => r.link, onChange: (s, was) => r.seen.push(`${was}>${s}`), limit: 8000,
    setTimeout: (f, ms) => { timers.push({ id: ++n, f, ms }); return n; },
    clearTimeout: id => { const i = timers.findIndex(t => t.id === id); if (i >= 0) timers.splice(i, 1); },
  });
  r.fire = async ms => { const i = timers.findIndex(t => t.ms === ms); assert.ok(i >= 0, `no ${ms} ms timer in ${timers.map(t => t.ms)}`); timers.splice(i, 1)[0].f(); await new Promise(r => setImmediate(r)); };
  r.timers = () => timers.map(t => t.ms);
  return r;
}

(async () => {
  let r = rig({ answers: [true] });
  eq(r.net.state, 'connecting'); eq(r.net.usable, true, 'nothing is blocked while the first check runs');
  eq(await r.net.check(), true); eq(r.net.state, 'online'); eq(r.timers(), [], 'no polling while online');

  // one lost request, then an answer
  r.answers = [false, true]; r.seen.length = 0;
  eq(await r.net.check(), true, 'still usable after one failure'); eq(r.net.state, 'reconnecting');
  await r.fire(1500); eq(r.net.state, 'online'); eq(r.seen, ['online>reconnecting', 'reconnecting>online']);

  // two in a row with a network: failed, with retries that slow down and stay quiet
  r.answers = []; r.seen.length = 0;
  await r.net.check(); await r.fire(1500);
  eq(r.net.state, 'failed'); eq(r.net.usable, false);
  for (const s of [5, 10, 20, 30, 60, 60]) { eq(r.timers(), [s * 1000]); await r.fire(s * 1000); }
  eq(r.seen, ['online>reconnecting', 'reconnecting>failed'], 'background retries announce nothing');
  // the user asks: it says so, then says how it went
  r.seen.length = 0; r.answers = [true];
  await r.net.check(true); eq(r.seen, ['failed>connecting', 'connecting>online']);

  // no network at all is immediate, and asks nothing
  r.link = false; r.probes = 0; r.seen.length = 0;
  await r.net.check(); eq(r.net.state, 'offline'); eq(r.probes, 0);
  r.link = true; r.answers = [true]; await r.net.check(); eq(r.net.state, 'online', 'recovers by itself');

  // a probe that never answers, or throws, still ends
  r = rig({ answers: ['hang', 'throw'] });
  const p = r.net.check(); await r.fire(8000); eq(await p, true); await r.fire(1500);
  eq(r.net.state, 'failed'); eq(r.seen, ['connecting>failed']);

  // callers share one check
  r = rig({ answers: [true, true] });
  await Promise.all([r.net.check(), r.net.check(), r.net.check()]); eq(r.probes, 1);

  // backend calls: listed ones end, the rest are left alone
  await assert.rejects(limited(new Promise(() => { }), 'music_search', 1), /No answer in time/); checks++;
  eq(await limited(Promise.resolve(7), 'music_search', 1), 7);
  const scan = Promise.resolve(1); eq(limited(scan, 'library_scan') === scan, true); eq('library_import_files' in LIMITS, false);
  console.log(`net: all ${checks} checks passed`);
})().catch(e => { console.error(e); process.exit(1); });
