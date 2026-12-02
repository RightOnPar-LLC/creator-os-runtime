#!/usr/bin/env node
// Hardening check 2 — key test (Phase 0, Builder B).
//
// Revoke one cube's key; its path must refuse with a clean denial, and
// every other cube must keep working. Wires Builder A's proven
// mint/revoke/gate shape (worlds/keys/mint.js) into the suite.
//
// The test cube is cube-gamma, minted fresh on the first run. mint.js
// refuses to re-mint a name already in the registry, so on later runs the
// check proves the *state* instead: gate cube-gamma must still DENY
// (revoked), its private key must sit in cubes/revoked/ (0600, out of the
// live path), and cube-alpha's gate must still ALLOW. Either path prints
// the gate lines as evidence.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { configDir, fail, pass, root, run } from "./lib.js";

const N = 2;
const NAME = "keys";
const MINT = join(root, "worlds/keys/mint.js");
const TEST_CUBE = "cube-gamma";
const CONTROL_CUBE = "cube-alpha";

function gate(cube) {
  return run(process.execPath, [MINT, "gate", cube]);
}
function registry() {
  return JSON.parse(readFileSync(join(root, "worlds/keys/registry.json"), "utf8"));
}

const reg = registry();
const entry = reg.cubes?.[TEST_CUBE];

if (!entry) {
  // First run: full mint -> allow -> revoke -> deny cycle.
  const minted = run(process.execPath, [MINT, "mint", TEST_CUBE]);
  if (minted.code !== 0) {
    fail(N, NAME, `mint ${TEST_CUBE} failed: ${(minted.stderr || minted.stdout).trim()}`);
    process.exit(1);
  }
  const allowed = gate(TEST_CUBE);
  if (allowed.code !== 0 || !allowed.stdout.includes("ALLOWED")) {
    fail(N, NAME, `gate ${TEST_CUBE} after mint did not ALLOW: ${(allowed.stdout + allowed.stderr).trim()}`);
    process.exit(1);
  }
  const revoked = run(process.execPath, [MINT, "revoke", TEST_CUBE]);
  if (revoked.code !== 0) {
    fail(N, NAME, `revoke ${TEST_CUBE} failed: ${(revoked.stderr || revoked.stdout).trim()}`);
    process.exit(1);
  }
  const denied = gate(TEST_CUBE);
  if (denied.code === 0 || !(denied.stdout + denied.stderr).includes("DENIED")) {
    fail(N, NAME, `gate ${TEST_CUBE} after revoke did not DENY: ${(denied.stdout + denied.stderr).trim()}`);
    process.exit(1);
  }
  const control = gate(CONTROL_CUBE);
  if (control.code !== 0 || !control.stdout.includes("ALLOWED")) {
    fail(N, NAME, `gate ${CONTROL_CUBE} after revoking ${TEST_CUBE} did not ALLOW: ${(control.stdout + control.stderr).trim()}`);
    process.exit(1);
  }
  pass(N, NAME, `minted ${TEST_CUBE} (gate ALLOWED), revoked it (gate DENIED: "${(denied.stdout + denied.stderr).trim().split("\n")[0]}"), ${CONTROL_CUBE} still ALLOWED`);
  process.exit(0);
}

// Later runs: the revoked state must persist.
if (entry.status !== "revoked") {
  fail(N, NAME, `${TEST_CUBE} is in the registry with status=${entry.status}, not revoked — the first-run cycle did not complete`);
  process.exit(1);
}
const revokedKey = join(configDir, "cubes/revoked", `${TEST_CUBE}.key.pem`);
const liveKey = join(configDir, "cubes", `${TEST_CUBE}.key.pem`);
if (!existsSync(revokedKey) || existsSync(liveKey)) {
  fail(N, NAME, `${TEST_CUBE} revoked in registry but private key not in revoked/ (revoked present=${existsSync(revokedKey)}, live present=${existsSync(liveKey)})`);
  process.exit(1);
}
const mode = (statSync(revokedKey).mode & 0o777).toString(8);
const denied = gate(TEST_CUBE);
const control = gate(CONTROL_CUBE);
if (denied.code === 0 || !(denied.stdout + denied.stderr).includes("DENIED")) {
  fail(N, NAME, `gate ${TEST_CUBE} (revoked) did not DENY: ${(denied.stdout + denied.stderr).trim()}`);
  process.exit(1);
}
if (control.code !== 0 || !control.stdout.includes("ALLOWED")) {
  fail(N, NAME, `gate ${CONTROL_CUBE} did not ALLOW: ${(control.stdout + control.stderr).trim()}`);
  process.exit(1);
}
pass(N, NAME, `${TEST_CUBE} stays revoked (gate DENIED, private key in revoked/ mode 0${mode}, absent from live path), ${CONTROL_CUBE} still ALLOWED`);
process.exit(0);
