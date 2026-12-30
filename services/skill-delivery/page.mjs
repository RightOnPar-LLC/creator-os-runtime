// Buyer pages for the skills shop: plain HTML for a person, built from the same product
// records the JSON catalog serves. No script, no network, no price or fact of its own.
// The colour tokens are the ones named in DESIGN.md.
const MARKET = 'https://market.meshtool.ai';
const HOME = 'https://meshtool.ai';
const CONTACT = 'founder@meshtool.ai';
const PLACE = 'Union, Washington, USA';

export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);

// One plain sentence per product on who it is for. Keyed by id; an unknown id gets none.
const FOR = {
  'verified-build-loop': 'For a team whose agent loses its place: work that restarts from zero after a crash, or two workers that pick up the same task.',
  'evidence-completion-gate': 'For a team whose agent says "done" when it is not: each task is checked against its own acceptance list, and a deliberately wrong answer must be rejected first.',
  'guarded-recipe-learning': 'For a team whose unattended loop makes work faster than it checks it: procedures that pass are kept and reused, ones that fail are dropped, and the queue is capped.',
  'compounding-engine-bundle': 'For a team that wants all three guides. It is one download, and it costs less than buying the three singles.',
};
const INSIDE = [
  'SKILL.md and LOOP.md: the operating guide and the trust boundaries, written for a coding agent to follow',
  'The engine source (src/) and its 29 tests (test/loop.test.mjs), which run offline with Node 24 and no install',
  'Two offline examples, including a two-task demonstration',
  'proof/: the test output, the demo output and the receipt from our own run',
  'MANIFEST.json and verify-package.py, so you can check that no file changed after download',
  'The MIT licence: keep and reuse the source',
];
const AFTER = [
  'Download the ZIP within the hour and save it. The link is temporary; the ZIP is yours to reuse.',
  'Check its SHA-256 against the one on this page.',
  'Extract it into a new folder and run: python verify-package.py',
  'Run: node --test test/loop.test.mjs',
  'Read SKILL.md and LOOP.md before you connect a real executor.',
];
const NOT = [
  'Not a hosted service, an installation service or a support contract.',
  'Not exclusive: the source is MIT, and the three singles share one engine and one test suite.',
  'No future updates are promised. Each paid call is a new delivery of this exact version.',
];

const CSS = `:root{--bg:#000;--panel:#171920;--text:#e9e7e2;--muted:#B9B8B3;--accent:#36E0C8;--gold:#E9B949;--line:#26272d;--ink:#04201c}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:var(--accent)}:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.wrap{max-width:860px;margin:0 auto;padding:16px}
nav{display:flex;flex-wrap:wrap;gap:6px 18px;align-items:center;padding:6px 0 18px;font-size:14px}
nav .here{color:var(--muted)}
h1{font-size:clamp(26px,6vw,40px);line-height:1.15;margin:0 0 10px}
h2{font-size:17px;margin:0 0 10px}
p{margin:0 0 12px}ul,ol{margin:0;padding-left:20px}li{margin:0 0 8px}
.lead{font-size:18px;color:var(--text)}.muted{color:var(--muted)}
.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:18px;margin:0 0 16px}
.buy{display:flex;flex-wrap:wrap;gap:14px 22px;align-items:center}
.price{font-size:26px;font-weight:700}.price small{display:block;font-size:13px;font-weight:400;color:var(--muted)}
.btn{display:inline-block;padding:12px 18px;border-radius:10px;background:var(--accent);color:var(--ink);font-weight:700;text-decoration:none}
.grid{display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(240px,1fr))}
.grid .card{margin:0;display:flex;flex-direction:column;gap:8px}.grid .card p{margin:0}
.grid h2 a{color:var(--text)}
code,.mono{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:13px;overflow-wrap:anywhere}
dl{display:grid;grid-template-columns:max-content 1fr;gap:6px 16px;margin:0}dt{color:var(--muted)}dd{margin:0;overflow-wrap:anywhere}
footer{padding:18px 0 30px;font-size:14px;color:var(--muted);display:flex;flex-wrap:wrap;gap:6px 18px}
@media(max-width:480px){dl{grid-template-columns:1fr}dt{margin-top:6px}}`;

