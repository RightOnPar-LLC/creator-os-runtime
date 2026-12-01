// Worlds on Mesh — receipt chain (Phase 0, Builder A).
//
// REUSE, not rebuild. Shelf pieces:
//   * creator-os-runtime src/receipts.js — canonical JSON (sorted keys, no
//     whitespace), Ed25519 signatures, and the prev + seq hash-chain shape.
//     This module copies that shape into a standalone file with no database
//     and no server, so a chain can be verified offline from the chain alone.
//   * Meshtool/meshmarket src/receipts.js (receipts v0, PR #169) — the field
//     discipline: no floats anywhere, decimal-string amounts, seq + prev as
//     the tamper-evident link, signature over the canonical body only.
//   * The v0 rule this module does NOT copy: meshmarket signs ES256 over JCS
//     with a card key. Worlds receipts sign Ed25519 over the runtime's
//     canonical JSON, because that is the shelf piece already in this repo
//     (src/receipts.js) and it verifies with plain node:crypto, no JCS lib.
//
// Differences from src/receipts.js, on purpose:
//   * No Postgres. src/receipts.js verifyReceipt checks the receipt against
//     its ledger — a receipt that is signed but missing from the ledger fails
//     there. Here the chain file IS the ledger: verifyChain checks signature
//     + hash + prev link from the file alone, with the public key carried in
//     the file header. Nothing to phone home to.
//   * No tenant/grant fields. A worlds receipt proves a world event (a cube
//     opened, a key minted, a manifest landed). It never carries an account
//     id, email, key, or IP. Caller is pseudonymous or absent.
//
// Chain file format (JSONL, one JSON object per line):
//   line 1: header { v, alg, kid, issuer, publicKey: { kty, crv, x, kid, use, alg } }
//   line n: envelope { receipt, hash, sig, kid, alg }
// A receipt body: { v, id, seq, kind, issuer, subject, result, issued_at, prev }.
// hash = sha256(canonicalJson(receipt)); sig = Ed25519(hash input = canonical bytes).
// Genesis receipt (seq 1) has prev null. Every later receipt's prev is the
// previous receipt's hash. Delete or edit any receipt and every later link
// breaks — that is the whole point.
import { createHash, createPrivateKey, createPublicKey, sign as nodeSign, verify as nodeVerify } from "node:crypto";
import { readFileSync } from "node:fs";

export const CHAIN_VERSION = 1;
export const CHAIN_ALG = "EdDSA";
export const CHAIN_KID = "worlds-rcpt-1"; // bump on rotation; old kids stay published so old receipts still verify
export const CHAIN_ISSUER = "worlds-on-mesh";

export function canonicalJson(v) {
  if (v === null) return "null";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new TypeError("non_finite_number");
    return JSON.stringify(v);
  }
  if (typeof v === "string" || typeof v === "boolean") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map((x) => canonicalJson(x === undefined ? null : x)).join(",") + "]";
  if (typeof v === "object") {
    const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
  }
  throw new TypeError("unsupported_value");
}

export function sha256Hex(s) {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

// Fingerprint of a public key: sha256 of its DER SPKI bytes. Fingerprints
// (never values) are what go in receipts, logs, and reports.
export function fingerprintPublicKey(publicKey) {
  return sha256Hex(publicKey.export({ type: "spki", format: "der" }).toString("hex"));
}

export function publicJwk(publicKey, kid) {
  const jwk = publicKey.export({ format: "jwk" });
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, kid, use: "sig", alg: "EdDSA" };
}

export function publicKeyFromJwk(jwk) {
  return createPublicKey({ key: jwk, format: "jwk" });
}

const KIND_RE = /^[a-z][a-z0-9_.-]{1,40}$/;

export function issueReceipt({ privateKey, kid, issuer, seq, prev, kind, subject, result = {} }) {
  if (!KIND_RE.test(String(kind || ""))) throw new TypeError("bad_kind");
  if (!subject || String(subject).length > 200) throw new TypeError("bad_subject");
  if (result === null || typeof result !== "object" || Array.isArray(result)) throw new TypeError("bad_result");
  if (canonicalJson(result).length > 4096) throw new TypeError("result_too_large");
  if (seq === 1 && prev !== null) throw new TypeError("genesis receipt must have prev null");
  if (seq > 1 && !/^[a-f0-9]{64}$/.test(String(prev || ""))) throw new TypeError("prev must be a sha256 hex hash");
  const receipt = {
    v: CHAIN_VERSION,
    id: `wrc_${String(seq).padStart(6, "0")}`,
    seq,
    kind,
    issuer: issuer || CHAIN_ISSUER,
    subject: String(subject),
    result,
    issued_at: new Date().toISOString(),
    prev: prev ?? null,
  };
  const canon = canonicalJson(receipt);
  const hash = sha256Hex(canon);
  const sig = nodeSign(null, Buffer.from(canon), privateKey).toString("base64url");
  return { receipt, hash, sig, kid, alg: CHAIN_ALG };
}

