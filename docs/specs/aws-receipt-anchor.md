# AWS receipt anchor (spec, NOT BUILT)

Status: draft for sign-off. DevDesk #253 (parent #244). AWS account 806009658756, region us-west-2.

## Why

`src/receipts.js` already issues Ed25519-signed, hash-chained receipts that anyone can verify
offline against `/.well-known/receipt-keys.json`. One gap remains: the signing key
(`settings.receipt_signing_key` or `RECEIPT_SIGNING_KEY`) and the whole `signed_receipts` ledger
live inside this runtime. Whoever controls the runtime or its database could mint a fresh key and
re-sign a rewritten chain, and every check on `/verify` would still pass, because it trusts our
own published key and our own ledger.

A hardened receipt is one whose history a second party we do not control can pin. We do not need
more receipts. We need a few outside witnesses of the chain head.

## Design

One anchor per interval, not one per receipt.

1. A scheduler (EventBridge Scheduler, hourly to start) invokes a small Lambda.
2. The Lambda reads the chain head from the runtime: `{seq, hash}` (new public route, below).
3. It builds an anchor body and signs it with an AWS KMS asymmetric key (Ed25519). The private
   key never leaves KMS and never touches this runtime.
4. It writes `{body, sig}` to an S3 bucket with Object Lock, as a new object per anchor.
5. Anyone verifies an anchor with the KMS public key. Anyone checks that the runtime's chain at
   `seq` still has that hash. A rewritten history cannot reproduce an old anchored hash.

Anchor body (canonical JSON, same rules as `canonicalJson` in `src/receipts.js`):

```json
{"v":1,"kind":"chain.anchor","issuer":"runtime.meshtool.ai","head_seq":1234,"head_hash":"<sha256 hex>","at":"<ISO time>","prev_anchor":"<sha256 of previous anchor body or null>"}
```

`prev_anchor` chains the anchors too, so a missing anchor is visible.

## AWS pieces

- KMS key: asymmetric, `ECC_NIST_EDWARDS25519`, usage SIGN_VERIFY. Sign with `ED25519_SHA_512`,
  `MessageType=RAW` (the anchor body is far below KMS's 4096-byte message limit). RAW and DIGEST
  are not interchangeable; use RAW. Key policy: only the anchor Lambda role may `kms:Sign`;
  `kms:GetPublicKey` is open to the account so the public key can be published.
- S3 bucket `rop-anchors-<acct>`: Object Lock on, Block Public Access on (already enabled
  account-wide), versioning on, SSE-KMS. Start in GOVERNANCE mode with a short default retention
  to prove the loop. Move to COMPLIANCE only on Dw's explicit call: compliance retention cannot
  be shortened or removed, even by root.
- Lambda role: `kms:Sign` on the one key, `s3:PutObject` (and `PutObjectRetention`) on the one
  bucket prefix, nothing else. No long-lived keys anywhere.
- CloudTrail: multi-region trail into a second locked bucket with log file validation on. KMS
  `Sign` calls then appear in an independent AWS log, so each anchor has a second witness.

## Runtime change (separate PR, needs-human, not in this one)

Add `GET /api/receipts/head` (public, cached 30s): returns `{seq, hash, count, kid}` from
`signed_receipts`. A head hash reveals nothing about receipt contents. No admin token ever goes
to AWS. Also publish the KMS public key under `/.well-known/receipt-keys.json` as a second
issuer entry (`kid: aws-anchor-1`) so one page lists every key.

v1 is one-way (runtime to AWS). Writing the anchor back as a `chain.anchor` receipt is v2 and
needs a narrow reporter grant. Do not guess a write route for that: it must be read from the
grant code first.

## Verification (the proof, by hand, once)

1. Run the Lambda by hand. Expect one object in the bucket and one CloudTrail `Sign` event.
2. Fetch the anchor, verify the signature with the KMS public key outside AWS.
3. Fetch `/api/receipts/head` and the receipt at `head_seq`, confirm the hash matches.
4. Tamper test on a copy: edit one old receipt body in a scratch database, re-run `auditChain`,
   and confirm the anchored hash no longer matches.
5. Then the daily replay runs the same four checks and issues a signed receipt of the result.

## Independence

Anchors are a witness, not a dependency. If AWS credits end or the account is closed, the chain
and every existing receipt stay valid as they are today. Cost target: a few cents a month
(KMS key plus a few thousand Sign calls plus small S3 objects). Cloudflare stays the public edge.
