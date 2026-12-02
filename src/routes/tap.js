// Routes: the Tap Tray (DevDesk #236) — the owner's one screen of things that need a tap.
//
//   GET  /tap                    the page. Public shell with NO data in it: this repo is public, so the
//                                tray's items never live in the bundle. Signed out it only offers sign-in.
//   GET  /tap/signature.js       the estate signature (orb, lit word, lava, lens), same-origin, byte-for-byte
//   GET  /api/admin/tap          the tray, owner only: what an agent last wrote to the `_tap` doc
//   PUT  /api/admin/tap          replace the tray, owner only (the Desk Runner writes it from DevDesk + GitHub)
//   POST /api/admin/tap/:id      the owner's tap on one item: a signed, private receipt, and the item is
//                                marked done. The tap records the decision; it does not itself merge or deploy.
//                                The agent that carries it out reads the receipt id off the item.
import { app, readJsonBody, requireAdmin } from "../http.js";
import { publicBaseUrl } from "../oauth.js";
import { HttpError } from "../util.js";
import { recordEvent, sql } from "../db.js";
import { issueReceipt } from "../receipts.js";
import { PAGE_HEADERS, TAP_PAGE, TAP_SIGNATURE } from "../ui/pages.js";

export const TAP_DOC = "_tap"; // a leading underscore keeps it out of /docs
const KINDS = new Set(["due", "ready", "pick", "ask"]);
const STATES = new Set(["ok", "wait", "off", "bad"]);
const MAX_ITEMS = 60, MAX_ROWS = 40, MAX_BYTES = 120000;
const str = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
// Links leave the page only to GitHub or to the estate's own hosts.
const safeUrl = (v) => {
  try {
    const u = new URL(String(v || ""));
    return u.protocol === "https:" && (u.hostname === "github.com" || u.hostname === "meshtool.ai" || u.hostname.endsWith(".meshtool.ai")) ? u.href : "";
  } catch { return ""; }
};
const row = (r) => ({ title: str(r?.title, 160), sub: str(r?.sub, 200), state: STATES.has(r?.state) ? r.state : "off", status: str(r?.status, 60) });
const rows = (list) => (Array.isArray(list) ? list.slice(0, MAX_ROWS).map(row).filter((r) => r.title) : []);

// One shape in, one shape out: whatever an agent sends is cut down to this, so the page never has to guess.
export function cleanTray(body) {
  const seen = new Set();
  const items = (Array.isArray(body?.items) ? body.items : []).slice(0, MAX_ITEMS).map((x) => {
    const id = str(x?.id, 60);
    if (!/^[a-z0-9][a-z0-9._-]{0,59}$/.test(id) || seen.has(id) || !KINDS.has(x?.kind)) return null;
    seen.add(id);
    const done = x?.done && typeof x.done === "object" ? { at: str(x.done.at, 40), receipt: str(x.done.receipt, 80) } : null;
    return { id, kind: x.kind, label: str(x.label, 40), tag: str(x.tag, 80), cta: str(x.cta, 40), title: str(x.title, 200), text: str(x.text, 600), src: str(x.src, 60), url: safeUrl(x.url), done };
  }).filter((x) => x && x.title);
  const hull = (Array.isArray(body?.hull) ? body.hull : []).slice(0, 12).map((m) => ({
    name: str(m?.name, 60), role: str(m?.role, 100), state: STATES.has(m?.state) ? m.state : "off", status: str(m?.status, 60), lines: str(m?.lines, 400),
  })).filter((m) => m.name);
  return { updated: str(body?.updated, 40), items, hull, threats: rows(body?.threats), feeds: rows(body?.feeds), parked: rows(body?.parked) };
}

async function readTray() {
  const r = await sql`SELECT content FROM docs WHERE name = ${TAP_DOC}`;
  if (!r.length) return cleanTray({});
  try { return cleanTray(JSON.parse(r[0].content)); } catch { return cleanTray({}); }
}
const writeTray = (tray) =>
  sql`INSERT INTO docs (name, content, updated_at) VALUES (${TAP_DOC}, ${JSON.stringify(tray)}, now())
      ON CONFLICT (name) DO UPDATE SET content = EXCLUDED.content, updated_at = now()`;

const html = (e) => {
  for (const [k, v] of Object.entries(PAGE_HEADERS)) e.header(k, v);
  return e.html(TAP_PAGE);
};
app.get("/tap", html);
app.get("/tap/signature.js", (e) =>
  e.body(TAP_SIGNATURE, 200, { "content-type": "application/javascript; charset=utf-8", "cache-control": "public, max-age=300", "x-content-type-options": "nosniff" }));

app.get("/api/admin/tap", requireAdmin, async (e) => e.json(await readTray(), 200, { "cache-control": "no-store" }));

app.put("/api/admin/tap", requireAdmin, async (e) => {
  const raw = await e.req.text();
  if (Buffer.byteLength(raw) > MAX_BYTES) throw new HttpError(413, "tray_too_large", { max: MAX_BYTES });
  let body;
  try { body = JSON.parse(raw); } catch { throw new HttpError(400, "bad_json"); }
  const tray = cleanTray(body);
  // A tap already given stays given: a rewrite cannot quietly un-tap or re-open an item.
  const before = new Map((await readTray()).items.filter((x) => x.done).map((x) => [x.id, x.done]));
  for (const x of tray.items) x.done = before.get(x.id) || null;
  if (!tray.updated) tray.updated = new Date().toISOString();
  await writeTray(tray);
  await recordEvent("tap.tray.written", { items: tray.items.length }, null, "admin");
  return e.json({ ok: true, items: tray.items.length, open: tray.items.filter((x) => !x.done).length });
});

app.post("/api/admin/tap/:id", requireAdmin, async (e) => {
  const id = e.req.param("id");
  const tray = await readTray();
  const item = tray.items.find((x) => x.id === id);
  if (!item) throw new HttpError(404, "tap_item_not_found");
  if (item.done) throw new HttpError(409, "already_tapped", { receipt: item.done.receipt });
  const out = await issueReceipt({
    kind: "owner.tap",
    subject: `tap:${id}`,
    result: { title: item.title, action: item.cta, kind: item.kind, source: item.src, url: item.url || null },
    evidence: [],
    isPublic: false,
    issuer: publicBaseUrl(e),
  });
  item.done = { at: new Date().toISOString(), receipt: out.receipt.id };
  await writeTray(tray);
  await recordEvent("owner.tap", { item: id, receipt: out.receipt.id, seq: out.receipt.seq }, null, "admin");
  return e.json({ ok: true, item: id, receipt: out.receipt.id, seq: out.receipt.seq, at: item.done.at }, 201);
});
