// Agent onboarding / one-tap join (src/join.js, src/routes/join.js): an invite is a
// pre-approved scoped grant. Mint (admin) -> one approval with an Ed25519 proof of
// possession -> tenant + seat + 24h tour key + registered public key + signed receipt.
// Single-use, expiry, bad proof, freeze (per-seat kill switch) and the global kill
// switch all refuse. Own file, own bun process (test/run.mjs).
import { describe, test, expect, afterAll } from "bun:test";
import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { req, admin, shutdown, dbQuery } from "./harness.js";

afterAll(shutdown);

const verify = (token) => req("GET", "/api/grants/verify", { token });

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  return { privateKey, publicKey: { kty: "OKP", crv: "Ed25519", x: jwk.x } };
}
const proof = (kp, inviteId, name) =>
  nodeSign(null, Buffer.from(`meshtool-join-v1\n${inviteId}\n${name}`), kp.privateKey).toString("base64url");

async function mintInvite(body) {
  const r = await admin("POST", "/api/admin/join/invites", { body });
  if (r.status !== 201) throw new Error("invite mint failed " + r.status + " " + r.text);
  return r.json;
}
const redeem = (body) => req("POST", "/api/join/redeem", { body });

describe("one-tap join: mint -> approve -> seated agent", () => {
  let invite, kp, joined;

  test("mint is admin-only and answers the code once with plain scope", async () => {
    expect((await req("POST", "/api/admin/join/invites", { body: { name: "nobody", sponsor: "dennis" } })).status).toBe(401);
    invite = await mintInvite({ name: "join.proof", sponsor: "dennis", purpose: "test seat" });
    expect(invite.code.startsWith(invite.invite + ".")).toBe(true);
    expect(invite.joinPath).toContain("/join#code=");
    expect(invite.scope.caps).toEqual(["memory.read", "memory.write", "grant.read"]);
    expect(invite.scope.budget).toEqual({ usd_cents: 100, calls: 200, deploys: 0 });
    // only the hash is stored, never the code
    const row = (await dbQuery("SELECT code_hash, params FROM join_invites WHERE id = $1", [invite.invite])).rows[0];
    expect(row.code_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(row)).not.toContain(invite.code);
  });

  test("money/deploy/grant-issuing caps cannot ride a join invite", async () => {
    for (const cap of ["payments.x402", "deploy.worker", "grant.issue", "escrow.hold"]) {
      const r = await admin("POST", "/api/admin/join/invites", { body: { name: "greedy", sponsor: "dennis", caps: [cap] } });
      expect(r.status).toBe(400);
      expect(r.json.error).toBe("join_cap_not_allowed");
    }
    const big = await admin("POST", "/api/admin/join/invites", { body: { name: "greedy", sponsor: "dennis", budget: { usd_cents: 999999 } } });
    expect(big.json.error).toBe("join_budget_too_large");
  });

  test("bad proof is refused and does not burn the invite", async () => {
    kp = keypair();
    const other = keypair();
    const r = await redeem({ code: invite.code, name: "join.proof", publicKey: kp.publicKey, signature: proof(other, invite.invite, "join.proof") });
    expect(r.status).toBe(401);
    expect(r.json.error).toBe("join_bad_proof");
    const row = (await dbQuery("SELECT used_at FROM join_invites WHERE id = $1", [invite.invite])).rows[0];
    expect(row.used_at).toBeNull();
  });

  test("redeem creates tenant + seat + working scoped key, registers the public key, issues a receipt", async () => {
    const r = await redeem({ code: invite.code, name: "join.proof", publicKey: kp.publicKey, signature: proof(kp, invite.invite, "join.proof") });
    expect(r.status).toBe(201);
    joined = r.json;
    expect(joined.seat.sub).toBe("agent:join.proof");
    expect(joined.seat.tenant).toBeTruthy();
    expect(joined.key.sub).toBe("agent:join.proof");
    expect(typeof joined.key.token).toBe("string");
    expect(joined.fingerprint).toMatch(/^SHA256:[a-f0-9]{64}$/);
    expect(joined.receiptId).toBe(joined.receipt.receipt.id);
    expect(joined.receipt.receipt.kind).toBe("agent.joined");
    expect(joined.receipt.receipt.tenant).toBeNull(); // anonymous: no account ids in the signed body
    expect(joined.receipt.receipt.grant).toBeNull();
    // root token is never in the answer
    expect(JSON.stringify(joined)).not.toContain("rootGrant");
    // the tour key passes verifyGrant, with exactly the invited caps
    const v = await verify(joined.key.token);
    expect(v.status).toBe(200);
    expect(v.json.caps).toEqual(["memory.read", "memory.write", "grant.read"]);
    expect(v.json.tenant).toBe(joined.seat.tenant);
    // seat row carries the registered public key + fingerprint
    const seat = (await dbQuery("SELECT public_key, key_fingerprint, key_registered_at, sponsor, status FROM agents WHERE tenant = $1 AND sub = 'agent:join.proof'", [joined.seat.tenant])).rows[0];
    expect(seat.key_fingerprint).toBe(joined.fingerprint);
    expect(JSON.parse(seat.public_key).x).toBe(kp.publicKey.x);
    expect(seat.key_registered_at).toBeTruthy();
    expect(seat.sponsor).toBe("dennis");
    // seat mint rode the house rail with the invite id as its payment ref
    const mint = (await dbQuery("SELECT rail, payment_ref, status FROM seat_mints WHERE tenant = $1", [joined.seat.tenant])).rows[0];
    expect(mint).toMatchObject({ rail: "house", payment_ref: invite.invite, status: "minted" });
  });

  test("the receipt verifies through the public endpoint, by body and by id", async () => {
    const byBody = await req("POST", "/api/receipts/verify", { body: { receipt: joined.receipt.receipt, sig: joined.receipt.sig, kid: joined.receipt.kid } });
    expect(byBody.json.valid).toBe(true);
    const byId = await req("GET", `/api/receipts/${joined.receiptId}`);
    expect(byId.status).toBe(200);
    expect(byId.json.receipt.kind).toBe("agent.joined");
  });

  test("reuse of the same code is refused", async () => {
    const r = await redeem({ code: invite.code, name: "join.proof", publicKey: kp.publicKey, signature: proof(kp, invite.invite, "join.proof") });
    expect(r.status).toBe(409);
    expect(r.json.error).toBe("join_invite_used");
  });

  test("freezing the seat (per-seat kill switch) stops the joined key; unfreeze restores it", async () => {
    await admin("POST", "/api/admin/identity/freeze", { body: { tenant: joined.seat.tenant, sub: "agent:join.proof", reason: "test kill switch" } });
    const frozen = await verify(joined.key.token);
    expect(frozen.status).toBeGreaterThanOrEqual(400);
    await admin("POST", "/api/admin/identity/unfreeze", { body: { tenant: joined.seat.tenant, sub: "agent:join.proof" } });
    expect((await verify(joined.key.token)).status).toBe(200);
  });

  test("the join page is served with one Approve button and plain-words scope", async () => {
    const page = await req("GET", "/join");
    expect(page.status).toBe(200);
    expect(page.text).toContain("Approve and join");
    expect(page.text).toContain("cannot touch money");
    expect(page.text).toContain("location.hash");
  });
});

