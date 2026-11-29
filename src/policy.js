// Caps, tiers, usage arithmetic, attenuation rules and the gatehouse.
import { createHash } from "crypto";
import { HttpError, nowSec, parseJson, sha256Hex } from "./util.js";
import { TEMPLATES } from "./railway.js";
import { autonomyViolation, requestedAutonomy } from "./autonomy.js";

import { meshScopeViolation } from "./mesh-policy.js";

export var CAPS = [
  "grant.issue",
  "grant.read",
  "cog.plan",
  "cog.execute",
  "deploy.worker",
  "worker.status",
  "worker.logs.read",
  "worker.restart",
  "worker.delete",
  "ledger.read",
  "tenant.read",
  "webhook.emit",
  "memory.read",
  "memory.write",
  "store.clips.read",
  "store.clips.link",
  "store.clips.edit",
  "store.clips.price",
  "store.ingest",
  "store.clips.publish",
  // 0.3.2: source-aware capabilities. code.write marks a grant that will change
  // source; lsp.* are what lsp-mcp checks for (it introspects the grant here).
  "code.write",
  "lsp.diagnose",
  "lsp.hover",
  "lsp.definition",
  "lsp.references",
  // escrow keystone: the ONE capability an escrow custodian grant carries. It is a
  // no-op marker (the custodian holds value and does nothing), present only so the
  // custodian passes the no_caps floor; a payer must hold it to open an escrow.
  "escrow.hold",
  // repo broker: scoped GitHub access via server-held credential
  "repo.read",
  "repo.diff",
  "repo.pr",
  // x402 payment jobs (staging: Base Sepolia): start, sign, reconcile one
  // fixed-price order through PayRail. A grant carrying this cap can spend
  // only through a payment job — never directly, never money-out.
  "payments.x402",
  // MeshMarket purchases (src/meshmarket.js): buy one MeshMarket capability out of this
  // grant's own budget, through a payment job. Never money-out, never another tenant's wallet.
  "payments.meshmarket",
  "mesh.call",
  // gauntlet receipts (src/gauntlet.js, DevDesk #237): report one gauntlet run; the runtime scores
  // it and signs a public receipt. Reads and writes nothing else.
  "gauntlet.report",
];
var CAP_SET = new Set(CAPS);
export var TIERS = {
  // A visitor with no prior identity (guest_welcome). Look, plan, remember in
  // its own scope, run the free probe — nothing else. Attenuated below starter:
  // one worker, a handful of probe deploys, house-credit budget, depth 1 (it has
  // no grant.issue cap, so it can never mint a child anyway). Keyed by name like
  // every tier, so its position in this map does not matter.
  guest: {
    maxWorkers: 1,
    deploysPerPeriod: 3,
    usdCents: 500,
    maxTtlSec: 3600,
    maxDepth: 1,
    maxReplicas: 1,
  },
  starter: {
    maxWorkers: 2,
    deploysPerPeriod: 20,
    usdCents: 500,
    maxTtlSec: 3600,
    maxDepth: 2,
    maxReplicas: 1,
  },
  pro: {
    maxWorkers: 10,
    deploysPerPeriod: 200,
    usdCents: 5000,
    maxTtlSec: 86400,
    maxDepth: 3,
    maxReplicas: 2,
  },
  studio: {
    maxWorkers: 40,
    deploysPerPeriod: 1000,
    usdCents: 25000,
    maxTtlSec: 604800,
    maxDepth: 4,
    maxReplicas: 3,
  },
  house: {
    maxWorkers: 500,
    deploysPerPeriod: 1e5,
    usdCents: 1e7,
    maxTtlSec: 2592000,
    maxDepth: 6,
    maxReplicas: 5,
  },
};
export var zeroUsage = () => ({
  usd_cents: 0,
  calls: 0,
  deploys: 0,
});
export var normalizeUsage = (e) => ({
  usd_cents: Math.max(0, Math.floor(+e?.usd_cents || 0)),
  calls: Math.max(0, Math.floor(+e?.calls || 0)),
  deploys: Math.max(0, Math.floor(+e?.deploys || 0)),
});
export var subtractUsage = (e, t) => ({
  usd_cents: e.usd_cents - t.usd_cents,
  calls: e.calls - t.calls,
  deploys: e.deploys - t.deploys,
});
export var addUsage = (e, t) => ({
  usd_cents: e.usd_cents + t.usd_cents,
  calls: e.calls + t.calls,
  deploys: e.deploys + t.deploys,
});
export var usageWithin = (e, t) => e.usd_cents <= t.usd_cents && e.calls <= t.calls && e.deploys <= t.deploys;
export var remainingBudget = (e) =>
  subtractUsage(
    subtractUsage(normalizeUsage(parseJson(e.budget)), normalizeUsage(parseJson(e.reserved))),
    normalizeUsage(parseJson(e.settled)),
  );
