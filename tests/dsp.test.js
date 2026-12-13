// Objective checks of the audio processing in dist/dsp.js: volume curve, each effect, the limiter,
// stability and speed. Measurements are printed so they can be read, not only asserted.
// Run: node tests/dsp.test.js
'use strict';
const assert = require('assert');
const A = require('../dist/dsp.js');
const { FrostDsp, volumeGain, volumeFromGain, gainToDb, dbToGain } = A;

const db = g => gainToDb(g).toFixed(2);
// a seeded generator so every run measures the same "noise"
function rng(seed = 1) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1; }
const sine = (f, fs, n, amp = 1, ph = 0) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin(2 * Math.PI * f * i / fs + ph));
const noise = (n, amp, seed) => { const r = rng(seed); return Float32Array.from({ length: n }, () => amp * r()); };
function run(dsp, L, R, block = 128) {
  const n = L.length, oL = new Float32Array(n), oR = new Float32Array(n);
  for (let i = 0; i < n; i += block) {
    const m = Math.min(block, n - i);
    dsp.process(L.subarray(i, i + m), R.subarray(i, i + m), oL.subarray(i, i + m), oR.subarray(i, i + m), m);
  }
  return [oL, oR];
}
const rms = (x, from = 0) => { let s = 0; for (let i = from; i < x.length; i++) s += x[i] * x[i]; return Math.sqrt(s / (x.length - from)); };
const peak = (x, from = 0) => { let p = 0; for (let i = from; i < x.length; i++) p = Math.max(p, Math.abs(x[i])); return p; };
// amplitude of one frequency (Goertzel, Hann window)
function tone(x, f, fs, from = 0) {
  const n = x.length - from, w = 2 * Math.PI * f / fs; let re = 0, im = 0, ws = 0;
  for (let i = 0; i < n; i++) { const h = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1)); ws += h; re += x[from + i] * h * Math.cos(w * i); im -= x[from + i] * h * Math.sin(w * i); }
  return 2 * Math.hypot(re, im) / ws;
}
const fresh = (fs, p = {}) => { const d = new FrostDsp(fs); d.set({ volume: 1, ...A.DEFAULTS, ...p }); d.eqG.set(d.eqT); d.eqDesign(); d.vol = d.t.vol; d.bass = d.t.bass; d.width = d.t.width; d.xwet = d.t.xwet; d.lim = d.t.lim; d.xfeed = d.t.xfeed; return d; };
let checks = 0; const ok = (c, msg) => { assert.ok(c, msg); checks++; };

// ---- volume curve
console.log('volume  gain dB');
let prev = -Infinity;
for (const p of [0, 5, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100]) {
  const g = volumeGain(p / 100);
  console.log(`${String(p).padStart(4)} %  ${p ? db(g) : '-inf (silent)'}`);
  ok(g > prev || p === 0, 'volume rises with every step');
  prev = g;
}
ok(volumeGain(0) === 0, '0 % is silence');
ok(volumeGain(1) === 1, '100 % is unity gain, never above');
ok(Math.abs(gainToDb(volumeGain(0.2)) - -38.4) < 0.01, '20 % is −38.4 dB');
ok(Math.abs(gainToDb(volumeGain(0.7)) - -14.4) < 0.01, '70 % is −14.4 dB (what 20 % used to give)');
for (const v of [0.05, 0.2, 0.5, 0.83, 1]) ok(Math.abs(volumeFromGain(volumeGain(v)) - v) < 1e-9, 'inverse returns the slider');
ok(Math.abs(volumeFromGain(0.2) - 0.7091) < 1e-3, 'an old saved 20 % maps to the same loudness at 70.9 %');

