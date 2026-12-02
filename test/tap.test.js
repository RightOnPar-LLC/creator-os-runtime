// The Tap Tray (routes/tap.js, DevDesk #236): the owner's one screen of things that need a tap.
// Own file, own bun process (test/run.mjs): the harness boots a whole runtime when it is imported.
import { describe, test, expect, afterAll } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { req, admin, shutdown, dbQuery } from "./harness.js";

afterAll(shutdown);

const TRAY = {
  items: [
    { id: "grant-63", kind: "due", label: "Grant", tag: "DEADLINE", cta: "TAP: spend it", title: "Spend the grant", text: "Runs out tomorrow.", src: "DevDesk #230" },
    { id: "pr-147", kind: "ready", label: "Backup #147", tag: "READY", cta: "TAP: merge", title: "Merge the backup puller", text: "Tested.", src: "DevDesk #235", url: "https://github.com/Meshtool/the-foundry/pull/147" },
    { id: "evil", kind: "ask", title: "<img src=x onerror=alert(1)>", url: "https://evil.example/x", text: "t" },
    { id: "Bad Id", kind: "ask", title: "dropped: bad id" },
    { id: "nokind", kind: "weird", title: "dropped: bad kind" },
    { id: "pr-147", kind: "ask", title: "dropped: duplicate id" },
  ],
  hull: [{ name: "box-one", role: "test box", state: "ok", status: "Online", lines: "a\nb" }],
  threats: [{ title: "Some CVE", state: "wait", status: "Unconfirmed" }],
  parked: [{ title: "Later", sub: "one day", state: "bogus", status: "#1" }],
};

