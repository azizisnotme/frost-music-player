'use strict';
/* Playback on phones. Android and iOS stop or slow a page that isn't on screen, so there the native player
   (frost-player/) owns a window of the queue and changes songs by itself. NativeAudio looks like the page's
   <audio> element to the rest of Frost, plus:
     start(win, pos, play)   play this window of the queue
     update(win)             the queue around the current song changed
     'transition' {gen,i,id} the native side moved to another song
     'started' [ids]         songs that began to sound (play counts), also while the page slept
     'failed' {ids, error}   songs it couldn't play
     'sleepdone'             the sleep timer ran out
   Tests: tests/native-audio.test.js */
(function (root) {
  const BEHIND = 20, AHEAD = 150;
  const isPhone = nav => /android|iphone|ipad|ipod/i.test(nav.userAgent) || (/macintosh/i.test(nav.userAgent) && nav.maxTouchPoints > 1);

  /** The part of the queue the native side gets. Songs that can't play now are left out, except the current one.
   *  Repeat all wraps natively only when the whole queue is there; otherwise the page wraps it. */
  function windowOf(queue, qi, repeat, playable) {
    const whole = queue.length <= BEHIND + AHEAD + 1;
    const from = whole ? 0 : Math.max(0, qi - BEHIND), to = whole ? queue.length : Math.min(queue.length, qi + AHEAD + 1);
    const entries = [];
    let index = -1;
    for (let i = from; i < to; i++) {
      if (i === qi) index = entries.length;
      if (i === qi || playable(queue[i])) entries.push({ i, id: queue[i] });
    }
    return { entries, index, repeat: repeat === 'all' && !whole ? 'off' : repeat };
  }
  const keyOf = (gen, e) => `${gen}:${e.i}:${e.id}`;
  function parseKey(k) { const m = /^(\d+):(\d+):(\d+)$/.exec(k || ''); return m && { gen: +m[1], i: +m[2], id: +m[3] }; }
  /** Where the song a key names is in the queue now: the queue may have changed since the key was made. */
  function locate(queue, qi, k) {
    if (queue[k.i] === k.id) return k.i;
    let best = -1;
    queue.forEach((id, i) => { if (id === k.id && (best < 0 || Math.abs(i - qi) < Math.abs(best - qi))) best = i; });
    return best;
  }

  class NativeAudio extends EventTarget {
    /** call(command, args) → Promise; now() in ms */
    constructor(call, now = () => performance.now()) {
      super();
      this.call = call; this.now = now;
      this.dataset = new Proxy({}, { set: (o, k, v) => { o[k] = String(v); return true; } });   // text, as on a real element
      this.error = null; this.seeking = false; this.ended = false;
      this.on = false; this.isPaused = true; this.pos = 0; this.at = now(); this.dur = 0; this.rate = 1; this.vol = 1; this.buffering = false;
      this.gen = 0; this.startGen = 0; this.key = ''; this.busy = 0; this.sleeping = false; this.draining = false; this.missed = false;
    }
    emit(type, detail) { const e = new Event(type); e.detail = detail; this.dispatchEvent(e); }

    // ---- the parts of HTMLAudioElement Frost uses
    get src() { return this.on ? 'native' : ''; }
    getAttribute(n) { return n === 'src' && this.on ? 'native' : null; }
    removeAttribute(n) { if (n === 'src') { this.on = false; this.dur = 0; this.setPos(0); } }
    load() { }
    get paused() { return this.isPaused; }
    get duration() { return this.dur > 0 ? this.dur : NaN; }
    get readyState() { return this.buffering ? 2 : 4; }
    get currentTime() {
      if (this.isPaused || this.buffering) return this.pos;
      const t = this.pos + (this.now() - this.at) / 1000 * this.rate;
      return this.dur > 0 ? Math.min(this.dur, t) : t;
    }
    set currentTime(v) {
      this.setPos(Math.max(0, Number(v) || 0)); this.ended = false;
      if (this.on) this.command('seek', { pos: this.pos }).catch(() => { });
      this.emit('timeupdate');
    }
    get playbackRate() { return this.rate; }
    set playbackRate(v) { if (v === this.rate) return; this.setPos(this.currentTime); this.rate = v; this.call('set_options', { speed: v }).catch(() => { }); }
    // the phone's volume buttons set the volume; this is only for muting
    get volume() { return this.vol; }
    set volume(v) { if (v === this.vol) return; this.vol = v; this.call('set_options', { volume: v }).catch(() => { }); }
    play() {
      if (!this.on) return Promise.resolve();
      this.setPos(this.currentTime); this.flip(false);
      return this.command('play');
    }
    pause() {
      if (!this.on || this.isPaused) return;
      this.setPos(this.currentTime); this.flip(true);
      this.command('pause').catch(() => { });
    }

    // ---- the queue
    items(win, make) { return win.entries.map(e => ({ key: keyOf(this.gen, e), ...make(e.id) })); }
    async start(win, make, pos, play) {
      this.startGen = ++this.gen;
      this.on = true; this.ended = false; this.key = ''; this.dur = 0; this.buffering = true;
      this.setPos(pos);
      const items = this.items(win, make);
      this.key = items[win.index].key;
      await this.call('set_options', { repeat: win.repeat, speed: this.rate, volume: this.vol });
      const done = this.command('set_queue', { items, index: win.index, pos, play });
      if (play) this.flip(false);
      return done;
    }
    update(win, make) {
      this.gen++;
      this.call('set_options', { repeat: win.repeat }).catch(() => { });
      return this.command('update_queue', { items: this.items(win, make), index: win.index });
    }
    sleep(seconds, endOfSong) { this.sleeping = seconds > 0 || endOfSong; return this.command('sleep', { seconds, endOfSong }); }

    // ---- what the native side says
    /** While a command is on its way, events describe the time before it; its own answer settles things. */
    async command(cmd, args) {
      this.busy++;
      let s;
      try { s = await this.call(cmd, args); } finally { this.busy--; }
      this.apply(s);
      // an event that came in meanwhile may be newer than this answer ("playing" after "loading"): ask again
      if (this.missed && !this.busy) { this.missed = false; this.sync(); }
    }
    setPos(p) { this.pos = p; this.at = this.now(); }
    flip(paused) { if (paused === this.isPaused) return; this.isPaused = paused; this.emit(paused ? 'pause' : 'play'); }
    /** slept: the page wasn't running, so an ended queue is old news and nothing should start by itself. */
    apply(s, slept = false) {
      if (s && this.busy) this.missed = true;
      if (!s || this.busy) return;
      const k = parseKey(s.key);
      if (s.active && k && k.gen >= this.startGen && this.on) {
        this.gen = Math.max(this.gen, k.gen);
        const old = parseKey(this.key), d = this.dur;
        this.key = s.key; this.rate = s.speed || this.rate; this.dur = s.dur; this.buffering = s.buffering;
        this.setPos(s.pos);
        if (!old || old.id !== k.id || old.i !== k.i) this.emit('transition', k);
        if (d !== this.dur) this.emit('durationchange');
        this.flip(!s.playing);
        const ended = s.ended && !this.ended;
        this.ended = s.ended;
        if (ended && !slept) this.emit('ended');
        this.emit('timeupdate');
      } else if (!s.active && this.on && this.key) {
        // the service is gone (swiped away, or stopped by the system): the next Play starts afresh
        this.on = false; this.flip(true);
      }
      if (this.sleeping && !s.sleepLeft && !s.sleepEnd) { this.sleeping = false; this.emit('sleepdone'); }
      if (s.pending) this.drain(s.error);
    }
    async drain(error) {
      if (this.draining) return;
      this.draining = true;
      try {
        const s = await this.call('state');
        const ids = l => (l || []).map(parseKey).filter(Boolean).map(k => k.id);
        if (s.started && s.started.length) this.emit('started', ids(s.started));
        if (s.failed && s.failed.length) this.emit('failed', { ids: ids(s.failed), error: s.error || error || '' });
      } catch { } finally { this.draining = false; }
    }
    /** Asks for the state now: when the page wakes up, and now and then while it plays. */
    async sync(slept = false) { try { this.apply({ ...await this.call('state', { peek: true }) }, slept); } catch { } }
    /** After a page reload the player may still be playing: take it over. Returns its current key, or null. */
    async adopt() {
      const s = await this.call('state', { peek: true }).catch(() => null), k = s && s.active && parseKey(s.key);
      if (!k) return null;
      this.gen = this.startGen = k.gen; this.on = true; this.key = s.key;
      this.apply(s, true);
      return k;
    }
  }

  const api = { NativeAudio, windowOf, parseKey, locate, isPhone };
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; return; }
  root.FrostNative = api;
  const T = root.__TAURI__;
  if (!T || !isPhone(navigator)) return;
  const audio = api.audio = new NativeAudio((cmd, args) => T.core.invoke(`plugin:frost-player|${cmd}`, args || {}));
  T.core.addPluginListener('frost-player', 'state', s => audio.apply(s)).catch(e => console.warn('player events', e));
  setInterval(() => { if (audio.on && !audio.paused && !document.hidden) audio.emit('timeupdate'); }, 250);
  setInterval(() => { if (audio.on && !audio.paused && !document.hidden) audio.sync(); }, 15000);
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) hiddenAt = Date.now(); else audio.sync(Date.now() - hiddenAt > 5000);
  });
})(typeof window !== 'undefined' ? window : globalThis);
