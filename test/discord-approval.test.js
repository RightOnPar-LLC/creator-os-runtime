import { expect, test, afterAll } from "bun:test";
import { req, shutdown, newTenant } from "./harness.js";
afterAll(shutdown);
test("DevDesk ledger job issues one private signed receipt across two callbacks", async () => {
  const tenant = await newTenant("discord-approval", "pro");
  const job = crypto.randomUUID(),
    ticket = "a".repeat(64),
    path = "/api/devdesk/receipt-check";
  expect((await req("POST", path, { body: { job, ticket } })).status).toBe(401);
  expect(
    (await req("POST", path, { token: tenant.token, body: { job, ticket } }))
      .status,
  ).toBe(403);
  const child = await req("POST", "/api/grants", {
    token: tenant.token,
    body: {
      sub: "product:devdesk",
      caps: ["ledger.read"],
      budget: { usd_cents: 0, calls: 8, deploys: 0 },
    },
  });
  expect(child.status).toBe(201);
  const before = globalThis.fetch,
    proofs = [];
  try {
    globalThis.fetch = async (url, init) => {
      if (
        String(url) ===
        "https://devdesk.meshtool.ai/runtime-approvals/" + job + "/report"
      ) {
        expect(init.headers.authorization).toBe("Bearer " + ticket);
        proofs.push(JSON.parse(init.body));
        return Response.json({ request_id: "4" });
      }
      return before(url, init);
    };
    for (let i = 0; i < 2; i++) {
      const result = await req("POST", path, {
        token: child.json.token,
        body: { job, ticket },
      });
      expect(result.status).toBe(200);
    }
    expect(proofs).toHaveLength(2);
    expect(proofs[0].receipt.subject).toBe(job);
    expect(proofs[0].receipt.tenant).toBe(tenant.id);
    expect(proofs[0].receipt.id).toBe(proofs[1].receipt.id);
    expect(
      (await req("POST", "/api/receipts/verify", { body: proofs[0] })).json
        .valid,
    ).toBe(true);
    expect(
      (await req("GET", "/api/receipts/" + proofs[0].receipt.id)).status,
    ).toBe(404);
  } finally {
    globalThis.fetch = before;
  }
});
