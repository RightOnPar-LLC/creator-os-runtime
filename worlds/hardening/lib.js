// Worlds on Mesh — hardening shared helpers (Phase 0, Builder B).
// One small library so all seven checks speak the same way: run a command,
// GET the loopback service, wait for health, read the service PID.
import { spawnSync } from "node:child_process";
import { get } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const here = dirname(fileURLToPath(import.meta.url));
export const root = join(here, "..", "..");
export const configDir = process.env.WORLDS_CONFIG || "/home/meshtool/.config/worlds";
export const PORT = Number(process.env.WORLDS_PORT || "18711");
export const HOST = "127.0.0.1";
export const SERVICE = "worlds-status";
export const BUN = "/usr/local/bin/bun";
// The payments module (src/payments.js) imports src/db.js, which exits
// without DATABASE_URL. The gate check runs it under Bun with a dummy URL
// that nothing listens on; validateOffer is pure and never touches the DB,
// so no connection is ever attempted. The value is a placeholder, not a
// credential — it is never used to connect.
export const DUMMY_DATABASE_URL = "postgres://worlds:worlds@127.0.0.1:5432/worlds_test";

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  return { code: r.status, stdout: r.stdout || "", stderr: r.stderr || "", error: r.error || null };
}

export function httpGet(path) {
  return new Promise((resolve) => {
    const req = get({ host: HOST, port: PORT, path, headers: {} }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", (e) => resolve({ status: 0, headers: {}, body: "", error: e.message }));
    req.setTimeout(5000, () => req.destroy(new Error("timeout")));
  });
}

export async function waitForHealth(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await httpGet("/worlds/health");
    if (r.status === 200) {
      try { return { ok: true, pin: JSON.parse(r.body).pin }; } catch { return { ok: true, pin: null }; }
    }
    await sleep(500);
  }
  return { ok: false, pin: null };
}

export function servicePid() {
  const r = run("systemctl", ["--user", "show", SERVICE, "--property=ActiveState,MainPID"]);
  const props = Object.fromEntries((r.stdout || "").split("\n").filter(Boolean).map((l) => { const i = l.indexOf("="); return [l.slice(0, i), l.slice(i + 1)]; }));
  return { active: props.ActiveState === "active", pid: Number(props.MainPID || 0), state: props.ActiveState || "unknown" };
}

export function serviceActive() {
  return servicePid().active;
}

// Each check prints exactly one of these lines and exits 0/1.
export function pass(n, name, evidence) {
  console.log(`CHECK ${n} ${name}: PASS — ${evidence}`);
}
export function fail(n, name, evidence) {
  console.log(`CHECK ${n} ${name}: FAIL — ${evidence}`);
}
