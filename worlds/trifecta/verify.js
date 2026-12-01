#!/usr/bin/env node
// Worlds on Mesh — trifecta verifier (Phase 0, Builder B).
//
// One command, one pin (commit SHA). Three legs, all must agree:
//   (1) code    — the manifests + receipt chain at the pin, read from git.
//   (2) running — the worlds-status service on this box (systemd state +
//                 the process's working directory must be this repo).
//   (3) live    — what GET /worlds/status on the loopback service returns.
// Any disagreement is the finding, printed plainly with the pin. No match,
// no open. Exit 0 only when all three legs agree.
//
//   node worlds/trifecta/verify.js [--pin <sha>] [--expect-pin <sha>]
//                                   [--host 127.0.0.1] [--port 18711]
//
// --pin defaults to HEAD. --expect-pin defaults to --pin; pass a different
// value to force a mismatch run. On PASS the pin is recorded as the last
// good pin at $WORLDS_CONFIG/last-good-pin.json (rollback reads it).
import { execFileSync } from "node:child_process";
import { mkdirSync, readlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CHAIN_FILE,
  chainHeadAtPin,
  chainHeadFromDisk,
  gitHead,
  manifestHashAtPin,
  manifestHashFromDisk,
  short,
} from "./state.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const configDir = process.env.WORLDS_CONFIG || "/home/meshtool/.config/worlds";
const SERVICE = "worlds-status";

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const host = arg("--host", "127.0.0.1");
const port = Number(arg("--port", "18711"));
let pin;
try {
  pin = arg("--pin", gitHead(root));
} catch (e) {
  console.log(`TRIFECTA FAIL pin=unknown — code leg: cannot resolve HEAD (${e.message})`);
  process.exit(1);
}
const expectPin = arg("--expect-pin", pin);

const problems = [];
function leg(title, lines) {
  console.log(`--- ${title}`);
  for (const l of lines) console.log(`    ${l}`);
}

console.log(`trifecta pin=${pin}`);

// ---- Leg 1: code at the pin ----
let manifestCode, chainCode;
try {
  manifestCode = manifestHashAtPin(root, pin);
  chainCode = chainHeadAtPin(root, pin);
  leg("leg 1 — code (git show at pin)", [
    `pin=${pin}`,
    `manifest_hash=${short(manifestCode)}…`,
    `chain_head=${short(chainCode)}…`,
    `source: git show ${pin.slice(0, 12)}:${CHAIN_FILE} + 4 manifests`,
  ]);
} catch (e) {
  leg("leg 1 — code (git show at pin)", [`ERROR: ${String(e.message).split("\n")[0]}`]);
  problems.push(`code leg unreadable at pin ${pin.slice(0, 12)}`);
  manifestCode = chainCode = null;
}

// ---- Leg 2: running on the box ----
let runningOk = false;
let runningLines = [];
try {
  const out = execFileSync("systemctl", ["--user", "show", SERVICE, "--property=ActiveState,MainPID,ExecStart,FragmentPath"], { encoding: "utf8" });
  const props = Object.fromEntries(out.split("\n").filter(Boolean).map((l) => { const i = l.indexOf("="); return [l.slice(0, i), l.slice(i + 1)]; }));
  const pid = Number(props.MainPID || 0);
  let cwd = null;
  let alive = false;
  if (pid > 0) {
    try { process.kill(pid, 0); alive = true; } catch { alive = false; }
    try { cwd = readlinkSync(`/proc/${pid}/cwd`); } catch { cwd = null; }
  }
  runningOk = props.ActiveState === "active" && alive && cwd === root;
  runningLines = [
    `ActiveState=${props.ActiveState} MainPID=${pid} alive=${alive}`,
    `cwd=${cwd} (repo=${root})`,
    `ExecStart=${props.ExecStart}`,
  ];
  if (props.ActiveState !== "active") problems.push(`running leg: service ${SERVICE} is ${props.ActiveState}, not active`);
  else if (!alive) problems.push(`running leg: MainPID ${pid} not alive`);
  else if (cwd !== root) problems.push(`running leg: service cwd ${cwd} is not the repo ${root}`);
} catch (e) {
  runningLines = [`ERROR: systemctl --user show ${SERVICE} failed (${String(e.message).split("\n")[0]})`];
  problems.push("running leg: systemd user state unreadable");
}
leg("leg 2 — running (systemd on this box)", runningLines);

// ---- Leg 3: live endpoint ----
let live = null;
try {
  const res = await fetch(`http://${host}:${port}/worlds/status`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  live = await res.json();
  leg("leg 3 — live (GET /worlds/status)", [
    `pin=${live.pin}`,
    `manifest_hash=${short(live.manifest_hash)}…`,
    `chain_head=${short(live.chain_head)}…`,
    `chain_valid=${live.chain_valid}`,
  ]);
} catch (e) {
  leg("leg 3 — live (GET /worlds/status)", [`ERROR: ${e.message}`]);
  problems.push(`live leg: /worlds/status unreachable (${e.message})`);
}

// ---- Compare ----
if (live) {
  if (live.pin !== pin) problems.push(`pin mismatch: code=${pin.slice(0, 12)} live=${String(live.pin).slice(0, 12)}`);
  if (manifestCode && live.manifest_hash !== manifestCode)
    problems.push(`manifest mismatch: code=${short(manifestCode)}… live=${short(live.manifest_hash)}…`);
  if (chainCode && live.chain_head !== chainCode)
    problems.push(`chain head mismatch: code=${short(chainCode)}… live=${short(live.chain_head)}…`);
  if (live.chain_valid !== true) problems.push("live leg: chain does not verify on the service");
}
if (pin !== expectPin) problems.push(`expected pin ${expectPin.slice(0, 12)} but code is at ${pin.slice(0, 12)}`);

// Cross-check disk state too: the live service reads from disk, so if the
// working tree drifted from the pin, disk != pin and the verifier must say so.
try {
  const diskManifest = manifestHashFromDisk(root);
  const diskChain = chainHeadFromDisk(root);
  if (manifestCode && diskManifest !== manifestCode) problems.push(`disk drift: working-tree manifests differ from pin ${pin.slice(0, 12)} (manifest_hash=${short(diskManifest)}…)`);
  if (chainCode && diskChain !== chainCode) problems.push(`disk drift: working-tree chain differs from pin ${pin.slice(0, 12)} (chain_head=${short(diskChain)}…)`);
} catch (e) {
  problems.push(`disk check unreadable: ${e.message}`);
}

if (problems.length) {
  console.log(`TRIFECTA FAIL pin=${pin}`);
  for (const p of problems) console.log(`  MISMATCH: ${p}`);
  process.exit(1);
}

console.log(`TRIFECTA PASS pin=${pin}`);
try {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const record = { pin, manifest_hash: manifestCode, chain_head: chainCode, verified_at: new Date().toISOString(), verifier: "worlds/trifecta/verify.js" };
  writeFileSync(join(configDir, "last-good-pin.json"), JSON.stringify(record, null, 2) + "\n");
  console.log(`last good pin recorded: ${join(configDir, "last-good-pin.json")}`);
} catch (e) {
  console.log(`note: could not record last good pin (${e.message}) — PASS stands, rollback will need --pin`);
}
process.exit(0);
