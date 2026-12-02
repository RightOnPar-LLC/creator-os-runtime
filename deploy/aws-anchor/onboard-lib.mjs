// Onboarding receipt flow: one onboarding in, one signed receipt out, anchored, and proven offline.
//
//   issue    POST /api/admin/receipts  kind "onboarding.seat"   (the runtime signs + chains it)
//   read     GET  /api/receipts/head                            (must be that receipt: fail closed if not)
//   anchor   sign {head_seq, head_hash, prev_anchor} and write it to the anchor sink
//   prove    check everything offline (verify-onboarding.mjs does the same with no network)
//
// Built on the anchor kit: canonical JSON, anchor body and signature check are anchor-lib.mjs.
// Secrets: this file only ever sees a key FINGERPRINT (sha256 of the public key). Anything that
// looks like private key material is refused before a single byte leaves the process.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as edSign, verify as edVerify } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildAnchor, canon, sha, verifyAnchor } from "./anchor-lib.mjs";

export const FLOW = {
  name: "onboarding-receipt",
  version: 1,
  entry: "cli:deploy/aws-anchor/onboard.mjs",
  runbook: "docs/runbooks/onboard-seat-receipt.md",
};
export const RECEIPT_KIND = "onboarding.seat";
const ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const PATH_RE = /^[A-Za-z0-9._/:@-]{1,200}$/;
const FP_RE = /^SHA256:[a-f0-9]{64}$/;
const SECRET_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}|\b(secret|password|token)\s*[:=]/i;

export class FlowError extends Error {
  constructor(code, detail) { super(detail ? `${code}: ${detail}` : code); this.code = code; }
}

// ---- facts -------------------------------------------------------------------------------------
// Fingerprint of a PUBLIC key (PEM or base64 DER SPKI). Never accepts private material.
export function fingerprintOf(publicKeyText) {
  if (SECRET_RE.test(publicKeyText)) throw new FlowError("private_material_refused", "that is not a public key");
  let key;
  try {
    const t = publicKeyText.trim();
    key = t.includes("BEGIN PUBLIC KEY") ? createPublicKey(t) : createPublicKey({ key: Buffer.from(t, "base64"), format: "der", type: "spki" });
  } catch { throw new FlowError("bad_public_key"); }
  return "SHA256:" + createHash("sha256").update(key.export({ type: "spki", format: "der" })).digest("hex");
}

// facts: { seat_id, seat_kind, approved_by, approved_at, key_fingerprint, capability_card, inbox, card_sha256? }
export function checkFacts(f) {
  if (!f || typeof f !== "object") throw new FlowError("facts_required");
  for (const v of Object.values(f)) if (typeof v === "string" && SECRET_RE.test(v)) throw new FlowError("private_material_refused", "a fact looks like a secret");
  if (!ID_RE.test(f.seat_id || "")) throw new FlowError("bad_seat_id", "lowercase a-z 0-9 . _ -, 2-64 chars");
  if (!["agent", "seat"].includes(f.seat_kind)) throw new FlowError("bad_seat_kind", "agent or seat");
  if (!ID_RE.test(f.approved_by || "")) throw new FlowError("bad_approved_by", "the human who tapped, e.g. dw");
  if (!f.approved_at || Number.isNaN(Date.parse(f.approved_at))) throw new FlowError("bad_approved_at", "ISO time of the tap");
  if (!FP_RE.test(f.key_fingerprint || "")) throw new FlowError("bad_fingerprint", "SHA256:<64 hex> of the PUBLIC key");
  for (const k of ["capability_card", "inbox"]) {
    if (!PATH_RE.test(f[k] || "") || f[k].includes("..")) throw new FlowError("bad_" + k, "a path or inbox name, no ..");
  }
  if (f.card_sha256 != null && !/^[a-f0-9]{64}$/.test(f.card_sha256)) throw new FlowError("bad_card_sha256");
  return { ...f, approved_at: new Date(f.approved_at).toISOString() };
}

