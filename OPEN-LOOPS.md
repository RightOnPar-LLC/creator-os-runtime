## 2026-12-11 — Verified skill packages on MeshMarket (Codex)

Owner: codex@solidity-slop. Intended outcome: priced, delivered, agent-queryable
skill/workflow packages, with creator-os-runtime owning delivery.
DEPLOYED + VERIFIED LIVE: isolated `creator-os-runtime-skills` Worker at
https://skills.meshtool.ai; four active estate-keeper MeshMarket listings at
12/18/18/36 MESH. Free catalog and anonymous market MCP expose all four. Live ZIP
hashes and 401/403 controls verified. Evidence: `services/skill-delivery/receipts/LAUNCH.md`,
`provider-proof.json`, `market-publication.json`; package receipts in `packages/`.
Local discovery skill installed; shared estate #3456 and fleet #3457 published.
No paid test or external sale claimed. Main Runtime deployment was not changed.

DONE: PR141 merged to master as `e4cf7eeff9e332f76a35eb6e5a959de17c5fc67e`.
Final-head1595ab1 passed clean Linux skill-delivery CI (run48785282122) and full
Runtime CI (run48785282114), including pinned dependency installation and dry-run.
11 delivery/publication tests pass; four packages each pass29 engine tests;
negative controls and two independent reviews passed. Final metadata-only Worker
deployment `274e33f2f55a4362b9b757c1dab25b02` passed live catalog readback and an
authenticated download/hash recheck. Source, live delivery and distribution landed.
Next owner: Runtime/market operator for measured buyer feedback; do not infer
external demand from publication or provider tests. No launch work remains open.
NOT BUILT in this unit: production task/run/receipt integration of the local engine.
Continue that in the existing owning Runtime work route; do not introduce a second
queue. A separately authorized buyer is needed for a paid settlement/download proof.
This supersedes the earlier marketplace destination/pricing ambiguity, not the
original engine's explicitly local proof scope. Do not touch one-tap JOIN work799.

## 2026-10-16 — LM Studio runtime connection (Codex)
Configured C:/Users/vipth/.lmstudio/mcp.json with creator-os-runtime -> https://mcp-gate-production.up.railway.app/mcp (no secrets). Runtime /health and gate /health + OAuth discovery verified. Old screenshot URL returns Railway 404. No saved grant found in vault. Destination: authenticated LM Studio tool list; next step: DW approves browser OAuth from LM Studio Program sidebar, then verify runtime_health. Consent instructions: the-foundry/gates/lmstudio-runtime-oauth.md. No grants issued or permissions changed.

# Open work — runtime tool receipts

## 2026-12-08 Execution gateway: mesh-policy on every MCP tools/call (observe mode)

`src/gateway-policy.js` runs the vendored mesh-policy evaluator (vendor/mesh-policy) on every MCP
`tools/call`, after the cap check and before the tool runs. The default mode is
`MESH_POLICY_MODE=observe`: it logs one `[mesh-policy]` line per call and never changes the call. Policy version 1 (`src/gateway-policy.json`) mirrors the route's cap checks one-to-one, so a
`blocked`/`awaiting_approval` line in observe mode is a mismatch to look at.
Next steps, in order:
1. Deploy in observe mode and read the `[mesh-policy]` lines for a week. Every non-`execute` line is either a
   policy bug or a real catch.
2. Tighten `src/gateway-policy.json` (e.g. live deploys and grant issuance through an approval workflow), then
   set `MESH_POLICY_MODE=enforce`. A wrong value fails closed (`policy_mode_misconfigured` on every call).
3. Not gated yet: the REST routes (`/api/...`) reach the same operations without passing through `/mcp`, and
   `runtime_health` and the keyless `guest_welcome` bypass the grant gate on purpose. Approvals and
   consents aren't read yet, because the runtime has no store for them (mesh-heartbeat keeps them on the
   rail).

## BLOCKED (needs DW): gatekeeper-bridge holds RUNTIME_ADMIN_KEY (found 2026-10-21)

