'use strict';
/* Frost's audio processing. One file, three uses:
   - the page loads it as a script for the volume curve and the presets (window.FrostAudio);
   - the AudioWorklet loads it and runs FrostDsp on the audio thread ("frost-dsp");
   - node tests load it with require() (tests/dsp.test.js).
   Order inside the processor: equalizer → bass harmonics → stereo width → crossfeed → master volume → limiter.
   Volume sits before the limiter, so the limiter only acts on what actually reaches the output, and
   nothing after the volume can raise the level again. All maths runs in doubles (JS numbers), which
   keeps the low-frequency filters stable at any sample rate; the buffers are the engine's Float32. */
(function () {
  const TAU = 2 * Math.PI;
  const dbToGain = db => Math.pow(10, db / 20);
  const gainToDb = g => (g > 0 ? 20 * Math.log10(g) : -Infinity);

  /* Volume slider (0..1) → gain. Equal slider steps are equal steps in dB over a 48 dB range, so the
     slider follows loudness instead of amplitude; the bottom 5 % fades linearly to true silence. */
  const VOL_RANGE_DB = 48, VOL_TAPER = 0.05;
  function volumeGain(v) {
    v = Math.min(1, Math.max(0, Number(v) || 0));
    if (v === 0) return 0;
    const g = dbToGain(-VOL_RANGE_DB * (1 - v));
    return v < VOL_TAPER ? g * v / VOL_TAPER : g;
  }
  // inverse, to move a volume saved as a plain gain (Frost 2.7 and older) to the same loudness
  function volumeFromGain(g) {
    if (!(g > 0)) return 0;
    return Math.min(1, Math.max(VOL_TAPER, 1 + gainToDb(g) / VOL_RANGE_DB));
  }

  // bass: harmonic amount 0..1 · width: 0..2 (1 = as recorded) · xfeed: crossfeed 0..1 (0 = off)
  const PRESETS = {
    neutral: { label: 'Neutral', bass: 0, width: 1, xfeed: 0 },
    balanced: { label: 'Balanced', bass: 0.2, width: 1.1, xfeed: 0 },
    bass: { label: 'Bass Enhanced', bass: 0.55, width: 1, xfeed: 0 },
    wide: { label: 'Wide Soundstage', bass: 0, width: 1.35, xfeed: 0 },
    headphones: { label: 'Headphone Listening', bass: 0.1, width: 1, xfeed: 0.35 },
  };
  const DEFAULTS = { bass: 0, width: 1, xfeed: 0, limiter: true, ceiling: -0.3, bypass: false };

  // 10-band graphic equalizer (octave bands, peaking filters, gains in dB, -12..+12)
  const EQ_BANDS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000], EQ_Q = 1.41, EQ_MAX = 12;
  const EQ_PRESETS = {
    flat: { label: 'Flat', gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
    bass: { label: 'Bass boost', gains: [6, 5, 4, 2, 0, 0, 0, 0, 0, 0] },
    vocal: { label: 'Vocal', gains: [-2, -2, -1, 0, 2, 3, 3, 2, 0, -1] },
    treble: { label: 'Treble', gains: [0, 0, 0, 0, 0, 0, 1, 3, 4, 5] },
    loudness: { label: 'Loudness', gains: [5, 4, 2, 0, -1, -1, 0, 1, 3, 4] },
  };
  const eqClamp = g => Math.max(-EQ_MAX, Math.min(EQ_MAX, Number(g) || 0));

  // RBJ biquad, transposed direct form II
  class Biquad {
    constructor() { this.b0 = 1; this.b1 = 0; this.b2 = 0; this.a1 = 0; this.a2 = 0; this.z1 = 0; this.z2 = 0; }
    design(type, fc, fs, q) {
      const w = TAU * Math.min(fc, fs * 0.45) / fs, c = Math.cos(w), al = Math.sin(w) / (2 * q), a0 = 1 + al;
      const k = type === 'lp' ? (1 - c) / 2 : (1 + c) / 2;
      this.b0 = k / a0; this.b1 = (type === 'lp' ? 2 * k : -2 * k) / a0; this.b2 = k / a0;
      this.a1 = -2 * c / a0; this.a2 = (1 - al) / a0;
      return this;
    }
    // RBJ peaking filter; keeps its state, so it can be redesigned while running
    peak(fc, fs, q, db) {
      const A = Math.pow(10, db / 40), w = TAU * Math.min(fc, fs * 0.45) / fs, c = Math.cos(w), al = Math.sin(w) / (2 * q), a0 = 1 + al / A;
      this.b0 = (1 + al * A) / a0; this.b1 = -2 * c / a0; this.b2 = (1 - al * A) / a0;
      this.a1 = -2 * c / a0; this.a2 = (1 - al / A) / a0;
      return this;
    }
    // magnitude response at angular frequency w (radians per sample), in dB
    magDb(w) {
      const c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
      const nr = this.b0 + this.b1 * c1 + this.b2 * c2, ni = -(this.b1 * s1 + this.b2 * s2);
      const dr = 1 + this.a1 * c1 + this.a2 * c2, di = -(this.a1 * s1 + this.a2 * s2);
      return 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
    }
    run(x) {
      const y = this.b0 * x + this.z1;
      this.z1 = this.b1 * x - this.a1 * y + this.z2;
      this.z2 = this.b2 * x - this.a2 * y;
      return y;
    }
    // flush tiny states to zero (no denormals in long silences) and recover from a bad value
    tidy() {
      if (!(Math.abs(this.z1) > 1e-25) || !(Math.abs(this.z1) < 1e6)) this.z1 = 0;
      if (!(Math.abs(this.z2) > 1e-25) || !(Math.abs(this.z2) < 1e6)) this.z2 = 0;
    }
  }
  const tidy = x => (Math.abs(x) > 1e-25 && Math.abs(x) < 1e6 ? x : 0);

  class FrostDsp {
    constructor(fs) {
      this.fs = fs;
      const k = ms => 1 - Math.exp(-1000 / (ms * fs));   // one-pole coefficient for a time constant
      this.kParam = k(20); this.kVol = k(15);
      // targets (set from the UI) and their smoothed values (moved a little every sample)
      this.t = { vol: 1, bass: 0, width: 1, xwet: 0, xfeed: 4.5, lim: 1 };
      this.vol = 1; this.bass = 0; this.width = 1; this.xwet = 0; this.xfeed = 4.5; this.lim = 1;
      this.ceilingDb = DEFAULTS.ceiling; this.kneeDb = 2; this.setCeiling(DEFAULTS.ceiling);
      // equalizer: target and smoothed band gains, one filter per band and channel, automatic preamp
      this.eqT = new Float64Array(EQ_BANDS.length); this.eqG = new Float64Array(EQ_BANDS.length);
      this.eqL = EQ_BANDS.map(() => new Biquad()); this.eqR = EQ_BANDS.map(() => new Biquad());
      this.eqFor = new Float64Array(EQ_BANDS.length); this.eqPre = 1; this.eqOn = false; this.eqDesign();

      // bass harmonics: low band of the mid signal, its envelope, harmonics band-limited to 60–250 Hz
      const Q = Math.SQRT1_2;
      this.bLp1 = new Biquad().design('lp', 60, fs, Q); this.bLp2 = new Biquad().design('lp', 60, fs, Q);
      this.hHp = new Biquad().design('hp', 60, fs, Q); this.hLp = new Biquad().design('lp', 250, fs, Q);
      this.env = 0; this.envRel = Math.exp(-1000 / (200 * fs));
      // stereo width: side signal below 300 Hz is never widened
      this.sLp = new Biquad().design('lp', 300, fs, Q);
      // loudness keeper: effects may lower the level to match the input, never raise it
      this.pIn = 0; this.pOut = 0; this.kPow = k(3000); this.comp = 1;
      // crossfeed (bs2b filter design, cut 700 Hz)
      this.xfc = 700; this.xfFor = NaN; this.loL = 0; this.loR = 0; this.hiL = 0; this.hiR = 0; this.pL = 0; this.pR = 0;
      this.a0lo = 0; this.b1lo = 0; this.a0hi = 1; this.a1hi = 0; this.b1hi = 0; this.xgain = 1;
      this.designXf(this.xfeed);
      // lookahead limiter: 5 ms delay, sliding minimum of the wanted gain, release, then a box average
      const D = this.D = Math.max(1, Math.round(0.005 * fs));
      this.dl = new Float64Array(D); this.dr = new Float64Array(D); this.di = 0;
      this.box = new Float64Array(D).fill(1); this.boxSum = D; this.bi = 0;
      this.qv = new Float64Array(D + 2); this.qt = new Float64Array(D + 2); this.qh = 0; this.qn = 0; this.n = 0;
      this.hold = 1; this.kRel = k(120);
      this.meter = { on: false, every: Math.round(fs / 10), left: 0, peakIn: 0, peakOut: 0, minGain: 1, overs: 0, clips: 0, bad: 0, ch: 0 };
    }

    setCeiling(db) {
      this.ceilingDb = Math.min(0, Math.max(-6, Number(db) || 0));
      this.ceiling = dbToGain(this.ceilingDb);
      this.kneeLo = dbToGain(this.ceilingDb - this.kneeDb / 2);
    }

    /** Settings from the page: { volume (gain), bass, width, xfeed, eq (10 gains in dB), limiter, ceiling, bypass, meter }. */
    set(p) {
      const by = !!p.bypass;
      if (p.eq !== undefined || p.bypass !== undefined) {
        const g = Array.isArray(p.eq) ? p.eq : [];
        for (let i = 0; i < EQ_BANDS.length; i++) this.eqT[i] = by ? 0 : eqClamp(g[i]);
      }
      if (p.volume !== undefined) this.t.vol = Math.max(0, Math.min(1, Number(p.volume) || 0));
      if (p.bass !== undefined || p.bypass !== undefined) this.t.bass = by ? 0 : Math.max(0, Math.min(1, Number(p.bass) || 0));
      if (p.width !== undefined || p.bypass !== undefined) this.t.width = by ? 1 : Math.max(0, Math.min(2, Number(p.width ?? 1)));
      if (p.xfeed !== undefined || p.bypass !== undefined) {
        const x = by ? 0 : Math.max(0, Math.min(1, Number(p.xfeed) || 0));
        this.t.xwet = x > 0 ? 1 : 0;
        if (x > 0) this.t.xfeed = 2 + 7.5 * x;   // 2..9.5 dB feed; 4.5 dB is bs2b's default, 9.5 its strongest
      }
      if (p.limiter !== undefined || p.bypass !== undefined) this.t.lim = !by && p.limiter !== false ? 1 : 0;
      if (p.ceiling !== undefined) this.setCeiling(p.ceiling);
      if (p.meter !== undefined) this.meter.on = !!p.meter;
    }

    /* Designs the band filters for the smoothed gains, then sets the preamp so the combined response
       never rises above 0 dB anywhere from 20 Hz to 20 kHz: a boost reshapes the sound without making
       it louder or pushing it into the limiter. */
    eqDesign() {
      const fs = this.fs;
      let on = false;
      for (let i = 0; i < EQ_BANDS.length; i++) {
        this.eqL[i].peak(EQ_BANDS[i], fs, EQ_Q, this.eqG[i]); this.eqR[i].peak(EQ_BANDS[i], fs, EQ_Q, this.eqG[i]);
        if (Math.abs(this.eqG[i]) > 1e-3) on = true;
      }
      let top = 0;
      // a log grid plus each band centre, where a lone boost peaks
      const grid = on ? EQ_BANDS.concat(Array.from({ length: 97 }, (_, k) => 20 * Math.pow(1000, k / 96))) : [];
      for (const f of grid) {
        if (f >= fs * 0.45) continue;
        let db = 0; const w = TAU * f / fs;
        for (const b of this.eqL) db += b.magDb(w);
        if (db > top) top = db;
      }
      // off → on: the filters held no signal while off, so they start from silence, not stale state
      if (on && !this.eqOn) for (const f of this.eqL.concat(this.eqR)) { f.z1 = 0; f.z2 = 0; }
      this.eqPre = dbToGain(-top); this.eqOn = on;
      for (let i = 0; i < EQ_BANDS.length; i++) this.eqFor[i] = this.eqG[i];
    }

    designXf(feedDb) {
      const fs = this.fs, gbLo = feedDb * -5 / 6 - 3, gbHi = feedDb / 6 - 3;
      const gLo = dbToGain(gbLo), gHi = 1 - dbToGain(gbHi);
      const fcHi = this.xfc * Math.pow(2, (gbLo - 20 * Math.log10(gHi)) / 12);
      let x = Math.exp(-TAU * this.xfc / fs);
      this.b1lo = x; this.a0lo = gLo * (1 - x);
      x = Math.exp(-TAU * Math.min(fcHi, fs * 0.45) / fs);
      this.b1hi = x; this.a0hi = 1 - gHi * (1 - x); this.a1hi = -x;
      this.xgain = 1 / (1 - gHi + gLo);
      this.xfFor = feedDb;
    }

    /** Processes n samples. inL/inR may be the same array (mono). outL/outR receive the result. */
    process(inL, inR, outL, outR, n) {
      const t = this.t, kP = this.kParam, kV = this.kVol, D = this.D, W = D + 1, C = D + 2;
      // block rate: crossfeed coefficients follow the smoothed feed level
      this.xfeed += (t.xfeed - this.xfeed) * Math.min(1, kP * n);
      if (Math.abs(this.xfeed - this.xfFor) > 0.01) this.designXf(this.xfeed);
      // block rate: band gains glide to their targets (20 ms), filters redesigned only while they move
      let moved = false;
      for (let i = 0; i < EQ_BANDS.length; i++) {
        const d = this.eqT[i] - this.eqG[i];
        this.eqG[i] = Math.abs(d) < 0.005 ? this.eqT[i] : this.eqG[i] + d * Math.min(1, kP * n);
        if (Math.abs(this.eqG[i] - this.eqFor[i]) > 1e-4) moved = true;
      }
      if (moved) this.eqDesign();
      const eqOn = this.eqOn, eqL = this.eqL, eqR = this.eqR, nb = EQ_BANDS.length, pre = this.eqPre;
      // block rate: the loudness keeper's correction, ramped across the block
      const want = this.pIn > 1e-10 && this.pOut > 1e-10 ? Math.max(0.5, Math.min(1, Math.sqrt(this.pIn / this.pOut))) : this.comp;
      const comp0 = this.comp, dComp = (want - comp0) / n;
      const m = this.meter;
      let bad = 0, overs = 0, clips = 0, pin = m.peakIn, pout = m.peakOut, ming = m.minGain;
      for (let i = 0; i < n; i++) {
        this.vol += (t.vol - this.vol) * kV;
        if (Math.abs(t.vol - this.vol) < 1e-7) this.vol = t.vol;   // lands exactly: mute is true silence
        this.bass += (t.bass - this.bass) * kP;
        this.width += (t.width - this.width) * kP;
        this.xwet += (t.xwet - this.xwet) * kP;
        this.lim += (t.lim - this.lim) * kP;
        let l = inL[i], r = inR[i];
        if (!(Math.abs(l) < 1e6)) { l = 0; bad++; }
        if (!(Math.abs(r) < 1e6)) { r = 0; bad++; }
        if (eqOn) {
          l *= pre; r *= pre;
          for (let b = 0; b < nb; b++) { l = eqL[b].run(l); r = eqR[b].run(r); }
        }
        const dry = l * l + r * r;

        if (this.bass > 1e-5 || t.bass > 0) {
          const b = this.bLp2.run(this.bLp1.run((l + r) * 0.5)), a = Math.abs(b);
          this.env = a > this.env ? a : this.env * this.envRel;
          const u = b / (this.env + 1e-12), u2 = u * u;
          // Chebyshev T2 and T3: a bass note of amplitude A gives 0.6·A at twice and 0.4·A at three times its frequency
          let h = this.env * (0.6 * (2 * u2 - 1) + 0.4 * u * (4 * u2 - 3));
          h = this.hLp.run(this.hHp.run(h)) * this.bass * 0.7;
          l += h; r += h;
        }
        if (this.width !== 1 || t.width !== 1) {
          // at width 1 this returns the input exactly, whatever the filter holds
          const w = this.width, mid = (l + r) * 0.5, side = (l - r) * 0.5, sideLo = this.sLp.run(side);
          const s2 = sideLo * Math.min(w, 1) + (side - sideLo) * w;
          l = mid + s2; r = mid - s2;
        }
        const wet = l * l + r * r;
        this.pIn += (dry - this.pIn) * this.kPow;
        this.pOut += (wet - this.pOut) * this.kPow;
        if (this.xwet > 1e-5 || t.xwet > 0) {
          this.loL = this.a0lo * l + this.b1lo * this.loL;
          this.loR = this.a0lo * r + this.b1lo * this.loR;
          this.hiL = this.a0hi * l + this.a1hi * this.pL + this.b1hi * this.hiL;
          this.hiR = this.a0hi * r + this.a1hi * this.pR + this.b1hi * this.hiR;
          this.pL = l; this.pR = r;
          const xl = (this.hiL + this.loR) * this.xgain, xr = (this.hiR + this.loL) * this.xgain, x = this.xwet;
          l += (xl - l) * x; r += (xr - r) * x;
        }
        const g = this.vol * (comp0 + dComp * (i + 1));
        l *= g; r *= g;

        // limiter: wanted gain from a soft-knee curve, ceiling never exceeded
        const pk = Math.max(Math.abs(l), Math.abs(r));
        let gw = 1;
        if (pk > this.kneeLo) {
          const x = gainToDb(pk), top = this.ceilingDb + this.kneeDb / 2;
          const y = x >= top ? this.ceilingDb : x - (x - this.ceilingDb + this.kneeDb / 2) ** 2 / (2 * this.kneeDb);
          gw = dbToGain(y - x);
        }
        if (pk > pin) pin = pk;
        if (pk > 1) overs++;
        // sliding minimum over the last D+1 wanted gains (monotonic queue in a ring)
        while (this.qn && this.qv[(this.qh + this.qn - 1) % C] >= gw) this.qn--;
        const tail = (this.qh + this.qn) % C; this.qv[tail] = gw; this.qt[tail] = this.n; this.qn++;
        while (this.qt[this.qh] <= this.n - W) { this.qh = (this.qh + 1) % C; this.qn--; }
        this.n++;
        const mn = this.qv[this.qh];
        this.hold = mn < this.hold ? mn : this.hold + (mn - this.hold) * this.kRel;
        // the box average reaches each held minimum exactly when its sample leaves the delay
        this.boxSum += this.hold - this.box[this.bi]; this.box[this.bi] = this.hold; this.bi = (this.bi + 1) % D;
        const G = 1 - this.lim * (1 - this.boxSum / D);
        if (G < ming) ming = G;
        let ol = this.dl[this.di] * G, or = this.dr[this.di] * G;
        this.dl[this.di] = l; this.dr[this.di] = r; this.di = (this.di + 1) % D;
        if (this.lim > 0.999) {
          // rounding guard only: the gain maths already keeps the output under the ceiling
          const c = this.ceiling * 1.000001;
          if (ol > c) { ol = this.ceiling; clips++; } else if (ol < -c) { ol = -this.ceiling; clips++; }
          if (or > c) { or = this.ceiling; clips++; } else if (or < -c) { or = -this.ceiling; clips++; }
        } else if (Math.abs(ol) > 1 || Math.abs(or) > 1) clips++;
        const po = Math.max(Math.abs(ol), Math.abs(or));
        if (po > pout) pout = po;
        outL[i] = ol; outR[i] = or;
      }
      this.comp = comp0 + dComp * n;
      // housekeeping once a block: re-add the box sum (float drift), flush tiny states
      if ((this.n & 0xffff) < n) { let s = 0; for (let i = 0; i < D; i++) s += this.box[i]; this.boxSum = s; }
      for (const f of [this.bLp1, this.bLp2, this.hHp, this.hLp, this.sLp]) f.tidy();
      for (let b = 0; b < nb; b++) { eqL[b].tidy(); eqR[b].tidy(); }
      this.env = tidy(this.env); this.loL = tidy(this.loL); this.loR = tidy(this.loR); this.hiL = tidy(this.hiL);
      this.hiR = tidy(this.hiR); this.pL = tidy(this.pL); this.pR = tidy(this.pR);
      if (!(this.pIn < 1e12)) this.pIn = 0;
      if (!(this.pOut < 1e12)) this.pOut = 0;
      if (this.n > 2 ** 52) { this.n = 0; this.qn = 0; this.qh = 0; }   // never in practice: ~3000 years
      m.peakIn = pin; m.peakOut = pout; m.minGain = ming; m.overs += overs; m.clips += clips; m.bad += bad;
    }

    /** Meter values since the last call, then reset. */
    takeMeter() {
      const m = this.meter, o = {
        peakIn: m.peakIn, peakOut: m.peakOut, minGain: m.minGain, overs: m.overs, clips: m.clips, bad: m.bad, ch: m.ch,
        vol: this.vol, comp: this.comp, latency: this.D / this.fs, fs: this.fs,
      };
      m.peakIn = 0; m.peakOut = 0; m.minGain = 1; m.overs = 0; m.clips = 0; m.bad = 0;
      return o;
    }
  }

  const api = { volumeGain, volumeFromGain, dbToGain, gainToDb, PRESETS, DEFAULTS, FrostDsp, VOL_RANGE_DB, EQ_BANDS, EQ_PRESETS, EQ_MAX };

  if (typeof registerProcessor === 'function') {
    class FrostDspNode extends AudioWorkletProcessor {
      constructor() {
        super();
        this.dsp = new FrostDsp(sampleRate);
        this.zero = new Float32Array(128); this.mix = [new Float32Array(128), new Float32Array(128)];
        this.port.onmessage = e => this.dsp.set(e.data || {});
      }
      process(inputs, outputs) {
        const out = outputs[0], inp = inputs[0], n = out[0].length;
        if (this.zero.length !== n) { this.zero = new Float32Array(n); this.mix = [new Float32Array(n), new Float32Array(n)]; }
        let L = this.zero, R = this.zero;
        const ch = inp ? inp.length : 0;
        if (ch === 1) { L = inp[0]; R = inp[0]; }
        else if (ch === 6) {
          // 5.1 folded to stereo the way the Web Audio spec downmixes it
          const [fl, fr, c, , sl, sr] = inp, a = this.mix[0], b = this.mix[1];
          for (let i = 0; i < n; i++) { a[i] = fl[i] + Math.SQRT1_2 * (c[i] + sl[i]); b[i] = fr[i] + Math.SQRT1_2 * (c[i] + sr[i]); }
          L = a; R = b;
        } else if (ch >= 2) { L = inp[0]; R = inp[1]; }
        this.dsp.meter.ch = ch;
        this.dsp.process(L, R, out[0], out[1] || out[0], n);
        const m = this.dsp.meter;
        if (m.on && (m.left -= n) <= 0) { m.left = m.every; this.port.postMessage(this.dsp.takeMeter()); }
        return true;
      }
    }
    registerProcessor('frost-dsp', FrostDspNode);
  } else if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.FrostAudio = api;
})();
