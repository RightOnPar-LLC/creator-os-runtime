// Worlds on Mesh — trifecta shared state (Phase 0, Builder B).
//
// One definition of "the world at a pin", shared by the verifier, the
// rollback tool, and the status service so the three legs can never drift
// apart by accident. All three legs compare the same two values:
//
//   manifest_hash — sha256 over the canonical JSON of the world manifests
//                   (town-one + cube-alpha + cube-beta + gateway), in order.
//   chain_head    — hash of the last receipt envelope in proof/chain.jsonl.
//
// Canonical JSON is the same shape Builder A used in worlds/receipts/chain.js
// (sorted keys, no whitespace); it is copied here, not imported, so this
// module stays dependency-free and the service can run with plain node.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const MANIFEST_FILES = [
  "worlds/manifests/examples/town-one.json",
  "worlds/manifests/examples/cube-alpha.json",
  "worlds/manifests/examples/cube-beta.json",
  "worlds/manifests/examples/gateway-to-town-one.json",
];
export const CHAIN_FILE = "worlds/receipts/proof/chain.jsonl";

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

export function short(h) {
  return String(h || "").slice(0, 16);
}

export function manifestHashFromTexts(texts) {
  return sha256Hex(texts.map((t) => canonicalJson(JSON.parse(t))).join("\n"));
}

export function manifestHashFromDisk(root) {
  return manifestHashFromTexts(MANIFEST_FILES.map((f) => readFileSync(join(root, f), "utf8")));
}

export function manifestHashAtPin(root, pin) {
  return manifestHashFromTexts(
    MANIFEST_FILES.map((f) => execFileSync("git", ["-C", root, "show", `${pin}:${f}`], { encoding: "utf8" })),
  );
}

export function chainHeadFromText(text) {
  const lines = text.split("\n").filter((l) => l.trim());
  if (lines.length < 2) throw new TypeError("chain_file_too_short");
  const last = JSON.parse(lines[lines.length - 1]);
  if (!last?.receipt || typeof last.hash !== "string") throw new TypeError("chain_file_bad_tail");
  return last.hash;
}

export function chainHeadFromDisk(root) {
  return chainHeadFromText(readFileSync(join(root, CHAIN_FILE), "utf8"));
}

export function chainHeadAtPin(root, pin) {
  return chainHeadFromText(execFileSync("git", ["-C", root, "show", `${pin}:${CHAIN_FILE}`], { encoding: "utf8" }));
}

export function gitHead(root) {
  return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
}