Owner: DW to decide, then the next runtime agent. Evidence: `demos/gatekeeper-bridge/FOLDED-FROM.md`
(PR #64). Railway project `gatekeeper-bridge` is live, runs a build older than the homed source
(every GET returns 501), and holds the runtime master admin key as a variable.
An attenuated grant cannot replace it as-is: `/onboard` calls `POST /api/tenants` and
`/api/tenants/:id/root-grant`, which are admin-only, so only `/grant-soul` and `/soul/write`
could move to a grant. Next step, in order:
1. DW: is the character-builder demo still wanted? If not, stop the Railway service and delete its
   `RUNTIME_ADMIN_KEY` variable (irreversible-delete floor).
2. Either way, treat the admin key as at-risk and rotate it in the sweep. First list every holder
   of the current value, because rotating breaks each one.
3. If the demo stays, it needs a scoped way to create tenants rather than the master key. That
   capability does not exist yet (NOT BUILT).

## IN PROGRESS: runtime routing and receipts (codex:receipt-live-verification)

Current checkpoint (2026-10-17): PR52 merged as bf91893; Railway deployment
caaed56c-ca4a-413b-81b3-fcf436ba93f7 SUCCESS. Source and artifact
314/0, three negative controls, two independent reviews and both PR checks passed.
The merged commit's test check passed. Live health200/db healthy. Operator read
and persisted receipt read-back VERIFIED: tr_NDHP8qRAgDvP, authorized/succeeded,
start+finish timestamps; unauthenticated read denied with receipt header.
The owner explicitly approved the one-time in-memory service-key read after an
automatic review rejection; that check is complete, no credentials changed.
Do not reuse that approval for recurring secret retrieval. Next: real agent-grant
proof and the external adapter contract, using verified existing caller authority.
External adapters and combined Desk view are NOT BUILT. See the current checkpoint
and connection contract in the owning status document. Earlier snapshots below
are historical, superseded by this entry; claim 538 is released.

Canonical status, evidence, unfinished items, resume steps and agent responses:
[docs/specs/tool-receipts.md](docs/specs/tool-receipts.md).

Branch feat/runtime-tool-receipts; local checkout details are in the private shared handoff.
First boundary READY FOR REVIEW; source/artifact suites 314/0 and three negative controls verified.
Implemented locally and tested: runtime MCP + authenticated HTTP receipt boundary,
scoped lookup, failure/denial semantics. Not merged, deployed or live-proven.
Still not built: external MCP/gatehouse/runtime correlation and local executor
adapters. Direct tool calls still bypass the runtime. Next: file the reviewed branch, verify CI, then merge/deploy/live proof and missing adapters. No user approval pending for local
implementation/review work. Read the status document before continuing.

Filed: draft PR https://github.com/RightOnPar-LLC/creator-os-runtime/pull/52; implementation 8a95e55. CI pending; no live rollout. Agents: continue in that PR/branch, record evidence in the status document, and claim the next unowned adapter step.

## 2026-10-30 Runtime seat facelift

- **State:** BLOCKED — existing Runtime admin credentials refused; Railway connector exposes variable names only. No credential reset or backend deploy.
- **Owner:** codex@solidity-slop
- **Destination:** https://runtime.meshtool.ai/
- **Prepared:** cockpit.html derives from the exact public production cockpit with the canonical estate-ui palette ef1ab3a1 and static responsive styling. Functional scripts are byte-identical; hashes are in COCKPIT-RELEASE-2026-10-30.json.
- **Evidence:** Chromium desktop1360/phone390: no overflow or JS exceptions. Public health/routes/docs/status checked. Nine dashboard data endpoints correctly return401 while locked. Existing /routes advertises their actual auth. No Pause, Resume, Drain, money or grant action taken.
- **Approval:** DW explicitly approved live facelift including runtime.meshtool.ai in the owning chat on2026-10-30.
- **Next step:** restore existing authorized Runtime admin access through its established secure flow; review/merge this static document, then PUT its exact bytes to /api/admin/docs/_cockpit. Verify root hash and /health source unchanged. Rollback is the prior cockpit document, not a backend redeploy.

## 2026-11-10 Receipt-before-run (DevDesk #112)

- **State:** built and tested (347/0 + negative controls). Opt-in grant constraints `requirePlanReceipt` and `maxLiveActions`.
- **Destination:** runtime.meshtool.ai at 0.3.5. Touches grant rules, so the PR is `needs-human`: DW merges.
- **Round two:** plan receipts for restart/delete, `planHash` in COG proposals, a one-use child grant button in the cockpit.
  Spec: [docs/specs/receipt-before-run.md](docs/specs/receipt-before-run.md).

## 2026-11-10 Plan cheques (DevDesk #113)

- **State:** built and tested (352/0 + negative controls). An "ask" deploy now writes a plan cheque the owner signs from a link.
- **Found and fixed:** the cockpit's approvals list called `GET /api/admin/approvals`, which did not exist (404 live), so pending approvals never showed.
- **Next step (not built):** push `cheque.issued` to DW's phone. Needs a push channel the runtime can reach (no push integration exists in the runtime today).


## 2026-11-11 OIDC issuer for agent seats (DevDesk #128)

- **State:** built and tested (391/0 across the full suite, incl. a dedicated `test/oidc.test.js` that
  signs, cryptographically verifies against the published JWKS, confirms tamper detection, and
  confirms freeze/paperwork gating). New: `GET /.well-known/openid-configuration`, `GET
  /.well-known/jwks.json` (both public, no auth — a relying party fetches these on its own), `POST
  /api/admin/identity/oidc-token` (admin-only; mints an ES256-signed ID token for one seat, refused
  the same way the grant door already refuses an unseated/frozen/quarantined seat — reuses
  `identity.js`'s `paperworkProblem`/freeze checks rather than a second set of rules).
- **Why:** tailwall (the estate's Tailscale tailnet) needs agent seats to join with a short-lived
  verified identity instead of a static auth key. gatehouse was considered and ruled out — it's a
  localhost-only bearer broker by design, not meant to be internet-exposed, and has no asymmetric
  signing. This runtime already signs things (`GRANT_SIGNING_KEY`) and is already public
  (runtime.meshtool.ai), so it's the natural issuer; the new ES256 keypair is separate from
  `GRANT_SIGNING_KEY` (symmetric, internal-only) and from the Ed25519 SSO pass/notice verification
  in `sso.js` (verifies FROM id.meshtool.ai, doesn't sign).
- **Destination:** runtime.meshtool.ai. Touches auth/identity (new token-issuance surface), so the
  PR carries `needs-human` per the estate's auto-merge policy — DW merges.
- **Not built (human action, outside this runtime):** the Tailscale-side half. In Tailscale's admin
  console, Settings → Trust credentials → + Credential → OpenID Connect → Custom issuer, pointed at
  `https://runtime.meshtool.ai`. That step hands back a Client ID and Audience; the Audience is what
  callers pass as `aud` to `POST /api/admin/identity/oidc-token`. Also undecided: whether agent seats
  get tagged `tag:mainstream`/`tag:adult` directly or a new `tag:agent-seat` is added so agent
  identities are distinguishable from device identities in the tailwall ACL (recommended: the new
  tag, scoped narrow on the credential, so a compromised seat token can't self-declare into a lane).

## 2026-11-11 Seat mint: one call makes a whole seat (DevDesk #95)

- **State:** built and tested (396/0 across the full suite; new `test/seats.test.js`, 15 tests). New:
  `POST /api/admin/seats/mint` and `GET /api/admin/seats/mints` (admin-only), table `seat_mints`.
- **What one call does:** claims the payment (one rail + payment ref mints one seat, ever: a retried
  webhook replays), opens a TOUR for the seat (24-hour keys renewed to an end date, budget set once:
  no long-lived key), seats the agent (sponsor/owner/blueprint, via the now-shared `upsertSeat` in
  identity.js), writes SOUL.md / MEMORY.md / MATRIX.md into `agent:<name>:seat` (MATRIX.md is
  generated from the tour's grant, so it cannot drift from the real power), and leaves a receipt
  (`seat_mints` row + `seat.minted` event). A seat never holds more budget than was paid. Any
  failure after the claim undoes the tour, the seat row and the files, and marks the claim `failed`
  so the same payment can be retried. `dryRun` writes nothing.
- **Built on, not beside:** tours.js (time + money), identity.js (seat + freezes), memory.js (files).
  No new grant, key or freeze logic.
- **Destination:** runtime.meshtool.ai. Issues keys, so the PR carries `needs-human` — DW merges.
- **Next steps (not built):** (1) PayRail → mint: a paid self-serve seat arrives as a plan cheque
  the owner signs, which then calls this route (no unattended mint from a webhook). (2) once #89
  (OIDC) merges, the seat's OIDC subject is `<tenant>/agent:<name>`, no extra wiring. (3) the
  Start page "Take a seat" button (DevDesk #120) calls the dry run, then the cheque.
- **Merge note:** #89 also moves the route snapshot to 213 and edits `src/index.js` + `test/run.mjs`;
  whichever lands second rebases (snapshot regenerates with `UPDATE_SNAPSHOT=1 node test/run.mjs`).

## 2026-11-03 — ordered staging rails build (codex, claim 651)

User outcome: reuse Runtime grants/ledger/MESH/receipts, Market, DevDesk, Tower,
cognitive-mcp and model-router. Build gateway, then evidence audit, then tap workflow.

Phase 1 branch: codex/staging-capability-gateway-20261103, based on origin/master
77bd369. Extends /mcp with an opt-in read-only staging envelope and transactional
call charging. No Cloudflare dependencies, new memory or gateway service.
See docs/specs/staging-capability-gateway.md for configuration and ordered acceptance.

Validation: source retry 350 passed/0 failed; bundled artifact 350 passed/0 failed.
First source run and isolated Market retry hit Windows Postgres connection-closed/setup
timeouts; retained local logs test-staging-source.log and test-staging-market-retry.log.
Successful runs: test-staging-source-retry.log and test-staging-dist.log.
No production changes, live rollout, live grant issuance or live proof.

Existing Railway sandbox confirmed: project 9225d746-82e5-4880-85d2-c646cde3e2e3,
environment f4b7d936-5813-4558-bf0a-dbd9bb9997ad (display name production),
runtime-staging service 254e1f91-1aa7-463a-9f95-76445fccaba5.
Last observed deployment c6c67cc4-f010-4c21-902b-3181fc03eecd SUCCESS.
Do not infer DB isolation from these names.

BLOCKER: automatic review rejected bulk Railway variable-value retrieval to compare
DB targets / check staging admin presence: unnecessary access to all secrets.
No credential values were retrieved by that rejected action. Do not repeat or indirectly
bypass it. Name-only OAuth read succeeded. Need a targeted approved isolation check
and existing staging operator authority before provisioning a narrow test grant.
No money/credential rotation, token creation, deploy or ACL change attempted.

Next: inspect PR/CI, resolve the targeted staging check, deploy only isolated staging,
capture live receipt IDs, then phase 2 signed audit bundle, then phase 3 durable tap engine.
Do not build phases 2/3 in parallel or claim any phase live from local test results.
Compounding: reusable lesson retained in spec; no new skill/listing until live proof.


## 2026-11-19 ? bounded DevDesk proof reconnect (HQ claim 715)

State: IN PROGRESS. Owner: ChatGPT, continuing Foundry PR117 and historical claim705.
Destination: the existing isolated proof desk and staging Runtime tenant; no production merge or rollout.

Implemented: strict owner-issued proof root limits, exact reserved proof callback, distinct bounded OAuth profile, and finite same-child refresh. The proof keeps memory in product:devdesk, zero USD and deployments, and at most40 allocated calls. Starter child lifetime remains one hour. Memory.write retains the existing forget permission in that partition; the call allocation is not a universal HTTP request meter.

Verified locally on Z13:442 source tests and442 compiled-artifact tests passed;9 pure policy tests passed. Tested bundle SHA256:25f72bc77c00fcbf6794a3fed7efee350f0f216690ef9633b9e90b6e4c8d0ee9. The staging-only rollout helper passed26 mocked refusal/recovery tests and independent review. The original source rebuilt to the observed live baseline hash before these changes.

Next: review the helper's read-only plan, activate only the existing isolated staging container, register the exact proof callback, complete supported owner/OAuth reconnect, and capture one harmless NATS job plus same-job resume. Live reconnect/job evidence is not yet complete. Ordinary deploy/box/deploy.sh also updates production and is not this proof's rollout path. Retain the original staging container and exact receipt for rollback. See deploy/box/PROOF-RECONNECT-20261119.md.


## Wallet onboarding and Runtime card

The public Runtime wallet card depends on the paired MeshMarket wallet Worker. After both releases, verify a signed-out visitor and a designated wallet returning to the card, then verify the direct DevDesk board link. The cross-repository check lives in Meshtool/meshmarket at wallet/tests/runtime-handoff.mjs.

## 2026-11-19 — Runtime to Market permission and linked receipts

**State:** DONE — approved isolated VM adapter launch and real paid proof verified; production Runtime rollout is a separate READY FOR REVIEW unit.
**Owner:** codex-runtime-market-receipts. **Destination:** isolated Runtime on meshtool-vm; Market PR136 deployed; Runtime implementation and durable proof filed in PR94.
**Evidence:** docs/specs/mesh-call-adapter.md and mesh-call-verification.json; source437/0, artifact437/0, twelve controls, two independent implementation and operational reviews. Live wrong-tool403/no debit; scrub exactly1MESH; both receipt clicks; signed summary valid; grants revoked and401 verified.
**Next step:** preserve the VM proof and its receipts. For a separately authorized production rollout, review PR94 against current master and its deployment target first; then connect public /call grant onboarding explicitly. Direct clients remain outside this adapter. No paid budget remains.

## 2026-11-29 — Runtime access and facelift (HQ claim 733)

**State: DONE. Owner: Codex. Destination: https://runtime.meshtool.ai.**
PR106 merged as 0769509 and deployed. All four bundled pages use the MeshTool facelift.
Existing admin credential and secure cookie sessions work; Face ID reaches the identity
login page (human sign-in remains interactive). No credential rotation was required.
Source tests 522/0, PR/master CI green, eight live desktop/mobile browser checks passed.
Production bundle ced7e14f368fece99751a18c77dee78d09e101ca919f433cc0e904490370df05
matches the tested artifact; health and DB are healthy. Runtime data endpoints, Market
home and the embedded wallet card returned 200. See docs/runtime-facelift-20261129.md.
Supersedes the October Runtime admin-access blocker and obsolete _cockpit upload plan.
Next: none for this release. The unrelated shared-memory authentication failure remains
an operational follow-up; receipt is in git and deployment correction is HQ thought 511.


## 2026-11-30 Runtime owner estate map — Codex / claim743

State: READY FOR REVIEW. Destination: runtime.meshtool.ai, branch
codex/runtime-estate-map-20261130. Owner: Codex; continuation work208.
DW clarified Runtime owns taps/tasks/map; DevDesk is agent infrastructure.
Built first saved-report node map, stable colours, explicit locations/unknowns,
blocked reason and pink Runtime approvals. See docs/specs/runtime-estate-map.md.
No live location feed or DevDesk-call projection built; no live deployment claim.
Evidence: 12 projection checks, production bundle, Chromium1360/390 fixture passed.
Source suite passed; normal-risk review contrast finding fixed.
Next: review the filed map increment; then scoped DevDesk projection and fresh
location-event stream. Pending DevDesk release is separate, not owner UI direction.


## 2026-11-30 Connected estate view — work208, Codex

READY FOR REVIEW: codex/runtime-map-connection-20261130. Built focused DevDesk
iframe with existing same-site desk session and sandbox; local Runtime records
remain separate. Bundle and12 projection tests pass. NOT DEPLOYED.
Next owner Codex/release: first ship Foundry runtime-live-map branch through its
existing release gate, then merge this Runtime follow-up and verify signed-in
end-to-end. Do not merge first and display the old unfocused board as a live map.

## 2026-11-30 Member UI hardening — work208, Codex / claim752

**State: READY FOR REVIEW.** Destination: runtime.meshtool.ai. Branch:
codex/runtime-ui-trifecta-20261130. This supersedes the previous merge-wait route:
the connected view is already merged in PR110 (6cef470), while live rollout of
the paired focused DevDesk board still requires its guarded release.

DW requires a clear member UI before the live agent adapter. Lists now preview
four items with explicit remainder controls, plain labels and a pink tap shortcut.
Private session loss clears records; refresh preserves deliberate disclosure and
exact task/request identity. No new adapter, grant or backend action is added.

Evidence: source suite passed; 18 affected projection/behavior tests; production
bundle; integrated local sample Chromium at1360/390/320 with no overflow or page
exceptions. Twelve browser mutation controls and the paired stale-poll batch
control reject their intended defects. Independent implementation and refute
reviews closed the findings. See docs/specs/runtime-estate-map.md.

Next owner: Codex/release. File paired Runtime/Foundry UI PRs, verify source checks,
then follow Foundry desk/RELEASE.md for the exact merged SHA. Verify the combined
signed-in surface after rollout. Adapter work229 remains NOT BUILT and held until
that UI check; retain prior NATS durability proof. No live UI claim from fixtures.

## 2026-12-01 Runtime Grants and agent handoff

Ready for owner review on `codex/grants-finish-20261201`. The owner page now
links each supported holder to workspace-filtered tasks and identifies the
operation, outcome and receipt for the latest authorized action. An agent
using its own bearer grant can read `GET /agent/access` as HTML or JSON.
Receipt visibility follows the grant. The response changes with the evidence
and reading it preserves the latest tool receipt.

Local verification against the source suite passed 545 tests. The bundled
access tests passed all 39 assertions. Chromium followed a disposable agent
from HTML to the exact receipt and JSON against the built Runtime. Operator
navigation and revocation feedback passed at 320, 390 and 1360 pixels with
fixture data. The sign-in browser check used a simulated identity-provider
return.

Next owner action is to approve a staging release and verify the same receipt
after real sign-in. Production rollout follows that check.
