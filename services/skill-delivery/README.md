# Runtime skill delivery

Owner: **creator-os-runtime**. The `creator-os-runtime-skills` Worker is an isolated
package provider for MeshMarket. It does not replace or redeploy the main Runtime.
MeshMarket continues to own accounts, charging, settlement and buyer receipts.

## Buyer and agent contract

Free discovery: `GET https://skills.meshtool.ai/catalog.json?q=compounding`.
The complete manifest is also at `/.well-known/agent-skills.json`; each product has
`/products/<id>`. Metadata includes version, SHA-256, price, proof scope, limitations,
keywords and its MeshMarket slug. Prices in the live MeshMarket listing govern.

Find the slug with MeshMarket `search`, `mesh_discover` or its public REST catalog.
An authorized MCP `tools/call`, using the product's `market_slug` as its name and
`{"input":{}}` as arguments, returns a one-hour bearer download URL. Download
immediately, verify SHA-256, extract, verify the file manifest, run the included
tests, then read SKILL.md. Save the ZIP: each later paid call buys another delivery.
Installation and local reuse do not call MeshMarket and incur no delivery fee.

All packages are MIT licensed. The singles have different operating guides but
share engine code and tests. The bundle contains all three guides. Buyers are
paying for a versioned, assembled, tested delivery, not exclusive intellectual
property, hosted execution, future updates, an installation service or an SLA.

## Buyer pages

A browser (a request whose `Accept` asks for `text/html`) gets a plain page at `/`
and at `/products/<id>`: what is in the ZIP, what was checked and where, what it does
not do, and one button to that product's MeshMarket listing (`/c/<market_slug>`),
where the account, the MESH and the Run button live. Nothing is sold on this Worker.
Agents are unaffected: a request that does not ask for HTML, any `?q=` search,
`/catalog`, `/catalog.json` and `/.well-known/agent-skills.json` answer JSON as before.
`?format=json` or `?format=html` settles it either way. `page.mjs` builds the pages
from the same product records as the catalog, so a page states no price, hash or
version of its own. Pages carry no script and load nothing from elsewhere.

## Launch pricing (seller hypothesis, 2026-12-11)

| Package | MESH per delivery | Purpose |
|---|---:|---|
| Verified Build Loop | 12 | task identity, queue claims and restart reconciliation |
| Evidence Completion Gate | 18 | explicit acceptance and caught negative controls |
| Guarded Recipe Learning | 18 | promotion, reuse, demotion and bounded intake |
| Compounding Engine Bundle | 36 | all three guides; 25% below the 48 MESH total |

Catalog observations: `negative-control` was 5 MESH/call and
`community-compounding-routine` was 3 MESH/call on 2026-12-11. Those are recurring
knowledge calls, not comparable reusable ZIP licenses. These initial prices reflect
one-time reusable delivery and the verifier/learning specialization. They are not
market-clearing prices or a claim that buyers have paid them. No USD conversion,
cash withdrawal value or revenue projection is implied. Record paid external
usage, successful downloads, refunds and verified application outcomes separately.
Review pricing after actual buyer feedback; self-calls are not demand evidence.

## Build and checks

`package-release.py --source <reviewed-0.1.0-directory>` accepts only four pinned
source archives. It removes internal draft copy, updates buyer documentation and
reruns each package's 29 tests and offline demo without changing engine code.
It refuses to overwrite a release. `packages/release.json` pins the resulting ZIPs.

```
npm ci --ignore-scripts
node build.mjs
npm test
npm run dry-run
```

The Worker build rejects changed ZIP bytes. Fulfillment and download check archive
hashes again. The public catalog never contains ZIP bytes, bearer credentials or
download URLs. Provider auth fails closed. Request bodies are capped at 2 KiB.
Fulfillment is pinned by product and version in the endpoint; caller input cannot
choose a more expensive product. Signed download tokens bind product, version,
hash and expiry. They are reusable for one hour, are not buyer identity proofs and
must stay private. Query strings are redacted from platform observability.

All artifacts are compiled into the Worker; no storage bucket, database, model
call or execution sandbox is added. Same-zone calls use a Custom Domain, following
[Cloudflare's documented Worker-to-Worker routing](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/).

## Deploy, publish and rollback

Deploy only this isolated Worker, after auth/deploy review and the dry run. Do not
deploy MeshMarket's main branch or the main Runtime to ship package delivery.
`ops.mjs probe` verifies the existing `estate-keeper` seller and the CF credential.
`ops.mjs secrets` generates/reuses service-only credentials in the existing vault
and installs Worker secret bindings entirely in-process. It never prints values.
`ops.mjs provider-proof` verifies all four live ZIPs and denial controls without a
paid call. `ops.mjs publish` requires fresh exact-package proof and publishes the
four fixed endpoints with their bearer and schemas through MeshMarket's API.
Receipts describe their actual environment; provider tests do not prove checkout.

Rollback: deactivate the four recorded market slugs first using the existing
seller API, then restore the previous Worker version if needed. Keep already sold
versions available while correcting discovery. Do not silently replace bytes
behind a version/hash or delete buyer evidence. Rotate service keys only under
existing authority; rotation invalidates outstanding links signed with the old key.

## Adding a niche skill that compounds

1. Find an existing task/run and the independently verified repair; preserve its
   acceptance criteria and authority. A story or confidence score is not proof.
2. Encode the mechanism as a portable skill/adapter with a known-bad control that
   demonstrably fails. Keep private transcripts, secrets and customer material out.
3. Freeze a version, source provenance, license, supported inputs and proof scope.
   Reproduce tests from a clean extraction and publish hashes with the ZIP.
4. Add an explicit product definition and reviewed delivery endpoint. Price the
   buyer's actual reusable outcome. Use the existing authorized publishing path.
5. Query before buying; reuse a verified installed version. Keep purchase receipts
   separate from execution outcomes. Feed task-bound application results into the
   existing Runtime/Foundry verification and procedure records, not another queue.
6. Failed procedures are demoted by the engine; a materially faulty package must
   have its listing deactivated and a corrected version independently verified.
   This last commercial response is an operator workflow, not an autonomous claim
   that this stateless delivery Worker monitors every buyer's execution.

Local proof covers trusted plugin fixtures. Hostile plugin isolation, production
task dispatch and signed production verification are separate integration work.
