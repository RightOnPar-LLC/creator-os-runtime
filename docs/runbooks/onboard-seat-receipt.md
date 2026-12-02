# Order: onboard a seat or agent, one signed receipt, anchored and proven

Follow this word for word for every onboarding. Do not improvise steps. If a step fails, stop and report the printed error code; do not work around it.

**Entry point:** `deploy/aws-anchor/onboard.mjs` (a CLI, not a work-order type). The receipt names it in `result.flow.entry`.
**Receipt kind:** `onboarding.seat`, subject `seat:<seat_id>`.

## You need

1. The seat or agent id (`a-z 0-9 . _ -`, 2-64 chars) and whether it is a `seat` or an `agent`.
2. The human who approved it, and the time of their tap (ISO). This is recorded as given. The flow cannot see the tap: the person running it is vouching for it.
3. The seat's **public** key file (PEM). Never a private key. The flow records only its SHA-256 fingerprint and refuses anything that looks like private material.
4. The capability card path and inbox name for the seat. If the card file is at hand, pass it with `--card-file` and its hash is recorded as evidence.
5. In the environment, never in a file or on the command line: `RUNTIME_URL` and `RUNTIME_ADMIN_KEY`.
6. An anchor signer: `--signer kms` (the real `alias/receipt-anchor` key, needs AWS credentials, Dw's tap) or `--signer local-test` (a throwaway test key, for rehearsals only). The bundle says which one signed it.

## Steps

1. Run:
   ```
   node deploy/aws-anchor/onboard.mjs \
     --seat-id <id> --seat-kind seat|agent \
     --approved-by <human> --approved-at <ISO time> \
     --pubkey-file <seat.pub.pem> \
     --capability-card <path/in/repo> --inbox <inbox name> \
     [--card-file <local card file>] \
     --out <dir> --signer kms|local-test [--bucket <anchor bucket>]
   ```
2. It prints `"ok": true` with `receipt_id`, `seq`, `hash`, `key_fingerprint`, `anchor_hash` and the path of `onboarding-<id>.json`. Anything else is a failure; see Failures.
3. Prove it again with nothing but files, no network, no AWS credentials:
   ```
   node deploy/aws-anchor/verify-onboarding.mjs <out>/onboarding-<id>.json <out>/receipt-keys.json <out>/anchor-public-key.b64
   ```
   Every check must print `true` and the exit code must be 0. For the real anchor, take the public key from `aws kms get-public-key --key-id alias/receipt-anchor --query PublicKey --output text` rather than the copy the flow wrote.
4. File `onboarding-<id>.json` with the seat's record and log the receipt id, seq and fingerprint in the DevDesk item for the onboarding.

## What the receipt and bundle hold

- **Who:** seat id, seat kind, approving human, time of the tap.
- **What was issued:** key fingerprint (`SHA256:` of the public key), capability card path (and its hash as evidence), inbox.
- **When:** `issued_at`, the chain link (`prev` hash and `seq`), and the hash of the previous anchor (`result.anchor_target.prev_anchor`).
- **Anchor proof:** the bundle holds the receipt as signed, the head read from `GET /api/receipts/head` (it must equal that receipt), the signed anchor that commits to that head, and the checks. A receipt cannot contain a proof of its own anchoring (the anchor commits to the receipt's hash, so the hash cannot depend on it), so the proof sits beside the receipt in the bundle, and the next onboarding's receipt carries this anchor's hash.

## Failures

| Printed error | Meaning | Do |
|---|---|---|
| `env_required` | admin key or URL not in the environment | set them in the shell, rerun |
| `private_material_refused` | an input looks like a secret | remove it, pass the public key only; nothing was issued |
| `bad_*` | a fact failed validation | fix that fact; nothing was issued |
| `issue_failed` | the runtime refused the receipt | read the status; nothing was anchored |
| `head_moved` | another receipt landed first, so the head was not this receipt | the receipt exists but this run anchored nothing; the hourly anchor will cover it; report the receipt id; do not rerun for the same seat |
| `proof_failed` | an offline or online check failed | treat the onboarding as unproven; report the printed checks |

## Limits

- It does not stop the same seat id being onboarded twice; check the DevDesk item first.
- `--signer kms` and `--bucket` call the `aws` CLI and have not been run in AWS yet. The stack in this folder is not deployed; deploying it is Dw's tap.
- A `local-test` anchor proves the flow works. It is not an anchor and must never be presented as one.
