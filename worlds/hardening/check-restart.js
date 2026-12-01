#!/usr/bin/env node
// Hardening check 1 — restart test (Phase 0, Builder B).
//
// Kill each worlds-owned service; it must come back on its own
// (Restart=always) and prove it with a live probe after the kill.
// Phase 0 has exactly one worlds-owned long-running service:
// worlds-status (loopback-only, systemd user unit). The kill is SIGKILL
// to the service's MainPID — the hardest kill systemd can restart from.
import { PORT, fail, httpGet, pass, servicePid, sleep, waitForHealth } from "./lib.js";

const N = 1;
const NAME = "restart";

const before = servicePid();
if (!before.active || !before.pid) {
  fail(N, NAME, `service worlds-status not active before the kill (state=${before.state})`);
  process.exit(1);
}
const beforeHealth = await httpGet("/worlds/health");
const beforePin = beforeHealth.status === 200 ? JSON.parse(beforeHealth.body).pin : null;

const t0 = Date.now();
try {
  process.kill(before.pid, "SIGKILL");
} catch (e) {
  fail(N, NAME, `could not kill pid ${before.pid}: ${e.message}`);
  process.exit(1);
}
// The process is dead; systemd Restart=always must bring it back.
await sleep(500);
const back = await waitForHealth(30000);
const secs = ((Date.now() - t0) / 1000).toFixed(1);
if (!back.ok) {
  fail(N, NAME, `killed pid ${before.pid} (SIGKILL); service did NOT come back within 30s`);
  process.exit(1);
}
const after = servicePid();
if (!after.active || !after.pid || after.pid === before.pid) {
  fail(N, NAME, `service answered health but systemd state is wrong (state=${after.state} pid=${after.pid}, old pid=${before.pid})`);
  process.exit(1);
}
if (beforePin && back.pin !== beforePin) {
  fail(N, NAME, `service came back as pid ${after.pid} but pin changed ${String(beforePin).slice(0, 12)} -> ${String(back.pin).slice(0, 12)}`);
  process.exit(1);
}
pass(N, NAME, `killed pid ${before.pid} (SIGKILL); back in ${secs}s as pid ${after.pid}; /worlds/health 200, pin ${String(back.pin).slice(0, 12)} unchanged; Restart=always held`);
process.exit(0);
