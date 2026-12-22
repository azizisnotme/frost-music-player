// Frost account: welcome, sign in, create account, recovery code, account settings and signed-in devices.
// Passwords go straight to the Rust side and on to the account server; nothing here keeps them.

Object.assign(P, {
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  phone: '<rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/>',
  laptop: '<rect x="4" y="5" width="16" height="11" rx="1.5"/><path d="M2 19h20"/>',
});

const ACCT_RESERVED = ['admin', 'administrator', 'root', 'frost', 'frostmusic', 'support', 'help', 'system', 'moderator', 'staff', 'official', 'security'];
// the same rules as frost-account's check_username/check_password; the server has the final word
function acctNameError(n) {
  n = n.trim();
  if (n.length < 3 || n.length > 32) return 'A username is 3 to 32 characters long.';
  if (!/^[A-Za-z0-9_.-]+$/.test(n)) return 'A username can use letters, digits, _ . and - only.';
  if (!/^[A-Za-z0-9].*[A-Za-z0-9]$|^[A-Za-z0-9]$/.test(n)) return 'A username starts and ends with a letter or a digit.';
  if (ACCT_RESERVED.includes(n.toLowerCase())) return 'That username is reserved. Choose another.';
  return '';
}
function acctPassError(p, name, confirm) {
  const n = [...p].length;
  if (n < 8) return 'Use at least 8 characters.';
  if (n > 128) return 'Use at most 128 characters.';
  if (name && p.toLowerCase() === name.trim().toLowerCase()) return 'Your password can\'t be your username.';
  if (confirm !== undefined && p !== confirm) return 'The two passwords don\'t match.';
  return '';
}

function acct() { if (!S.acct) S.acct = { stage: '', status: null, sessions: null, code: '', err: '', busy: false, checked: false }; return S.acct; }
function acctStatus(st) {
  const A = acct(), was = A.status;
  A.status = st;
  if (st.username) { if (A.stage !== 'code') A.stage = 'home'; }
  else {
    if (was && was.username && st.expired) toast('Your sign-in has ended on the server. Your music and playlists on this device are untouched.', true);
    A.sessions = A.users = null;
    if (!['create', 'login', 'recover', 'code'].includes(A.stage)) A.stage = st.expired ? 'login' : 'welcome';
    if (st.expired && !A.name) A.name = st.expired;
  }
  acctBadge();
}
/** Who is signed in according to this device: instant, and works offline. */
async function acctLocal() {
  acctStatus(await invoke('account_status', { local: true }).catch(e => ({ username: null, offline: false, error: String(e) })));
  S.sync = await invoke('sync_status').catch(() => null);
}
let acctAsking = null;
/** Asks the server to confirm, and loads what only it knows. No answer changes nothing here. */
function acctRefresh() {
  if (!acctAsking) acctAsking = (async () => {
    const A = acct();
    if (!A.status) await acctLocal();
    const st = await invoke('account_status').catch(() => null);
    if (st) acctStatus(st);
    if (A.status.username && !A.status.offline) {
      [A.sessions, A.users] = await Promise.all([
        invoke('account_sessions').catch(() => null),
        A.status.admin ? invoke('account_admin_users').catch(() => null) : null,
      ]);
    }
    S.sync = await invoke('sync_status').catch(() => S.sync);
  })().finally(() => { acctAsking = null; });
  return acctAsking;
}
function acctBadge() {
  const b = $('#b-account'), u = S.acct?.status?.username;
  if (b) { b.classList.toggle('signed', !!u); b.title = u ? `Account: ${u}` : 'Account'; }
}
// back online: confirm the sign-in and send what waited here
window.netBack = () => { acctRefresh().then(() => { if (S.acct.stage === 'home') acctRedraw(); if (S.sync && S.sync.enabled) invoke('sync_now').then(y => { S.sync = y; syncRedraw(); }, () => {}); }).catch(() => {}); };
function acctRedraw() { if (S.route.v === 'account') rerender(); }

