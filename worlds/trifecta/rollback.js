#!/usr/bin/env node
// Worlds on Mesh — rollback (Phase 0, Builder B).
//
// One command rolls the world back to the last good pin, and the verifier
// confirms all three legs agree again.
//
//   node worlds/trifecta/rollback.js [--pin <sha>] [--port 18711]
//
// --pin defaults to the last good pin recorded by verify.js at
// $WORLDS_CONFIG/last-good-pin.json. Only the world definition is rolled
// back (worlds/manifests, worlds/receipts, worlds/keys) — the tools
// (trifecta, hardening, service) are not touched, so the rollback itself
// cannot strand the operator without a verifier. After restoring, the
// service is restarted and verify.js must PASS at the pin, or this exits 1.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const configDir = process.env.WORLDS_CONFIG || "/home/meshtool/.config/worlds";
const SERVICE = "worlds-status";

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const port = arg("--port", "18711");

let pin = arg("--pin", null);
if (!pin) {
  const recordPath = join(configDir, "last-good-pin.json");
  if (!existsSync(recordPath)) {
    console.log(`ROLLBACK FAIL — no --pin given and no last good pin at ${recordPath}; run verify.js to a PASS first`);
    process.exit(1);
  }
  const record = JSON.parse(readFileSync(recordPath, "utf8"));
  pin = record.pin;
  console.log(`rollback target: last good pin ${pin} (recorded ${record.verified_at})`);
} else {
  console.log(`rollback target: pin ${pin} (explicit --pin)`);
}

function sh(cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, { encoding: "utf8", ...opts });
  return r;
}

// 1. Restore the world definition from the pin.
console.log("step 1: restore worlds/manifests, worlds/receipts, worlds/keys from the pin");
const restore = sh("git", ["-C", root, "checkout", pin, "--", "worlds/manifests", "worlds/receipts", "worlds/keys"]);
if (restore.status !== 0) {
  console.log(`ROLLBACK FAIL — git checkout ${pin.slice(0, 12)} failed: ${(restore.stderr || "").trim()}`);
  process.exit(1);
}
const status = sh("git", ["-C", root, "status", "--short", "worlds/"]);
console.log(`  git status after restore: ${(status.stdout || "").trim() || "(clean — working tree already matched the pin)"}`);

// 2. Restart the service so the live leg re-reads the restored files.
console.log("step 2: restart worlds-status");
const restart = sh("systemctl", ["--user", "restart", SERVICE]);
if (restart.status !== 0) {
  console.log(`ROLLBACK FAIL — systemctl restart failed: ${(restart.stderr || "").trim()}`);
  process.exit(1);
}
const deadline = Date.now() + 30000;
let healthy = false;
while (Date.now() < deadline) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/worlds/health`);
    if (res.ok) { healthy = true; break; }
  } catch { /* not up yet */ }
  await new Promise((r) => setTimeout(r, 500));
}
if (!healthy) {
  console.log("ROLLBACK FAIL — service did not come back healthy within 30s");
  process.exit(1);
}
console.log("  service healthy again");

// 3. The verifier must confirm all three legs agree at the pin.
console.log("step 3: verify at the pin");
const verify = spawnSync(process.execPath, [join(here, "verify.js"), "--pin", pin, "--port", port], { encoding: "utf8" });
process.stdout.write(verify.stdout || "");
process.stderr.write(verify.stderr || "");
if (verify.status !== 0) {
  console.log(`ROLLBACK FAIL — verifier did not PASS at ${pin.slice(0, 12)} after restore`);
  process.exit(1);
}
console.log(`ROLLBACK PASS pin=${pin}`);
process.exit(0);
