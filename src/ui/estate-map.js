// Explicit locations only. Permission and old reports are not live activity.
const ESTATE_PLACES = ["Runtime", "DevDesk", "Memory", "Park", "Drydock", "Academy", "Market"];
function estateLocation(job) {
  const value = String(job?.location || "").trim();
  return ESTATE_PLACES.find(p => p.toLowerCase() === value.toLowerCase()) || "Location not reported";
}
function agentColour(agent) {
  let hash = 0;
  for (const c of String(agent)) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  return ["var(--accent)", "var(--blue)", "var(--worker)", "var(--gold)"][hash % 4];
}
function estateMap(rows) {
  const places = [...ESTATE_PLACES, "Location not reported"].sort((a, b) =>
    Number(rows.some(r => estateLocation(r.job) === b)) - Number(rows.some(r => estateLocation(r.job) === a)));
  return `<div class="estate-map" aria-label="Estate map of reported tasks">${compactList(places, place => {
    const located = rows.filter(r => estateLocation(r.job) === place);
    return `<section class="estate-place"><h3>${esc(place)}</h3><p class="note">${located.length ? located.length + " agent reports" : "No reports here"}</p><div class="estate-branches">${compactList(located, r => `<a class="estate-node" style="--agent-colour:${agentColour(r.agent)}" href="#/resume?agent=${encodeURIComponent(r.agent)}&tenant=${encodeURIComponent(r.tenant)}"><strong>● ${esc(cap(r.agent))}</strong><small>${esc(tname(r.tenant))}</small><span>${esc(r.job?.title || "No task reported")}</span><b>${esc(r.status)}</b><small>${esc(r.job?.why || r.job?.next || "Next step not reported")}</small></a>`, "place-" + place, "agents")}</div></section>`;
  }, "estate-places", "places")}</div>`;
}