const ago = t => { const s = Date.now() / 1000 - t; return s < 90 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`; };
const day = t => new Date(t * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });

VIEWS.account = () => {
  const A = acct();
  if (!A.status) { acctLocal().then(() => { acctRedraw(); acctRefresh().then(() => { if (A.stage === 'home') acctRedraw(); }); }); return page(`<div class="acct"><div class="acct-hero glass"><div class="acct-mark"><img src="logo.png" alt=""></div><h1>Frost account</h1><p class="lead">Checking…</p></div></div>`); }
  const st = A.status;
  const err = `<div class="note err" role="alert" data-err ${A.err ? '' : 'hidden'}>${esc(A.err)}</div>`;
  const nonet = S.net ? '' : '<div class="note">You’re offline. Signing in and creating an account need the internet; your music doesn’t.</div>';
  const pw = (name, label, auto) => `<label class="acct-f"><span>${label}</span><div class="acct-pw"><input class="field" type="password" name="${name}" autocomplete="${auto}" maxlength="256" spellcheck="false"><button type="button" class="ib sm" data-peek title="Show" aria-label="Show password" data-icon="eye"></button></div></label>`;
  const user = auto => `<label class="acct-f"><span>Username</span><input class="field" name="username" autocomplete="${auto}" maxlength="64" spellcheck="false" autocapitalize="off" autocorrect="off" value="${esc(A.name || '')}"></label>`;
  const shell = (body, wide = false) => page(`<div class="acct ${wide ? 'wide' : ''}">${body}</div>`);
  let p;
  switch (A.stage) {
    case 'welcome':
      p = shell(`<div class="acct-hero glass"><div class="acct-mark"><img src="logo.png" alt=""></div>
        <h1>Your Frost, on every device</h1>
        <p class="lead">A Frost account needs only a username and a password: no email, no phone number, no other account.</p>
        <ul class="acct-points">
          <li>${icon('music')}<span>Your music files stay on your devices. Nothing is uploaded.</span></li>
          <li>${icon('cloud')}<span>Your playlists, likes and look follow you to every device you sign in on. You can turn that off on each device.</span></li>
          <li>${icon('user')}<span>Nobody can see your password, library or playlists. The server's admin sees only your username and when you were last active.</span></li>
        </ul>
        ${st.error ? `<div class="note err">${esc(st.error)}</div>` : ''}
        <div class="acct-acts"><button class="btn primary lg" data-stage="create">Do you want to create an account?</button></div>
        <p class="acct-fine">Already have one? <button class="linkish" data-stage="login">Sign in</button></p>
        <p class="acct-fine">Frost works fully without an account.</p></div>`);
      break;
    case 'create':
      p = shell(`<form class="acct-card glass" data-form="create" novalidate><button type="button" class="ib sm acct-back" data-stage="welcome" title="Back" data-icon="back"></button>
        <h2>Create your account</h2><p class="muted">Choose a username nobody else has. Letters, digits, _ . and -, 3 to 32 characters; capitals don't make it different.</p>
        ${nonet}${user('username')}<small class="acct-hint" data-hint="username"></small>
        ${pw('password', 'Password', 'new-password')}${pw('confirm', 'Confirm password', 'new-password')}<small class="acct-hint" data-hint="password">At least 8 characters. A few unrelated words make a strong, memorable password.</small>
        ${err}<button class="btn primary lg" type="submit" ${A.busy ? 'disabled' : ''}>${A.busy ? 'Creating…' : 'Create account'}</button>
        <p class="acct-fine">Next you'll get a recovery code: the only way back in if you forget your password.</p></form>`);
      break;
    case 'login':
      p = shell(`<form class="acct-card glass" data-form="login" novalidate><button type="button" class="ib sm acct-back" data-stage="welcome" title="Back" data-icon="back"></button>
        <h2>Sign in</h2>${st.expired ? `<p class="muted">Your earlier sign-in as <b>${esc(st.expired)}</b> has ended. Everything on this device is still here; sign in again to sync.</p>` : ''}${nonet}${user('username')}${pw('password', 'Password', 'current-password')}
        ${err}<button class="btn primary lg" type="submit" ${A.busy ? 'disabled' : ''}>${A.busy ? 'Signing in…' : 'Sign in'}</button>
        <p class="acct-fine">Playlists, liked songs and the look on this device are merged with your account. No playlist or song is removed, and you can turn sync off afterwards.</p>
        <button type="button" class="linkish" data-stage="recover">Forgot your password?</button></form>`);
      break;
    case 'recover':
      p = shell(`<form class="acct-card glass" data-form="recover" novalidate><button type="button" class="ib sm acct-back" data-stage="login" title="Back" data-icon="back"></button>
        <h2>Use your recovery code</h2><p class="muted">Enter your username, the recovery code you saved when you created the account, and a new password. Every device will be signed out, and you'll get a new recovery code.</p>
        ${user('username')}<label class="acct-f"><span>Recovery code</span><input class="field codefont" name="code" autocomplete="off" spellcheck="false" autocapitalize="characters" placeholder="XXXXX-XXXXX-XXXXX-XXXXX-XXXXX" maxlength="40"></label>
        ${pw('password', 'New password', 'new-password')}${pw('confirm', 'Confirm new password', 'new-password')}
        ${err}<button class="btn primary lg" type="submit" ${A.busy ? 'disabled' : ''}>${A.busy ? 'Checking…' : 'Set new password'}</button>
        <p class="acct-fine">Without your password and your recovery code, nobody, including Frost, can get you back into the account.</p></form>`);
      break;
    case 'code':
      p = shell(`<div class="acct-card glass acct-code-card"><h2>${icon('lock')}Save your recovery code</h2>
        <p>If you forget your password, this code is the only way back into <b>${esc(st.username || '')}</b>. Frost doesn't use email or a phone number, so nobody can reset it for you.</p>
        <div class="acct-code codefont" aria-label="Recovery code">${esc(A.code)}</div>
        <div class="acct-acts"><button class="btn" data-copy>${icon('copy')}Copy</button></div>
        <p class="muted">Keep it somewhere safe and private: a password manager, or written on paper. Anyone with your username and this code can take over the account. It's shown only now; you can make a new one later in your account settings.</p>
        <label class="acct-check"><input type="checkbox" data-saved ${A.checked ? 'checked' : ''}><span>I've saved my recovery code somewhere safe</span></label>
        <button class="btn primary lg" data-codedone ${A.checked ? '' : 'disabled'}>Continue</button></div>`);
      break;
    default: {
      const sess = A.sessions;
      const rows = !sess ? `<div class="note">${st.offline ? 'The account server can\'t be reached right now.' : 'Loading…'}</div>` : sess.map(x => `<div class="acct-dev ${x.current ? 'cur' : ''}"><i>${icon(/iphone|android/i.test(x.device) ? 'phone' : 'laptop')}</i><div><b>${esc(x.device)}</b>${x.current ? '<span class="tag">This device</span>' : ''}<small>Signed in ${day(x.created)} · active ${ago(x.last_seen)}</small></div>${x.current ? '' : `<button class="btn sm" data-revoke="${x.id}">Sign out</button>`}</div>`).join('');
      p = shell(`<div class="acct-head glass"><div class="acct-avatar">${esc((st.username || '?')[0].toUpperCase())}</div><div><h1>${esc(st.username || '')}</h1><p class="muted">${st.offline ? 'Signed in on this device · not confirmed by the server right now' : 'Signed in'}</p></div><button class="btn" data-logout>Sign out</button></div>
        ${err}
        <div class="glass set-group acct-sync"><h3>Sync</h3>${syncCard()}</div>
        <div class="glass set-group"><h3>Signed-in devices</h3><div class="acct-devs">${rows}</div>
          ${sess && sess.length > 1 ? '<div class="acct-acts"><button class="btn" data-revokeall>Sign out of all other devices</button></div>' : ''}</div>
        <div class="glass set-group"><h3>Security</h3>
          <div class="set"><div class="lbl"><b>Password</b><small>Changing it signs out your other devices.</small></div><button class="btn sm" data-chpw>Change password</button></div>
          <div class="set"><div class="lbl"><b>Recovery code</b><small>Make a new one if you lost it or think someone saw it. The old code stops working.</small></div><button class="btn sm" data-newcode>New recovery code</button></div></div>
        ${st.admin ? adminCard(A.users) : ''}
        <div class="glass set-group acct-danger"><h3>Delete account</h3>
          <div class="set"><div class="lbl"><b>Delete your Frost account</b><small>Removes the account and signs out every device. Your music, playlists and settings on this device are not touched. The username becomes free for anyone to take.</small></div><button class="btn sm danger" data-delete>Delete account</button></div></div>`, true);
    }
  }
  wireAccount(p);
  return p;
};