// The owner's rule (2026-10-09 UTC): a key that an AGENT hands to a sub-agent lives 24 hours at
// most. "An agent" is any issuing key that is not the tenant's own root key (depth >= 1).
// The tier's maxTtlSec still bounds what the owner's root key may issue; a child can never
// outlive its parent either way, so when a grant is up everything under it is up too.
export var AGENT_ISSUED_MAX_TTL_SEC = 86400;
// When a payment hold that asked for a time ends. `limit` is the latest end the limits allow
// at `now`: now + the tier's longest lifetime, or the payer key's end, whichever is sooner.
// The hold ends at exactly the time asked. If the limits would end it sooner (or cannot be
// read), the answer is null and the caller must refuse: a hold is never cut short. A time less
// than a minute from `now` ends later than asked: at the minute every key gets, or at the
// limit if that comes first.
export var holdExpiry = (heldUntil, now, limit) =>
  limit >= heldUntil ? Math.max(heldUntil, Math.min(limit, now + 60)) : null;
// Tours (tours.js): more time for an agent without a longer key. The owner's numbers (2026-10-09):
// one signature opens or extends a tour by at most 7 days; a tour lasts at most 30 days in all, then
// it needs opening afresh; a tour nobody has renewed for 48 hours is finished.
export var TOUR_MAX_SIGNED_SEC = 7 * 86400;
export var TOUR_MAX_TOTAL_SEC = 30 * 86400;
export var TOUR_IDLE_END_SEC = 48 * 3600;
// A renewed key's old copy may still arrive for calls already in flight; later than this it means
// a second copy of the key exists, and the tour freezes.
export var TOUR_REUSE_GRACE_SEC = 120;
// No faster than this between renewals of one tour (each one cancels a key and issues another).
export var TOUR_RENEW_MIN_GAP_SEC = 60;
// A key that a renewal replaced, presented again, is looked into (the alarm, tours.js) at most this many times
// a minute. Honest calls that were in flight at a renewal are a handful; more is somebody hammering a dead key.
export var TOUR_ALARM_MAX_PER_MIN = 10;
// An extension must add at least this much, or it is refused as being at the limit already (so a
// tour at its limit cannot be nudged a second at a time, one receipt per second).
export var TOUR_MIN_EXTEND_SEC = 3600;
export var memoryPartitions = (e) => e.memory?.partitions ?? [""];
// A scope prefix covers a partition only at a real boundary: exact match, the
// empty prefix (root wildcard), a prefix that already ends in a separator, or
// a candidate whose next character after the prefix IS a separator. A bare
// `.startsWith()` let a grant scoped to "worker:a" reach "worker:ab" (and a
// profile scoped to "product:devdesk" reach "product:devdesktop") — a
// different tenant/worker/product with no separator between them (2026-09-25 fix).
export function partitionCovers(prefix, candidate) {
  if (prefix === "" || candidate === prefix) return !0;
  if (!candidate.startsWith(prefix)) return !1;
  if (/[:/-]$/.test(prefix)) return !0;
  return /^[:/-]/.test(candidate.slice(prefix.length));
}
function clampLiveActions(asked, parent) {
  let p = Number.isInteger(+parent) && +parent >= 1 ? +parent : void 0,
    a = asked === void 0 || asked === null || asked === "" ? void 0 : Math.floor(+asked);
  if (a !== void 0 && !(a >= 1)) a = 1;
  if (p === void 0) return a;
  return a === void 0 ? p : Math.min(a, p);
}
var numberOr = (e, t) => (e === void 0 || e === null || e === "" || Number.isNaN(+e) ? t : +e);
export var clampConstraints = (e, t) => ({
  maxWorkers: Math.min(t.maxWorkers, Math.max(0, Math.floor(numberOr(e?.maxWorkers, t.maxWorkers)))),
  maxReplicas: Math.min(t.maxReplicas, Math.max(1, Math.floor(numberOr(e?.maxReplicas, t.maxReplicas)))),
  allowDelete: t.allowDelete && e?.allowDelete === !0,
  requireDryRun: e?.requireDryRun === !1 ? t.requireDryRun && !1 : !0,
  // Receipt-before-run (0.3.5). Once a parent requires a plan receipt, every grant below it does;
  // a child may turn it on, never off.
  requirePlanReceipt: t.requirePlanReceipt === !0 || e?.requirePlanReceipt === !0,
  // How many live actions (deploy, restart, delete) this grant may take; 1 = a one-use grant.
  // Absent = unlimited. A child never gets more than its parent (counted up the chain, grants.js).
  maxLiveActions: clampLiveActions(e?.maxLiveActions, t.maxLiveActions),
  // the autonomy dial (autonomy.js): omitted inherits the parent's level; an explicit
  // request is kept as asked so attenuationViolations can REFUSE a widening.
  autonomy: requestedAutonomy(e?.autonomy, t),
});
var isSubset = (e, t) => (e || []).every((a) => (t || []).includes(a));
export function attenuationViolations(e, t, a, w = {}) {
  let n = [];
  try {
    let r = TIERS[a];
    if (!r) return ["unknown_tier"];
    // 0.3.2: code.write is never issued on request alone. The issuer must carry
    // the runtime-fetched diagnostics hash (only cogExecute has one), so the
    // direct grant routes cannot mint a code.write grant with no diagnostics.
    if ((t.caps || []).includes("code.write") && !/^[0-9a-f]{64}$/.test(String(w?.codeWrite?.filesSha256 || "")))
      n.push("code_write_requires_diagnostics");
    let s = parseJson(e.caps),
      i = parseJson(e.scope),
      o = parseJson(e.constraints);
    for (let c of t.caps)
      if (!CAP_SET.has(c)) n.push(`unknown_cap:${c}`);
      else if (!s.includes(c)) n.push(`cap_not_in_parent:${c}`);
    if (t.caps.includes('mesh.call')) {
      const fault = !i.mesh && Number(e.depth) !== 0 ? 'mesh_scope_required' : meshScopeViolation(i.mesh, t.scope.mesh);
      if (fault) n.push(fault);
    }
    if (t.caps.length === 0) n.push("no_caps");
    if (t.exp > Number(e.exp)) n.push("exp_exceeds_parent");
    if (t.exp - nowSec() > r.maxTtlSec) n.push("ttl_exceeds_tier");
    if (t.exp <= nowSec()) n.push("already_expired");
    if (!isSubset(t.scope.railway?.projects, i.railway?.projects)) n.push("scope_projects_widened");
    if (!isSubset(t.scope.railway?.environments, i.railway?.environments))
      n.push("scope_environments_widened");
    let l = i.workers?.namePrefix || "";
    if (!(t.scope.workers?.namePrefix || "").startsWith(l)) n.push("scope_prefix_widened");
    if (!memoryPartitions(t.scope).every((c) => memoryPartitions(i).some((E) => partitionCovers(E, c))))
      n.push("scope_memory_widened");
    // template allow-list: a restricted parent is a ceiling — the child must be a
    // subset AND cannot drop back to wildcard (a missing list). Wildcard parent (no
    // i.templates) imposes nothing, so existing grants are unaffected.
    if (Array.isArray(i.templates) && (!Array.isArray(t.scope.templates) || !isSubset(t.scope.templates, i.templates)))
      n.push("scope_templates_widened");
    if (!usageWithin(t.budget, remainingBudget(e))) n.push("budget_exceeds_parent_remaining");
    if (t.constraints.maxWorkers > o.maxWorkers) n.push("maxWorkers_widened");
    if (t.constraints.maxReplicas > o.maxReplicas) n.push("maxReplicas_widened");
    if (t.constraints.allowDelete && !o.allowDelete) n.push("allowDelete_widened");
    if (t.constraints.requireDryRun === !1 && o.requireDryRun) n.push("requireDryRun_loosened");
    let av = autonomyViolation(t.constraints, o);
    if (av) n.push(av);
    if (t.depth !== Number(e.depth) + 1) n.push("bad_depth");
    if (t.depth > r.maxDepth) n.push("depth_exceeds_tier");
    if (e.status !== "active") n.push("parent_not_active");
    if (Number(e.exp) <= nowSec()) n.push("parent_expired");
  } catch (r) {
    n.push("policy_evaluation_error");
  }
  return n;
}
export function gatehouseEvaluate(e, t, a) {
  let n = [];
  try {
    if (!e || e.status !== "active") n.push("tenant_not_active");
    let r = TIERS[e?.tier];
    if (!r) n.push("unknown_tier");
    let s = Array.isArray(a?.grants) ? a.grants : null,
      i = Array.isArray(a?.deploys) ? a.deploys : null;
    if (!s || !i) n.push("malformed_proposal");
    if (s && s.length > 8) n.push("too_many_grants");
    if (i && i.length > 8) n.push("too_many_deploys");
    let o = parseJson(e?.allowed_targets || {});
    for (let l of s || []) {
      for (let c of l.caps || []) if (!CAP_SET.has(c)) n.push(`unknown_cap:${c}`);
      if (/money|wallet|trade|secret/i.test(JSON.stringify(l.caps || []))) n.push("forbidden_cap_family");
      if (+l.ttlSec > (r?.maxTtlSec ?? 0)) n.push("ttl_exceeds_tier");
      if (normalizeUsage(l.budget).usd_cents > (r?.usdCents ?? 0)) n.push("budget_exceeds_tier");
      for (let c of l.scope?.railway?.projects || [])
        if (!(o.railway?.projects || []).includes(c)) n.push(`target_not_allowed:${c}`);
    }
    for (let l of i || []) {
      if (!l.name || !/^[a-z0-9-]{3,48}$/.test(l.name)) n.push("bad_worker_name");
      if (l.name && !l.name.startsWith(tenantWorkerPrefix(String(e?.id || ""))))
        n.push("worker_name_missing_tenant_prefix");
      if ((+l.replicas || 1) > (r?.maxReplicas ?? 1)) n.push("replicas_exceed_tier");
      if (!l.template || !TEMPLATES[l.template]) n.push(`unknown_template:${l.template}`);
    }
    if (t && t.status !== "active") n.push("caller_grant_not_active");
    // 0.3.2 diagnostics gate. A proposal that carries source files must carry an
    // lsp.diagnose result for EXACTLY those files (hash-bound) with no error-severity
    // diagnostic before any code.write / deploy.worker grant or deploy is signed.
    // cogExecute obtains that result from lsp-mcp itself and never trusts one the
    // caller attached; this is the pure check on what it attached. Warnings pass.
    let f = Array.isArray(a?.files) ? a.files : null,
      w = (s || []).some((l) => (l.caps || []).includes("code.write")),
      d = (s || []).some((l) => (l.caps || []).includes("deploy.worker")) || (i || []).length > 0;
    if (w && !f?.length) n.push("code_write_requires_files");
    if (f?.length && (w || d)) n.push(...diagnosticsViolations(f, a.diagnostics, { codeWrite: w }));
  } catch {
    n.push("policy_evaluation_error");
  }
  return {
    ok: n.length === 0,
    reasons: n,
  };
}
export function tenantWorkerPrefix(e) {
  return `t-${sha256Hex(e).slice(0, 6)}-`;
}
// ---- source overlays (0.3.2) ----------------------------------------------------
// The same canonical form and hash lsp-mcp uses (src/session.js there), so a
// diagnostics result can be bound to the exact bytes it was computed over.
export var MAX_OVERLAY_FILES = 200;
export var MAX_OVERLAY_BYTES = 4 * 1024 * 1024;
var OVERLAY_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$|^\.[A-Za-z0-9][A-Za-z0-9._-]*$/;
export function normalizeOverlay(e) {
  if (!Array.isArray(e) || e.length === 0) throw new HttpError(400, "files_required");
  if (e.length > MAX_OVERLAY_FILES) throw new HttpError(413, "too_many_files", { max: MAX_OVERLAY_FILES });
  let t = 0,
    a = new Set(),
    n = e.map((r) => {
      if (!r || typeof r.path !== "string" || typeof r.content !== "string") throw new HttpError(400, "bad_file_entry");
      if (/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(r.content)) throw new HttpError(400, "bad_file_entry", { path: r.path, reason: "control_chars" });
      let s = r.path.replace(/\\/g, "/").replace(/^\.\//, "");
      if (!s || s.startsWith("/") || /^[a-zA-Z]:/.test(s) || s.split("/").some((i) => i === ".." || i === "" || i === "." || !OVERLAY_SEGMENT.test(i)))
        throw new HttpError(400, "bad_path", { path: r.path });
      if (a.has(s)) throw new HttpError(400, "duplicate_path", { path: s });
      a.add(s);
      t += Buffer.byteLength(r.content, "utf8");
      return { path: s, content: r.content };
    });
  if (t > MAX_OVERLAY_BYTES) throw new HttpError(413, "overlay_too_large", { max: MAX_OVERLAY_BYTES });
  return n.sort((r, s) => (r.path < s.path ? -1 : 1));
}
// Shared byte-for-byte with lsp-mcp (src/session.js overlayHash) — change both or
// neither. Length-prefixed fields make it injective (a mismatch fails closed as
// diagnostics_stale, so the two can never silently disagree).
export function overlayHash(e) {
  let t = createHash("sha256");
  t.update("overlay/v2\n");
  for (let a of e)
    t.update(`${Buffer.byteLength(a.path, "utf8")}:`).update(a.path).update(`\n${Buffer.byteLength(a.content, "utf8")}:`).update(a.content).update("\n");
  return t.digest("hex");
}
// Reasons a diagnostics result does not clear `files`: missing, computed over other
// bytes, or carrying an error. Each error is one reason with 1-based line:col and
// the first line of the message, so a refusal names the exact problem.
export function diagnosticsViolations(e, t, r = {}) {
  let a = [];
  try {
    let o = normalizeOverlay(e),
      n = overlayHash(o);
    if (!t || typeof t !== "object") return ["diagnostics_missing"];
    if (t.filesSha256 !== n) return ["diagnostics_stale"];
    let f = Array.isArray(t.files) ? t.files : [],
      d = new Set(f.filter((s) => Array.isArray(s?.diagnostics)).map((s) => s.path));
    // code.write: every file in the overlay must have been looked at by a backend;
    // a file no language server diagnosed cannot ride on a clean attestation.
    if (r.codeWrite) for (let s of o) if (!d.has(s.path)) a.push(`file_not_diagnosed:${s.path}`);
    for (let s of f)
      for (let i of Array.isArray(s.diagnostics) ? s.diagnostics : [])
        if (i && i.severity === "error")
          a.push(`diagnostic_error:${s.path}:${(+i.line | 0) + 1}:${(+i.col | 0) + 1}:${String(i.message ?? "").split("\n")[0].slice(0, 160)}`);
    if (a.length > 40) a = [...a.slice(0, 40), `diagnostic_errors_truncated:${a.length - 40}`];
  } catch (n) {
    a.push(n instanceof HttpError ? `bad_files:${n.code}` : "diagnostics_evaluation_error");
  }
  return a;
}
