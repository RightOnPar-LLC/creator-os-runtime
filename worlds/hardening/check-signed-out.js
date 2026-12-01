#!/usr/bin/env node
// Hardening check 5 — signed-out test, unauthenticated-HTTP version
// (Phase 0, Builder B).
//
// The public worlds face, hit with no credentials, no cookies, no auth
// headers, must return only public things: no keys, no internals, no other
// town's records.
//
// SCOPE NOTE, stated plainly: this is the HTTP version. A generic subagent
// has no live browser, so the clean signed-out BROWSER leg (a real browser
// with no session, clicking the public face) is NOT covered here and stays
// open for the parent agent. This check does not claim it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fail, here, httpGet, pass } from "./lib.js";

const N = 5;
const NAME = "signed-out";

// Strings that must never appear in any unauthenticated response.
const FORBIDDEN = [
  "BEGIN PRIVATE KEY",
  "BEGIN OPENSSH PRIVATE",
  "PRIVATE KEY",
  ".key.pem",
  "DATABASE_URL",
  "password",
  "secret",
  "api_key",
  "apikey",
];
const PUBLIC_OK = [
  { path: "/worlds/status", expect: 200 },
  { path: "/worlds/health", expect: 200 },
  { path: "/worlds/manifests/town-one", expect: 200 },
  { path: "/worlds/manifests/cube-alpha", expect: 200 },
];
// Must 404: anything key-, receipt-, config-, or repo-shaped.
const MUST_404 = [
  "/worlds/keys",
  "/worlds/keys/cube-alpha.pub",
  "/worlds/keys/registry.json",
  "/worlds/receipts",
  "/worlds/receipts/proof/chain.jsonl",
  "/worlds/receipts/chain-public-key.json",
  "/.config/worlds",
  "/",
  "/worlds",
];

const evidence = [];

// Public endpoints: 200, public only.
for (const { path, expect } of PUBLIC_OK) {
  const r = await httpGet(path);
  if (r.status !== expect) {
    fail(N, NAME, `GET ${path} returned ${r.status}, expected ${expect}`);
    process.exit(1);
  }
  const hit = FORBIDDEN.find((f) => r.body.toLowerCase().includes(f.toLowerCase()));
  if (hit) {
    fail(N, NAME, `GET ${path} leaked forbidden string ${JSON.stringify(hit)}`);
    process.exit(1);
  }
  if (r.headers["set-cookie"]) {
    fail(N, NAME, `GET ${path} set a cookie on an unauthenticated request`);
    process.exit(1);
  }
  evidence.push(`${path} 200, no forbidden strings, no cookie`);
}

// The status body must name exactly the one public town, and only cubes
// that exist in the public registry — no other town's records, no cube
// that isn't registered. (cube-gamma is the hardening test cube, minted +
// revoked by check 2; it is in the registry, so it legitimately appears.)
const status = await httpGet("/worlds/status");
const body = JSON.parse(status.body);
const registry = JSON.parse(readFileSync(join(here, "..", "keys", "registry.json"), "utf8"));
const registryNames = Object.keys(registry.cubes || {}).sort().join(",");
if (body.town !== "town-one" || (body.cubes || []).map((c) => c.name).sort().join(",") !== registryNames) {
  fail(N, NAME, `status body lists unexpected towns/cubes: ${status.body}`);
  process.exit(1);
}
evidence.push(`status lists only town-one + registry cubes (${registryNames})`);

// Private-shaped paths: 404, and the 404 body must not leak either.
for (const path of MUST_404) {
  const r = await httpGet(path);
  if (r.status !== 404) {
    fail(N, NAME, `GET ${path} returned ${r.status}, expected 404`);
    process.exit(1);
  }
  const hit = FORBIDDEN.find((f) => r.body.toLowerCase().includes(f.toLowerCase()));
  if (hit) {
    fail(N, NAME, `GET ${path} 404 body leaked forbidden string ${JSON.stringify(hit)}`);
    process.exit(1);
  }
  evidence.push(`${path} 404`);
}

pass(N, NAME, evidence.join("; ") + "; BROWSER leg still open (no live browser in this lane)");
process.exit(0);
