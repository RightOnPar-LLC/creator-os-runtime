#!/usr/bin/env node
// One entry point for every onboarding. See docs/runbooks/onboard-seat-receipt.md.
//
//   RUNTIME_URL=https://runtime.meshtool.ai RUNTIME_ADMIN_KEY=... \
//   node onboard.mjs --seat-id seat-two --seat-kind seat --approved-by dw --approved-at 2026-12-02T18:00:00Z \
//        --pubkey-file seat-two.pub.pem --capability-card seats/seat-two/capability-card.json --inbox nats:inbox.seat-two \
//        [--card-file ./capability-card.json] --out ./onboarding-out --signer local-test|kms [--bucket B]
//
// The admin key comes from the environment only; there is no flag for it and it is never written out.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { FlowError, fingerprintOf, kmsSigner, localSink, localTestSigner, onboard, s3Sink } from "./onboard-lib.mjs";

function args(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) throw new FlowError("bad_args", argv[i]);
    o[argv[i].slice(2)] = argv[++i];
  }
  return o;
}
try {
  const a = args(process.argv.slice(2));
  const base = (process.env.RUNTIME_URL || "").replace(/\/$/, "");
  const key = process.env.RUNTIME_ADMIN_KEY;
  if (!base || !key) throw new FlowError("env_required", "RUNTIME_URL and RUNTIME_ADMIN_KEY (environment only)");
  const out = a.out || "./onboarding-out";
  const call = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, json };
  };
  const http = { getJson: (p) => call("GET", p), postJson: (p, b) => call("POST", p, b) };

  const signerKind = a.signer || "local-test";
  const signer = signerKind === "kms" ? kmsSigner({ region: a.region || "us-west-2" }) : localTestSigner(out);
  const sink = a.bucket ? s3Sink({ bucket: a.bucket, region: a.region || "us-west-2" }) : localSink(out);
  const keysRes = await fetch(base + "/.well-known/receipt-keys.json");
  const receiptKeys = await keysRes.json();

  const facts = {
    seat_id: a["seat-id"], seat_kind: a["seat-kind"], approved_by: a["approved-by"], approved_at: a["approved-at"],
    key_fingerprint: a["pubkey-file"] ? fingerprintOf(readFileSync(a["pubkey-file"], "utf8")) : a.fingerprint,
    capability_card: a["capability-card"], inbox: a.inbox,
    card_sha256: a["card-file"] ? createHash("sha256").update(readFileSync(a["card-file"])).digest("hex") : undefined,
  };
  const { bundle, offline } = await onboard({ facts, http, signer, sink, receiptKeys });
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "receipt-keys.json"), JSON.stringify(receiptKeys));
  writeFileSync(join(out, "anchor-public-key.b64"), signer.publicDerB64 + "\n");
  const file = join(out, `onboarding-${facts.seat_id}.json`);
  writeFileSync(file, JSON.stringify(bundle, null, 2) + "\n");
  console.log(JSON.stringify({ ok: true, receipt_id: bundle.receipt.receipt.id, seq: bundle.receipt.receipt.seq, hash: bundle.receipt.hash, key_fingerprint: facts.key_fingerprint, signer: bundle.signer.kind, anchor_hash: bundle.anchor_hash, bundle: file, offline: offline.checks, online_valid: bundle.online_verify.valid }, null, 2));
} catch (e) {
  console.error(JSON.stringify({ ok: false, error: e instanceof FlowError ? e.code : "unexpected", message: e.message }));
  process.exit(1);
}
