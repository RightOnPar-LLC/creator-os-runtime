# Skill-package launch — 2026-12-11

Outcome: four reusable ZIP packages for sale on MeshMarket, with free agent
discovery and protected delivery owned by creator-os-runtime.

Authority: DW explicitly requested pricing, delivery, publication and estate-wide
agent queryability; subsequently confirmed creator-os-runtime as the runtime owner.
Seller identity verified through its authenticated account endpoint: estate-keeper.

## Deployed and verified live

- Isolated Worker: `creator-os-runtime-skills`, custom domain `skills.meshtool.ai`.
- Initial code upload deployment ID: `e9c33f99e45f45d6993663c2cacf740f`.
  Code etag: `0afd928ed3e7b5bc75c2bbe693c21cb0b23b0a23aa7110f0f848634ae203890a`.
  Secret configuration subsequently creates its own version/deployment records.
- Custom-domain ID: `70c6675d795527e3c4cd12a8fd4ba84a5556b377`.
- `provider-proof.json`: all four live downloads matched pinned hashes/lengths;
  missing provider authorization returned 401; invalid download tokens returned 403.
- `market-publication.json`: four live listings at 12/18/18/36 MESH per delivery.
- Keyless catalog and well-known agent manifest both returned HTTP 200 and all four
  products. MeshMarket search `Skill ZIP` found all four. Anonymous MCP `tools/list`
  returned 71 tools including all four package tools, each with its version schema.
  Tool names use hyphens; native calls take `{"input":{}}` (the inner payload is `{}`).

Automatic approval review rejected an optional write disabling workers.dev as an
uncovered availability change. No workaround was used. A subsequent read confirmed
both workers.dev and preview URLs were already disabled; no change was needed.

## Local checks and independent review

- Four 0.1.1 archives: each ran 29 engine tests and the two-task offline demo.
- Clean extraction integrity/version checks passed; changed-source negative controls
  were rejected for all four archives.
- 11 adapter/publication tests passed: authorization, bounded input, signed download
  binding/expiry, corruption, partial publication and lost-response recovery.
- Wrangler 4.173.1 dry-run passed: 232.98 KiB raw / 164.62 KiB gzip.
- Vault-value scan of 18 delivery files and all four decoded archives: no matches.
- High-risk review: Ptolemy found partial-publication recovery and wrong listing URLs;
  both fixed and approved after changed-area re-review. James independently refuted
  the final implementation and approved. Neither review claimed deployment proof.

## Scope and remaining integration

No paid checkout, funded demand or external sale was performed by this launch.
The seller cannot rent its own capability. Provider verification plus successful
listing is not a substitute for a separate authorized buyer's settlement receipt.
No payment method, new buyer account, wallet transfer or other agent's credential
was used. Existing MeshMarket settlement code was not changed or redeployed.

The ZIP engine is proven in local trusted-plugin fixtures. It is not connected to
production Runtime task dispatch or signed completion. That remaining integration
must preserve the existing task/run/receipt route and independent verification.
The existing main `runtime.meshtool.ai` application returned Railway 404 in this
session; this launch neither redeployed it nor claims it was restored.

Distribution: public metadata and MeshMarket discovery are verified. A local
discovery-skill install and shared brain publication are recorded separately.
Availability to query does not prove every estate agent has installed or used it.

Distribution receipt: local ROG discovery skill passed the official validator and
was installed with SHA-256 `6b6e5d29f90ae009eb50eedf856172ceb8ff1b4f3b861e7de0689c774d0d3173`.
Shared estate memory #3456 and shared fleet memory #3457 were stored successfully;
HQ thought #553 advertises the query route. Source lives under `skills/` in this repo.

Local dependency installation: the optional Windows workerd download eventually
timed out (EIDLETIMEOUT). The earlier dry-run succeeded. A complete pinned lockfile
was then generated from cached metadata without that optional download. The isolated
Linux CI subsequently passed clean installation, archive checks, tests and dry-run:
run48784887660. Full Runtime CI run48784887484 also passed on source23a191a.
Final discovery readback corrected catalog call instructions to the observed native
MCP `tools/call` contract with `{"input":{}}`; no auth, payment or artifact bytes changed.
