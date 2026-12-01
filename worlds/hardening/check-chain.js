#!/usr/bin/env node
// Hardening check 4 — receipt chain test (Phase 0, Builder B).
//
// Take the chain offline and verify it end to end, then tamper with one
// receipt and prove the verifier catches it. Reuses
// worlds/receipts/chain.js (Builder A) — nothing rebuilt. The proof chain
// file itself is never modified; the tamper happens on a /tmp copy.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail, pass, root, run } from "./lib.js";

const N = 4;
const NAME = "receipt-chain";
const CHAIN = join(root, "worlds/receipts/proof/chain.jsonl");
const VERIFY = join(root, "worlds/receipts/chain.js");
const TAMPERED = "/tmp/worlds-chain-tampered.jsonl";

// (a) Clean chain, verified offline from the file alone.
const clean = run(process.execPath, [VERIFY, "verify", CHAIN]);
if (clean.code !== 0 || !clean.stdout.includes("valid=true")) {
  fail(N, NAME, `clean chain did not verify offline: ${(clean.stdout + clean.stderr).trim()}`);
  process.exit(1);
}
const cleanLine = clean.stdout.trim().split("\n")[0];

// (b) Tamper: edit seq 2's result in a /tmp copy, verifier must catch it
// and name the seq.
const lines = readFileSync(CHAIN, "utf8").split("\n").filter(Boolean);
const tampered = JSON.parse(lines[2]); // seq 2 envelope
tampered.receipt.result.cubes = ["cube-alpha", "cube-beta", "cube-evil"];
writeFileSync(TAMPERED, [lines[0], lines[1], JSON.stringify(tampered), lines[3]].join("\n") + "\n");
const bad = run(process.execPath, [VERIFY, "verify", TAMPERED]);
if (bad.code === 0 || !bad.stdout.includes("valid=false") || !bad.stdout.includes("seq 2")) {
  fail(N, NAME, `tampered chain was NOT caught at seq 2: ${(bad.stdout + bad.stderr).trim()}`);
  process.exit(1);
}
const badLine = bad.stdout.trim().split("\n").find((l) => l.includes("FAIL")) || bad.stdout.trim();

pass(N, NAME, `offline verify: ${cleanLine}; tamper seq 2 result -> ${badLine}`);
process.exit(0);
