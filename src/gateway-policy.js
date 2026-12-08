// The execution gateway: every MCP tools/call is checked by the mesh-policy evaluator
// before it runs. The evaluator is the Rust one from Meshtool/mesh-heartbeat, compiled
// to WebAssembly and vendored in vendor/mesh-policy (not a port of it).
//
// MESH_POLICY_MODE (read per call):
//   unset / "observe"  evaluate, log one [mesh-policy] line, never change the call.
//   "enforce"          run the call only if the evaluator says "execute"; otherwise
//                      403 policy_denied. An evaluator that can't answer is a 503
//                      policy_unavailable: enforcement fails closed.
//   "off"              skip it.
//   anything else      503 policy_mode_misconfigured on every call (a typo must not
//                      quietly turn enforcement off).
// MESH_POLICY_STAGE: the furthest stage runtime agents may reach: "execute" (default),
// "propose" or "observe". It is server config, so an agent can't promote itself; at
// "propose", enforce mode holds every call as a proposal.
//
// What the gateway stamps, never the caller: tenant, subject and roles come from the
// verified grant; the stage, the policy and the tool registry are server-side; origin
// is the calling agent. Arguments are reduced to a digest; their content is never
// sent to the evaluator or written to a log.
import { createHash } from "node:crypto";
import { env, VERSION } from "./config.js";
import { HttpError, newId, parseJson } from "./util.js";
import WASM_BASE64 from "../vendor/mesh-policy/wasm.js";
import MANIFEST from "../vendor/mesh-policy/manifest.json";
import RUNTIME_POLICY from "./gateway-policy.json";

export const MODES = ["observe", "enforce", "off"];
export const STAGES = ["execute", "propose", "observe"];
const TOOL_ID = RUNTIME_POLICY.tool.id;
const TOOL_VERSION = RUNTIME_POLICY.tool.version;
// A version pin, not a build digest: the tools run in this process, so the pin names
// the runtime release that registered them.
const TOOL_DIGEST = "sha256:" + createHash("sha256").update(`creator-os-runtime@${VERSION}`).digest("hex");
const DATA_TAGS = [...new Set(RUNTIME_POLICY.tool.actions.flatMap((a) => [...(a.reads || []), ...(a.writes || [])]))];

export function policyMode(e = env) {
  const m = (e.MESH_POLICY_MODE ?? "observe").trim().toLowerCase() || "observe";
  if (!MODES.includes(m)) throw new HttpError(503, "policy_mode_misconfigured");
  return m;
}

export function policyStage(e = env) {
  const s = (e.MESH_POLICY_STAGE ?? "execute").trim().toLowerCase() || "execute";
  if (!STAGES.includes(s)) throw new HttpError(503, "policy_mode_misconfigured");
  return s;
}

// ---- the evaluator --------------------------------------------------------------
let engine = null; // { exports, memory } once loaded; reset after any trap.

function loadEngine() {
  const bytes = Buffer.from(WASM_BASE64, "base64");
  const sha = createHash("sha256").update(bytes).digest("hex");
  if (sha !== MANIFEST.sha256 || bytes.length !== MANIFEST.bytes)
    throw new Error(`vendored evaluator does not match its manifest (${sha})`);
  let memory;
  const view = () => new DataView(memory.buffer);
  const wasi = {
    // Seeds the evaluator's hash maps. Real entropy: a predictable seed invites collisions.
    random_get: (p, len) => {
      for (let o = 0; o < len; o += 65536) crypto.getRandomValues(new Uint8Array(memory.buffer, p + o, Math.min(65536, len - o)));
      return 0;
    },
    environ_sizes_get: (count, size) => (view().setUint32(count, 0, true), view().setUint32(size, 0, true), 0),
    environ_get: () => 0,
    // Only a panic message is ever written; keep it for the error, never the request.
    fd_write: (fd, iovs, n, written) => {
      let total = 0;
      for (let i = 0; i < n; i++) total += view().getUint32(iovs + 8 * i + 4, true);
      view().setUint32(written, total, true);
      return 0;
    },
    proc_exit: (code) => { throw new Error(`evaluator exited (${code})`); },
  };
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), { wasi_snapshot_preview1: wasi });
  memory = instance.exports.memory;
  return { exports: instance.exports, memory };
}

/** Evaluate one request with the vendored evaluator. Throws if it can't answer. */
export function evaluateRaw(request) {
  engine ??= loadEngine();
  const { exports: x, memory } = engine;
  const input = new TextEncoder().encode(JSON.stringify(request));
  let out;
  try {
    const p = x.mp_alloc(input.length);
    new Uint8Array(memory.buffer, p, input.length).set(input);
    const packed = x.mp_evaluate(p, input.length);
    x.mp_free(p, input.length);
    const ptr = Number(packed >> 32n), len = Number(packed & 0xffffffffn);
    out = new TextDecoder().decode(new Uint8Array(memory.buffer, ptr, len));
    x.mp_free(ptr, len);
  } catch (err) {
    engine = null; // a trapped instance is not reused
    throw err;
  }
  const res = JSON.parse(out);
  if (res?.ok !== true || !res.evaluation?.disposition) throw new Error(`evaluator refused the request: ${res?.error ?? "no evaluation"}`);
  return res.evaluation;
}

