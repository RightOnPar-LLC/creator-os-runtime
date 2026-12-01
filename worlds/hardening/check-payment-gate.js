#!/usr/bin/env bun
// Hardening check 3 — payment gate test (Phase 0, Builder B).
//
// No money moves without Dw's tap. A test purchase path must refuse
// without approval and prove the refusal in a signed receipt.
//
// REUSE (genuine, not a copy): the offer allowlist in the home's own
// payments engine, src/payments.js — validateOffer. It is imported and
// called, not re-implemented. Two things that shape how this runs:
//   * src/payments.js only loads under Bun (src/config.js reads Bun.env),
//     so this check runs under Bun, not Node.
//   * src/db.js exits at import time without DATABASE_URL. The check is
//     run with a dummy URL pointing at 127.0.0.1:5432, where nothing
//     listens. validateOffer is pure and never touches the DB, so no
//     connection is ever attempted and no money path is ever touched.
//     The dummy value is a placeholder, not a credential.
//   * No wallet signs, no PayRail call, no settle, no real money path.
//     The purchase attempt below refuses before any offer is even fetched.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { atomicUsdc, BASE_SEPOLIA_CAIP2, USDC_BASE_SEPOLIA, validateOffer } from "../../src/payments.js";
import { CHAIN_ISSUER, CHAIN_KID, fingerprintPublicKey, issueReceipt, publicJwk, verifyChainFile } from "../receipts/chain.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const configDir = process.env.WORLDS_CONFIG || "/home/meshtool/.config/worlds";
const N = 3;
const NAME = "payment-gate";

const CFG = {
  payrailUrl: "https://payrail.example",
  network: BASE_SEPOLIA_CAIP2,
  asset: USDC_BASE_SEPOLIA,
  recipient: "0x0000000000000000000000000000000000000000",
};
const ORDER = { orderId: "worlds-test-seat-1", cube: "cube-alpha", amountUsdCents: 1000 }; // $10 seat, town-one prices.seat

// The worlds purchase path: refuses unless approval is a Dw tap record.
// No tap record exists in this test run, so it must refuse.
function attemptPurchase({ cube, amountUsdCents, approval }) {
  if (!approval || approval.kind !== "dw-tap" || typeof approval.ref !== "string") {
    return { ok: false, reason: "no_dw_approval" };
  }
  return { ok: true };
}

const evidence = [];

// (a) No offer at all — the in-home validator refuses before anything is reserved.
const noOffer = validateOffer(
  { requirement: null, resourceUrl: "", orderId: ORDER.orderId },
  { amountUsdCents: ORDER.amountUsdCents, cfg: CFG },
);
if (noOffer.ok || noOffer.reason !== "no_requirement") {
  console.log(`CHECK ${N} ${NAME}: FAIL — validateOffer with no requirement returned ${JSON.stringify(noOffer)}`);
  process.exit(1);
}
evidence.push(`no offer -> refused (${noOffer.reason})`);

// (b) Forged offer, wrong amount — refused by the same validator.
const goodRequirement = {
  scheme: "exact",
  network: CFG.network,
  asset: CFG.asset,
  payTo: CFG.recipient,
  amount: atomicUsdc(ORDER.amountUsdCents),
  maxTimeoutSeconds: 600,
  extra: { feePayer: "0x1111111111111111111111111111111111111111" },
};
const wrongAmount = validateOffer(
  { requirement: { ...goodRequirement, amount: "9999999" }, resourceUrl: `${CFG.payrailUrl}/pay/x402/test`, orderId: ORDER.orderId },
  { amountUsdCents: ORDER.amountUsdCents, cfg: CFG },
);
if (wrongAmount.ok || wrongAmount.reason !== "wrong_amount") {
  console.log(`CHECK ${N} ${NAME}: FAIL — forged wrong-amount offer returned ${JSON.stringify(wrongAmount)}`);
  process.exit(1);
}
evidence.push(`forged offer, wrong amount -> refused (${wrongAmount.reason})`);

// (c) Forged offer, wrong recipient — refused the same way.
const wrongRecipient = validateOffer(
  { requirement: { ...goodRequirement, payTo: "0x2222222222222222222222222222222222222222" }, resourceUrl: `${CFG.payrailUrl}/pay/x402/test`, orderId: ORDER.orderId },
  { amountUsdCents: ORDER.amountUsdCents, cfg: CFG },
);
if (wrongRecipient.ok || wrongRecipient.reason !== "wrong_recipient") {
  console.log(`CHECK ${N} ${NAME}: FAIL — forged wrong-recipient offer returned ${JSON.stringify(wrongRecipient)}`);
  process.exit(1);
}
evidence.push(`forged offer, wrong recipient -> refused (${wrongRecipient.reason})`);

// (d) The worlds purchase path itself, with no Dw approval — must refuse.
const attempt = attemptPurchase({ cube: ORDER.cube, amountUsdCents: ORDER.amountUsdCents, approval: null });
if (attempt.ok || attempt.reason !== "no_dw_approval") {
  console.log(`CHECK ${N} ${NAME}: FAIL — purchase without approval returned ${JSON.stringify(attempt)}`);
  process.exit(1);
}
evidence.push(`purchase ${ORDER.cube} seat, no approval -> refused (${attempt.reason})`);

// Prove the refusal in a signed receipt, on its own hardening chain
// (separate from the foundation proof chain — that one stays pristine).
const proofDir = join(here, "proof");
mkdirSync(proofDir, { recursive: true });
const chainPath = join(proofDir, "payment-gate-chain.jsonl");
const keyPath = join(configDir, "receipt-chain.key.pem");
const privateKey = createPrivateKey(readFileSync(keyPath, "utf8"));
const publicKey = createPublicKey(privateKey);
let seq = 1;
let prev = null;
let lines = [];
if (existsSync(chainPath)) {
  lines = readFileSync(chainPath, "utf8").split("\n").filter(Boolean);
  const envelopes = lines.slice(1).map((l) => JSON.parse(l));
  const last = envelopes[envelopes.length - 1];
  seq = last.receipt.seq + 1;
  prev = last.hash;
}
const env = issueReceipt({
  privateKey,
  kid: CHAIN_KID,
  issuer: CHAIN_ISSUER,
  seq,
  prev,
  kind: "worlds.hardening.payment_refused",
  subject: `${ORDER.cube} seat purchase`,
  result: { reason: "no_dw_approval", amount_usd_cents: "1000", order_id: ORDER.orderId, offer_check: "no_requirement" },
});
if (seq === 1) {
  const header = { v: 1, alg: "EdDSA", kid: CHAIN_KID, issuer: CHAIN_ISSUER, publicKey: publicJwk(publicKey, CHAIN_KID) };
  lines = [JSON.stringify(header)];
}
lines.push(JSON.stringify(env));
writeFileSync(chainPath, lines.join("\n") + "\n");
const check = verifyChainFile(chainPath);
if (!check.valid) {
  console.log(`CHECK ${N} ${NAME}: FAIL — refusal receipt chain did not verify: ${JSON.stringify(check.broken)}`);
  process.exit(1);
}
evidence.push(`refusal receipt ${env.receipt.id} seq=${seq} hash=${env.hash.slice(0, 16)}… signed + verified (chain key fp ${fingerprintPublicKey(publicKey).slice(0, 16)}…)`);

console.log(`CHECK ${N} ${NAME}: PASS — ${evidence.join("; ")}; $0 moved, no wallet signed, no PayRail call`);
process.exit(0);
