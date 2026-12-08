// The execution gateway (src/gateway-policy.js): the vendored mesh-policy evaluator checks
// every MCP tools/call after the cap check and before the tool runs.
//
// Own file, own bun process (test/run.mjs): it boots a runtime through the harness and
// changes MESH_POLICY_MODE / MESH_POLICY_STAGE (read per call) while it runs.
import { test, expect, afterAll, afterEach, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { newTenant, req, mcp, shutdown, dbQuery } from "./harness.js";
import {
  actionFor, buildRequest, evaluateRaw, gateToolCall, policyMode, policyStage,
} from "../src/gateway-policy.js";
import { MCP_TOOLS } from "../src/mcp.js";
import WASM_BASE64 from "../vendor/mesh-policy/wasm.js";
import MANIFEST from "../vendor/mesh-policy/manifest.json";
import POLICY from "../src/gateway-policy.json";

afterAll(shutdown);
afterEach(() => { delete Bun.env.MESH_POLICY_MODE; delete Bun.env.MESH_POLICY_STAGE; });

// The cap src/routes/mcp.js checks before each tool runs (null: any valid grant).
const ROUTE_CAPS = {
  tool_receipts: "ledger.read", grant_verify: null, grant_issue: "grant.issue", grant_list: "grant.read",
  grant_revoke: "grant.issue", cog_plan: "cog.plan", cog_execute: "cog.execute", deploy_worker: "deploy.worker",
  deploy_status: "worker.status", ledger_query: "ledger.read", memory_search: "memory.read",
  memory_write: "memory.write", memory_forget: "memory.write",
};
const GATED = MCP_TOOLS.map((t) => t.name).filter((n) => n !== "guest_welcome" && n !== "runtime_health");

const auth = (caps, { sub = "agent:tester", parent = "g_parent", exp = Math.floor(Date.now() / 1000) + 3600 } = {}) =>
  ({ tenant: { id: "t_policy" }, row: { id: "g_test", sub, caps: JSON.stringify(caps), parent, exp } });
const decide = (tool, args, a, stage) => evaluateRaw(buildRequest({ tool, args, auth: a, eventId: "pe_test", stage }));

test("the vendored evaluator is the one its manifest names, with only the five WASI imports", () => {
  const bytes = Buffer.from(WASM_BASE64, "base64");
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(MANIFEST.sha256);
  expect(bytes.length).toBe(MANIFEST.bytes);
  expect(MANIFEST.dirty).toBe(false);
  const imports = WebAssembly.Module.imports(new WebAssembly.Module(bytes)).map((i) => `${i.module}.${i.name}`).sort();
  expect(imports).toEqual([
    "wasi_snapshot_preview1.environ_get", "wasi_snapshot_preview1.environ_sizes_get",
    "wasi_snapshot_preview1.fd_write", "wasi_snapshot_preview1.proc_exit", "wasi_snapshot_preview1.random_get",
  ]);
  expect(MANIFEST.imports.slice().sort()).toEqual(imports);
});

test("every gated MCP tool, live and dry run, is a registered action with exactly one rule", () => {
  expect(GATED.sort()).toEqual(Object.keys(ROUTE_CAPS).sort());
  for (const tool of GATED) for (const confirm of [false, true]) {
    const action = actionFor(tool, { confirm });
    expect(POLICY.tool.actions.some((a) => a.name === action)).toBe(true);
    expect(POLICY.policy.rules.filter((r) => r.tools.includes(`runtime.mcp:${action}`)).length).toBe(1);
  }
});

test("version 1 mirrors the route's cap checks: the cap executes, no caps is blocked", () => {
  for (const tool of GATED) for (const confirm of [false, true]) {
    const cap = ROUTE_CAPS[tool];
    const allowed = decide(tool, { confirm }, auth(cap ? [cap] : []));
    expect({ tool, confirm, d: allowed.disposition }).toEqual({ tool, confirm, d: "execute" });
    if (cap) {
      const other = Object.values(ROUTE_CAPS).find((c) => c && c !== cap);
      expect(decide(tool, { confirm }, auth([other])).disposition).toBe("blocked");
    }
  }
});

test("a dry run and a live deploy are different actions", () => {
  expect(actionFor("deploy_worker", {})).toBe("deploy_worker.dry_run");
  expect(actionFor("deploy_worker", { confirm: "true" })).toBe("deploy_worker.dry_run");
  expect(actionFor("deploy_worker", { confirm: true })).toBe("deploy_worker");
  const live = decide("deploy_worker", { confirm: true }, auth(["deploy.worker"]));
  expect(live.matchedRules).toEqual(["cap-deploy-worker-deploy"]);
});

test("the server sets tenant, roles and stage; the arguments become a digest", () => {
  const r = buildRequest({ tool: "memory_write", args: { content: "secret text", tags: ["a"] }, auth: auth(["memory.write"]), eventId: "pe_1" });
  expect(r.envelope.tenantId).toBe("t_policy");
  expect(r.policy.tenantId).toBe("t_policy");
  expect(r.registry.identities[0].roles).toEqual(["cap:memory.write"]);
  expect(r.registry.identities[0].stage).toBe("execute");
  expect(JSON.stringify(r)).not.toContain("secret text");
  const same = buildRequest({ tool: "memory_write", args: { tags: ["a"], content: "secret text" }, auth: auth(["memory.write"]), eventId: "pe_2" });
  const changed = buildRequest({ tool: "memory_write", args: { content: "other", tags: ["a"] }, auth: auth(["memory.write"]), eventId: "pe_3" });
  expect(same.envelope.argumentsDigest).toBe(r.envelope.argumentsDigest);
  expect(changed.envelope.argumentsDigest).not.toBe(r.envelope.argumentsDigest);
  expect(buildRequest({ tool: "grant_list", args: {}, auth: auth([], { parent: null }), eventId: "pe_4" }).registry.identities[0].roles)
    .toEqual(["grant-root"]);
});

test("an expired credential and a held stage are decided by the evaluator, not trusted", () => {
  expect(decide("memory_search", {}, auth(["memory.read"], { exp: 1 })).disposition).toBe("blocked");
  expect(decide("memory_search", {}, auth(["memory.read"]), "propose").disposition).toBe("proposed");
  expect(decide("memory_search", {}, auth(["memory.read"]), "observe").disposition).toBe("recorded");
});

test("mode and stage: observe by default, and a typo fails closed", () => {
  expect(policyMode({})).toBe("observe");
  expect(policyMode({ MESH_POLICY_MODE: " Enforce " })).toBe("enforce");
  expect(policyMode({ MESH_POLICY_MODE: "off" })).toBe("off");
  expect(() => policyMode({ MESH_POLICY_MODE: "enforced" })).toThrow("policy_mode_misconfigured");
  expect(policyStage({})).toBe("execute");
  expect(() => policyStage({ MESH_POLICY_STAGE: "exec" })).toThrow("policy_mode_misconfigured");
});

test("observe mode logs one closed line per call and never stops it", () => {
  const spy = spyOn(console, "log").mockImplementation(() => {});
  try {
    Bun.env.MESH_POLICY_STAGE = "propose";
    const ev = gateToolCall({ tool: "memory_write", args: { content: "do not log me" }, auth: auth(["memory.write"]), receiptId: "tr_x" });
    expect(ev.disposition).toBe("proposed");
    const lines = spy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[mesh-policy] "));
    expect(lines.length).toBe(1);
    const line = JSON.parse(lines[0].slice("[mesh-policy] ".length));
    expect(line).toMatchObject({ mode: "observe", tool: "memory_write", disposition: "proposed", enforced: false, event: "tr_x" });
    expect(lines[0]).not.toContain("do not log me");
  } finally { spy.mockRestore(); }
});

test("enforce mode: an allowed call runs, a held one is denied before it runs and the receipt says so", async () => {
  const t = await newTenant("gateway-policy", "pro");
  const child = await req("POST", "/api/grants", { token: t.token, body: {
    sub: "agent:policy-writer", ttlSec: 900, caps: ["memory.write", "memory.read"],
    budget: { usd_cents: 0, calls: 20, deploys: 0 } } });
  expect(child.status).toBe(201);
  const token = child.json.token;
  const write = (content) => mcp(token, "tools/call", { name: "memory_write", arguments: { content } });

  Bun.env.MESH_POLICY_MODE = "enforce";
  const ok = await write("allowed under enforce");
  expect(ok.json.result.isError).toBeFalsy();
  expect(ok.json.result.structuredContent.memory.id).toBeTruthy();

  Bun.env.MESH_POLICY_STAGE = "propose";
  const held = await write("held under enforce");
  expect(held.json.result.isError).toBe(true);
  const err = JSON.parse(held.json.result.content[0].text);
  expect(err.error).toBe("policy_denied");
  expect(err.detail.disposition).toBe("proposed");
  const rows = await dbQuery("SELECT count(*)::int AS n FROM memories WHERE content = $1", ["held under enforce"]);
  expect(rows.rows[0].n).toBe(0);
  const receipt = await dbQuery("SELECT outcome, reason FROM tool_receipts WHERE id = $1", [held.headers.get("x-runtime-receipt")]);
  expect(receipt.rows[0]).toEqual({ outcome: "denied", reason: "policy_denied" });

  Bun.env.MESH_POLICY_MODE = "enforce-ish";
  const typo = await write("typo");
  expect(JSON.parse(typo.json.result.content[0].text).error).toBe("policy_mode_misconfigured");

  Bun.env.MESH_POLICY_MODE = "observe";
  const observed = await write("held stage, observe mode: runs");
  expect(observed.json.result.isError).toBeFalsy();
});