// ---- anchor signers ----------------------------------------------------------------------------
// local-test: an Ed25519 key kept in <dir>/ (never committed). Stands in for KMS so the flow can be
// proven offline. Every bundle says signer.kind, so a test anchor can never pass as a KMS one.
export function localTestSigner(dir) {
  mkdirSync(dir, { recursive: true });
  const priv = join(dir, "anchor-test-key.pem"), pub = join(dir, "anchor-test-public.b64");
  if (!existsSync(priv)) {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    writeFileSync(priv, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    writeFileSync(pub, publicKey.export({ type: "spki", format: "der" }).toString("base64") + "\n");
  }
  const key = createPrivateKey(readFileSync(priv));
  const publicDerB64 = readFileSync(pub, "utf8").trim();
  return { kind: "local-test", publicDerB64, sign: async (bytes) => edSign(null, bytes, key).toString("base64") };
}

// kms: real AWS KMS through the aws CLI (alias/receipt-anchor from the PR #128 stack). Ed25519 with
// MessageType RAW + ED25519_SHA_512, exactly what the hourly Lambda does. NOT RUN in AWS yet.
export function kmsSigner({ keyId = "alias/receipt-anchor", region = "us-west-2", aws = "aws" } = {}) {
  const run = (args) => execFileSync(aws, [...args, "--region", region, "--output", "text"], { encoding: "utf8" }).trim();
  const publicDerB64 = run(["kms", "get-public-key", "--key-id", keyId, "--query", "PublicKey"]);
  return {
    kind: "kms",
    publicDerB64,
    sign: async (bytes) => run(["kms", "sign", "--key-id", keyId, "--message", bytes.toString("base64"), "--message-type", "RAW", "--signing-algorithm", "ED25519_SHA_512", "--cli-binary-format", "base64", "--query", "Signature"]),
  };
}

// ---- anchor sinks (same layout as the Lambda: anchors/<99999999999999 - epoch ms>.json, newest first)
const anchorKey = (now) => "anchors/" + String(99999999999999 - now.getTime()).padStart(14, "0") + ".json";
export function localSink(dir) {
  const d = join(dir, "anchors");
  return {
    kind: "local",
    latest: async () => {
      if (!existsSync(d)) return null;
      const f = readdirSync(d).filter((x) => x.endsWith(".json")).sort()[0];
      return f ? JSON.parse(readFileSync(join(d, f), "utf8")) : null;
    },
    put: async (anchor, now) => {
      mkdirSync(d, { recursive: true });
      const key = anchorKey(now);
      writeFileSync(join(dir, key), JSON.stringify(anchor));
      return key;
    },
  };
}
// s3: the Object Lock bucket from the stack. NOT RUN in AWS yet.
export function s3Sink({ bucket, region = "us-west-2", aws = "aws" }) {
  const run = (args) => execFileSync(aws, [...args, "--region", region], { encoding: "utf8" });
  return {
    kind: "s3",
    latest: async () => {
      const l = JSON.parse(run(["s3api", "list-objects-v2", "--bucket", bucket, "--prefix", "anchors/", "--max-items", "1", "--output", "json"]) || "{}");
      const key = l.Contents?.[0]?.Key;
      if (!key) return null;
      return JSON.parse(execFileSync(aws, ["s3", "cp", `s3://${bucket}/${key}`, "-", "--region", region], { encoding: "utf8" }));
    },
    put: async (anchor, now) => {
      const key = anchorKey(now);
      execFileSync(aws, ["s3", "cp", "-", `s3://${bucket}/${key}`, "--region", region, "--content-type", "application/json"], { input: JSON.stringify(anchor) });
      return key;
    },
  };
}

// ---- the offline check (also what verify-onboarding.mjs runs) ---------------------------------------
// bundle: {receipt:{receipt,sig,kid,hash}, head:{seq,hash,kid}, anchor:{body,sig}, anchor_hash, signer}
// receiptKeys: the JSON served at /.well-known/receipt-keys.json   anchorPublicDerB64: KMS GetPublicKey
export function verifyBundle(bundle, receiptKeys, anchorPublicDerB64, expectedPrevAnchor) {
  const c = {};
  const r = bundle?.receipt, a = bundle?.anchor, h = bundle?.head;
  const bytes = r?.receipt ? Buffer.from(canon(r.receipt)) : null;
  c.receipt_kind = r?.receipt?.kind === RECEIPT_KIND;
  c.receipt_hash = !!bytes && sha(bytes.toString()) === r.hash;
  c.receipt_signature = false;
  try {
    const jwk = receiptKeys?.keys?.find((k) => k.kid === r?.kid);
    if (jwk && bytes) c.receipt_signature = edVerify(null, bytes, createPublicKey({ key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x }, format: "jwk" }), Buffer.from(r.sig, "base64url"));
  } catch { c.receipt_signature = false; }
  c.head_is_receipt = !!h && h.seq === r?.receipt?.seq && h.hash === r?.hash;
  let anchorOk = { signature: false, link: null, hash: null };
  try { anchorOk = verifyAnchor(a, anchorPublicDerB64, expectedPrevAnchor); } catch { /* stays false */ }
  c.anchor_signature = anchorOk.signature === true;
  c.anchor_commits_head = !!a && a.body?.kind === "chain.anchor" && a.body.head_seq === h?.seq && a.body.head_hash === h?.hash;
  c.anchor_hash = anchorOk.hash === bundle?.anchor_hash;
  c.anchor_link = anchorOk.link === null || anchorOk.link === true;
  c.no_private_material = !SECRET_RE.test(JSON.stringify(bundle ?? {}));
  const valid = Object.values(c).every(Boolean);
  return { valid, checks: c };
}

