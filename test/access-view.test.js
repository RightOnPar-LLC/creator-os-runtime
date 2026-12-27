import { describe, test, expect, afterAll } from "bun:test";
import { req, admin, newTenant, shutdown, dbQuery } from "./harness.js";

afterAll(shutdown);

describe("access view", () => {
  test("the signed-out guide is bundled and the browser scripts parse", async () => {
    const { text } = await req("GET", "/cockpit"); // the Runtime Browser moved to /cockpit in fee1330
    expect(text).toContain("How Runtime works");
    expect(text).toContain("Read access with an agent grant");
    expect(text).toContain("Access history");
    for (const [, script] of text.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
      expect(() => new Function(script)).not.toThrow();
    }
  });

  test("owner-only pages separate elapsed grants, show recorded provenance and link authorized receipts", async () => {
    const t = await newTenant("access-workspace");
    const child = await req("POST", "/api/grants", { token: t.token, body: {
      sub: "agent:claude", caps: ["grant.read"], ttlSec: 300,
    } });
    expect(child.status).toBe(201);
    const id = child.json.id;
    const receipt = "tr_access_allowed_" + id;
    await dbQuery("INSERT INTO agents (tenant, sub, owner, sponsor) VALUES ($1, 'agent:claude', 'Operations team', 'Review lead')", [t.id]);
    await dbQuery("INSERT INTO tool_receipts (id, tenant, grant_id, tool, auth_decision, started_at) VALUES ($1, $2, $3, 'grant_list', 'authorized', now() - interval '1 minute'), ($4, $2, $3, 'grant_list', 'denied', now())", [receipt, t.id, id, "tr_access_denied_" + id]);
    const path = "/api/admin/grants?access=active&tenant=" + t.id;
    expect((await req("GET", path)).status).toBe(401);
    expect((await req("GET", path, { token: t.token })).status).toBe(401);
    const filtered = await admin("GET", path + "&search=operations&limit=1");
    expect(filtered.status).toBe(200);
    expect(filtered.json.total).toBe(1);
    expect(filtered.json.grants[0]).toMatchObject({
      id, issued_by: "tenant:root", workspace_name: "access-workspace",
      seat_owner: "Operations team", seat_sponsor: "Review lead", last_receipt_id: receipt,
      last_tool: "grant_list", last_outcome: "started",
    });
    expect(filtered.json.grants[0].last_used_at).toBeTruthy();
    const receiptPath = "/api/admin/tool-receipts?id=" + receipt;
    expect((await req("GET", receiptPath)).status).toBe(401);
    expect((await admin("GET", receiptPath)).json.receipts.map((r) => r.id)).toEqual([receipt]);
    await dbQuery("UPDATE grants SET exp = 1 WHERE id = $1", [id]);
    expect((await admin("GET", path)).json.grants.map((r) => r.id)).toEqual([t.grantId]);
    const history = await admin("GET", "/api/admin/grants?access=history&tenant=" + t.id);
    expect(history.json.total).toBe(1);
    expect(history.json.grants.map((r) => r.id)).toEqual([id]);
  });

  test("an agent reopens its own proof as HTML or JSON without changing the latest activity", async () => {
    const t = await newTenant("Handoff workspace");
    const issue = async (sub, caps) => (await req("POST", "/api/grants", { token: t.token, body: { sub, caps, ttlSec: 300 } })).json;
    const reader = await issue("agent:reader", ["ledger.read"]);
    const sibling = await issue("agent:sibling", ["ledger.read"]);
    const limited = await issue("agent:limited", ["grant.read"]);
    const get = (path, grant, headers) => req("GET", path, { token: grant.token, headers });
    const route = "/agent/access";
    expect((await req("GET", route)).status).toBe(401);
    expect((await get(route, reader)).json.proof_status).toBe("no_receipt");
    const id = "tr_handoff_" + reader.id;
    await dbQuery("INSERT INTO tool_receipts (id, tenant, grant_id, tool, auth_decision, outcome) VALUES ($1,$2,$3,'read_workspace','authorized','failed')", [id,t.id,reader.id]);
    const report = await get(route, reader);
    expect(report.status).toBe(200);
    expect(report.headers.get("cache-control")).toContain("no-store");
    expect(report.json).toMatchObject({ schema: "runtime.access.v1", workspace: { id: t.id },
      grant: { id: reader.id, holder: "agent:reader", permissions: ["ledger.read"] },
      proof_status: "recorded", latest_receipt: { id, outcome: "failed" } });
    expect(report.text).not.toContain(reader.token);
    expect(report.json.next_action).toContain("outcome and reason");
    const html = await get(route, reader, { accept: "text/html" });
    expect(html.headers.get("content-type")).toContain("text/html");
    expect(html.text).toContain("My grant and proof");
    expect(html.text).toContain("failed");
    const href = report.json.latest_receipt.href;
    expect(html.text).toContain(href);
    expect((await get(href, reader)).json.receipts.map(r => r.id)).toEqual([id]);
    expect((await get(href, sibling)).json.receipts).toEqual([]);
    const other = await newTenant("Separate handoff workspace");
    expect((await get(href, other)).json.receipts).toEqual([]);
    expect((await get(route, limited)).json).toMatchObject({ proof_status: "requires_ledger_read", latest_receipt: null });
    expect((await get(href, limited)).status).toBe(403);
    expect((await get(route + "?format=json", reader, { accept: "text/html" })).json.latest_receipt.id).toBe(id);
    const checked = await get("/api/grants/verify", reader);
    const afterCheck = (await get(route, reader)).json;
    expect(afterCheck.latest_receipt.id).toBe(checked.headers.get("x-runtime-receipt"));
    expect(afterCheck.next_action).toContain("Grant verification succeeded");
    const revoke = await admin("POST", "/api/admin/grants/" + reader.id + "/revoke", { body: { reason: "handoff finished" } });
    expect(revoke.json.revoked).toContain(reader.id);
    expect((await get(route, reader)).status).toBe(401);
    const history = (await admin("GET", "/api/admin/grants?access=history&tenant=" + t.id)).json.grants;
    const ended = history.find(g => g.id === reader.id);
    expect(ended.revoke_reason).toBe("handoff finished");
    expect(ended.revoked_at).toBeTruthy();
  });
});
