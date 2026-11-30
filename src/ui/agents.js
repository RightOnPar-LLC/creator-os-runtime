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
  // Background refresh must not remove the keyboard user's focused action.
  if (board.contains(document.activeElement)) return;
  const rows = agentRows({ jobs: R.jobs || [], grants: S.grants, events: S.events, world: S.world, query: S.q, time: now() });
  const waiting = rows.filter(r => r.job && r.job.lane === "wait").length;
  const stale = rows.filter(r => r.stale).length;
  const note = R.error ? '<div class="agent-notice" role="status">Task updates could not be refreshed. Any cards below use the last loaded handoffs; their current state is unconfirmed.</div>' : R.jobs === null ? '<p class="note" role="status">Loading task handoffs…</p>' : "";
  board.innerHTML = `<div class="agent-intro"><div><h2>Your estate at work</h2><p class="note">${rows.length} agent cards · ${waiting} reported waiting · ${stale} need a fresh update</p></div><a class="btn" href="#/resume">All handoffs</a></div>
    <p class="note">Colours identify agents. Lines show recorded locations, not confirmed running workflows. Select a node for its handoff.</p>
    <button class="btn estate-tap" type="button" id="estateTaps">Your pink taps · ${S.approvals.filter(a => (!S.world || a.tenant === S.world) && (a.status || "pending") === "pending").length} pending approvals</button>
    ${note}${estateMap(rows)}<details><summary>Task details and next steps</summary><div class="agent-grid">${rows.map((r, i) => {
      const j = r.job;
      const missing = !j || !j.next;
      const age = r.updated ? `${ago(r.updated)} ago` : "No update time";
      const lane = j ? ({wait:"Waiting on you",open:"Open",done:"Complete"}[j.lane] || "Unknown") : "Unknown";
      const href = "#/resume?agent=" + encodeURIComponent(r.agent) + "&tenant=" + encodeURIComponent(r.tenant);
      return `<article class="agent-card"><header><div><h3>${esc(cap(r.agent))}</h3><div class="workspace">${esc(tname(r.tenant) || "Workspace not recorded")}</div></div><span class="agent-state ${r.stale || (j && j.lane === "wait") ? "attention" : ""}">${esc(r.status)}</span></header>
        <dl><dt>${j && j.lane === "done" ? "Last reported task" : "Reported task"}</dt><dd>${esc(j ? j.title : "No task handoff is linked to this agent.")}</dd>
        <dt>Last report</dt><dd>${esc(lane)} · ${esc(age)}${r.stale ? " · older than 24 hours or undated" : ""}</dd>
        <div class="next ${missing ? "missing" : ""}"><dt>Next step</dt><dd>${esc(j && j.next ? j.next : j && j.lane === "done" ? "No follow-up recorded." : "Not recorded — request a fresh handoff before resuming.")}</dd></div></dl>
        <footer><span class="note">${r.grants} live access grant${r.grants === 1 ? "" : "s"} · ${r.jobs.length} recorded task${r.jobs.length === 1 ? "" : "s"}. Access does not confirm activity.</span>${j ? `<a class="btn sm" href="${esc(href)}">View handoffs</a>${j.lane !== "done" ? `<button type="button" class="btn sm go" data-agent-brief="${i}">Copy handoff</button>` : ""}` : '<a class="btn sm" href="#/grants">View access</a>'}</footer></article>`;
    }).join("") || (R.jobs !== null && !R.error ? '<div class="empty">No agents match this workspace and search.</div>' : "")}</div></details>
    <p class="note">Task reports come from Runtime handoffs. A grant is permission, not a heartbeat. Copy handoff prepares a brief for the agent; it does not start a job.</p>`;
  document.getElementById("estateTaps").onclick = () => {
    const inbox = document.querySelector(".inbox");
    inbox?.scrollIntoView({ behavior: "auto", block: "start" });
    inbox?.querySelector("button")?.focus();
  };
  board.querySelectorAll("[data-agent-brief]").forEach(button => {
    button.onclick = async () => {
      const r = rows[Number(button.dataset.agentBrief)];
      if (!r || !r.job) return;
      const fresh = r.stale || R.error ? "This handoff is stale or could not be refreshed. Verify current state before acting.\n" : "";
      try { await navigator.clipboard.writeText(fresh + resumeBrief(r.job)); button.textContent = "Copied"; }
      catch { button.textContent = "Copy failed"; }
    };
  });
}
