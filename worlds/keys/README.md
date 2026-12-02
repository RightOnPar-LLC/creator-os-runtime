# Worlds on Mesh — per-cube keys

## Rule (key-lifecycle skill, token law)

Approve-and-mint only. One scoped approval → one fresh key per cube. The
tool does issuance + storage atomically — no manual key copy, ever. No
secret values in chat, files, repos, or receipts. Fingerprints only.

The scoped approval for the Phase 0 keys is Dw's build order
(2026-12-01): mint one key per example cube (cube-alpha, cube-beta).

## Layout

| What | Where | In repo? |
|---|---|---|
| Private key, one per cube | `/home/meshtool/.config/worlds/cubes/<cube>.key.pem` (0600, dir 0700) | Never |
| Public key (SPKI PEM) | `worlds/keys/<cube>.pub` | Yes — public, safe |
| Registry (fingerprints + status) | `worlds/keys/registry.json` | Yes — fingerprints only |

One secret per credential, locked to its own host: a cube key minted on the
house VM never works from another machine. A key for one cube never opens
another cube — the gate checks the cube's own key and its own registry row.

## Commands

```
node worlds/keys/mint.js mint <cube>    # fresh Ed25519 key for a cube
node worlds/keys/mint.js revoke <cube>  # revoke at the source: private key moved out of the live path
node worlds/keys/mint.js check <cube>   # status + fingerprint, verify the pair matches
node worlds/keys/mint.js gate <cube>    # the door check: ALLOWED (exit 0) or DENIED (exit 1)
node worlds/keys/mint.js list           # every cube, status, fingerprint
```

`gate` is the proof a path is open: it signs a fresh challenge with the
cube's private key and verifies it against the repo public key. A revoked
cube fails at the registry check before any crypto runs, and the denial
names the kid and the revoke time — nothing else leaks.

## Rotate / remint

A revoked cube is never re-minted by overwriting: `mint` refuses a name
already in the registry. The replacement is a new cube name (new kid), so
the revoked kid stays dead in the record. (Per-machine kill switch and
one-tap REMINT across a whole machine are a later phase; this phase mints
and revokes one cube at a time.)
