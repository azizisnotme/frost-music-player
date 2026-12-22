'use strict';
/* Phones and tablets: the touch layout's behaviour (its look is the :root.mobile part of app.css).
   The bar at the bottom opens the full-screen player (#mini-x), which can be swiped away; Back closes what is
   open before it leaves a page. Nothing here runs on a computer. */
if (MOBILE) {
  document.documentElement.classList.add('mobile', ANDROID ? 'android' : 'ios');
  S.settings.playerCollapsed = true;
}

/** Settings that only mean something on a computer, or that need the page's audio graph. */
const DESKTOP_ONLY = '[data-navpos], [data-panel], [data-tg="snow"], [data-num="snowK"], [data-sink], [data-tg="startMax"], [data-open="data"], [data-dl="dest"], [data-numtext="snowK"]';
function trimSettings(p) {
  const groups = ['[data-tg="viz"]', '[data-tg="miniEnabled"]', '[data-agroup]'];
  for (const s of groups) { const n = $(s, p); if (n) n.closest('.set-group').hidden = true; }
  $$(DESKTOP_ONLY, p).forEach(n => { const r = n.closest('.set'); if (r) r.hidden = true; });
  $$('kbd', p).forEach(k => { k.closest('p').hidden = true; });
}

/** Closes the topmost thing that is open. False when there is nothing to close. */
function closeTop() {
  if (openMenu) { closeMenu(); return true; }
  if (modals.length) { modals[modals.length - 1](null); return true; }
  if (sug.classList.contains('open')) { closeSuggest(); q.blur(); return true; }
  if ($('#lyr-full')) { toggleLyricsFull(false); return true; }
  if (!$('#mini-x').hidden) { toggleMiniX(false); return true; }
  return false;
}
function mobileBack() {
  if (closeTop()) return;
  if (S.back.length) goBack();
  else if (S.route.v !== 'home') go('home', null, false);
  else invoke('plugin:frost-player|minimize').catch(() => {});
}

function mobileReady() {
  if (!MOBILE) return;
  for (const id of ['#m-more', '#mx-more']) $(id).hidden = false;
  if (ANDROID) T.app.onBackButtonPress(mobileBack).catch(e => console.warn('back button', e));
  $('#m-more').onclick = e => {
    const r = e.currentTarget.getBoundingClientRect(), u = S.acct?.status?.username;
    menu(r.right - 220, r.bottom + 4, [
      { icon: 'user', text: u ? `Account: ${u}` : 'Account', run: () => go('account') },
      { icon: 'import', text: 'Universal import', run: () => go('import') },
      { icon: 'folder', text: ADD_FOLDER, run: addFolder },
      { icon: 'file', text: 'Import files', run: addFiles },
      { icon: 'download', text: 'Downloads', run: () => go('downloads') },
      { icon: 'settings', text: 'Settings', run: () => go('settings') },
    ]);
  };
  $('#mx-more').onclick = e => {
    const r = e.currentTarget.getBoundingClientRect(), t = cur(), st = SLEEP_STEPS[sleep.i];
    menu(r.right - 230, r.top - 330, [
      ...(t ? [{ icon: 'plus', text: 'Add to playlist…', run: () => playlistPicker(r.right - 230, r.top - 200, [t.id]) }] : []),
      ...(t && t.artist ? [{ icon: 'user', text: 'Go to artist', run: () => { toggleMiniX(false); go('artist', (t.album_artist || t.artist).trim().toLowerCase()); } }] : []),
      '-', { label: 'Sleep timer' },
      ...SLEEP_STEPS.map(s => ({ text: s === 'off' ? 'Off' : s === 'end' ? 'End of this song' : `${s} minutes`, on: s === st, run: () => { setSleep(s); toast($('#mb-more').dataset.sleep); } })),
    ]);
  };
  $('.mb-info').onclick = e => { if (!e.target.closest('.fav')) toggleMiniX(true); };

  // a phone freezes Frost in the background: catch up with the other devices when it's opened again
  let left = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) left = Date.now();
    else if (Date.now() - left > 30e3) syncSoon();
  });

  // the player: down closes it, sideways on the cover changes the song
  const x = $('#mini-x');
  let from = null;
  x.addEventListener('touchstart', e => { from = e.touches.length === 1 && !e.target.closest('input, button') ? { x: e.touches[0].clientX, y: e.touches[0].clientY, art: !!e.target.closest('.mx-art') } : null; }, { passive: true });
  x.addEventListener('touchmove', e => {
    if (!from) return;
    const dy = e.touches[0].clientY - from.y, dx = e.touches[0].clientX - from.x;
    x.style.transform = dy > 12 && dy > Math.abs(dx) ? `translateY(${dy - 12}px)` : '';
  }, { passive: true });
  const end = e => {
    x.style.transform = '';
    if (!from || e.type === 'touchcancel') { from = null; return; }
    const c = e.changedTouches[0], dx = c.clientX - from.x, dy = c.clientY - from.y, art = from.art;
    from = null;
    if (dy > 110 && dy > Math.abs(dx) * 1.5) toggleMiniX(false);
    else if (art && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) { if (dx < 0) next(); else prev(); }
  };
  x.addEventListener('touchend', end); x.addEventListener('touchcancel', end);
}