// names, dates and counts only: the server never sends an admin anyone's password or synced data
function adminCard(users) {
  if (!users) return `<div class="glass set-group"><h3>Admin</h3><div class="note">Couldn't load the accounts.</div></div>`;
  const act = (u, a, label, cls = '') => `<button class="btn sm ${cls}" data-admin="${a}" data-user="${esc(u.username)}">${label}</button>`;
  const rows = users.map(u => `<div class="acct-dev"><i>${icon('user')}</i><div><b>${esc(u.username)}</b>${u.admin ? '<span class="tag">Admin</span>' : ''}${u.locked ? '<span class="tag">Locked</span>' : ''}<small>Joined ${day(u.created)} · ${u.last_seen ? `active ${ago(u.last_seen)}` : 'no sign-ins'} · ${u.devices} device${u.devices === 1 ? '' : 's'} · ${u.synced} synced item${u.synced === 1 ? '' : 's'}</small></div>${u.admin ? '' : act(u, u.locked ? 'unlock' : 'lock', u.locked ? 'Unlock' : 'Lock') + (u.devices ? act(u, 'sign_out', 'Sign out') : '') + act(u, 'delete', 'Delete', 'danger')}</div>`).join('');
  return `<div class="glass set-group"><h3>Admin · ${users.length} account${users.length === 1 ? '' : 's'}</h3><div class="acct-devs">${rows}</div></div>`;
}