// ---- envelope, registry and policy for one MCP call --------------------------------
const sha256 = (s) => createHash("sha256").update(s).digest("hex");
// Key order must not change the digest: an approval is bound to it.
const canonical = (v) =>
  Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`
  : JSON.stringify(v ?? null);

/** The registry action an MCP call maps to: live and dry-run deploys are different actions. */
export function actionFor(tool, args = {}) {
  if ((tool === "cog_execute" || tool === "deploy_worker") && args.confirm !== true) return `${tool}.dry_run`;
  return tool;
}

const INTENT = (action) => {
  const a = RUNTIME_POLICY.tool.actions.find((x) => x.name === action);
  const rule = a && RUNTIME_POLICY.policy.rules.find((r) => r.tools.includes(`${TOOL_ID}:${action}`));
  return rule?.intents[0] ?? "unknown"; // unknown parses as the worst verb: fail closed
};

/** Everything the evaluator needs for one call. `auth` is verifyGrant's result. */
export function buildRequest({ tool, args, auth, eventId, now = new Date(), stage = "execute" }) {
  const action = actionFor(tool, args);
  const a = RUNTIME_POLICY.tool.actions.find((x) => x.name === action);
  const tenantId = String(auth.tenant.id);
  const sub = String(auth.row.sub);
  const caps = parseJson(auth.row.caps) || [];
  const expMs = Number(auth.row.exp) * 1000;
  const envelope = {
    schemaVersion: "1",
    eventId,
    correlationId: eventId,
    tenantId,
    subjectId: sub,
    intent: INTENT(action),
    tool: { id: TOOL_ID, version: TOOL_VERSION, digest: TOOL_DIGEST, action },
    // A label, not an identity (the grant is the identity): always a valid agent id.
    origin: { kind: "agent", id: "g-" + sha256(String(auth.row.id)).slice(0, 16) },
    dataTags: [...new Set([...(a?.reads || []), ...(a?.writes || [])])],
    argumentsDigest: "sha256:" + sha256(canonical(args ?? {})),
    policyVersion: RUNTIME_POLICY.policy.version,
    idempotencyKey: eventId,
    mode: "execute",
  };
  const identity = {
    id: sub,
    tenantId,
    kind: "agent",
    roles: [...caps.map((c) => `cap:${c}`), ...(auth.row.parent ? [] : ["grant-root"])],
    trust: 0,
    allowedDataTags: DATA_TAGS,
    principal: `grant:${auth.row.id}`,
    credentialExpiresAt: new Date(Number.isFinite(expMs) ? expMs : 0).toISOString(),
    stage,
  };
  return {
    envelope,
    policy: { ...RUNTIME_POLICY.policy, tenantId },
    registry: {
      identities: [identity],
      tools: [{ ...RUNTIME_POLICY.tool, digest: TOOL_DIGEST }],
    },
    approvals: [],
    consents: [],
    usage: {},
    now: now.toISOString(),
  };
}

// ---- the gate ----------------------------------------------------------------------
const log = (line) => console.log("[mesh-policy] " + JSON.stringify(line));

/**
 * Check one MCP tools/call before it runs. Returns the evaluation (or null when off or
 * when observe mode could not evaluate). Throws HttpError only in enforce mode.
 */
export function gateToolCall({ tool, args, auth, receiptId }) {
  const mode = policyMode();
  if (mode === "off") return null;
  const stage = policyStage();
  const eventId = receiptId || newId("pe");
  const base = { mode, tool, tenant: auth?.tenant?.id ?? null, grant: auth?.row?.id ?? null, event: eventId, engine: MANIFEST.commit?.slice(0, 12) };
  let ev;
  try {
    ev = evaluateRaw(buildRequest({ tool, args, auth, eventId, stage }));
  } catch (err) {
    log({ ...base, error: "policy_unavailable", detail: String(err?.message || err).slice(0, 200) });
    if (mode === "enforce") throw new HttpError(503, "policy_unavailable");
    return null;
  }
  const verdict = { disposition: ev.disposition, ruling: ev.ruling?.ruling, rules: ev.matchedRules, tainted: ev.tainted, reasons: ev.reasons };
  log({ ...base, ...verdict, enforced: mode === "enforce" });
  if (mode === "enforce" && ev.disposition !== "execute")
    throw new HttpError(403, "policy_denied", { disposition: ev.disposition, reasons: ev.reasons });
  return ev;
}
