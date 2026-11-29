// Routes: gauntlet receipts (src/gauntlet.js holds the rules). DevDesk #237.
//
//   POST /api/gauntlet/receipts                 report one run; needs a grant with gauntlet.report.
//                                               The runtime scores it and signs a PUBLIC receipt.
//   GET  /api/gauntlet/latest?product=&lane=    the newest receipt for one product and lane — PUBLIC
//                                               (the trust page and the deploy gate read this)
import { app, readJsonBody, requireGrant } from "../http.js";
import { publicBaseUrl } from "../oauth.js";
import { HttpError } from "../util.js";
import { recordEvent } from "../db.js";
import { checkNamedRateLimit } from "../grants.js";
import { issueGauntletReceipt, latestGauntlet } from "../gauntlet.js";

app.post("/api/gauntlet/receipts", requireGrant("gauntlet.report"), async (e) => {
  const auth = e.get("auth");
  const out = await issueGauntletReceipt(await readJsonBody(e), { issuer: publicBaseUrl(e) });
  if (!out.replayed) {
    // The grant that reported the run is kept in the private event log, never in the public receipt.
    await recordEvent(
      "gauntlet.receipt.issued",
      { id: out.receipt.id, seq: out.receipt.seq, subject: out.receipt.subject, score_bp: out.receipt.result.score_bp, passed_gate: out.receipt.result.passed_gate, grant: auth?.grant?.id ?? null },
      auth?.tenant?.id ?? null,
      "grant",
    );
  }
  return e.json(out, out.replayed ? 200 : 201);
});

app.get("/api/gauntlet/latest", async (e) => {
  if (!(await checkNamedRateLimit("gauntlet:latest", 600))) throw new HttpError(429, "rate_limited");
  const r = await latestGauntlet(e.req.query("product"), e.req.query("lane"));
  if (!r) throw new HttpError(404, "no_gauntlet_receipt");
  return e.json(r, 200, { "access-control-allow-origin": "*", "cache-control": "public, max-age=60" });
});
