# Worlds on Mesh — receipts

## Shelf piece reused (do not rebuild)

- **creator-os-runtime `src/receipts.js`** — canonical JSON (sorted keys, no
  whitespace), Ed25519 signatures, and the `prev` + `seq` hash-chain shape.
  `worlds/receipts/chain.js` copies that shape into a standalone module with
  no database and no server.
- **Meshtool/meshmarket `src/receipts.js` (receipts v0, PR #169, live)** —
  the field discipline: no floats anywhere, decimal-string amounts, `seq` +
  `prev` as the tamper-evident link, signature over the canonical body only.

## What is different here, and why

`src/receipts.js` verifies a receipt against its Postgres ledger — a signed
receipt missing from the ledger fails there. A worlds chain has no server to
phone home to, so **the chain file IS the ledger**: `verifyChainFile` checks
signature + hash + `prev` link from the file alone, with the public key
carried in the file header. Anyone holding the file can verify it offline,
forever.

Signing is Ed25519 over the runtime's canonical JSON (not meshmarket's ES256
over JCS), because that is the shelf piece already in this repo and it
verifies with plain `node:crypto`.

## Files

- `chain.js` — issue / verify / verifyChainFile. CLI: `node chain.js verify <chain.jsonl>`.
- `chain-public-key.json` — the published public JWK (+ fingerprint). Public, safe in the repo.
- `prove-chain.js` — the proof run: mints-or-loads the chain key, issues a
  3-receipt chain, verifies it offline, then tampers one receipt and proves
  the verifier catches it. Run: `node worlds/receipts/prove-chain.js`.
- `proof/chain.jsonl` — the chain the proof run issued (header + 3 envelopes).

## Keys

The chain signing key's private half lives only on the house VM, mode 0600,
at `/home/meshtool/.config/worlds/receipt-chain.key.pem`. It is minted by the
proof tool (issuance + storage atomically, no manual copy). Fingerprint only
in receipts and reports — never a value. Kid `worlds-rcpt-1`; bump on
rotation, old kids stay published so old receipts still verify.

## Rules (from the receipts-issue-verify skill)

- Never emit an unsigned receipt. Never put a caller secret, key, email,
  wallet, or IP in a receipt. `caller` is pseudonymous or absent.
- `valid` is true only if every check ran and passed. "Could not check" is a fail.
- A receipt body is immutable once signed: editing it breaks its hash, its
  signature, and every later `prev` link.
