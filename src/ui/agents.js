// Member-facing lists start small; disclosure state is local to this view/filter.
const compactOpen = new Map();
const compactSelections = new Map();
let compactScope = "";
function compactKey(key) {
  const scope = typeof S === "undefined" ? "" : JSON.stringify([S.signed, S.view, S.world, S.q,
    typeof R === "undefined" ? "" : R.agent, typeof R === "undefined" ? "" : R.tenant]);
  if (scope !== compactScope) { compactOpen.clear(); compactSelections.clear(); compactScope = scope; }
  return String(key);
}
function revealSelection(key, identity, hidden) {
  key = compactKey(key);
  if (compactSelections.get(key) !== identity) {
    if (hidden) compactOpen.set(key, true);
    compactSelections.set(key, identity);
  }
}
function compactDetails(key, label, content) {
  key = compactKey(key);
  return `<details class="compact-more" data-disclosure="${esc(key)}"${compactOpen.get(key) ? " open" : ""}><summary>${esc(label)}</summary><div class="compact-rest">${content}</div></details>`;
}
function compactList(items, render, key, label = "items") {
  return items.slice(0, 4).map(render).join("") + (items.length > 4
    ? compactDetails(key, `See ${items.length - 4} more ${label}`, items.slice(4).map((item, i) => render(item, i + 4)).join("")) : "");
}
function compactTable(items, render, key, headings) {
  const table = rows => `<div class="tblwrap"><table class="t"><thead><tr>${headings}</tr></thead><tbody>${rows.map(render).join("")}</tbody></table></div>`;
  return table(items.slice(0, 4)) + (items.length > 4 ? compactDetails(key, `See ${items.length - 4} more records`, table(items.slice(4))) : "");
}
function replaceUI(element, html, afterRender) {
  if (!element) return;
  const active = document.activeElement;
  const attribute = element.contains(active) && ["id", "data-ap", "data-w", "data-a", "data-agent-brief", "href"].find(a => active.hasAttribute(a));
  const value = attribute && active.getAttribute(attribute);
  const approval = attribute === "id" && ["apOk", "apNo"].includes(value);
  const request = approval && element.querySelector('[data-ap][aria-current="true"]')?.dataset.ap;
  const summaryKey = element.contains(active) && active.tagName === "SUMMARY" && active.parentElement.dataset.disclosure;
  element.innerHTML = html;
  afterRender?.();
  const focus = attribute ? [...element.querySelectorAll(`[${attribute}]`)].find(e => e.getAttribute(attribute) === value)
    : summaryKey ? [...element.querySelectorAll("details[data-disclosure]")].find(d => d.dataset.disclosure === summaryKey)?.querySelector("summary") : null;
  if (!approval || request === element.querySelector('[data-ap][aria-current="true"]')?.dataset.ap) focus?.focus({ preventScroll: true });
}
if (typeof document !== "undefined") document.addEventListener("toggle", event => {
  const d = event.target;
  if (d.isConnected && d.matches?.("details[data-disclosure]")) compactOpen.set(d.dataset.disclosure, d.open);
}, true);

// Read-only projection. Grants prove permission, not that an agent is running.
function agentRows({ jobs = [], grants = [], events = [], world = "", query = "", time = Date.now() }) {
  const rows = new Map();
  const name = value => String(value || "unassigned").replace(/^(agent|product|worker):/, "").toLowerCase();
  const stamp = value => { const n = typeof value === "number" || /^\d+$/.test(String(value)) ? Number(value) : Date.parse(value); return Number.isFinite(n) && n > 0 ? n : 0; };
  const row = (agent, tenant) => {
    const key = JSON.stringify([name(agent), String(tenant || "")]);
    if (!rows.has(key)) rows.set(key, { key, agent: name(agent), tenant: String(tenant || ""), jobs: [], grants: 0, eventAt: 0 });
    return rows.get(key);
  };
  for (const j of jobs) {
    if (j.agent === "you" || (world && j.tenant !== world)) continue;
    row(j.agent, j.tenant).jobs.push(j);
  }
  for (const g of grants) {
    if (!/^(agent|product|worker):/.test(g.sub || "") || g.status !== "active" || +g.exp * 1000 <= time || (world && g.tenant !== world)) continue;
    row(g.sub, g.tenant).grants++;
  }
  for (const e of events) {
    const key = JSON.stringify([name(e.actor), String(e.tenant || "")]);
    const r = rows.get(key);
    if (r) r.eventAt = Math.max(r.eventAt, stamp(e.ts));
  }
  return [...rows.values()].map(r => {
    r.jobs.sort((a, b) => (a.lane === "done") - (b.lane === "done") || stamp(b.at) - stamp(a.at));
    r.job = r.jobs[0] || null;
    r.updated = r.job ? stamp(r.job.at) : 0;
    r.stale = !!r.job && r.job.lane !== "done" && (!r.updated || time - r.updated > 86400000);
    r.status = !r.job ? "No task reported" : r.stale ? "Needs fresh update" : r.job.reportedStatus === "blocked" ? "Stuck" : r.job.lane === "wait" ? "Waiting on you" : r.job.lane === "done" ? "Reported complete" : "Open task";
    return r;
  }).filter(r => !query || JSON.stringify([r.agent, r.tenant, r.jobs, r.status]).toLowerCase().includes(query.toLowerCase()))
    .sort((a, b) => a.agent.localeCompare(b.agent) || a.tenant.localeCompare(b.tenant));
}