function formVals(f) { return Object.fromEntries([...new FormData(f)].map(([k, v]) => [k, String(v)])); }

/** One account action at a time. A form stays on screen with what was typed: only its button and message change. */
async function acctRun(fn) {
  const A = acct();
  if (A.busy) return;
  const f = $('form[data-form]', view), b = f && $('button[type=submit]', f), label = b && b.textContent;
  A.busy = true; A.err = '';
  if (f) { acctError(''); b.disabled = true; b.textContent = { create: 'Creating…', login: 'Signing in…', recover: 'Checking…' }[f.dataset.form]; } else acctRedraw();
  try { await fn(); } catch (e) { A.err = String(e && e.message || e); }
  A.busy = false;
  if (f && A.err && f.isConnected) { b.disabled = false; b.textContent = label; acctError(A.err); } else acctRedraw();
}
function acctError(msg) {
  const n = $('[data-err]', view);
  acct().err = msg;
  if (n) { n.hidden = !msg; n.textContent = msg; if (msg) n.scrollIntoView({ block: 'nearest' }); }
}

function askPassword(title, text, ok, danger = false, extra = '') {
  return modal(`<h3>${esc(title)}</h3><p>${text}</p>${extra}<input class="field" type="password" autocomplete="current-password" placeholder="Your password" style="width:100%"><div class="note err" hidden></div><div class="btns"><button class="btn" data-x>Cancel</button><button class="btn ${danger ? 'danger' : 'primary'}" data-ok>${esc(ok)}</button></div>`, (m, done) => {
    const inp = $('input[type=password]', m);
    inp.focus();
    const submit = () => {
      const typed = $('input[data-typename]', m);
      if (typed && typed.value.trim().toLowerCase() !== acct().status.username.toLowerCase()) { const e = $('.note.err', m); e.hidden = false; e.textContent = 'Type your username to confirm.'; return; }
      inp.value && done(inp.value);
    };
    inp.onkeydown = e => { if (e.key === 'Enter') submit(); };
    $('[data-ok]', m).onclick = submit;
    $('[data-x]', m).onclick = () => done(null);
  });
}

