# Receipt v1 — one contract for build → prove → rights → execute

**Status:** spec (docs only, no code) · **DevDesk:** #260 · **As of:** 2026-12-04
**Build:** parked behind the focus anchor #238. This PR only fixes the contract so every lane speaks it.

## What "Receipt v1" means

Not one database object called `receipt`. It is the shared protocol between three things the runtime already has:

```
ARTIFACT RECORD      immutable, content-addressed        signed receipt, kind "artifact.record"
      ▲ grant names exact artifact_hash
GRANT (entitlement)  live, revocable, counted            existing grants table + scope.entitlement
      ▲ execution spends against it
EXECUTION RECEIPT    immutable, append-only              signed receipt, kind "execution"
```

Both signed objects ride the **existing** trust engine in `src/receipts.js` (Ed25519, canonical JSON, `kid`,
hash chain, `/.well-known/receipt-keys.json`). No second receipt format is added. The Grant is the existing
grant row (attenuation, reserve/settle, revoke, reaper) with one new scope block. Live state never goes in a
signed blob, because signed blobs cannot count down or be revoked.

## Roles

| Lane | Does | Never |
|---|---|---|
| DevDesk | produces artifacts (manifest + files) | decides execution |
| MeshTool attest | issues the Artifact Record (provenance) | holds rights state |
| Runtime | holds grants, decides + meters execution, issues Execution Receipts | holds money (see settlement.md) |
| MeshMarket | lists, discovers, shows provenance | is the authority for anything |
| Payment provider | takes and settles money, pays sellers | — |

## Invariants (normative)

1. Artifact identity = `artifact_hash` (content hash of the manifest), never a URL or listing id.
2. Every grant names one exact `artifact_hash`.
3. Grants only attenuate: `rights(child) ⊆ rights(parent)`, limits ≤ parent, expiry ≤ parent, same artifact (a fork is a new artifact with `parent` set and a new grant).
4. Runtime fails closed: any check it cannot complete is a refusal (`503 unavailable`), never an allow.
5. Usage is reserved before execution and settled after, in the same transactions the grant engine already uses. A refused request reserves nothing.
6. Artifact Records and Execution Receipts are immutable once issued.
7. `settlement_ref` points to a payment event at a provider. It never contains, holds or moves money.
8. A market listing is presentation only. It is never read as authority.
9. DevDesk may produce, MeshTool may attest, only the Runtime authorizes execution.
10. Secrets and capabilities are never part of the hashed artifact. A manifest may name `vault:` refs; their values are never hashed, signed or stored in a record.
11. Every signed object carries `issuer`, `kid` and `alg`. Rotation bumps `kid`; old kids stay published so old records verify forever (already how `RECEIPT_KID` works).
12. Provenance is not ownership. Records prove origin and integrity; the grant states rights; neither claims legal title.

## Six facts, kept apart

| Fact | Lives in |
|---|---|
| Provenance (who/what produced it) | Artifact Record |
| Integrity (same bytes?) | `artifact_hash` |
| License (rights granted) | Grant `scope.entitlement.rights` |
| Entitlement (who holds them now) | Grant holder + status |
| Execution (what happened) | Execution Receipt |
| Settlement (was it paid?) | provider event, referenced by `settlement_ref` |

No field anywhere says `"owner": true`.

## Files

- `artifact-record.schema.json` — the `result` block of an `artifact.record` receipt, plus the manifest it hashes
- `grant-entitlement.schema.json` — the new `scope.entitlement` block on an existing grant
- `execution-receipt.schema.json` — the `result` block of an `execution` receipt
- `verification.md` — the normative verify flow and refusal codes
- `settlement.md` — the money boundary, and how the existing MESH escrow fits
- `test-vectors/` — attenuation and refusal cases; signed vectors are a checklist item (below)

## First conformance fixture: the $1 AI Check

`DevDesk artifact → artifact_hash → Artifact Record → $1 payment at the provider → settlement_ref settled →
grant ACTIVE → runtime execution → Execution Receipt → market shows provenance + verified runs`.
Hand-proved once, then replayed daily with a signed receipt (full work loop).

## Checklist before any code

- [ ] Generate signed vectors (`test-vectors/02`, `03`) with `src/receipts.js` canonical JSON and a fixed test-only key, committed with their expected hashes
- [ ] Frank reviews as second reviewer (runtime PR)
- [ ] Owner confirms the MESH line in `settlement.md`
