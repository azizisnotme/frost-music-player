// The Frost account server on Cloudflare: same address, routes, answers and rules as the standalone
// server (../../src/server.rs). One Durable Object holds every account in its SQLite database; the
// Worker in front only passes requests on, because a free Worker gets 10 ms of CPU and a password hash
// needs more, while a Durable Object gets 30 s.
//
// Passwords and recovery codes are stored as Argon2id hashes and session tokens as SHA-256, never in
// the clear. Rules and hashing are the Rust ones (rules.rs), so accounts move between the servers.
//
// shortcut: one object answers everything, about 10 sign-ins a second; split by username when that's not enough.
import { DurableObject } from 'cloudflare:workers';
import wasm from '../rules.wasm';

const rules = new WebAssembly.Instance(wasm).exports;
const enc = new TextEncoder(), dec = new TextDecoder();
function rule(...request) {
  const b = enc.encode(JSON.stringify(request));
  // the memory can grow in any call, which detaches its old buffer: call first, then look
  const into = rules.alloc(b.length);
  new Uint8Array(rules.memory.buffer, into, b.length).set(b);
  const at = rules.call(), len = rules.answer_len();
  const r = JSON.parse(dec.decode(new Uint8Array(rules.memory.buffer, at, len)));
  if (r?.malformed) throw invalid('The request is malformed.');
  return r;
}
const random = n => crypto.getRandomValues(new Uint8Array(n));
const hash = secret => rule('hash', secret, [...random(16)]);
const verify = (secret, phc) => rule('verify', secret, phc);
// verified when the username doesn't exist, so a miss costs as much as a wrong password
const DUMMY = '$argon2id$v=19$m=19456,t=2,p=1$AAECAwQFBgcICQoLDA0ODw$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

const IDLE = 30 * 86400, MAX = 180 * 86400;   // a session unused this long ends; and it never lives longer than MAX
const BODY_MAX = 16 * 1024, SYNC_BODY_MAX = 24 * 1024 * 1024;
const PUSH_MAX = 500, PULL_PAGE = 500, DATA_MAX = 2 * 1024 * 1024, ACCOUNT_MAX = 64 * 1024 * 1024;
const PAGE_CHARS = 16 * 1024 * 1024;   // a page of big playlists ends early: the object has 128 MB of memory

class Fail extends Error {
  constructor(status, error, message, retry) { super(message); Object.assign(this, { status, error, retry }); }
}
const invalid = m => new Fail(400, 'invalid', m);
const credentials = m => new Fail(401, 'credentials', m);
const unauthorized = () => new Fail(401, 'unauthorized', "You're signed out. Sign in again.");
const forbidden = m => new Fail(403, 'forbidden', m);
const taken = () => new Fail(409, 'taken', 'That username is taken. Choose another.');
const notFound = () => new Fail(404, 'not_found', 'Not found.');
const LOCKED = "This account is locked. Ask the server's owner to unlock it.";
const NOT_ADMIN = 'Only an admin can do that.', WRONG_LOGIN = 'Wrong username or password.';
const failed = f => Response.json({ error: f.error, message: f.message }, { status: f.status, headers: f.retry ? { 'Retry-After': String(f.retry) } : {} });

const now = () => Math.floor(Date.now() / 1000);
const good = problem => { if (problem) throw invalid(problem); };
const text = v => { if (typeof v !== 'string') throw invalid('The request is malformed.'); return v; };
const json = s => new Response(s, { headers: { 'Content-Type': 'application/json' } });
async function tokenHash(token) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(token)))].map(b => b.toString(16).padStart(2, '0')).join('');
}
const newToken = () => `fst_${btoa(String.fromCharCode(...random(32))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')}`;
/** 25 Crockford base32 characters (125 bits) in five groups. */
const newRecoveryCode = () => [...random(25)].map(b => '0123456789ABCDEFGHJKMNPQRSTVWXYZ'[b & 31]).join('').match(/.{5}/g).join('-');
function deviceOf(d) {
  d = text(d ?? '').replace(/\p{Cc}/gu, '').trim();
  if ([...d].length > 64) throw invalid('The device name is too long.');
  return d || 'Unknown device';
}
async function bodyOf(request, max) {
  const big = () => new Fail(413, 'invalid', 'The request is too large.');
  if (Number(request.headers.get('content-length')) > max) throw big();
  const parts = [];
  let size = 0;
  for await (const c of request.body ?? []) { size += c.length; if (size > max) throw big(); parts.push(c); }
  let v;
  try { v = JSON.parse(await new Blob(parts).text()); } catch { throw invalid('The request is malformed.'); }
  if (!v || typeof v !== 'object') throw invalid('The request is malformed.');
  return v;
}

