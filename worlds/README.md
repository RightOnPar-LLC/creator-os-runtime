# Worlds on Mesh — foundation (Phase 0)

The skeleton the whole world stands on, inside creator-os-runtime (the
non-adult home: runtime + NATS bus + comms + receipts v0 already live here).
No new repo, no new project, no new service host.

## Layout

- `worlds/manifests/` — JSON schemas (cube / town / gateway) + one validated
  example of each kind. Validate: `NODE_PATH=/tmp/worlds-validate/node_modules node worlds/manifests/validate.js`
- `worlds/receipts/` — the receipt chain (reuses `src/receipts.js` canonical
  JSON + Ed25519 shape and receipts-v0 field discipline). Verify offline:
  `node worlds/receipts/chain.js verify worlds/receipts/proof/chain.jsonl`
- `worlds/keys/` — per-cube key mint, approve-and-mint only. Door check:
  `node worlds/keys/mint.js gate <cube>`
- `worlds/trifecta/` — Builder B (verifier).
- `worlds/hardening/` — Builder B (seven checks).

## Hard floors

Draft branch + draft PR only, no merge, no deploy. No secret values
anywhere — fingerprints only. Private keys live only on the house VM at
`/home/meshtool/.config/worlds/`, mode 0600. No adult-brand mixing. No
demo-customer testing before internal proof.
