'use strict';
/* The one place that knows whether Frost can reach the internet. States:
     online        an address answered
     connecting    first check after launch, or a retry the user asked for
     reconnecting  a check failed just now; asking again before calling it offline
     offline       the device has no network
     failed        there is a network, but nothing answers (captive portal, dead Wi-Fi)
   One lost request never counts as offline: it takes two in a row, unless the device itself says it has no
   network. Checks always end (a probe that hangs counts as failed), and retries slow down. Nothing here
   touches playback, navigation or settings; the page reacts to onChange. Tests: tests/net.test.js */
(function (root) {
  const RETRY = [5, 10, 20, 30, 60];   // seconds between checks while there is no connection
  const CONFIRM = 1500;                // ms before the second opinion

  /** o: { probe() → Promise<bool>, link() → bool, onChange(state, was), limit ms, timers for tests } */
  function create(o) {
    const later = o.setTimeout || setTimeout.bind(root), cancel = o.clearTimeout || clearTimeout.bind(root);
    const limit = o.limit || 8000;
    let state = 'connecting', fails = 0, tries = 0, timer = 0, running = null;
    const usable = () => state !== 'offline' && state !== 'failed';
    function become(s) { if (s === state) return; const was = state; state = s; o.onChange(s, was); }
    function ask() {
      return new Promise(res => {
        const t = later(() => res(false), limit);
        const end = ok => { cancel(t); res(!!ok); };
        try { Promise.resolve(o.probe()).then(end, () => end(false)); } catch { end(false); }
      });
    }
    async function run(byUser) {
      cancel(timer); timer = 0;
      if (byUser && !usable()) become('connecting');
      const link = o.link(), ok = link && await ask();
      if (ok) { fails = tries = 0; become('online'); return; }
      fails++;
      if (o.link() && fails < 2) {
        if (state === 'online') become('reconnecting');
        timer = later(() => check(), CONFIRM);
        return;
      }
      become(o.link() ? 'failed' : 'offline');
      timer = later(() => check(), RETRY[Math.min(tries++, RETRY.length - 1)] * 1000);
    }
    /** Checks now. Callers share one running check. byUser: show that Frost is trying. */
    function check(byUser = false) {
      if (!running) running = run(byUser).finally(() => { running = null; });
      return running.then(usable);
    }
    return { check, get state() { return state; }, get usable() { return usable(); } };
  }

  // A backend call that takes longer than this has failed as far as the page is concerned, so nothing shows
  // a spinner forever. Calls that report progress or run as long as they need (scans, imports, downloads,
  // pickers) are not listed and have no limit.
  const LIMITS = {
    net_check: 8, music_search: 25, music_lyrics: 25, catalog_get: 25, catalog_resolve: 45, audio_play: 60,
    dl_search: 30, dl_item: 30, update_check: 30,
    account_status: 30, account_login: 45, account_register: 45, account_recover: 45, account_logout: 30,
    account_sessions: 30, account_revoke: 30, account_revoke_others: 30, account_change_password: 45,
    account_new_recovery: 45, account_delete: 45, account_admin_users: 30, account_admin_act: 30,
    sync_now: 120, sync_set_enabled: 120,
  };
  function limited(promise, cmd, scale = 1000) {
    const s = LIMITS[cmd];
    if (!s) return promise;
    let t;
    const over = new Promise((_, rej) => { t = setTimeout(() => rej(new Error('No answer in time. Check your connection and try again.')), s * scale); });
    return Promise.race([promise, over]).finally(() => clearTimeout(t));
  }

  const api = { create, limited, LIMITS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.FrostNet = api;
})(typeof window !== 'undefined' ? window : globalThis);
