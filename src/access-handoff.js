import { escapeHtml, parseJson } from "./util.js";
import { remainingBudget } from "./policy.js";
import { sql } from "./db.js";

// This is a read of the presented grant. Reading this page must not displace
// the tool invocation the agent is coming back to inspect.
export async function accessHandoff({ row, tenant }) {
  const caps = parseJson(row.caps);
  const canRead = caps.includes("ledger.read");
  const [receipt] = canRead ? await sql`SELECT id, tool, started_at, finished_at, auth_decision, outcome
    FROM tool_receipts WHERE tenant = ${tenant.id} AND grant_id = ${row.id}
    ORDER BY started_at DESC, id DESC LIMIT 1` : [];
  const proof = receipt ? { ...receipt, href: "/api/tool-receipts?id=" + encodeURIComponent(receipt.id) } : null;
  const next = nextAction(canRead, proof);
  return {
    schema: "runtime.access.v1", observed_at: new Date().toISOString(),
    workspace: { id: tenant.id, name: tenant.name },
    grant: { id: row.id, holder: row.sub, status: row.status, expires_at: new Date(Number(row.exp) * 1000).toISOString(),
      permissions: caps, scope: parseJson(row.scope), constraints: parseJson(row.constraints), remaining: remainingBudget(row) },
    proof_status: !canRead ? "requires_ledger_read" : proof ? "recorded" : "no_receipt",
    latest_receipt: proof, next_action: next,
  };
}

function nextAction(canRead, proof) {
  if (!canRead) return "Ask the workspace owner to check the receipt.";
  if (!proof) return "No invocation is recorded for this grant. Check the assigned task before acting.";
  switch (proof.outcome) {
    case "pending_approval": return "Open the receipt and wait for the owner’s decision.";
    case "pending_settlement": return "Check settlement on this receipt before another payment attempt.";
    case "unknown":
    case "started": return "Reopen this receipt to establish the outcome before retrying the operation.";
    case "failed":
    case "denied":
    case "not_run": return "Read the recorded outcome and reason before choosing another action.";
    case "succeeded":
      if (proof.tool === "GET /api/grants/verify") return "Grant verification succeeded. Check the assigned task for its own execution receipt.";
  }
  return "Compare this receipt’s operation and outcome with the assigned task.";
}

export function handoffHtml(h) {
  const field = (label, value) => `<dt>${label}</dt><dd>${escapeHtml(value)}</dd>`;
  const g = h.grant, r = h.latest_receipt;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>My grant and proof · MeshTool Runtime</title>
    <style>body{font:1rem/1.5 system-ui,sans-serif;max-width:46rem;margin:auto;padding:1rem;color:#eff4f2;background:#121819}h2{margin-top:1.6em}dt{font-weight:650}dd{margin:0 0 .6em;overflow-wrap:anywhere}a{color:#87efde}pre{white-space:pre-wrap;overflow-wrap:anywhere}</style>
    <main><h1>My grant and proof</h1><dl>${field("Workspace",h.workspace.name)}${field("Workspace ID",h.workspace.id)}
    ${field("Grant",g.id)}${field("Holder",g.holder)}${field("Access",g.status)}${field("Expires (UTC)",g.expires_at)}
    ${field("Checked at (UTC)",h.observed_at)}</dl><h2>Permissions</h2><ul>${g.permissions.map(c => "<li>"+escapeHtml(c)+"</li>").join("")}</ul>
    <details><summary>Scope, constraints and remaining limits</summary><pre>${escapeHtml(JSON.stringify({scope:g.scope,constraints:g.constraints,remaining:g.remaining},null,2))}</pre></details>
    <h2>Latest recorded activity</h2>${r ? `<dl>${field("Operation",r.tool)}${field("Authorization",r.auth_decision)}
    ${field("Outcome",r.outcome)}${field("Started (UTC)",new Date(r.started_at).toISOString())}</dl>
    <a href="${escapeHtml(r.href)}">Open receipt ${escapeHtml(r.id)}</a>` : `<p>${h.proof_status === "no_receipt" ? "No receipt recorded." : "Reading receipts requires ledger.read."}</p>`}
    <h2>Next action</h2><p>${escapeHtml(h.next_action)}</p>
    <a href="/agent/access?format=json">Read this handoff as JSON</a></main></html>`;
}
