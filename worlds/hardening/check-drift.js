#!/usr/bin/env node
// Hardening check 6 — drift test (Phase 0, Builder B).
//
// Change one leg on purpose (edit one manifest in the working tree) and
// prove the trifecta verifier flags the mismatch within one run. Then
// restore the file and prove the verifier PASSES again. The file is
// restored in a finally block, so a failure mid-check cannot leave the
// tree drifted.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail, pass, root, run, PORT } from "./lib.js";

const N = 6;
const NAME = "drift";
const VERIFY = join(root, "worlds/trifecta/verify.js");
const TARGET = join(root, "worlds/manifests/examples/cube-alpha.json");

function verify() {
  return run(process.execPath, [VERIFY, "--port", String(PORT)]);
}

// Baseline: the verifier must PASS at the current pin first.
const baseline = verify();
if (baseline.code !== 0) {
  fail(N, NAME, `baseline verify did not PASS before drifting: ${(baseline.stdout + baseline.stderr).trim()}`);
  process.exit(1);
}

const original = readFileSync(TARGET, "utf8");
let driftedOut;
try {
  const manifest = JSON.parse(original);
  manifest.grid.x = 9; // cube-alpha lives at 0,0,0; move it on purpose
  writeFileSync(TARGET, JSON.stringify(manifest, null, 2) + "\n");
  driftedOut = verify();
} finally {
  writeFileSync(TARGET, original);
}
if (driftedOut.code === 0 || !driftedOut.stdout.includes("TRIFECTA FAIL") || !driftedOut.stdout.toLowerCase().includes("manifest")) {
  fail(N, NAME, `verifier did NOT flag the drifted manifest: ${(driftedOut.stdout + driftedOut.stderr).trim()}`);
  process.exit(1);
}
const mismatchLine = driftedOut.stdout.split("\n").find((l) => l.includes("MISMATCH")) || "TRIFECTA FAIL";

// Restored: the verifier must PASS again.
const restored = verify();
if (restored.code !== 0 || !restored.stdout.includes("TRIFECTA PASS")) {
  fail(N, NAME, `verifier did not PASS after restoring the file: ${(restored.stdout + restored.stderr).trim()}`);
  process.exit(1);
}
const pin = restored.stdout.match(/TRIFECTA PASS pin=([0-9a-f]+)/)?.[1].slice(0, 12);

pass(N, NAME, `drifted cube-alpha grid.x 0->9; verifier flagged it in one run ("${mismatchLine.trim()}"); file restored, verifier PASSES again at pin ${pin}`);
process.exit(0);