export class Accounts extends DurableObject {
  limits = { register: 10, login: 40, loginFail: 8, recover: 10, recoverFail: 5, sync: 900 };
  syncs = new Map();

  constructor(ctx, env) {
    super(ctx, env);
    // Foreign keys are always enforced here. `bytes` counts a user's synced data, so a push doesn't read all of it.
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY, username TEXT NOT NULL, username_key TEXT NOT NULL UNIQUE,
        pw_hash TEXT NOT NULL, recovery_hash TEXT NOT NULL, created INTEGER NOT NULL, pw_changed INTEGER NOT NULL,
        rev INTEGER NOT NULL DEFAULT 0, admin INTEGER NOT NULL DEFAULT 0, locked INTEGER NOT NULL DEFAULT 0,
        bytes INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS sessions (
        id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE, device TEXT NOT NULL,
        created INTEGER NOT NULL, last_seen INTEGER NOT NULL, expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
      CREATE TABLE IF NOT EXISTS records (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL, key TEXT NOT NULL, rev INTEGER NOT NULL, data TEXT,
        PRIMARY KEY (user_id, kind, key)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS records_rev ON records(user_id, rev);
      CREATE TABLE IF NOT EXISTS attempts (key TEXT PRIMARY KEY, n INTEGER NOT NULL, start INTEGER NOT NULL) WITHOUT ROWID;`);
    this.run('DELETE FROM attempts WHERE start < ?', now() - 3600);
  }
  run(q, ...v) { return this.ctx.storage.sql.exec(q, ...v); }
  one(q, ...v) { return this.run(q, ...v).toArray()[0]; }

  // ---- rate limits. Stored, because an idle object is put away and would forget failed attempts.
  /** Fails when the window is full; doesn't count an attempt. */
  full(key, max, window) {
    const w = this.one('SELECT n, start FROM attempts WHERE key = ?', key), t = now();
    if (w && t - w.start < window && w.n >= max) this.limited(window - (t - w.start));
  }
  hit(key, max, window) {
    this.full(key, max, window);
    const t = now();
    this.run('INSERT INTO attempts VALUES (?1, 1, ?2) ON CONFLICT(key) DO UPDATE SET n = IIF(?2 - start >= ?3, 1, n + 1), start = IIF(?2 - start >= ?3, ?2, start)', key, t, window);
  }
  limited(s) { s = Math.max(1, s); throw new Fail(429, 'rate_limited', `Too many attempts. Try again in ${Math.ceil(s / 60)} minute(s).`, s); }
  /** Syncing is frequent and guards nothing secret: counted in memory only. */
  hitSync(user) {
    const t = now();
    let w = this.syncs.get(user);
    if (!w || t - w.start >= 900) this.syncs.set(user, w = { n: 0, start: t });
    if (++w.n > this.limits.sync) this.limited(900 - (t - w.start));
  }

  async fetch(request) {
    try {
      return await this.route(request);
    } catch (e) {
      if (e instanceof Fail) return failed(e);
      console.error(`${request.method} ${new URL(request.url).pathname}: ${e.message}`);   // never a body or a header
      return failed(new Fail(500, 'internal', 'Something went wrong on the account server.'));
    }
  }
  async route(request) {
    const url = new URL(request.url), at = `${request.method} ${url.pathname}`;
    const ip = request.headers.get('cf-connecting-ip') || 'unknown';
    const body = (max = BODY_MAX) => bodyOf(request, max);
    const auth = () => this.auth(request);
    switch (at) {
      case 'POST /v1/register': return this.register(await body(), ip);
      case 'POST /v1/login': return this.login(await body(), ip);
      case 'POST /v1/recover': return this.recover(await body(), ip);
      case 'POST /v1/logout': return this.logout(await auth());
      case 'GET /v1/me': return this.me(await auth());
      case 'GET /v1/sessions': return this.sessions(await auth());
      case 'POST /v1/sessions/revoke-others': return this.revokeOthers(await auth());
      case 'POST /v1/password': return this.changePassword(await auth(), await body());
      case 'POST /v1/recovery-code': return this.newRecovery(await auth(), await body());
      case 'DELETE /v1/account': return this.deleteAccount(await auth(), await body());
      case 'GET /v1/admin/users': return this.adminUsers(await auth());
      case 'GET /v1/sync': return this.pull(await auth(), url.searchParams.get('since') ?? '0');
      case 'POST /v1/sync': return this.push(await auth(), await body(SYNC_BODY_MAX));
    }
    let m;
    if ((m = /^DELETE \/v1\/sessions\/(\d{1,15})$/.exec(at))) return this.revoke(await auth(), Number(m[1]));
    if ((m = /^POST \/v1\/admin\/users\/([^/]+)$/.exec(at))) {
      let name;
      try { name = decodeURIComponent(m[1]); } catch { throw notFound(); }
      return this.adminAct(await auth(), name, await body());
    }
    throw notFound();
  }

  /** The signed-in user behind `Authorization: Bearer fst_…`. */
  async auth(request) {
    const token = /^Bearer (fst_.{1,95})$/.exec(request.headers.get('authorization') || '')?.[1];
    if (!token) throw unauthorized();
    const s = this.one('SELECT s.id AS session, s.user_id AS user, u.username, s.created, s.last_seen, s.expires, u.admin, u.locked FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?', await tokenHash(token));
    if (!s) throw unauthorized();
    const t = now();
    if (s.expires <= t || s.locked) { this.run('DELETE FROM sessions WHERE id = ?', s.session); throw unauthorized(); }
    // sliding expiry, written at most every 5 minutes
    if (t - s.last_seen > 300) this.run('UPDATE sessions SET last_seen = ?, expires = ? WHERE id = ?', t, Math.min(t + IDLE, s.created + MAX), s.session);
    return s;
  }
  async newSession(user, username, device, recovery_code) {
    const token = newToken(), digest = await tokenHash(token), t = now(), expires = t + IDLE;
    // the account can have been deleted or locked while the digest was made
    if (!this.one('SELECT 1 FROM users WHERE id = ? AND locked = 0', user)) throw unauthorized();
    this.run('INSERT INTO sessions (user_id, token_hash, device, created, last_seen, expires) VALUES (?1, ?2, ?3, ?4, ?4, ?5)', user, digest, device, t, expires);
    return Response.json({ token, username, expires, ...(recovery_code && { recovery_code }) });
  }
  // Everything below is synchronous up to its last line, so no other request can come in between.

  register(c, ip) {
    const username = text(c.username).trim(), password = text(c.password);
    good(rule('username', username)); good(rule('password', password, username));
    const device = deviceOf(c.device), key = rule('key', username);
    this.hit(`reg:${ip}`, this.limits.register, 3600);
    if (this.one('SELECT 1 FROM users WHERE username_key = ?', key)) throw taken();
    const code = newRecoveryCode();
    const { id } = this.one('INSERT INTO users (username, username_key, pw_hash, recovery_hash, created, pw_changed) VALUES (?1, ?2, ?3, ?4, ?5, ?5) RETURNING id',
      username, key, hash(password), hash(rule('recovery', code)), now());
    return this.newSession(id, username, device, code);
  }
  login(c, ip) {
    const username = text(c.username), password = text(c.password), device = deviceOf(c.device);
    if ([...password].length > 128 || enc.encode(username).length > 64) throw credentials(WRONG_LOGIN);
    const key = rule('key', username), fails = `loginfail:${key}`;
    this.hit(`login:${ip}`, this.limits.login, 900);
    this.full(fails, this.limits.loginFail, 900);
    const u = this.one('SELECT id, username, pw_hash, locked FROM users WHERE username_key = ?', key);
    if (!verify(password, u?.pw_hash ?? DUMMY) || !u) { this.hit(fails, this.limits.loginFail, 900); throw credentials(WRONG_LOGIN); }
    if (u.locked) throw forbidden(LOCKED);
    return this.newSession(u.id, u.username, device);
  }
  done() { return new Response(null, { status: 204 }); }
  logout(a) { this.run('DELETE FROM sessions WHERE id = ?', a.session); return this.done(); }
  me(a) { return Response.json({ username: a.username, created: this.one('SELECT created FROM users WHERE id = ?', a.user).created, admin: !!a.admin }); }
  sessions(a) {
    return Response.json(this.run('SELECT id, device, created, last_seen, expires FROM sessions WHERE user_id = ? AND expires > ? ORDER BY last_seen DESC', a.user, now())
      .toArray().map(s => ({ ...s, current: s.id === a.session })));
  }
  revoke(a, id) {
    if (!this.one('DELETE FROM sessions WHERE id = ? AND user_id = ? RETURNING id', id, a.user)) throw notFound();
    return this.done();
  }
  revokeOthers(a) { this.run('DELETE FROM sessions WHERE user_id = ? AND id <> ?', a.user, a.session); return this.done(); }

  confirm(a, password) {
    const key = `loginfail:${rule('key', a.username)}`;
    this.full(key, this.limits.loginFail, 900);
    const u = this.one('SELECT pw_hash FROM users WHERE id = ?', a.user);
    if (!u) throw unauthorized();
    if (!verify(text(password), u.pw_hash)) { this.hit(key, this.limits.loginFail, 900); throw credentials("That password isn't right."); }
  }
  /** Signs out every other device. */
  changePassword(a, c) {
    good(rule('password', text(c.new), a.username));
    this.confirm(a, c.current);
    this.run('UPDATE users SET pw_hash = ?, pw_changed = ? WHERE id = ?', hash(c.new), now(), a.user);
    return this.revokeOthers(a);
  }
  /** Replaces the old code, which stops working. */
  newRecovery(a, c) {
    this.confirm(a, c.password);
    const code = newRecoveryCode();
    this.run('UPDATE users SET recovery_hash = ? WHERE id = ?', hash(rule('recovery', code)), a.user);
    return Response.json({ recovery_code: code });
  }
  /** Every session ends, the code is used up and a new one is issued. */
  recover(r, ip) {
    const device = deviceOf(r.device), key = rule('key', text(r.username)), fails = `recoverfail:${key}`, next = text(r.new_password);
    this.hit(`recover:${ip}`, this.limits.recover, 3600);
    this.full(fails, this.limits.recoverFail, 3600);
    const u = this.one('SELECT id, username, recovery_hash, locked FROM users WHERE username_key = ?', key);
    const typed = rule('recovery', text(r.recovery_code));
    if (typed.length !== 25 || !verify(typed, u?.recovery_hash ?? DUMMY) || !u) {
      this.hit(fails, this.limits.recoverFail, 3600);
      throw credentials("That username and recovery code don't match.");
    }
    if (u.locked) throw forbidden(LOCKED);
    good(rule('password', next, u.username));
    const code = newRecoveryCode();
    this.run('UPDATE users SET pw_hash = ?, recovery_hash = ?, pw_changed = ? WHERE id = ?', hash(next), hash(rule('recovery', code)), now(), u.id);
    this.run('DELETE FROM sessions WHERE user_id = ?', u.id);
    return this.newSession(u.id, u.username, device, code);
  }
  /** Deletes the account and everything stored with it. The username becomes free again. */
  deleteAccount(a, c) {
    this.confirm(a, c.password);
    this.run('DELETE FROM users WHERE id = ?', a.user);
    return this.done();
  }

  // ---- admin: names, dates and counts only. No request can make an admin (docs/CROSS-PLATFORM-ARCHITECTURE.md, section 8).
  adminUsers(a) {
    if (!a.admin) throw forbidden(NOT_ADMIN);
    return Response.json(this.run(`SELECT username, created, admin, locked,
        (SELECT MAX(last_seen) FROM sessions WHERE user_id = u.id) AS last_seen,
        (SELECT COUNT(*) FROM sessions WHERE user_id = u.id AND expires > ?) AS devices,
        (SELECT COUNT(*) FROM records WHERE user_id = u.id AND data IS NOT NULL) AS synced
      FROM users u ORDER BY created DESC`, now()).toArray().map(u => ({ ...u, admin: !!u.admin, locked: !!u.locked })));
  }
  /** Admins can't act on admins (themselves included), so no admin can be locked out by another. */
  adminAct(a, username, r) {
    if (!a.admin) throw forbidden(NOT_ADMIN);
    const u = this.one('SELECT id, admin FROM users WHERE username_key = ?', rule('key', username));
    if (!u) throw notFound();
    if (u.admin) throw forbidden("Admin accounts can't be changed here.");
    switch (r.action) {
      case 'lock': this.run('UPDATE users SET locked = 1 WHERE id = ?', u.id); this.run('DELETE FROM sessions WHERE user_id = ?', u.id); break;
      case 'unlock': this.run('UPDATE users SET locked = 0 WHERE id = ?', u.id); break;
      case 'sign_out': this.run('DELETE FROM sessions WHERE user_id = ?', u.id); break;
      case 'delete': this.run('DELETE FROM users WHERE id = ?', u.id); break;
      default: throw invalid('Unknown action.');
    }
    return this.done();
  }

  // ---- sync. `data` is stored as JSON text and goes out as it is.
  /** Every record changed after revision `since`, oldest first, a page at a time. */
  pull(a, sinceText) {
    if (!/^-?\d{1,15}$/.test(sinceText)) throw invalid('The request is malformed.');
    this.hitSync(a.user);
    const top = this.one('SELECT rev FROM users WHERE id = ?', a.user).rev;
    let since = Number(sinceText);
    const reset = since > top || since < 0;
    if (reset) since = 0;
    const out = [];
    let chars = 0, rev = top, more = false, last = since;
    for (const r of this.run('SELECT kind, key, rev, data FROM records WHERE user_id = ? AND rev > ? ORDER BY rev LIMIT ?', a.user, since, PULL_PAGE + 1)) {
      if (out.length === PULL_PAGE || (out.length && chars + (r.data?.length ?? 0) > PAGE_CHARS)) { more = true; rev = last; break; }
      out.push(recordJson(r)); chars += r.data?.length ?? 0; last = r.rev;
    }
    return json(`{"records":[${out.join(',')}],"rev":${rev},"more":${more},"reset":${reset}}`);
  }
  /** Stores changes made on a known revision; one whose record moved on since is refused with the
   *  current record. All of a push is one transaction. */
  push(a, p) {
    this.hitSync(a.user);
    const changes = p.changes;
    if (!Array.isArray(changes)) throw invalid('The request is malformed.');
    if (changes.length > PUSH_MAX) throw invalid(`At most ${PUSH_MAX} changes at a time.`);
    good(rule('changes', changes.map(c => ({ kind: c?.kind, key: c?.key, base_rev: c?.base_rev, data: null }))));
    return this.ctx.storage.transactionSync(() => {
      let { rev, bytes } = this.one('SELECT rev, bytes FROM users WHERE id = ?', a.user);
      const results = changes.map(c => {
        const data = c.data == null ? null : JSON.stringify(c.data), size = data ? enc.encode(data).length : 0;
        if (size > DATA_MAX) throw invalid('record too large');
        const cur = this.one('SELECT kind, key, rev, data FROM records WHERE user_id = ? AND kind = ? AND key = ?', a.user, c.kind, c.key);
        if ((cur?.rev ?? 0) !== c.base_rev) return `{"status":"conflict","current":${recordJson(cur ?? { kind: c.kind, key: c.key, rev: 0, data: null })}}`;
        bytes += size - (cur?.data ? enc.encode(cur.data).length : 0);
        this.run('INSERT INTO records (user_id, kind, key, rev, data) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(user_id, kind, key) DO UPDATE SET rev = ?4, data = ?5', a.user, c.kind, c.key, ++rev, data);
        return `{"status":"ok","rev":${rev}}`;
      });
      if (bytes > ACCOUNT_MAX) throw invalid('Your synced data has reached its size limit.');
      this.run('UPDATE users SET rev = ?, bytes = ? WHERE id = ?', rev, bytes, a.user);
      return json(`{"results":[${results.join(',')}]}`);
    });
  }
}
const recordJson = r => `{"kind":${JSON.stringify(r.kind)},"key":${JSON.stringify(r.key)},"rev":${r.rev},"data":${r.data ?? 'null'}}`;

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname === '/v1/health') return new Response('ok');
    try {
      return await env.ACCOUNTS.getByName('accounts').fetch(request);
    } catch (e) {
      console.error(`accounts object: ${e.message}`);
      return failed(new Fail(503, 'unavailable', "The Frost account server can't be reached right now."));
    }
  },
};
