#!/usr/bin/env node
// Runs the characterisation suite with the Bun pinned in test/package.json.
//   node run.mjs                 -> suite against the harness default entry (src/index.js)
//   node run.mjs dist            -> suite against dist/runtime.js (run `node build.mjs` first)
//   node run.mjs src/runtime.js  -> suite against any entry (path relative to the repo root)
//
// src/ and dist/ import "hono" as a bare specifier and the repo root has no install of
// its own (production resolves hono inside Railway's function image). Bun's test runner
// ignores NODE_PATH, so we link <root>/node_modules -> test/node_modules (a directory
// junction on Windows; gitignored). An existing real <root>/node_modules is left alone.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const testModules = join(here, "node_modules");
const rootModules = join(root, "node_modules");
if (!existsSync(testModules)) {
  console.error("test/node_modules missing: run `npm ci` in test/ first");
  process.exit(2);
}
let linked = false;
try { linked = lstatSync(rootModules).isSymbolicLink(); } catch {}
if (!existsSync(rootModules)) symlinkSync(testModules, rootModules, "junction");
else if (!linked) console.warn("note: using the existing real node_modules at the repo root");

// npm's bun package ships its binary as bin/bun.exe on every platform (a Linux ELF
// under that name, too), so look for either name rather than assuming by OS.
const bunDir = join(testModules, "bun", "bin");
const bun = ["bun.exe", "bun"].map((n) => join(bunDir, n)).find((p) => existsSync(p)) || join(bunDir, "bun");
const arg = process.argv[2];
const env = { ...process.env };
if (arg === "dist") env.RUNTIME_ENTRY = join(root, "dist", "runtime.js");
else if (arg) env.RUNTIME_ENTRY = resolve(root, arg);
// The per-test time limit has to be given HERE. This bun reads [test] in bunfig.toml but ignores a
// `timeout` key there: from 2026-09-25 bunfig said 30 s and every test ran with bun's own 5 s.
const run = (files) => spawnSync(bun, ["test", "--timeout", "30000", ...files], { cwd: here, env, stdio: "inherit" });
const projection = spawnSync(process.execPath, ["--test", "agent-overview.test.mjs"], { cwd: here, stdio: "inherit" });
if (projection.status !== 0) process.exit(projection.status ?? 1);
const estateNav = spawnSync(process.execPath, ["--test", "estate-nav.test.mjs"], { cwd: here, stdio: "inherit" });
if (estateNav.status !== 0) process.exit(estateNav.status ?? 1);
const buildInfo = spawnSync(process.execPath, ["--test", "build-info.test.mjs"], { cwd: here, stdio: "inherit" });
if (buildInfo.status !== 0) process.exit(buildInfo.status ?? 1);
const main = run(["runtime.test.js", "bridgewire.test.js", "autonomy.test.js", "hostpolicy.test.js", "bus.test.js"]);
// Each file that imports harness.js boots its own runtime and database when it is imported, and
// shuts them down when it ends. runtime.test.js holds that boot, so any other such file runs in its
// own bun process, after it, and the run fails if either failed.
const mesh = run(["mesh-call.test.js"]);
const market = run(["market.test.js"]);
const identity = run(["identity.test.js"]);
const access = run(["access-view.test.js"]);
const seats = run(["seats.test.js"]);
const oidc = run(["oidc.test.js"]);
const staging = run(["staging-gateway.test.js"]);
const receipts = run(["receipts.test.js"]);
const gauntlet = run(["gauntlet.test.js"]);
const proof = run(["proof-oauth.test.js"]);
const escrowSwitch = run(["escrow-switch.test.js"]);
const payments = run(["payments.test.js"]);
const meshRail = run(["mesh-rail.test.js"]);
const payReplay = run(["pay-replay.test.js"]);
const approvalExpiry = run(["approval-expiry.test.js"]);
const tap = run(["tap.test.js"]);
const discordApproval = run(["discord-approval.test.js"]);
const onboarding = run(["onboarding-flow.test.js"]);
const gatewayPolicy = run(["gateway-policy.test.js"]);
const joinRun = run(["join.test.js"]);
const certificates = run(["certificates.test.js"]);
// The AWS anchor kit's own offline tests (plain node, no runtime): signature, links, tamper cases.
const anchorKit = spawnSync(process.execPath, [join(root, "deploy", "aws-anchor", "test.mjs")], { cwd: root, stdio: "inherit" });
process.exit((discordApproval.status ?? 1) || (tap.status ?? 1) || (mesh.status ?? 1) || (main.status ?? 1) || (market.status ?? 1) || (identity.status ?? 1) || (access.status ?? 1) || (seats.status ?? 1) || (oidc.status ?? 1) || (staging.status ?? 1) || (receipts.status ?? 1) || (gauntlet.status ?? 1) || (proof.status ?? 1) || (escrowSwitch.status ?? 1) || (payments.status ?? 1) || (meshRail.status ?? 1) || (payReplay.status ?? 1) || (approvalExpiry.status ?? 1) || (onboarding.status ?? 1) || (gatewayPolicy.status ?? 1) || (joinRun.status ?? 1) || (certificates.status ?? 1) || (anchorKit.status ?? 1));