// ---- the flow ----------------------------------------------------------------------------------------
// http: { getJson(path), postJson(path, body) } so the CLI uses fetch and tests use the in-process runtime.
export async function onboard({ facts, http, signer, sink, receiptKeys, now = () => new Date(), headRetries = 3 }) {
  const f = checkFacts(facts);
  const prior = await sink.latest();
  const priorAnchorHash = prior ? sha(canon(prior.body)) : null;

  const result = {
    flow: FLOW,
    who: { seat_id: f.seat_id, seat_kind: f.seat_kind, approved_by: f.approved_by, approved_at: f.approved_at, approval: "tap" },
    issued: { key_fingerprint: f.key_fingerprint, capability_card: f.capability_card, inbox: f.inbox },
    anchor_target: { signer: signer.kind, sink: sink.kind, prev_anchor: priorAnchorHash },
  };
  const evidence = f.card_sha256 ? [{ kind: "capability_card", ref: f.capability_card, sha256: f.card_sha256 }] : [];
  const issued = await http.postJson("/api/admin/receipts", { kind: RECEIPT_KIND, subject: "seat:" + f.seat_id, result, evidence });
  if (issued.status !== 201) throw new FlowError("issue_failed", `${issued.status} ${issued.json?.error || ""}`);
  const rc = issued.json; // {receipt, hash, sig, kid, alg}

  // Read it back from the head endpoint. If another receipt landed in between, fail closed: the
  // anchor would commit to the wrong head. The hourly anchor still covers this receipt.
  let head = null;
  for (let i = 0; i <= headRetries; i++) {
    const g = await http.getJson("/api/receipts/head");
    head = g.json;
    if (g.status === 200 && head?.hash === rc.hash) break;
    head = null;
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!head) throw new FlowError("head_moved", `receipt ${rc.receipt.id} (seq ${rc.receipt.seq}) is issued but the head is not it; not anchored by this run`);

  // Anchor: reuse the newest anchor if it already commits to this head (the hourly job may have
  // run), else sign a new one.
  let anchor = prior && prior.body.head_hash === head.hash ? prior : null, anchorKeyName = null;
  if (!anchor) {
    const body = buildAnchor(head, priorAnchorHash, now());
    anchor = { body, sig: await signer.sign(Buffer.from(canon(body))) };
    anchorKeyName = await sink.put(anchor, new Date(body.at));
  }

  const online = await http.postJson("/api/receipts/verify", { receipt: rc.receipt, sig: rc.sig, kid: rc.kid });
  const bundle = {
    v: 1,
    kind: "onboarding.proof",
    receipt: { receipt: rc.receipt, sig: rc.sig, kid: rc.kid, hash: rc.hash },
    head: { seq: head.seq, hash: head.hash, kid: head.kid },
    anchor,
    anchor_hash: sha(canon(anchor.body)),
    anchor_key: anchorKeyName,
    signer: { kind: signer.kind, public_key_fingerprint: fingerprintOf(signer.publicDerB64) },
    online_verify: { status: online.status, valid: online.json?.valid === true, checks: online.json?.checks ?? null },
  };
  const offline = verifyBundle(bundle, receiptKeys, signer.publicDerB64, anchorKeyName ? priorAnchorHash : undefined);
  if (!offline.valid || !bundle.online_verify.valid) throw new FlowError("proof_failed", JSON.stringify({ offline: offline.checks, online: bundle.online_verify.checks }));
  return { bundle, offline };
}
