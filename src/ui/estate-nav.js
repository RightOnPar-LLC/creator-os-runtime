// One way home on every runtime page (DevDesk #289, "HOME BASE EVERYWHERE"): Back, meshtool.ai, and a
// plain <details> index of every page. Mirrors meshmarket src/front-doors.js marketNav() so the estate
// reads as one place. It is a thin strip above the page's own frame, with its own scoped styles, so no
// page layout changes. Every link is on the estate. Back goes back only when the visitor came from a
// meshtool.ai page; otherwise it is a plain link home, so it works with scripts off.
export const RUNTIME_PAGES = [
  ["HOME BASE", [["Meshtool home", "https://meshtool.ai/", "meshtool.ai"]]],
  ["RUNTIME", [
    ["Welcome", "/", "/"],
    ["Cockpit", "/cockpit", "/cockpit"],
    ["The loop", "/loop", "/loop"],
    ["Card", "/card", "/card"],
    ["Invite", "/invite", "/invite"],
    ["Check a receipt", "/verify", "/verify"],
  ]],
  ["ESTATE", [
    ["Market", "https://market.meshtool.ai/", "market.meshtool.ai"],
    ["DevDesk", "https://devdesk.meshtool.ai/", "devdesk.meshtool.ai"],
    ["MCP gateway", "https://mcp.meshtool.ai/", "mcp.meshtool.ai"],
  ]],
];

const CSS = `<style id="mtn-style">
.mtn{display:flex;align-items:center;gap:10px;max-width:1480px;width:calc(100% - 56px);margin:14px auto 0;font:500 14px/1.2 "Space Grotesk",system-ui,sans-serif;position:relative;z-index:70}
.mtn a{color:var(--text,#e8e6e1);text-decoration:none}
.mtn-back,.mtn-index summary{display:flex;align-items:center;justify-content:center;min-width:40px;min-height:40px;padding:0 10px;border:1px solid var(--line,#2a2b31);border-radius:10px;cursor:pointer;list-style:none;color:var(--text,#e8e6e1)}
.mtn-index summary::-webkit-details-marker{display:none}
.mtn-home{font-weight:700;letter-spacing:.02em;color:var(--accent,#36e0c8)!important}
.mtn-index{position:relative;margin-left:auto}
.mtn-index-panel{position:absolute;top:46px;right:0;min-width:260px;max-height:70vh;overflow:auto;padding:6px 0;border:1px solid var(--line,#2a2b31);border-radius:12px;background:var(--panel,#16171c);box-shadow:0 12px 40px rgba(0,0,0,.6)}
.mtn-index-panel .g{padding:8px 12px 4px;font-size:11px;letter-spacing:.06em;color:var(--dim,#8a8a92)}
.mtn-index-panel a{display:flex;justify-content:space-between;gap:16px;padding:8px 12px;white-space:nowrap}
.mtn-index-panel a[aria-current=page]{box-shadow:inset 3px 0 0 var(--accent,#36e0c8)}
.mtn-index-panel a:hover,.mtn-back:hover,.mtn-index summary:hover{background:rgba(54,224,200,.10)}
.mtn-index-panel small{color:var(--dim,#8a8a92);font-size:11px}
.mtn a:focus-visible,.mtn summary:focus-visible{outline:2px solid var(--accent,#36e0c8);outline-offset:2px}
@media (max-width:720px){.mtn{width:calc(100% - 32px)}}
</style>`;

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

export function estateNav(current) {
  const groups = RUNTIME_PAGES.map(([g, links]) =>
    `<div class="g">${esc(g)}</div>` + links.map(([name, href, small]) =>
      `<a role="menuitem" href="${esc(href)}"${href === current ? ' aria-current="page"' : ""}>${esc(name)}<small>${esc(small)}</small></a>`).join(""),
  ).join("\n");
  return `<nav class="mtn" aria-label="MeshTool estate"><a class="mtn-back" href="https://meshtool.ai/" aria-label="Back" title="Back (or home to meshtool.ai)">&larr;</a><a class="mtn-home" href="https://meshtool.ai/" title="Home base: meshtool.ai">meshtool</a>
<details class="mtn-index" data-nav-index="1"><summary title="Every page"><span aria-hidden="true">&#9776;</span>&nbsp;Pages</summary><div class="mtn-index-panel" role="menu" aria-label="Every page">
${groups}
</div></details></nav>`;
}

// Runs in the browser. Kept as a real function so a test can read it and a typo can't hide in a string.
// Runtime pages are served with referrer-policy: no-referrer, so a move between two runtime pages leaves
// document.referrer empty. A click on a same-origin link therefore leaves a one-time marker {path, ts} in
// sessionStorage; the next page counts as "inner" only when that marker names its own path and is under
// 10 s old, and the marker is deleted on read. An outside referrer always means "entry", so a trip
// runtime -> outside site -> runtime never sends Back to the outside site. Each history entry keeps its
// verdict in history.state, so Back/Forward land on an entry that still knows what it was. Back goes back
// when the entry is "inner" or the referrer is a meshtool.ai page. Any storage error leaves a plain link home.
export function estateBackClient() {
  const b = document.querySelector(".mtn-back");
  if (!b) return;
  const KEY = "mtn-next";
  let inner = false;
  try {
    const st = history.state && typeof history.state === "object" ? history.state : {};
    if (st.mtn === "inner" || st.mtn === "entry") inner = st.mtn === "inner";
    else {
      let m = null;
      try { m = JSON.parse(sessionStorage.getItem(KEY) || "null"); } catch (_) { m = null; }
      sessionStorage.removeItem(KEY);
      const r = document.referrer ? new URL(document.referrer) : null;
      const outside = !!r && r.origin !== location.origin;
      const age = m && typeof m.ts === "number" ? Date.now() - m.ts : -1;
      inner = !outside && !!m && m.path === location.pathname && age >= 0 && age < 10000;
      history.replaceState(Object.assign({}, st, { mtn: inner ? "inner" : "entry" }), "");
    }
  } catch (_) { inner = false; /* no storage: referrer only */ }
  document.addEventListener("click", (e) => {
    try {
      const a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
      if (!a) return;
      const u = new URL(a.getAttribute("href"), location.href);
      if (u.origin !== location.origin) return;
      sessionStorage.setItem(KEY, JSON.stringify({ path: u.pathname, ts: Date.now() }));
    } catch (_) { /* no marker: the next page is an entry */ }
  }, true);
  b.addEventListener("click", (e) => {
    try {
      const r = document.referrer ? new URL(document.referrer) : null;
      const fromEstate = r && /(^|\.)meshtool\.ai$/.test(r.hostname);
      if ((fromEstate || inner) && history.length > 1) { e.preventDefault(); history.back(); }
    } catch (_) { /* plain link home */ }
  });
}

// Put the strip right after <body>. A page without exactly one <body> is returned untouched,
// so an unexpected shape never ships a half-injected page.
export function withEstateNav(html, current) {
  const at = html.indexOf("<body>");
  if (at < 0 || html.indexOf("<body>", at + 1) >= 0 || html.includes('class="mtn"')) return html;
  const head = html.indexOf("</head>");
  const strip = estateNav(current) + `\n<script>(${estateBackClient.toString()})();</script>\n`;
  const out = html.slice(0, at + 6) + "\n" + strip + html.slice(at + 6);
  return head >= 0 && head < at ? out.slice(0, head) + CSS + "\n" + out.slice(head) : out.replace("<body>", CSS + "\n<body>");
}
