// Gauntlet receipts (src/gauntlet.js, src/routes/gauntlet.js, DevDesk #237): one public, signed,
// chained receipt per gauntlet run, scored by the runtime, never by the caller.
//
// Own file, own bun process (test/run.mjs): the harness boots a whole runtime when it is imported.
import { describe, test, expect, afterAll } from "bun:test";
import { req, admin, newTenant, shutdown } from "./harness.js";
// Imported after the harness has set the runtime's environment (config.js exits without DATABASE_URL).
const { wilsonLowerBp, scoreReport } = await import("../src/gauntlet.js");

afterAll(shutdown);

const COMMIT = "c".repeat(40);
const report = (over = {}) => ({
  product: "ring-captain",
  lane: "voice",
  run_id: "run-" + crypto.randomUUID().slice(0, 8),
  commit: COMMIT,
  cells: { total: 1000, passed: 990 },
  controls: { planted: 5, caught: 5 },
  grader: { model: "gpt-5" },
  builder: { model: "claude-opus" },
  evidence: [{ kind: "github", ref: "RightOnPar-LLC/ring-captain", sha256: "a".repeat(64) }],
  ...over,
});

async function reporter(caps = ["gauntlet.report"]) {
  const t = await newTenant("gauntlet-test", "studio");
  const r = await req("POST", "/api/grants", { token: t.token, body: { sub: "agent:gauntlet", caps, ttlSec: 600, budget: { calls: 20, usd_cents: 0, deploys: 0 } } });
  expect(r.status).toBe(201);
  return r.json.token;
}
const post = (token, body) => req("POST", "/api/gauntlet/receipts", { token, body });

describe("gauntlet: the score is the runtime's, and thin samples cannot pass", () => {
  test("Wilson lower bound in basis points", () => {
    expect(wilsonLowerBp(0, 0)).toBe(0);
    expect(wilsonLowerBp(10, 10)).toBe(7224); // 10/10 is still well under the 90% gate
    expect(wilsonLowerBp(9, 10)).toBe(5958);
    expect(wilsonLowerBp(990, 1000)).toBe(9816);
    expect(wilsonLowerBp(900, 1000)).toBe(8798); // a 90% average is NOT a pass
    expect(wilsonLowerBp(165, 165)).toBe(9772);
  });

  test("a perfect run with a missed planted failure does not pass", () => {
    const r = scoreReport(report({ controls: { planted: 5, caught: 4 } }));
    expect(r.score_bp).toBe(9816);
    expect(r.passed_gate).toBe(false);
  });

  test("refusals: no controls, grader = builder, unknown fields (no customer data), bad counts", () => {
    const code = (over) => {
      try { scoreReport(report(over)); return "ok"; } catch (e) { return e.code ?? e.message; }
    };
    expect(code({ controls: { planted: 0, caught: 0 } })).toBe("no_negative_controls");
    expect(code({ grader: { model: "claude-opus" } })).toBe("grader_is_builder");
    expect(code({ caller_phone: "+15550100" })).toBe("unknown_field");
    expect(code({ cells: { total: 10, passed: 9, transcript: "x" } })).toBe("unknown_field");
    expect(code({ cells: { total: 10, passed: 11 } })).toBe("bad_cells");
    expect(code({ cells: { total: 0, passed: 0 } })).toBe("bad_cells");
    expect(code({ cells: { total: 10.5, passed: 9 } })).toBe("bad_cells");
    expect(code({ lane: "adult" })).toBe("bad_lane");
    expect(code({ commit: "abc" })).toBe("bad_commit");
    expect(code({ controls: { planted: 2, caught: 3 } })).toBe("bad_controls");
  });
});

describe("gauntlet: receipts over HTTP", () => {
  test("needs a grant holding gauntlet.report", async () => {
    expect((await post(undefined, report())).status).toBe(401);
    const other = await reporter(["ledger.read"]);
    expect((await post(other, report())).status).toBe(403);
  });

  test("issues a PUBLIC chained receipt with the runtime's score, no tenant or grant inside", async () => {
    const token = await reporter();
    const r = await post(token, report({ cells: { total: 1000, passed: 900 } }));
    expect(r.status).toBe(201);
    expect(r.json.replayed).toBe(false);
    const rc = r.json.receipt;
    expect(rc.kind).toBe("gauntlet.run");
    expect(rc.tenant).toBe(null);
    expect(rc.grant).toBe(null);
    expect(rc.result.score_bp).toBe(8798);
    expect(rc.result.passed_gate).toBe(false);
    // Readable by anyone, and it verifies: key, signature, ledger, chain.
    const pub = await req("GET", `/api/receipts/${rc.id}`);
    expect(pub.status).toBe(200);
    const v = await req("POST", "/api/receipts/verify", { body: { id: rc.id } });
    expect(v.json.valid).toBe(true);
  });

  test("a replayed run_id returns the same receipt and issues nothing new", async () => {
    const token = await reporter();
    const body = report();
    const a = await post(token, body);
    const b = await post(token, { ...body, cells: { total: 1000, passed: 1000 } });
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.json.replayed).toBe(true);
    expect(b.json.receipt.id).toBe(a.json.receipt.id);
    expect(b.json.receipt.result.cells.passed).toBe(990);
  });

  test("latest is public and returns the newest run for that product and lane", async () => {
    const token = await reporter();
    await post(token, report({ product: "mosaicforge", lane: "build", cells: { total: 200, passed: 200 } }));
    const second = await post(token, report({ product: "mosaicforge", lane: "build", cells: { total: 400, passed: 400 } }));
    const r = await req("GET", "/api/gauntlet/latest?product=mosaicforge&lane=build");
    expect(r.status).toBe(200);
    expect(r.json.receipt.id).toBe(second.json.receipt.id);
    expect(r.json.receipt.result.passed_gate).toBe(true);
    expect((await req("GET", "/api/gauntlet/latest?product=nobody&lane=build")).status).toBe(404);
    expect((await req("GET", "/api/gauntlet/latest?product=mosaicforge&lane=nope")).status).toBe(400);
  });

  test("the whole chain still audits clean after gauntlet receipts", async () => {
    const a = await admin("GET", "/api/admin/receipts/audit");
    expect(a.status).toBe(200);
    expect(a.json.intact).toBe(true);
    expect(a.json.checked).toBeGreaterThan(0);
  });
});
