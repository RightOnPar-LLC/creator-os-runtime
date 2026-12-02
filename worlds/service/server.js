#!/usr/bin/env node
// Worlds on Mesh — status service (Phase 0, Builder B).
//
// The minimal worlds-owned surface the trifecta verifier can observe.
// Loopback-only (127.0.0.1), no dependencies, no secrets, no database.
//
//   GET /worlds/health            { ok, pin }
//   GET /worlds/status            { service, pin, manifest_hash, chain_head,
//                                   chain_valid, town, cubes }
//   GET /worlds/manifests/<name>  one public example manifest
//                                 (town-one, cube-alpha, cube-beta,
//                                  gateway-to-town-one)
//   anything else                 404 { error: "not_found" }
//
// There is deliberately NO /worlds/keys route and NO route that serves
// anything under .config, receipts, or the repo root: keys and internals
// are never served. The manifest hash and chain head are recomputed from
// disk on every request, so a drifted file shows up on the live leg
// immediately. Run under systemd (worlds-status.service, Restart=always).
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chainHeadFromDisk, gitHead, manifestHashFromDisk, short } from "../trifecta/state.js";
import { verifyChainFile } from "../receipts/chain.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const HOST = "127.0.0.1"; // loopback only — never 0.0.0.0
const PORT = Number(process.env.WORLDS_PORT || "18711");
const PUBLIC_MANIFESTS = {
  "town-one": "worlds/manifests/examples/town-one.json",
  "cube-alpha": "worlds/manifests/examples/cube-alpha.json",
  "cube-beta": "worlds/manifests/examples/cube-beta.json",
  "gateway-to-town-one": "worlds/manifests/examples/gateway-to-town-one.json",
};

function publicStatus() {
  const pin = gitHead(root);
  let chainValid = false;
  try {
    chainValid = verifyChainFile(join(root, "worlds/receipts/proof/chain.jsonl")).valid;
  } catch { chainValid = false; }
  let cubes = [];
  try {
    const reg = JSON.parse(readFileSync(join(root, "worlds/keys/registry.json"), "utf8"));
    cubes = Object.entries(reg.cubes || {}).map(([name, c]) => ({
      name,
      status: c.status,
      kid: c.kid,
      fingerprint: String(c.fingerprint || "").slice(0, 23) + "…", // "sha256:<16 hex>…" — public already
    }));
  } catch { cubes = []; }
  return {
    service: "worlds-status",
    pin,
    manifest_hash: manifestHashFromDisk(root),
    chain_head: chainHeadFromDisk(root),
    chain_valid: chainValid,
    town: "town-one",
    cubes,
  };
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(body);
}

const server = createServer((req, res) => {
  try {
    const url = new URL(req.url, `http://${HOST}:${PORT}`);
    const path = url.pathname;
    if (req.method === "GET" && path === "/worlds/health") {
      let pin = "unknown";
      try { pin = gitHead(root); } catch { /* keep unknown */ }
      return send(res, 200, { ok: true, pin });
    }
    if (req.method === "GET" && path === "/worlds/status") {
      return send(res, 200, publicStatus());
    }
    const m = path.match(/^\/worlds\/manifests\/([a-z0-9-]+)$/);
    if (req.method === "GET" && m && PUBLIC_MANIFESTS[m[1]]) {
      return send(res, 200, JSON.parse(readFileSync(join(root, PUBLIC_MANIFESTS[m[1]]), "utf8")));
    }
    // No /worlds/keys, no /worlds/receipts, no repo paths. 404, nothing leaked.
    return send(res, 404, { error: "not_found" });
  } catch {
    return send(res, 500, { error: "internal" });
  }
});

server.listen(PORT, HOST, () => {
  let pin = "unknown";
  try { pin = gitHead(root); } catch { /* keep unknown */ }
  console.log(`worlds-status listening on ${HOST}:${PORT} pin=${short(pin)}…`);
});
