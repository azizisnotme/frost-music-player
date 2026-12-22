// The real server with what the tests need on top: an own database per test (/t/<name>/…), roomy
// limits, and a look inside. Local only (tests/accounts.rs drives it); never deploy this.
import real, { Accounts as Real } from '../src/accounts.js';

export class Accounts extends Real {
  async test(what, v) {
    const key = v.username?.toLowerCase();
    if (what === 'limits') return void await this.ctx.storage.put('limits', v);
    if (what === 'age') return void this.run('UPDATE sessions SET created = created - ?1, last_seen = last_seen - ?1, expires = expires - ?1', v.secs);
    if (what === 'admin') return !!this.one('UPDATE users SET admin = ? WHERE username_key = ? RETURNING id', v.on ? 1 : 0, key);
    if (what === 'stored') {
      const u = this.one('SELECT id, pw_hash, recovery_hash FROM users WHERE username_key = ?', key);
      return u ? [u.pw_hash, u.recovery_hash, this.run('SELECT token_hash FROM sessions WHERE user_id = ?', u.id).toArray().map(s => s.token_hash)] : null;
    }
    throw new Error(what);
  }
  async fetch(request) {
    this.limits = await this.ctx.storage.get('limits') ?? this.limits;
    return super.fetch(request);
  }
}
export default {
  async fetch(request, env) {
    const m = /^\/t\/([\w-]+)(\/.*)$/.exec(new URL(request.url).pathname);
    if (!m) return new Response('ok');
    const object = env.ACCOUNTS.getByName(m[1]);
    if (m[2].startsWith('/test/')) return Response.json(await object.test(m[2].slice(6), await request.json()) ?? null);
    const url = new URL(request.url);
    url.pathname = m[2];
    return real.fetch(new Request(url, request), { ACCOUNTS: { getByName: () => object } });
  },
};
