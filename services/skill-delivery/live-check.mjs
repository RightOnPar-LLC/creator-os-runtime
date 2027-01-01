// Keyless standing check of the four live skill ZIP listings. Reads no vault and
// holds no credential, so any agent can run it: `npm run live-check`.
// It proves what can be proven without a paid call:
//   1. the delivery Worker is up and serves the pinned release (catalog hashes,
//      sizes and versions equal packages/release.json),
//   2. its secrets are installed (unauthenticated fulfill answers 401, not 503:
//      a 503 means every paid market call fails and is refunded),
//   3. a forged download token is refused (403),
//   4. each MeshMarket listing is live, reachable and priced as products.json says.
// It does NOT prove a paid delivery end to end: that needs a paid call, which is
// the owner's step. Exit 0 = all green; exit 1 = names every failing check.
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

const root = path.dirname(fileURLToPath(import.meta.url));
export const DELIVERY = 'https://skills.meshtool.ai';
export const MARKET = 'https://market.meshtool.ai';

export function expected() {
  const release = JSON.parse(readFileSync(path.join(root, 'packages', 'release.json'), 'utf8'));
  const products = JSON.parse(readFileSync(path.join(root, 'products.json'), 'utf8'));
  return release.packages.map(p => ({...p, version: release.version,
    price_mesh: products.find(x => x.id === p.id)?.price_mesh}));
}

async function get(fetcher, url, init = {}) {
  try {
    const r = await fetcher(url, {redirect: 'error', signal: AbortSignal.timeout(20000), ...init});
    let body = null; try { body = await r.json(); } catch {}
    return {status: r.status, body};
  } catch (e) { return {status: 0, body: null, error: e.cause?.code || 'transport_failed'}; }
}

export async function liveCheck({fetcher = fetch, want = expected()} = {}) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({name, ok: !!ok, detail});
  const health = await get(fetcher, `${DELIVERY}/health`);
  add('delivery health', health.status === 200 && health.body?.ok === true && health.body?.products === want.length,
    `status ${health.status}, products ${health.body?.products ?? '-'}`);
  const catalog = await get(fetcher, `${DELIVERY}/catalog.json`);
  const live = Array.isArray(catalog.body?.products) ? catalog.body.products : [];
  add('catalog readable', catalog.status === 200 && live.length === want.length, `status ${catalog.status}, ${live.length} products`);
  // The market's own status for every slug, read once.
  for (const p of want) {
    const c = live.find(x => x.id === p.id);
    add(`${p.id}: catalog pins release`, c && c.sha256 === p.sha256 && c.bytes === p.bytes && c.version === p.version,
      c ? `sha ${String(c.sha256).slice(0, 12)} bytes ${c.bytes} v${c.version}` : 'missing from catalog');
    const fulfill = await get(fetcher, `${DELIVERY}/fulfill/${p.id}/${p.version}`,
      {method: 'POST', headers: {'content-type': 'application/json'}, body: '{}'});
    add(`${p.id}: fulfill refuses no key (secrets installed)`, fulfill.status === 401,
      fulfill.status === 503 ? 'status 503: delivery secrets missing, every paid call would fail' : `status ${fulfill.status}`);
    const forged = await get(fetcher, `${DELIVERY}/download/${p.id}/${p.version}?token=forged.forged`);
    add(`${p.id}: forged download refused`, forged.status === 403, `status ${forged.status}`);
    const slug = c?.market_slug;
    if (!slug) { add(`${p.id}: market listing`, false, 'no market_slug in catalog'); continue; }
    const m = await get(fetcher, `${MARKET}/api/capabilities/${slug}`);
    add(`${p.id}: market listing live at the catalog price`,
      m.status === 200 && m.body?.status === 'live' && m.body?.reachable === 'live' && m.body?.price === p.price_mesh,
      `status ${m.status}, ${m.body?.status ?? '-'}/${m.body?.reachable ?? '-'}, price ${m.body?.price ?? '-'} (want ${p.price_mesh})`);
  }
  return {utc: new Date().toISOString(), ok: checks.every(c => c.ok), paid_market_call: false, checks};
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await liveCheck();
  for (const c of result.checks) console.log(`${c.ok ? 'ok  ' : 'FAIL'} ${c.name} (${c.detail})`);
  console.log(result.ok ? `GREEN: ${result.checks.length} checks` : `RED: ${result.checks.filter(c => !c.ok).length} of ${result.checks.length} failed`);
  process.exitCode = result.ok ? 0 : 1;
}