const shell = (title, description, canonical, here, body) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="description" content="${esc(description)}">
<link rel="canonical" href="${esc(canonical)}"><link rel="alternate" type="application/json" href="https://skills.meshtool.ai/catalog.json">
<style>${CSS}</style></head><body><div class="wrap">
<nav aria-label="Site"><a href="${HOME}">meshtool.ai</a>${here ? '<a href="/">Back to all skills</a>' : '<span class="here">Skills</span>'}<a href="${MARKET}">MeshMarket</a></nav>
<main>${body}</main>
<footer><span>MeshTool · ${PLACE}</span><a href="mailto:${CONTACT}">${CONTACT}</a><a href="/catalog.json">For agents: catalog.json</a></footer>
</div></body></html>`;

const listing = p => `${MARKET}/c/${encodeURIComponent(p.market_slug)}`;
const price = p => `${esc(p.price_mesh)} MESH<small>per delivery. The price on the MeshMarket listing is the one that applies.</small>`;
const li = items => items.map(x => `<li>${esc(x)}</li>`).join('');

export function productPage(p) {
  const who = FOR[p.id];
  const body = `<h1>${esc(p.name)}</h1>
<p class="lead">${esc(p.summary)}</p>${who ? `\n<p class="muted">${esc(who)}</p>` : ''}
<section class="card buy" aria-label="Buy"><div class="price">${price(p)}</div>
<a class="btn" href="${esc(listing(p))}">Buy on MeshMarket</a>
<p class="muted" style="flex-basis:100%;margin:0">Buying happens on MeshMarket, not here. You make a free account there, add MESH credits, and press Run. You get a download link that lasts one hour, and a receipt.</p></section>
<section class="card"><h2>What is in the ZIP</h2><ul>${li(INSIDE)}${p.id === 'compounding-engine-bundle' ? '<li>All three guides, each under skills/</li>' : ''}</ul></section>
<section class="card"><h2>What was checked, and where</h2><p>${esc(p.proof?.tests)} tests passed, with wrong answers fed in on purpose to prove they are rejected. They were run in: ${esc(p.proof?.environment)}. That is our own test setup, not a customer's system.</p>
<dl><dt>Version</dt><dd>${esc(p.version)}</dd><dt>File</dt><dd class="mono">${esc(p.file)}</dd><dt>Size</dt><dd>${esc(p.bytes)} bytes</dd><dt>SHA-256</dt><dd class="mono">${esc(p.sha256)}</dd><dt>Licence</dt><dd>${esc(p.license)}</dd></dl></section>
<section class="card"><h2>What it does not do</h2><ul>${li([...(p.limitations || []), ...NOT])}</ul></section>
<section class="card"><h2>After you buy</h2><ol>${li(AFTER)}</ol></section>
<section class="card"><h2>Buying with an agent</h2><p>Connect the agent to <code>${MARKET}/mcp</code> and have it call the tool <code>${esc(p.market_slug)}</code> with <code>{"input":{}}</code>. The same facts as this page are at <a href="/products/${esc(p.id)}?format=json">/products/${esc(p.id)}?format=json</a>.</p></section>`;
  return shell(`${p.name} · MeshTool skills`, p.summary, p.catalog_url || `https://skills.meshtool.ai/products/${p.id}`, true, body);
}

export function shopPage(products) {
  const cards = products.map(p => `<article class="card"><h2><a href="/products/${esc(p.id)}">${esc(p.name)}</a></h2>
<p>${esc(p.summary)}</p><p class="muted">${esc(p.price_mesh)} MESH per delivery · version ${esc(p.version)} · ${esc(p.license)}</p>
<p><a href="/products/${esc(p.id)}">What is in it</a> · <a href="${esc(listing(p))}">Buy on MeshMarket</a></p></article>`).join('\n');
  const body = `<h1>Skill packs for coding agents</h1>
<p class="lead">Each pack is one ZIP: a written guide an agent follows, the engine source, and the tests that prove it on your own machine before you trust it.</p>
<p class="muted">You pay once per download, in MESH credits on MeshMarket. The source is MIT, so you keep it and reuse it.</p>
<div class="grid">${cards}</div>
<section class="card" style="margin-top:16px"><h2>Good to know before you buy</h2><ul>${li(NOT)}<li>The tests were run in our own offline setup. They do not prove anything about a production system.</li></ul></section>`;
  return shell('Skill packs for coding agents · MeshTool', 'Tested skill packs for coding agents: a guide, the engine source and its tests in one ZIP, priced per download on MeshMarket.', 'https://skills.meshtool.ai/', false, body);
}

// A browser asks for text/html; agents and curl do not, and keep getting JSON.
// ?format=json or ?format=html settles it either way.
export function wantsHTML(request, url) {
  const f = url.searchParams.get('format');
  if (f === 'json') return false;
  if (f === 'html') return true;
  if (url.searchParams.has('q')) return false; // a search is an agent's call
  return /(^|,)\s*text\/html\b/i.test(request.headers.get('accept') || '');
}

export const html = (body, status = 200) => new Response(body, {status, headers: {
  'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300', 'vary': 'Accept',
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"}});