// Verify one envelope against a public key. Reports each check separately;
// valid is true only when every check passes. "Could not check" is a fail.
export function verifyEnvelope(envelope, publicKey, expectedKid) {
  const checks = { key: false, hash: false, signature: false };
  const { receipt, hash, sig, kid } = envelope ?? {};
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return { valid: false, checks, reason: "receipt_required" };
  if (typeof sig !== "string" || typeof hash !== "string") return { valid: false, checks, reason: "sig_or_hash_missing" };
  checks.key = kid === expectedKid;
  let canon;
  try {
    canon = canonicalJson(receipt);
  } catch {
    return { valid: false, checks, reason: "bad_receipt" };
  }
  checks.hash = sha256Hex(canon) === hash;
  if (checks.key && checks.hash) {
    try {
      checks.signature = nodeVerify(null, Buffer.from(canon), publicKey, Buffer.from(sig, "base64url"));
    } catch {
      checks.signature = false;
    }
  }
  const valid = checks.key && checks.hash && checks.signature;
  return { valid, checks, hash: checks.hash ? hash : sha256Hex(canon), reason: valid ? null : "check_failed" };
}

// Verify a whole chain offline, from the envelopes + public key alone.
// Walks seq in order: seq must start at 1 and increment by 1, each prev
// must equal the previous receipt's hash, each signature must hold.
export function verifyChain(envelopes, publicKey, expectedKid) {
  let prevHash = null;
  let checked = 0;
  for (const env of envelopes) {
    checked++;
    const seq = env?.receipt?.seq;
    if (seq !== checked) return { valid: false, checked, head: prevHash, broken: { seq: seq ?? checked, reason: `seq_out_of_order: expected ${checked}, got ${seq}` } };
    if (env.receipt.prev !== prevHash) {
      return { valid: false, checked, head: prevHash, broken: { seq, reason: seq === 1 ? "genesis_prev_not_null" : `prev_mismatch: expected ${prevHash}, got ${env.receipt.prev}` } };
    }
    const one = verifyEnvelope(env, publicKey, expectedKid);
    if (!one.valid) {
      return { valid: false, checked, head: prevHash, broken: { seq, reason: `envelope_invalid: ${one.reason} (key=${one.checks.key} hash=${one.checks.hash} signature=${one.checks.signature})` } };
    }
    prevHash = env.hash;
  }
  return { valid: true, checked, head: prevHash, broken: null };
}

// Read a chain file and verify it offline. The public key comes from the
// file's own header — the chain alone is enough, no server, no database.
export function verifyChainFile(path) {
  const lines = readFileSync(path, "utf8").split("\n").filter((l) => l.trim());
  if (!lines.length) throw new TypeError("empty_chain_file");
  const header = JSON.parse(lines[0]);
  if (header.v !== CHAIN_VERSION || !header.publicKey) throw new TypeError("bad_chain_header");
  const publicKey = publicKeyFromJwk(header.publicKey);
  const envelopes = lines.slice(1).map((l) => JSON.parse(l));
  const result = verifyChain(envelopes, publicKey, header.kid);
  return { ...result, kid: header.kid, issuer: header.issuer, fingerprint: fingerprintPublicKey(publicKey) };
}

// CLI: node chain.js verify <chain.jsonl> — the one command an operator runs.
if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, file] = process.argv.slice(2);
  if (cmd !== "verify" || !file) {
    console.error("usage: node chain.js verify <chain.jsonl>");
    process.exit(2);
  }
  try {
    const r = verifyChainFile(file);
    console.log(`chain ${file}: checked=${r.checked} valid=${r.valid} head=${r.head} kid=${r.kid} key_fp=${r.fingerprint.slice(0, 16)}…`);
    if (!r.broken) console.log("PASS: chain verifies offline end to end");
    else console.log(`FAIL: broken at seq ${r.broken.seq}: ${r.broken.reason}`);
    process.exit(r.valid ? 0 : 1);
  } catch (e) {
    console.error(`FAIL: ${e.message}`);
    process.exit(1);
  }
}
