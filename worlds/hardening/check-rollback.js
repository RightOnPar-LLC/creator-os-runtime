#!/usr/bin/env node
// Hardening check 7 — rollback test (Phase 0, Builder B).
//
// One command rolls the world back to the last good pin, and the verifier
// confirms all three legs agree again. The test drifts one manifest, proves
// the verifier FAILS, runs worlds/trifecta/rollback.js, and proves the
// verifier PASSES after it.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail, pass, root, run, PORT } from "./lib.js";

const N = 7;
const NAME = "rollback";
const VERIFY = join(root, "worlds/trifecta/verify.js");
const ROLLBACK = join(root, "worlds/trifecta/rollback.js");
const TARGET = join(root, "worlds/manifests/examples/cube-alpha.json");

function verify() {
  return run(process.execPath, [VERIFY, "--port", String(PORT)]);
}

// Baseline: PASS at the current pin, so a last good pin is recorded.
const baseline = verify();
if (baseline.code !== 0) {
  fail(N, NAME, `baseline verify did not PASS before drifting: ${(baseline.stdout + baseline.stderr).trim()}`);
  process.exit(1);
}
const pin = baseline.stdout.match(/TRIFECTA PASS pin=([0-9a-f]+)/)?.[1];

// Drift one leg on purpose.
const original = readFileSync(TARGET, "utf8");
const manifest = JSON.parse(original);
manifest.grid.x = 9;
writeFileSync(TARGET, JSON.stringify(manifest, null, 2) + "\n");
const drifted = verify();
if (drifted.code === 0) {
  writeFileSync(TARGET, original);
  fail(N, NAME, "verifier did NOT flag the drift before rollback");
  process.exit(1);
}

// Roll back with the one command. It restores the files, restarts the
// service, and runs the verifier itself — exit 0 only on verifier PASS.
const rolled = run(process.execPath, [ROLLBACK, "--port", String(PORT)]);
if (rolled.code !== 0 || !rolled.stdout.includes("ROLLBACK PASS")) {
  fail(N, NAME, `rollback did not pass: ${(rolled.stdout + rolled.stderr).trim()}`);
  process.exit(1);
}

// Independent re-check after the rollback command finished.
const after = verify();
if (after.code !== 0 || !after.stdout.includes("TRIFECTA PASS")) {
  fail(N, NAME, `verifier did not PASS after rollback: ${(after.stdout + after.stderr).trim()}`);
  process.exit(1);
}

// The drifted file must be back to its original bytes.
if (readFileSync(TARGET, "utf8") !== original) {
  fail(N, NAME, "rollback left cube-alpha.json different from its pre-drift bytes");
  process.exit(1);
}

pass(N, NAME, `drifted cube-alpha grid.x 0->9 (verifier FAILED), one command rollback.js restored pin ${String(pin).slice(0, 12)}, service restarted, verifier PASSES again; file bytes identical to pre-drift`);
process.exit(0);
