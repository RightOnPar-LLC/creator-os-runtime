#!/usr/bin/env node
// Offline check of one onboarding proof bundle. No network, no AWS credentials.
//   node verify-onboarding.mjs <bundle.json> <receipt-keys.json> <anchor-public-key.b64> [prev-anchor-hash|null]
// receipt-keys.json: saved once from /.well-known/receipt-keys.json
// anchor-public-key.b64: aws kms get-public-key --key-id alias/receipt-anchor --query PublicKey --output text
// Exit 0 only if every check passes.
import { readFileSync } from "node:fs";
import { verifyBundle } from "./onboard-lib.mjs";
const [bundleFile, keysFile, pubFile, prev] = process.argv.slice(2);
if (!bundleFile || !keysFile || !pubFile) { console.error("usage: verify-onboarding.mjs bundle.json receipt-keys.json anchor-public-key.b64 [prev|null]"); process.exit(2); }
const bundle = JSON.parse(readFileSync(bundleFile, "utf8"));
const r = verifyBundle(bundle, JSON.parse(readFileSync(keysFile, "utf8")), readFileSync(pubFile, "utf8").trim(), prev === undefined ? undefined : prev === "null" ? null : prev);
const rc = bundle.receipt?.receipt ?? {};
console.log(JSON.stringify({ valid: r.valid, checks: r.checks, receipt_id: rc.id, seq: rc.seq, prev: rc.prev, hash: bundle.receipt?.hash, signer: bundle.signer?.kind, anchor_hash: bundle.anchor_hash }, null, 2));
process.exit(r.valid ? 0 : 1);