describe("one-tap join: refusals", () => {
  test("expired invite is refused", async () => {
    const inv = await mintInvite({ name: "too.late", sponsor: "dennis", ttlSec: 60 });
    await dbQuery("UPDATE join_invites SET expires_at = now() - interval '1 minute' WHERE id = $1", [inv.invite]);
    const kp = keypair();
    const r = await redeem({ code: inv.code, name: "too.late", publicKey: kp.publicKey, signature: proof(kp, inv.invite, "too.late") });
    expect(r.status).toBe(410);
    expect(r.json.error).toBe("join_invite_expired");
  });

  test("unknown code and bad public key are refused", async () => {
    const kp = keypair();
    expect((await redeem({ code: "ji_nope.nope", publicKey: kp.publicKey, signature: "AAAA" })).status).toBe(404);
    const inv = await mintInvite({ name: "bad.key", sponsor: "dennis" });
    const r = await redeem({ code: inv.code, name: "bad.key", publicKey: { kty: "RSA" }, signature: "AAAA" });
    expect(r.status).toBe(400);
    expect(r.json.error).toBe("bad_public_key");
  });

  test("global kill switch blocks redeem without burning the invite", async () => {
    const inv = await mintInvite({ name: "paused.one", sponsor: "dennis" });
    const kp = keypair();
    await admin("POST", "/api/admin/kill", { body: {} });
    try {
      const r = await redeem({ code: inv.code, name: "paused.one", publicKey: kp.publicKey, signature: proof(kp, inv.invite, "paused.one") });
      expect(r.status).toBe(503);
    } finally {
      await admin("POST", "/api/admin/resume", { body: {} });
    }
    const row = (await dbQuery("SELECT used_at FROM join_invites WHERE id = $1", [inv.invite])).rows[0];
    expect(row.used_at).toBeNull();
    const ok = await redeem({ code: inv.code, name: "paused.one", publicKey: kp.publicKey, signature: proof(kp, inv.invite, "paused.one") });
    expect(ok.status).toBe(201);
  });
});