function renderAgentBoard() {
  const board = document.getElementById("agentBoard");
  if (!board || !S.signed || S.view !== "") return;
  const rows = agentRows({ jobs: R.jobs || [], grants: S.grants, events: S.events, world: S.world, query: S.q, time: now() });
  const waiting = rows.filter(r => r.job && r.job.lane === "wait").length;
  const stale = rows.filter(r => r.stale).length;
  const note = R.error ? '<div class="agent-notice" role="status">Task updates could not be refreshed. Any cards below use the last loaded handoffs; their current state is unconfirmed.</div>' : R.jobs === null ? '<p class="note" role="status">Loading task handoffs…</p>' : "";
  replaceUI(board, `<div class="agent-intro"><div><h2>Saved agent updates</h2><p class="note">${rows.length} agents · ${waiting} waiting · ${stale} need an update</p></div><a class="btn" href="#/resume">All task updates</a></div>
    <p class="note">These are saved reports. Select an agent to see its task and next step.</p>
    <button class="btn estate-tap" type="button" id="estateTaps">Your pink taps · ${S.approvals.filter(a => (!S.world || a.tenant === S.world) && (a.status || "pending") === "pending").length} pending approvals</button>
    ${note}${estateMap(rows)}${compactDetails("agent-details", "Task details and next steps", `<div class="agent-grid">${compactList(rows, (r, i) => {
      const j = r.job;
      const missing = !j || !j.next;
      const age = r.updated ? `${ago(r.updated)} ago` : "No update time";
      const lane = j ? ({wait:"Waiting on you",open:"Open",done:"Complete"}[j.lane] || "Unknown") : "Unknown";
      const href = "#/resume?agent=" + encodeURIComponent(r.agent) + "&tenant=" + encodeURIComponent(r.tenant);
      return `<article class="agent-card"><header><div><h3>${esc(cap(r.agent))}</h3><div class="workspace">${esc(tname(r.tenant) || "Workspace not recorded")}</div></div><span class="agent-state ${r.stale || (j && j.lane === "wait") ? "attention" : ""}">${esc(r.status)}</span></header>
        <dl><dt>${j && j.lane === "done" ? "Last reported task" : "Reported task"}</dt><dd>${esc(j ? j.title : "No task handoff is linked to this agent.")}</dd>
        <dt>Last report</dt><dd>${esc(lane)} · ${esc(age)}${r.stale ? " · older than 24 hours or undated" : ""}</dd>
        <div class="next ${missing ? "missing" : ""}"><dt>Next step</dt><dd>${esc(j && j.next ? j.next : j && j.lane === "done" ? "No follow-up recorded." : "Not recorded — request a fresh handoff before resuming.")}</dd></div></dl>
        <footer><span class="note">${r.jobs.length} saved task${r.jobs.length === 1 ? "" : "s"}</span>${j ? `<a class="btn sm" href="${esc(href)}">View task updates</a>${j.lane !== "done" ? `<button type="button" class="btn sm go" data-agent-brief="${esc(r.key)}">Copy next step</button>` : ""}` : '<a class="btn sm" href="#/grants">View access</a>'}</footer></article>`;
    }, "agent-cards", "agents") || (R.jobs !== null && !R.error ? '<div class="empty">No agents match this workspace and search.</div>' : "")}</div>`)}
    <p class="note">Copying a next step prepares instructions. It does not start work.</p>`);
  document.getElementById("estateTaps").onclick = () => {
    const inbox = document.querySelector(".inbox");
    inbox?.scrollIntoView({ behavior: "auto", block: "start" });
    inbox?.querySelector("button")?.focus();
  };
  board.querySelectorAll("[data-agent-brief]").forEach(button => {
    button.onclick = async () => {
      const r = agentRows({jobs:R.jobs || [],grants:S.grants,world:S.world,query:S.q,time:now()}).find(r => r.key === button.dataset.agentBrief);
      if (!S.signed || !r?.job || r.job.lane === "done") return;
      const fresh = r.stale || R.error ? "This handoff is stale or could not be refreshed. Verify current state before acting.\n" : "";
      try { await navigator.clipboard.writeText(fresh + resumeBrief(r.job)); button.textContent = "Copied"; }
      catch { button.textContent = "Copy failed"; }
    };
  });
}
