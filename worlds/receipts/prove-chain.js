#!/usr/bin/env node
// Proof run for the worlds receipt chain (Phase 0, Builder A).
//
// 1. Mint-or-load the chain signing key. The private half lives ONLY on this
//    machine, 0600, at $WORLDS_CONFIG/receipt-chain.key.pem (default
//    /home/meshtool/.config/worlds/). The tool mints + stores atomically —
//    no manual copy, no value ever printed. The public JWK is published in
//    the repo at worlds/receipts/chain-public-key.json (public, safe).
// 2. Issue a 3-receipt chain for the foundation steps and write it to
//    worlds/receipts/proof/chain.jsonl (header carries the public key).
// 3. Verify the chain offline from the file alone (fresh read, no server,
//    no database) — must PASS.
// 4. Tamper: copy the chain to /tmp, edit one field of receipt seq 2, and
//    verify the tampered copy — the verifier must catch it and name the seq.
// Exit 0 only if the clean chain passes AND the tampered chain fails.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { CHAIN_ISSUER, CHAIN_KID, fingerprintPublicKey, issueReceipt, publicJwk, verifyChainFile } from "./chain.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const configDir = process.env.WORLDS_CONFIG || "/home/meshtool/.config/worlds";
const keyPath = join(configDir, "receipt-chain.key.pem");
const pubPath = join(here, "chain-public-key.json");
const outPath = join(here, "proof", "chain.jsonl");
const tamperedPath = "/tmp/worlds-chain-tampered.jsonl";

mkdirSync(configDir, { recursive: true, mode: 0o700 });
mkdirSync(join(here, "proof"), { recursive: true });

let privateKey, publicKey, minted = false;
if (existsSync(keyPath)) {
  privateKey = createPrivateKey(readFileSync(keyPath, "utf8"));
  publicKey = createPublicKey(privateKey);
  console.log(`chain key: loaded existing key at ${keyPath}`);
} else {
  const pair = generateKeyPairSync("ed25519");
  privateKey = pair.privateKey;
  publicKey = pair.publicKey;
  writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  chmodSync(keyPath, 0o600);
  minted = true;
  console.log(`chain key: minted fresh key, stored 0600 at ${keyPath}`);
}
const fp = fingerprintPublicKey(publicKey);
console.log(`chain key fingerprint: ${fp.slice(0, 16)}… (full fingerprint in worlds/receipts/chain-public-key.json)`);
writeFileSync(pubPath, JSON.stringify({ ...publicJwk(publicKey, CHAIN_KID), fingerprint: `sha256:${fp}` }, null, 2) + "\n");

const steps = [
  { kind: "worlds.foundation.manifests", subject: "town-one + cube-alpha + cube-beta + gateway", result: { town: "town-one", cubes: 2, gateways: 1, validated: "ajv" } },
  { kind: "worlds.foundation.keys", subject: "per-cube keys minted for cube-alpha + cube-beta", result: { cubes: ["cube-alpha", "cube-beta"], store: "0600 on VM" } },
  { kind: "worlds.foundation.chain", subject: "receipt chain proof run", result: { receipts: 3, verify: "offline" } },
];
const envelopes = [];
let prev = null;
for (let i = 0; i < steps.length; i++) {
  const env = issueReceipt({ privateKey, kid: CHAIN_KID, issuer: CHAIN_ISSUER, seq: i + 1, prev, ...steps[i] });
  envelopes.push(env);
  prev = env.hash;
  console.log(`issued seq ${env.receipt.seq} kind=${env.receipt.kind} hash=${env.hash.slice(0, 16)}…`);
}
const header = { v: 1, alg: "EdDSA", kid: CHAIN_KID, issuer: CHAIN_ISSUER, publicKey: publicJwk(publicKey, CHAIN_KID) };
writeFileSync(outPath, [JSON.stringify(header), ...envelopes.map((e) => JSON.stringify(e))].join("\n") + "\n");
console.log(`chain written: ${outPath} (${envelopes.length} receipts)`);

// 3. Verify the clean chain offline, from the file alone.
const clean = verifyChainFile(outPath);
console.log(`clean chain verify: checked=${clean.checked} valid=${clean.valid} head=${clean.head?.slice(0, 16)}…`);
if (!clean.valid) {
  console.log(`FAIL: clean chain did not verify: ${JSON.stringify(clean.broken)}`);
  process.exit(1);
}
console.log("PASS: chained run verified offline end to end");

// 4. Tamper with receipt seq 2 and prove the verifier catches it.
const lines = readFileSync(outPath, "utf8").split("\n").filter(Boolean);
const tampered = JSON.parse(lines[2]); // seq 2 envelope
tampered.receipt.result.cubes = ["cube-alpha", "cube-beta", "cube-evil"];
writeFileSync(tamperedPath, [lines[0], lines[1], JSON.stringify(tampered), lines[3]].join("\n") + "\n");
const bad = verifyChainFile(tamperedPath);
console.log(`tampered chain verify: checked=${bad.checked} valid=${bad.valid} broken_seq=${bad.broken?.seq} reason=${bad.broken?.reason}`);
if (bad.valid) {
  console.log("FAIL: tampered chain verified — the verifier is broken");
  process.exit(1);
}
console.log(`PASS: tamper caught at seq ${bad.broken.seq} — ${bad.broken.reason}`);
console.log(`chain key was ${minted ? "minted fresh this run" : "loaded (already existed)"}; fingerprint ${fp.slice(0, 16)}…`);
console.log("ALL RECEIPT PROOFS PASS");