describe("tap tray: the page", () => {
  test("/tap is a public shell with no tray data in it, uncached, and loads only same-origin script", async () => {
    const r = await req("GET", "/tap");
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.text).toContain('id="meshWord"');
    expect(r.text).toContain('<script src="/tap/signature.js" data-word="TAP"');
    expect(r.text).toContain("/sso/start?return=");
    expect(r.text).not.toMatch(/<script[^>]+src=["'](?:https?:)?\/\//i);
    expect(r.text).not.toMatch(/<link[^>]+href=["'](?:https?:)?\/\//i);
    expect(r.text).toContain("html,body{height:100%;overflow:hidden}"); // one screen, no scroll page
    expect((r.text.match(/innerHTML/g) || []).length).toBe(0); // tray text only ever goes in as text
    expect(r.text).not.toContain("/verify/"); // tap receipts are private: the page shows the id, it does not link a public viewer
    expect(r.text).not.toContain("Spend the grant");
  });

  test("/tap/signature.js is the estate signature, byte for byte, and reaches no other host", async () => {
    const r = await req("GET", "/tap/signature.js");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("application/javascript");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    const file = readFileSync(new URL("../src/ui/signature.js", import.meta.url));
    expect(createHash("sha256").update(file).digest("hex")).toBe("1cedca662779af8b041e0cc378c964022b5a2329a633ef198ed99c683a7b18ec");
    expect(r.text).not.toMatch(/https?:\/\//);
  });

  test("tap.meshtool.ai is a short door: / redirects to the tray on the runtime's own host", async () => {
    const r = await req("GET", "/", { headers: { "x-forwarded-host": "tap.meshtool.ai" } });
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("https://runtime.meshtool.ai/tap");
    expect((await req("GET", "/")).status).toBe(200); // every other host still gets the Runtime Browser
  });
});

describe("tap tray: the data is owner only", () => {
  test("no key, no tray: read, write and tap all refuse", async () => {
    expect((await req("GET", "/api/admin/tap")).status).toBe(401);
    expect((await req("PUT", "/api/admin/tap", { body: TRAY })).status).toBe(401);
    expect((await req("POST", "/api/admin/tap/grant-63", { body: {} })).status).toBe(401);
  });

  test("an empty runtime answers an empty tray", async () => {
    const r = await admin("GET", "/api/admin/tap");
    expect(r.status).toBe(200);
    expect(r.json.items).toEqual([]);
  });

  test("a written tray is cut to shape: bad ids, bad kinds, duplicates and outside links are dropped", async () => {
    const w = await admin("PUT", "/api/admin/tap", { body: TRAY });
    expect(w.status).toBe(200);
    expect(w.json).toMatchObject({ ok: true, items: 3, open: 3 });
    const t = (await admin("GET", "/api/admin/tap")).json;
    expect(t.items.map((x) => x.id)).toEqual(["grant-63", "pr-147", "evil"]);
    expect(t.items[1].url).toBe("https://github.com/Meshtool/the-foundry/pull/147");
    expect(t.items[2].url).toBe("");
    expect(t.parked[0].state).toBe("off");
    expect(t.hull[0].name).toBe("box-one");
    expect((await req("GET", "/docs/_tap")).status).toBe(404); // never served as a public doc
    expect((await req("GET", "/docs")).text).not.toContain("_tap");
  });

  test("a tap is sealed: signed private receipt, item marked done, and it cannot be tapped twice", async () => {
    const shown = (await admin("GET", "/api/admin/tap")).json.items.find((x) => x.id === "pr-147");
    expect(shown.rev).toMatch(/^[0-9a-f]{16}$/);
    // a tap must name what the owner saw: none, or a stale one, is refused and nothing is sealed
    expect((await admin("POST", "/api/admin/tap/pr-147", { body: {} })).json.error).toBe("item_changed");
    expect((await admin("POST", "/api/admin/tap/pr-147", { body: { rev: "0".repeat(16) } })).status).toBe(409);
    expect((await dbQuery("SELECT count(*)::int AS n FROM signed_receipts WHERE kind = 'owner.tap'")).rows[0].n).toBe(0);
    const r = await admin("POST", "/api/admin/tap/pr-147", { body: { rev: shown.rev } });
    expect(r.status).toBe(201);
    expect(r.json.receipt).toBeTruthy();
    const row = await dbQuery("SELECT kind, public, body FROM signed_receipts WHERE id = $1", [r.json.receipt]);
    expect(row.rows[0].kind).toBe("owner.tap");
    expect(row.rows[0].public).toBe(false);
    expect(row.rows[0].body).toContain("tap:pr-147");
    expect((await req("GET", `/api/receipts/${r.json.receipt}`)).status).toBe(404); // private: not readable from outside
    const t = (await admin("GET", "/api/admin/tap")).json;
    expect(t.items.find((x) => x.id === "pr-147").done.receipt).toBe(r.json.receipt);
    const again = await admin("POST", "/api/admin/tap/pr-147", { body: { rev: shown.rev } });
    expect(again.status).toBe(409);
    expect(again.json.error).toBe("already_tapped");
    expect((await admin("POST", "/api/admin/tap/nope", { body: {} })).status).toBe(404);
    expect((await admin("GET", "/api/admin/receipts/audit")).json.ok).not.toBe(false);
  });

  test("rewriting the tray cannot un-tap an item", async () => {
    await admin("PUT", "/api/admin/tap", { body: { items: TRAY.items.slice(0, 2) } });
    const t = (await admin("GET", "/api/admin/tap")).json;
    expect(t.items.find((x) => x.id === "pr-147").done).toBeTruthy();
    expect(t.items.find((x) => x.id === "grant-63").done).toBeNull();
  });

  test("an item rewritten under the same id cannot be tapped with the old view of it", async () => {
    const old = (await admin("GET", "/api/admin/tap")).json.items.find((x) => x.id === "grant-63");
    await admin("PUT", "/api/admin/tap", { body: { items: [{ ...TRAY.items[0], title: "Spend ten times the grant" }, TRAY.items[1]] } });
    const stale = await admin("POST", "/api/admin/tap/grant-63", { body: { rev: old.rev } });
    expect(stale.status).toBe(409);
    expect(stale.json.error).toBe("item_changed");
  });

  test("ten taps at once on one item seal exactly one receipt", async () => {
    const it = (await admin("GET", "/api/admin/tap")).json.items.find((x) => x.id === "grant-63");
    const res = await Promise.all(Array.from({ length: 10 }, () => admin("POST", "/api/admin/tap/grant-63", { body: { rev: it.rev } })));
    expect(res.filter((r) => r.status === 201).length).toBe(1);
    expect(res.filter((r) => r.status === 409).length).toBe(9);
    const n = await dbQuery("SELECT count(*)::int AS n FROM signed_receipts WHERE kind = 'owner.tap' AND body LIKE '%tap:grant-63%'");
    expect(n.rows[0].n).toBe(1);
  });

  test("a tray that is not JSON, or too large, is refused", async () => {
    expect((await admin("PUT", "/api/admin/tap", { raw: "{nope" })).status).toBe(400);
    expect((await admin("PUT", "/api/admin/tap", { raw: JSON.stringify({ pad: "x".repeat(130000) }) })).status).toBe(413);
  });
});
