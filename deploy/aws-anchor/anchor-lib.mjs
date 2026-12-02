// Shared by the offline verifier and tests. Same canonical JSON as src/receipts.js.
import { createHash, createPublicKey, verify } from "node:crypto";
export function canon(v) {
  if (v === null) return "null";
  if (typeof v === "number") { if (!Number.isFinite(v)) throw new Error("non_finite"); return JSON.stringify(v); }
  if (typeof v === "string" || typeof v === "boolean") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map((x) => canon(x === undefined ? null : x)).join(",") + "]";
  const k = Object.keys(v).filter((x) => v[x] !== undefined).sort();
  return "{" + k.map((x) => JSON.stringify(x) + ":" + canon(v[x])).join(",") + "}";
}
export const sha = (s) => createHash("sha256").update(s).digest("hex");
export function buildAnchor(head, prevHash, now = new Date()) {
  return { v: 1, kind: "chain.anchor", issuer: "runtime.meshtool.ai", head_seq: head.seq, head_hash: head.hash, at: now.toISOString(), prev_anchor: prevHash };
}
// kmsPublicDerB64: output of KMS GetPublicKey (DER SPKI, base64). Returns per-check results.
export function verifyAnchor({ body, sig }, kmsPublicDerB64, expectedPrev) {
  const bytes = Buffer.from(canon(body));
  const key = createPublicKey({ key: Buffer.from(kmsPublicDerB64, "base64"), format: "der", type: "spki" });
  const signature = verify(null, bytes, key, Buffer.from(sig, "base64"));
  const link = expectedPrev === undefined ? null : body.prev_anchor === expectedPrev;
  return { signature, link, hash: sha(canon(body)) };
}