for (const fs of [44100, 48000, 96000]) {
  const n = fs * 2, D = Math.round(0.005 * fs);
  // ---- neutral is the input, 5 ms later, sample for sample
  {
    const d = fresh(fs), L = noise(n, 0.5, 1), R = noise(n, 0.5, 2), [oL, oR] = run(d, L, R);
    let err = 0; for (let i = D; i < n; i++) err = Math.max(err, Math.abs(oL[i] - L[i - D]), Math.abs(oR[i] - R[i - D]));
    ok(err < 1e-6, `${fs}: neutral output equals the input delayed by ${D} samples (max error ${err.toExponential(1)})`);
  }
  // ---- master volume is one stage: output = input × gain, not gain²
  for (const v of [0.2, 0.5, 0.8]) {
    const d = fresh(fs, { volume: volumeGain(v) }), L = sine(1000, fs, n, 0.5), [oL] = run(d, L, L);
    const meas = rms(oL, fs) / rms(L, fs);
    ok(Math.abs(gainToDb(meas) - gainToDb(volumeGain(v))) < 0.05, `${fs}: ${v * 100} % measures ${db(meas)} dB`);
  }
  // ---- no pitch or speed change: same frequency out as in
  {
    const d = fresh(fs, { bass: 0.5, width: 1.3, xfeed: 0.4 }), L = sine(440, fs, n, 0.3), [oL] = run(d, L, L);
    let z = 0; for (let i = fs + 1; i < n; i++) if (oL[i - 1] < 0 && oL[i] >= 0) z++;
    ok(Math.abs(z - 440) <= 1, `${fs}: 440 Hz in, ${z} cycles a second out`);
  }
  // ---- limiter holds the ceiling on a sudden +9 dB burst, never by clamping
  {
    const d = fresh(fs, { ceiling: -0.3 }), L = new Float32Array(n), R = new Float32Array(n), r = rng(3);
    for (let i = fs / 2; i < n; i++) { L[i] = 2.8 * Math.sin(2 * Math.PI * 80 * i / fs) * (0.6 + 0.4 * r()); R[i] = L[i] * 0.9; }
    const [oL, oR] = run(d, L, R), m = d.takeMeter();
    const pk = Math.max(peak(oL), peak(oR));
    ok(pk <= dbToGain(-0.3) + 1e-9, `${fs}: limiter peak ${db(pk)} dBFS on a ${db(peak(L))} dBFS burst`);
    ok(m.clips === 0, `${fs}: no sample reached the rounding guard (${m.clips})`);
  }
}
const fs = 48000, n = fs * 6, late = fs * 4;   // measure after the 3 s loudness keeper has settled

