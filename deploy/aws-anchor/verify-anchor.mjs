#!/usr/bin/env node
// Offline anchor check. Usage: node verify-anchor.mjs <anchor.json> <kms-public-key.b64> [prev-anchor-hash|null]
// Get the public key once: aws kms get-public-key --key-id alias/receipt-anchor --query PublicKey --output text
// Then compare body.head_seq/head_hash with the receipt chain at that seq.
import { readFileSync } from "node:fs";
import { verifyAnchor } from "./anchor-lib.mjs";
const [file, keyFile, prev] = process.argv.slice(2);
if (!file || !keyFile) { console.error("usage: verify-anchor.mjs anchor.json kms-public-key.b64 [prev|null]"); process.exit(2); }
const a = JSON.parse(readFileSync(file, "utf8"));
const r = verifyAnchor(a, readFileSync(keyFile, "utf8").trim(), prev === undefined ? undefined : prev === "null" ? null : prev);
console.log(JSON.stringify({ signature: r.signature, link: r.link, anchor_hash: r.hash, head_seq: a.body.head_seq, head_hash: a.body.head_hash, at: a.body.at }, null, 2));
process.exit(r.signature && r.link !== false ? 0 : 1);
