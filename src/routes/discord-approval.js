// A DevDesk-linked Runtime job checks the receipt ledger and returns its signed
// observation to one desk job. The ticket has no use on an ordinary desk route.
import { app, readJsonBody, requireGrant } from "../http.js";
import { sql } from "../db.js";
import { issueReceipt } from "../receipts.js";
import { HttpError } from "../util.js";

app.post(
  "/api/devdesk/receipt-check",
  requireGrant("ledger.read"),
  async (c) => {
    const auth = c.get("auth");
    if (auth.row.sub !== "product:devdesk")
      throw new HttpError(403, "dedicated_devdesk_link_required");
    const { job, ticket } = await readJsonBody(c);
    if (
      !/^[a-f0-9-]{36}$/.test(job || "") ||
      !/^[a-f0-9]{64}$/.test(ticket || "")
    ) {
      throw new HttpError(400, "invalid_job_ticket");
    }
    const head = (
      await sql`SELECT seq, hash FROM signed_receipts ORDER BY seq DESC LIMIT 1`
    )[0];
    const proof = await issueReceipt({
      kind: "devdesk.receipt-check",
      subject: job,
      tenant: auth.tenant.id,
      grant: auth.row.id,
      issuer: "https://runtime.meshtool.ai",
      reuseSubject: true,
      result: {
        ledger_seq: Number(head?.seq || 0),
        ledger_hash: head?.hash || null,
      },
    });
    const response = await fetch(
      "https://devdesk.meshtool.ai/runtime-approvals/" + job + "/report",
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: {
          authorization: "Bearer " + ticket,
          "content-type": "application/json",
        },
        body: JSON.stringify(proof),
      },
    );
    if (!response.ok) throw new HttpError(502, "desk_report_pending", { job });
    return c.json({
      job,
      receipt_id: proof.receipt.id,
      ...(await response.json()),
    });
  },
);