function wireAccount(p) {
  const A = acct();
  hydrate(p);
  $$('[data-stage]', p).forEach(b => b.onclick = () => { A.stage = b.dataset.stage; A.err = ''; rerender(); });
  $$('[data-peek]', p).forEach(b => b.onclick = () => { const i = b.previousElementSibling; i.type = i.type === 'password' ? 'text' : 'password'; b.title = i.type === 'password' ? 'Show' : 'Hide'; });

  const f = $('form[data-form]', p);
  if (f) {
    const hint = $('[data-hint="username"]', f), un = $('input[name=username]', f);
    un.oninput = () => { A.name = un.value; if (hint) hint.textContent = un.value ? acctNameError(un.value) : ''; };
    setTimeout(() => (un.value ? $('input[name=password]', f) : un).focus(), 30);
    f.onsubmit = e => {
      e.preventDefault();
      const v = formVals(f), kind = f.dataset.form;
      if (kind === 'create') {
        const bad = acctNameError(v.username) || acctPassError(v.password, v.username, v.confirm);
        if (bad) return acctError(bad);
        acctRun(async () => {
          const r = await invoke('account_register', { username: v.username, password: v.password });
          A.code = r.recovery_code || ''; A.checked = false; A.stage = 'code';
          await acctRefresh();
        });
      } else if (kind === 'login') {
        if (!v.username.trim() || !v.password) return acctError('Enter your username and password.');
        acctRun(async () => { await invoke('account_login', { username: v.username, password: v.password }); A.stage = 'home'; await acctRefresh(); toast('Signed in'); });
      } else if (kind === 'recover') {
        const bad = (!v.username.trim() || !v.code.trim() ? 'Enter your username and recovery code.' : '') || acctPassError(v.password, v.username, v.confirm);
        if (bad) return acctError(bad);
        acctRun(async () => {
          const r = await invoke('account_recover', { username: v.username, code: v.code, password: v.password });
          A.code = r.recovery_code || ''; A.checked = false; A.stage = 'code';
          await acctRefresh();
        });
      }
    };
  }

  const cp = $('[data-copy]', p);
  if (cp) cp.onclick = () => navigator.clipboard.writeText(A.code).then(() => toast('Recovery code copied'), () => toast('Couldn\'t copy. Select the code and copy it yourself.', true));
  const sd = $('[data-saved]', p);
  if (sd) sd.onchange = () => { A.checked = sd.checked; $('[data-codedone]', p).disabled = !sd.checked; };
  const cd = $('[data-codedone]', p);
  if (cd) cd.onclick = async () => { A.code = ''; A.checked = false; A.stage = 'home'; await acctRefresh(); acctRedraw(); };

  wireSync(p);
  const lo = $('[data-logout]', p);
  if (lo) lo.onclick = async () => {
    if (A.busy) return;
    A.busy = true; lo.disabled = true; lo.textContent = 'Signing out…';
    const reached = await invoke('account_logout').catch(() => false);
    A.busy = false; A.stage = 'welcome'; A.name = ''; await acctLocal(); acctRedraw();
    if (A.status.username) return toast('Couldn’t sign out. Try again.', true);
    toast(reached ? 'Signed out' : 'Signed out on this device. The server couldn\'t be reached, so the sign-in ends there when it expires.');
  };
  $$('[data-revoke]', p).forEach(b => b.onclick = () => acctRun(async () => { await invoke('account_revoke', { id: Number(b.dataset.revoke) }); await acctRefresh(); }));
  const ra = $('[data-revokeall]', p);
  if (ra) ra.onclick = async () => {
    if (!await confirmBox('Sign out of all other devices?', 'Every device except this one will need to sign in again.', 'Sign them out')) return;
    acctRun(async () => { await invoke('account_revoke_others'); await acctRefresh(); toast('Other devices signed out'); });
  };
  const ch = $('[data-chpw]', p);
  if (ch) ch.onclick = () => modal(`<h3>Change password</h3><p>Your other devices will be signed out.</p>
      <input class="field" type="password" name="cur" autocomplete="current-password" placeholder="Current password" style="width:100%;margin-bottom:8px">
      <input class="field" type="password" name="new" autocomplete="new-password" placeholder="New password" style="width:100%;margin-bottom:8px">
      <input class="field" type="password" name="conf" autocomplete="new-password" placeholder="Confirm new password" style="width:100%">
      <div class="note err" hidden></div><div class="btns"><button class="btn" data-x>Cancel</button><button class="btn primary" data-ok>Change password</button></div>`, (m, done) => {
      const box = $('.note.err', m), val = n => $(`input[name=${n}]`, m).value;
      $('input', m).focus();
      $('[data-x]', m).onclick = () => done(null);
      $('[data-ok]', m).onclick = async () => {
        const bad = !val('cur') ? 'Enter your current password.' : acctPassError(val('new'), A.status.username, val('conf'));
        if (bad) { box.hidden = false; box.textContent = bad; return; }
        try { await invoke('account_change_password', { current: val('cur'), password: val('new') }); done(true); toast('Password changed'); acctRefresh().then(acctRedraw); }
        catch (e) { box.hidden = false; box.textContent = String(e); }
      };
    });
  const nc = $('[data-newcode]', p);
  if (nc) nc.onclick = async () => {
    const pass = await askPassword('New recovery code', 'Enter your password. Your current recovery code will stop working.', 'Make a new code');
    if (!pass) return;
    acctRun(async () => { A.code = await invoke('account_new_recovery', { password: pass }); A.checked = false; A.stage = 'code'; });
  };
  const adminAsk = {
    lock: ['Lock this account?', 'It is signed out everywhere and can\'t sign in until you unlock it.', 'Lock', false],
    sign_out: ['Sign this account out everywhere?', 'Every device it\'s signed in on will need to sign in again.', 'Sign out', false],
    delete: ['Delete this account?', 'The account and everything it synced are deleted for good, and the username becomes free. It can\'t be undone.', 'Delete', true],
  };
  $$('[data-admin]', p).forEach(b => b.onclick = async () => {
    const a = b.dataset.admin, q = adminAsk[a];
    if (q && !await confirmBox(`${q[0].replace('this account', b.dataset.user)}`, q[1], q[2], q[3])) return;
    acctRun(async () => { await invoke('account_admin_act', { username: b.dataset.user, action: a }); await acctRefresh(); toast('Done'); });
  });
  const dl = $('[data-delete]', p);
  if (dl) dl.onclick = async () => {
    const pass = await askPassword('Delete your Frost account?', `This permanently deletes the account <b>${esc(A.status.username)}</b> on the account server and signs out every device. It can't be undone, and the username becomes free for anyone. Your music, playlists and settings on this device stay as they are.`, 'Delete account', true,
      `<input class="field" data-typename placeholder="Type your username to confirm" autocomplete="off" spellcheck="false" style="width:100%;margin-bottom:8px">`);
    if (!pass) return;
    acctRun(async () => { await invoke('account_delete', { password: pass }); A.stage = 'welcome'; A.sessions = null; await acctRefresh(); toast('Account deleted'); });
  };
}

