#!/usr/bin/env node
// Worlds on Mesh — hardening suite runner (Phase 0, Builder B).
//
// One command runs all seven checks; each prints PASS/FAIL with the
// evidence line. Exit 0 only when all seven pass.
//
//   node worlds/hardening/run-all.js
//
// Check 3 (payment gate) runs under Bun, not Node: src/payments.js only
// loads under Bun (Bun.env), and it needs DATABASE_URL at import time.
// It is run with a dummy URL pointing at 127.0.0.1:5432, where nothing
// listens — validateOffer is pure and never touches the DB, so no
// connection is ever attempted. See check-payment-gate.js.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BUN,
  DUMMY_DATABASE_URL,
  PORT,
  here,
  root,
  run,
  serviceActive,
  waitForHealth,
} from "./lib.js";

const CHECKS = [
  { n: 1, name: "restart", file: "check-restart.js", runtime: "node" },
  { n: 2, name: "keys", file: "check-keys.js", runtime: "node" },
  { n: 3, name: "payment-gate", file: "check-payment-gate.js", runtime: "bun" },
  { n: 4, name: "receipt-chain", file: "check-chain.js", runtime: "node" },
  { n: 5, name: "signed-out", file: "check-signed-out.js", runtime: "node" },
  { n: 6, name: "drift", file: "check-drift.js", runtime: "node" },
  { n: 7, name: "rollback", file: "check-rollback.js", runtime: "node" },
];

console.log("worlds hardening suite — 7 checks");
const startedAt = new Date().toISOString();

// The service must be up before any check runs.
if (!serviceActive()) {
  console.log("service worlds-status not active — starting it");
  const started = run("systemctl", ["--user", "start", "worlds-status"]);
  if (started.code !== 0) {
    console.log(`HARDENING FAIL — could not start worlds-status: ${(started.stderr || "").trim()}`);
    process.exit(1);
  }
}
const health = await waitForHealth(30000);
if (!health.ok) {
  console.log("HARDENING FAIL — worlds-status did not answer /worlds/health within 30s");
  process.exit(1);
}
console.log(`service worlds-status up, pin ${String(health.pin).slice(0, 12)}`);

const results = [];
for (const c of CHECKS) {
  const cmd = c.runtime === "bun" ? BUN : process.execPath;
  const env = c.runtime === "bun" ? { ...process.env, DATABASE_URL: DUMMY_DATABASE_URL } : process.env;
  const r = run(cmd, [join(here, c.file)], { cwd: root, env });
  const out = (r.stdout + r.stderr).trim();
  const line = out.split("\n").find((l) => l.startsWith(`CHECK ${c.n} `)) || out.split("\n").pop() || "(no output)";
  console.log(line);
  results.push({ n: c.n, name: c.name, pass: r.code === 0, evidence: line.replace(/^CHECK \d+ [a-z-]+: (PASS|FAIL) — /, ""), output: out });
}

const passed = results.filter((r) => r.pass).length;
const finishedAt = new Date().toISOString();
const proofDir = join(here, "proof");
mkdirSync(proofDir, { recursive: true });
writeFileSync(
  join(proofDir, "last-run.json"),
  JSON.stringify({ started_at: startedAt, finished_at: finishedAt, port: PORT, passed, total: CHECKS.length, results }, null, 2) + "\n",
);
console.log(`run log: worlds/hardening/proof/last-run.json`);
if (passed === CHECKS.length) {
  console.log(`HARDENING: ${passed}/${CHECKS.length} PASS`);
  process.exit(0);
}
console.log(`HARDENING: ${passed}/${CHECKS.length} PASS — failing: ${results.filter((r) => !r.pass).map((r) => r.name).join(", ")}`);
process.exit(1);
