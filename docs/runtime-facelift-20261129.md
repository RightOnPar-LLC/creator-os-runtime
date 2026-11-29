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
Production publication and post-deploy verification are pending at this checkpoint.
Shared-memory handoff failed authentication; this file retains the durable checkpoint.