// ---- limiter leaves normal levels alone
{
  const d = fresh(fs), L = sine(1000, fs, fs, dbToGain(-3)), [oL] = run(d, L, L);
  ok(Math.abs(rms(oL, 4800) / rms(L, 4800) - 1) < 1e-6, 'limiter: a −3 dBFS tone passes untouched');
}
// ---- smoothing: a volume jump ramps over ~45 ms without steps
{
  const d = fresh(fs, { volume: volumeGain(0.2) }), L = new Float32Array(fs).fill(0.5);
  run(d, L.subarray(0, 4800), L.subarray(0, 4800));
  d.set({ volume: 1 });
  const [oL] = run(d, L.subarray(0, 9600), L.subarray(0, 9600));
  let step = 0; for (let i = 241; i < oL.length; i++) step = Math.max(step, Math.abs(oL[i] - oL[i - 1]));
  const t95 = oL.findIndex(x => x >= 0.5 * 0.95) - 240;
  ok(step < 0.01, `volume jump 20→100 %: largest sample-to-sample change ${step.toFixed(4)} (no click)`);
  ok(t95 > 0 && t95 / fs < 0.06, `volume jump reaches 95 % in ${(t95 / fs * 1000).toFixed(1)} ms`);
}
// ---- mute and unmute
{
  const d = fresh(fs), L = sine(1000, fs, fs, 0.5);
  d.set({ volume: 0 }); const [a] = run(d, L, L);
  ok(peak(a, fs / 2) === 0, 'mute: exact silence once settled');
  d.set({ volume: 1 }); const [b] = run(d, L, L);
  ok(Math.abs(rms(b, fs / 2) / rms(L, fs / 2) - 1) < 1e-4, 'unmute: back to the same level');
}
// ---- channels: a left-only signal stays left in neutral
{
  const d = fresh(fs), L = noise(fs, 0.5, 4), Z = new Float32Array(fs), [, oR] = run(d, L, Z);
  ok(peak(oR) === 0, 'neutral: nothing leaks into the silent channel');
}
// ---- bass harmonics
{
  const L = Float32Array.from(sine(40, fs, n, 0.3), (v, i) => v + 0.2 * Math.sin(2 * Math.PI * 1000 * i / fs));
  const [off] = run(fresh(fs), L, L), [on] = run(fresh(fs, { bass: 1 }), L, L);
  const h2 = tone(on, 80, fs, late) / tone(on, 40, fs, late), h3 = tone(on, 120, fs, late) / tone(on, 40, fs, late);
  console.log(`bass 100 %: 2nd harmonic ${db(h2)} dB, 3rd ${db(h3)} dB relative to the 40 Hz note; before: ${db(tone(off, 80, fs, late) / tone(off, 40, fs, late))} dB`);
  ok(h2 > dbToGain(-16) && h3 > dbToGain(-20), 'bass: 80 and 120 Hz harmonics appear');
  const k1 = tone(on, 1000, fs, late) / tone(off, 1000, fs, late), k2 = tone(on, 2000, fs, late);
  ok(k2 < 1e-4, `bass: no harmonics of the 1 kHz tone (2 kHz at ${db(k2)} dBFS)`);
  ok(Math.abs(gainToDb(rms(on, late) / rms(off, late))) < 0.5, `bass: overall level change ${db(rms(on, late) / rms(off, late))} dB`);
  console.log(`bass: 1 kHz tone level ${db(k1)} dB (the loudness keeper's share)`);
  const ex = fresh(fs, { bass: 1 }), hot = sine(30, fs, n, 0.9), [o] = run(ex, hot, hot);
  ok(peak(o) <= dbToGain(-0.3) + 1e-9, 'bass: a full-scale 30 Hz note stays under the ceiling');
}
// ---- stereo width
{
  const mono = noise(n, 0.4, 5), [a, b] = run(fresh(fs, { width: 1.8 }), mono, mono);
  let diff = 0; for (let i = 0; i < n; i++) diff = Math.max(diff, Math.abs(a[i] - b[i]));
  ok(diff < 1e-7, 'width: a mono source stays mono at any width');
  const L = noise(n, 0.3, 6), R = Float32Array.from(noise(n, 0.3, 7), (v, i) => 0.6 * L[i] + 0.4 * v);
  const [w1L, w1R] = run(fresh(fs, { width: 1.5 }), L, R), [n1L, n1R] = run(fresh(fs), L, R);
  const side = (x, y) => Float32Array.from(x, (v, i) => (v - y[i]) / 2), sum = (x, y) => Float32Array.from(x, (v, i) => (v + y[i]) / 2);
  const sideGain = rms(side(w1L, w1R), late) / rms(side(n1L, n1R), late);
  const loud = Math.hypot(rms(w1L, late), rms(w1R, late)) / Math.hypot(rms(n1L, late), rms(n1R, late));
  const monoSum = rms(sum(w1L, w1R), late) / rms(sum(n1L, n1R), late);
  console.log(`width 150 %: side ${db(sideGain)} dB, overall ${db(loud)} dB, mono fold-down ${db(monoSum)} dB`);
  ok(sideGain > dbToGain(1), 'width: the side signal is wider');
  ok(gainToDb(loud) <= 0.1, 'width: never louder overall');
  ok(gainToDb(monoSum) > -2, 'width: the mono fold-down keeps its level');
  // below 300 Hz the side signal is left alone
  const lo = sine(60, fs, n, 0.3), lo2 = sine(60, fs, n, 0.3, 1.2);
  const [x, y] = run(fresh(fs, { width: 2 }), lo, lo2), [x0, y0] = run(fresh(fs), lo, lo2);
  const s60 = rms(side(x, y), late) / rms(side(x0, y0), late);
  ok(s60 < dbToGain(1.5), `width: 60 Hz side signal changes by ${db(s60)} dB at 200 %`);
}
// ---- crossfeed
{
  const Z = new Float32Array(n), lo = sine(200, fs, n, 0.5), hi = sine(8000, fs, n, 0.5);
  const d1 = fresh(fs, { xfeed: 0.33 }), [, rLo] = run(d1, lo, Z), d2 = fresh(fs, { xfeed: 0.33 }), [, rHi] = run(d2, hi, Z);
  const fLo = tone(rLo, 200, fs, late) / 0.5, fHi = tone(rHi, 8000, fs, late) / 0.5;
  console.log(`crossfeed 33 % (≈4.5 dB feed): left-only 200 Hz reaches the right at ${db(fLo)} dB, 8 kHz at ${db(fHi)} dB`);
  ok(fLo > dbToGain(-12) && fLo < dbToGain(-3), 'crossfeed: low frequencies blend');
  ok(fHi < fLo / 4, 'crossfeed: high frequencies stay separated');
  const m = sine(100, fs, n, 0.5), [mo] = run(fresh(fs, { xfeed: 1 }), m, m);
  ok(Math.abs(gainToDb(tone(mo, 100, fs, late) / 0.5)) < 0.3, 'crossfeed: a centred bass note keeps its level');
}
// ---- integrity: bad input, long silences, sample rates
{
  const d = fresh(fs, { bass: 1, width: 1.5, xfeed: 1 }), L = noise(fs, 0.5, 8);
  L[1000] = NaN; L[2000] = Infinity;
  const [oL, oR] = run(d, L, L);
  ok(oL.every(Number.isFinite) && oR.every(Number.isFinite), 'a NaN or infinite input sample never reaches the output');
  ok(d.takeMeter().bad === 4, 'and is counted (2 samples × 2 channels fed the same array)');
  run(d, new Float32Array(fs * 30), new Float32Array(fs * 30));
  ok(d.bLp1.z1 === 0 && d.env === 0 && d.loL === 0 && d.sLp.z2 === 0, 'after 30 s of silence every filter state is exactly zero (no denormals)');
}
// ---- equalizer
{
  const eqd = gains => { const d = fresh(fs, { eq: gains }); d.eqG.set(d.eqT); d.eqDesign(); return d; };
  const s1k = sine(1000, fs, fs, 0.25), s125 = sine(125, fs, fs, 0.25), from = fs / 2;
  const [flat] = run(eqd([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), s1k, s1k), [none] = run(fresh(fs), s1k, s1k);
  ok(flat.every((x, i) => x === none[i]), 'equalizer: all bands at 0 dB leaves the signal bit-exact');
  const boost = [0, 0, 0, 0, 0, 6, 0, 0, 0, 0];
  const [b1] = run(eqd(boost), s1k, s1k), [b2] = run(eqd(boost), s125, s125);
  const g1 = gainToDb(tone(b1, 1000, fs, from) / 0.25), g2 = gainToDb(tone(b2, 125, fs, from) / 0.25);
  console.log(`equalizer +6 dB at 1 kHz: 1 kHz ${g1.toFixed(2)} dB, 125 Hz ${g2.toFixed(2)} dB (preamp keeps the peak at 0 dB)`);
  ok(g1 < 0.05 && g1 > -0.3, 'equalizer: a boost never raises the level (preamp)');
  ok(Math.abs(g1 - g2 - 6) < 0.4, 'equalizer: the boosted band sits 6 dB above the rest');
  const cut = [0, 0, 0, 0, 0, -6, 0, 0, 0, 0];
  const [c1] = run(eqd(cut), s1k, s1k), [c2] = run(eqd(cut), s125, s125);
  ok(Math.abs(gainToDb(tone(c1, 1000, fs, from) / 0.25) + 6) < 0.3 && Math.abs(gainToDb(tone(c2, 125, fs, from) / 0.25)) < 0.3, 'equalizer: a cut needs no preamp (1 kHz −6 dB, 125 Hz unchanged)');
  for (const [k, pr] of Object.entries(A.EQ_PRESETS)) {
    const d = eqd(pr.gains); let top = -99;
    for (let i = 0; i <= 400; i++) { const w = 2 * Math.PI * 20 * Math.pow(1000, i / 400) / fs; let x = gainToDb(d.eqPre); for (const f of d.eqL) x += f.magDb(w); top = Math.max(top, x); }
    ok(top < 0.05, `equalizer preset ${k}: response peaks at ${top.toFixed(2)} dB, never above 0`);
  }
  ok(eqd([30, 30, 30, 30, 30, 30, 30, 30, 30, 30]).eqT.every(g => g === A.EQ_MAX), 'equalizer: gains are clamped to ±12 dB');
  const by = fresh(fs, { eq: boost }); by.set({ bypass: true, eq: boost });
  ok(by.eqT.every(g => g === 0), 'equalizer: bypass turns it off');
  // changing bands while a tone plays glides: no step between samples bigger than the tone itself makes
  const d = fresh(fs), x = sine(1000, fs, fs, 0.5), oL = new Float32Array(fs), oR = new Float32Array(fs);
  for (let i = 0; i < fs; i += 128) {
    if (i === 128 * 100) d.set({ eq: [12, 12, -12, 12, -12, 12, -12, 12, -12, 12] });
    d.process(x.subarray(i, i + 128), x.subarray(i, i + 128), oL.subarray(i, i + 128), oR.subarray(i, i + 128), 128);
  }
  let jump = 0; for (let i = 1; i < fs; i++) jump = Math.max(jump, Math.abs(oL[i] - oL[i - 1]));
  ok(oL.every(Number.isFinite) && jump < 0.2, `equalizer: a sudden change glides (largest sample step ${jump.toFixed(3)})`);
}
// ---- latency and speed
{
  for (const r of [44100, 48000, 96000]) ok(new FrostDsp(r).D === Math.round(0.005 * r), `${r}: latency ${(new FrostDsp(r).D / r * 1000).toFixed(2)} ms`);
  const sec = 60, L = noise(fs * sec, 0.5, 9), R = noise(fs * sec, 0.5, 10);
  for (const [name, p] of [['neutral', {}], ['every effect', { bass: 0.6, width: 1.4, xfeed: 0.5, eq: A.EQ_PRESETS.loudness.gains }]]) {
    const d = fresh(fs, p), t0 = process.hrtime.bigint(); run(d, L, R);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    console.log(`speed, ${name}: ${sec} s of 48 kHz stereo in ${ms.toFixed(0)} ms (${(sec * 1000 / ms).toFixed(0)}× real time, ${(ms / (sec * fs / 128) * 1000).toFixed(1)} µs per 128-sample block)`);
    ok(ms < sec * 1000 / 20, `${name}: at least 20× faster than real time`);
  }
}
console.log(`dsp: ${checks} checks passed`);
