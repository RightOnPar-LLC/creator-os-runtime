# Runtime facelift — 2026-11-29

Owner: Codex, HQ claim 733. Lane: mainstream.

The owner requested working Runtime access and completion of the MeshTool facelift.
The October `_cockpit` upload is obsolete: `/`, `/loop`, `/card`, and `/invite`
are bundled from `src/ui`. PR74's standalone cockpit is not the release surface.

The current vault admin credential authenticated successfully. A temporary admin
session returned 200 with Secure and HttpOnly cookie attributes; cookie-authenticated
overview returned 200, and the temporary session was signed out. Face ID starts a
302 redirect to id.meshtool.ai; a human's completed Face ID interaction is not claimed.
No credential was rotated or copied into the repository.

The shared page loader applies Piano Neon colours (estate-ui ef1ab3a1), Geist fonts,
gold navigation, cyan activity, and restrained background motion with a reduced-motion
override. Existing routes, scripts, permissions and actions remain intact.

Validation before release:
- Base master f82c127 rebuilt to the exact production bundle SHA256
  f47c34278431d4bb2ffb3c13e0aac8ed5aad657d5ca34351b4a5f95eaf749584.
- Source suite: 522 passed, zero failed; production bundle built successfully.
- Four pages at 1360px and 390px: eight browser checks passed, no uncaught exceptions
  or horizontal document overflow. Wallet embedding is restricted to the production
  Runtime origin, so its localhost preview is blocked as expected.
- Live health, status, routes, directory and docs returned 200. Authenticated overview,
  tenants, grants, approvals, events, policy, memory, ledger, outbox and tool receipts
  returned 200. These were read-only checks, not paid-call or destructive-action tests.
- Normal-risk review: CSS and page composition only. Palette contrast, reduced motion,
  CSS ordering, text-import bundling and unchanged scripts reviewed; no blocking findings.

Release destination: runtime.meshtool.ai through the existing master pull-deploy timer
on meshtool-prod (staging before production). Railway registry entries are stale.
DONE: PR106 merged as 07695094a570d1542baba9cdfa381a2eff78805d. PR and master CI passed.
Production reports the tested bundle SHA256
ced7e14f368fece99751a18c77dee78d09e101ca919f433cc0e904490370df05
(429704 bytes), with health and database both healthy. All eight live browser checks
passed; desktop and mobile screenshots confirm the wallet card renders on the allowed
production origin. Post-deploy admin overview returned 200. Workers (deploys), intake
(webhooks), Market home, and wallet runtime-card also returned 200. Identity's redirected
login page returned 200. No human Face ID interaction or paid purchase was performed.

The October access blocker is superseded by this verified release. Shared-memory
handoff still fails authentication; this file retains the durable receipt, and HQ
thought 511 records the corrected deployment and page-serving paths.
