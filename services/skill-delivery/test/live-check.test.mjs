import test from 'node:test';
import assert from 'node:assert/strict';
import {liveCheck, expected, DELIVERY, MARKET} from '../live-check.mjs';

const want = expected();
const res = (status, body) => ({status, json: async () => body});

// A stub of the live world; `break_` lets each negative control change one fact.
function world(break_ = {}) {
  return async (url, init = {}) => {
    const u = new URL(url);
    if (url.startsWith(DELIVERY)) {
      if (u.pathname === '/health') return res(200, {ok: true, products: want.length});
      if (u.pathname === '/catalog.json') return res(200, {products: want.map(p => ({id: p.id, version: p.version,
        sha256: break_.sha === p.id ? '0'.repeat(64) : p.sha256, bytes: p.bytes, market_slug: `${p.id}-slug`}))});
      if (u.pathname.startsWith('/fulfill/')) return res(break_.secrets ? 503 : 401, {error: 'x'});
      if (u.pathname.startsWith('/download/')) return res(break_.forged ? 200 : 403, {error: 'x'});
    }
    if (url.startsWith(MARKET)) {
      const slug = u.pathname.split('/').at(-1);
      const p = want.find(x => `${x.id}-slug` === slug);
      if (break_.throws) throw Object.assign(Error('down'), {cause: {code: 'ECONNRESET'}});
      return res(200, {slug, status: break_.paused === p.id ? 'paused' : 'live', reachable: 'live',
        price: break_.price === p.id ? p.price_mesh + 1 : p.price_mesh});
    }
    return res(404, null);
  };
}

test('all green when the live world matches the pinned release', async () => {
  const r = await liveCheck({fetcher: world(), want});
  assert.equal(r.ok, true, JSON.stringify(r.checks.filter(c => !c.ok)));
  assert.equal(r.paid_market_call, false);
  assert.equal(r.checks.length, 2 + want.length * 4);
});

for (const [name, break_, failing] of [
  ['missing secrets (503) go red', {secrets: true}, /fulfill refuses no key/],
  ['a changed ZIP hash goes red', {sha: want[0].id}, /catalog pins release/],
  ['an accepted forged token goes red', {forged: true}, /forged download refused/],
  ['a paused listing goes red', {paused: want[1].id}, /market listing live/],
  ['a price that drifted from products.json goes red', {price: want[2].id}, /market listing live/],
  ['a market that cannot be reached goes red, never green', {throws: true}, /market listing live/],
]) test(name, async () => {
  const r = await liveCheck({fetcher: world(break_), want});
  assert.equal(r.ok, false);
  assert.ok(r.checks.some(c => !c.ok && failing.test(c.name)), JSON.stringify(r.checks.filter(c => !c.ok)));
});