// ---------------------------------------------------------------- sync

function syncLine(y) {
  const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
  switch (y.state) {
    case 'syncing': return 'Syncing…';
    case 'offline': return `Offline. ${y.pending ? n(y.pending, 'change is', 'changes are') + ' kept here and sent when you\'re back online.' : 'Changes are kept here and sent when you\'re back online.'}`;
    case 'error': return y.error || 'Sync failed. It will try again.';
    case 'signed_out': return 'Signed out.';
    default: return y.last_ok ? `Up to date · synced ${ago(y.last_ok)}` : 'Waiting for the first sync…';
  }
}
function syncCard() {
  const y = S.sync || { enabled: false, state: 'off' };
  const on = y.enabled;
  return `<div class="set"><div class="lbl"><b>${icon('cloud')}Sync this device</b><small>Your playlists, liked songs and look follow your account to your other devices. Music files are never uploaded: each device plays its own copies.</small></div><button class="toggle ${on ? 'on' : ''}" data-synctg role="switch" aria-checked="${on}" aria-label="Sync this device"></button></div>
    ${on ? `<div class="set"><div class="lbl"><b class="sync-state ${esc(y.state)}"><i></i>${esc(syncLine(y))}</b>${y.missing ? `<small>${y.missing === 1 ? '1 song' : `${y.missing} songs`} in synced playlists ${y.missing === 1 ? 'isn\'t' : 'aren\'t'} on this device. ${y.missing === 1 ? 'It stays' : 'They stay'} in the playlists for your other devices.</small>` : ''}</div><button class="btn sm" data-syncnow ${y.state === 'syncing' ? 'disabled' : ''}>Sync now</button></div>` : ''}
    <div class="set"><div class="lbl"><small>Synced: playlists, liked songs, theme, colours, visualizer, shuffle, repeat and autoplay. Each device keeps its own volume, audio output, equalizer, folders and listening history.</small></div></div>`;
}
function syncRedraw() {
  const box = $('.acct-sync');
  if (box) { box.innerHTML = `<h3>Sync</h3>${syncCard()}`; hydrate(box); wireSync(box); }
}
function wireSync(p) {
  const tg = $('[data-synctg]', p);
  if (tg) tg.onclick = async () => {
    const on = !(S.sync && S.sync.enabled);
    if (on && !await confirmBox('Sync this device?', 'Playlists, liked songs and the look on this device are merged with your account: nothing here is replaced or removed. Playlists with the same name become one playlist. Your music files stay on this device.', 'Turn on sync')) return;
    S.sync = { ...(S.sync || {}), enabled: on, state: on ? 'syncing' : 'off' }; syncRedraw();
    try { S.sync = await invoke('sync_set_enabled', { on }); } catch (e) { toast(String(e), true); S.sync = await invoke('sync_status').catch(() => S.sync); }
    syncRedraw();
  };
  const now = $('[data-syncnow]', p);
  if (now) now.onclick = async () => { S.sync = { ...S.sync, state: 'syncing' }; syncRedraw(); S.sync = await invoke('sync_now').catch(() => S.sync); syncRedraw(); };
}
// a change was made here: sync a few seconds later, once the edits settle
window.syncSoon = debounce(() => { if (S.sync && S.sync.enabled) invoke('sync_now').then(y => { S.sync = y; syncRedraw(); }, () => {}); }, 4000);
T.event.listen('sync-status', e => { S.sync = e.payload; syncRedraw(); });
// other devices' changes arrived
T.event.listen('sync-applied', e => {
  const a = e.payload || {};
  if (a.settings) {
    Object.assign(S.settings, a.settings);
    if (typeof FrostViz !== 'undefined') S.settings.vizMode = FrostViz.modeOf(S.settings.vizMode);
    saveSettings(); applyAppearance(); applyTheme();
    if (typeof applySensitivity === 'function') applySensitivity();
    if (typeof camChanged === 'function') camChanged(['camYaw', 'camTilt', 'camPersp']);
    if (typeof vizChanged === 'function') vizChanged();
    if (typeof vizRelayout === 'function') vizRelayout();
    if (typeof snowSync === 'function') snowSync(true);
  }
  if (a.library) refreshSoon(); else if (a.settings) rerender();
});

// show whether this device is signed in on the Account button once the app is up
setTimeout(() => acctLocal().then(() => { if (S.acct.status.username) return acctRefresh(); }).catch(() => {}), 2500);
