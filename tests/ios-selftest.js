// Added to the page only by the simulator job in ios-ipa.yml, never shipped: drives the real iOS player
// and leaves one "name=ok|FAIL detail" line per check in the library's state table.
(async () => {
  const wait = ms => new Promise(r => setTimeout(r, ms)), out = [];
  const say = async (name, ok, detail) => { out.push(`${name}=${ok === null ? 'info' : ok ? 'ok' : 'FAIL'} ${detail}`); await invoke('state_set', { key: 'selftest', value: out.join('\n') }); };
  const st = () => `${cur()?.title} qi${S.qi} ${audio.paused ? 'paused' : 'playing'} @${audio.currentTime.toFixed(1)}/${(audio.duration || 0).toFixed(1)}`;
  const until = async (f, ms) => { for (const end = Date.now() + ms; Date.now() < end;) { if (f()) return true; await wait(200); } return !!f(); };
  try {
    await until(() => S.info && !document.querySelector('#boot'), 20000);
    await say('start', NATIVE && MOBILE, `${await T.app.getVersion()} ${document.documentElement.className} overflow ${document.documentElement.scrollWidth - innerWidth}`);
    await say('fills-the-screen', Math.abs($('#app').getBoundingClientRect().height - screen.height) < 2, `page ${$('#app').getBoundingClientRect().height} of ${screen.height}`);
    const found = (await invoke('plugin:frost-player|device_music')).paths.length;
    await addDeviceMusic(false);
    await until(() => S.all.filter(t => t.kind === 'file').length >= 3, 20000);   // the import goes on after the call
    const ids = S.all.filter(t => t.kind === 'file').sort((a, b) => a.path.localeCompare(b.path)).map(t => t.id);
    await say('import', ids.length === 3, `${ids.length} songs of ${found} files`);
    if (!ids.length) throw new Error('nothing to play');
    S.settings.autoplay = false;
    playList(ids.slice(0, 2), 0, 'list');
    await say('play', await until(() => audio.currentTime > 1, 10000), st());
    addToQueue([ids[2]]);   // must reach the player, which plays it in the background below
    audio.pause(); await wait(800); const at = audio.currentTime; await wait(1000);
    await say('pause', audio.paused && Math.abs(audio.currentTime - at) < 0.3, st());
    audio.currentTime = 12; await audio.play();
    await say('seek', await until(() => audio.currentTime > 12.5, 8000) && audio.currentTime < 15, st());
    await say('auto-advance', await until(() => S.qi === 1 && audio.currentTime > 0.5, 12000), st());
    const shown = () => new Promise(r => document.addEventListener('visibilitychange', () => { if (!document.hidden) r(); }));
    // the second song ends only once Frost is hidden, however slow the machine is
    document.addEventListener('visibilitychange', () => { if (document.hidden) audio.currentTime = audio.duration - 6; }, { once: true });
    await say('ready-for-background', null, st());
    await shown(); await wait(1500);
    await say('background', S.qi === 2 && !audio.paused && audio.currentTime > 3, st());
    toggleMiniX(true);
    const r = await Promise.race([invoke('music_search', { query: 'kevin macleod monkeys spinning monkeys' }).then(x => `${x.length} results`, e => String(e)), wait(15000).then(() => 'slow')]);
    await say('search', null, r);
    // YouTube may refuse GitHub's machines, so this only informs
    const s = await invoke('catalog_resolve', { track: { title: 'Yellow', artist: 'Coldplay', album: '', dur: 267000, isrc: '' } }).catch(e => ({ status: String(e) }));
    if (s.track) { playList([(await remoteRow({ ...s.track, title: 'Yellow', artist: 'Coldplay', dur: 267000 })).id], 0, 'list'); await until(() => audio.currentTime > 3, 30000); }
    await say('stream', null, s.track ? st() : s.status);
    await say('done', true, st());
  } catch (e) { await say('selftest', false, String(e && e.stack || e)); }
})();
