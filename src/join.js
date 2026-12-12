// Agent onboarding / one-tap join: an invite is a pre-approved scoped grant.
//
// An agent or service mints an invite (admin route). The human joiner opens
// /join#code=...&name=..., sees the scope in plain words, and taps Approve
// once. The browser (or any API client) generates an Ed25519 keypair, keeps
// the private half, and proves possession by signing the invite id + agent
// name. Redeeming creates the tenant (root token minted and discarded, never
// returned or logged), mints the seat through the existing seat engine
// (rail "house", payment ref = invite id, so the mint is idempotent), registers
// the public key on the seat, and issues a signed agent.joined receipt.
//
// Hard limits, by construction:
//   - invite code is single-use, <= 1h TTL, stored only as a sha256 hash
//   - caps are an allowlist of read/memory caps: no money, no deploy, no
//     grant.issue, no other tenant, no prod — a join invite cannot carry them
//   - budget is capped small; the seat key is a 24h tour key, renewable
//   - kill switch blocks redeem; freezing the seat blocks its key at once
//     (identity.js, enforced in verifyGrant)
import { createHash, createPublicKey, randomBytes, verify as nodeVerify } from "node:crypto";
import { HttpError, newId, parseJson, sha256Hex } from "./util.js";
import { getTenant, isKillSwitchOn, recordEvent, sql } from "./db.js";
import { mintRootGrant } from "./grants.js";
import { mintSeat } from "./seats.js";
import { issueReceipt } from "./receipts.js";
import { issueSeatCertificate } from "./certificates.js";
import { normalizeUsage, TIERS } from "./policy.js";

export var JOIN_CAPS = ["memory.read", "memory.write", "grant.read", "tenant.read", "ledger.read"];
export var JOIN_DEFAULTS = {
  caps: ["memory.read", "memory.write", "grant.read"],
  budget: { usd_cents: 100, calls: 200, deploys: 0 },
  days: 7,
  tier: "studio", // a tier whose maxTtlSec can hold a 7-day tour; the seat budget above is the real cap
  ttlSec: 3600,
};
var NAME_RE = /^[a-z0-9][a-z0-9.-]{0,39}$/; // seat names: tours.js AGENT_RE allows dots; hyphens normalized below
var MAX_BUDGET = { usd_cents: 1000, calls: 2000, deploys: 0 };

var plain = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
var text = (v, max) => (v == null || v === "" ? null : String(v).slice(0, max));

// The exact bytes the joiner signs. Exported so clients/tests build the same message.
export var joinProofMessage = (inviteId, agentName) => `meshtool-join-v1\n${inviteId}\n${agentName}`;

function normalizeParams(body) {
  let b = plain(body);
  let name = typeof b.name === "string" ? b.name.trim().toLowerCase().replace(/-/g, ".") : "";
  if (!NAME_RE.test(name) || name.includes("..") || name.endsWith("."))
    throw new HttpError(400, "join_name_required", { hint: "lowercase letters, digits, dots or hyphens, 1 to 40 characters" });
  let sponsor = text(b.sponsor, 120);
  if (!sponsor) throw new HttpError(400, "sponsor_required", { hint: "the human accountable for why this seat exists" });
  let caps = b.caps == null ? [...JOIN_DEFAULTS.caps] : b.caps;
  if (!Array.isArray(caps) || !caps.length || !caps.every((c) => typeof c === "string"))
    throw new HttpError(400, "caps_required");
  caps = [...new Set(caps)];
  let bad = caps.filter((c) => !JOIN_CAPS.includes(c));
  if (bad.length)
    throw new HttpError(400, "join_cap_not_allowed", { caps: bad, allowed: JOIN_CAPS, hint: "a join invite carries read/memory caps only: no money, deploy, or grant-issuing caps" });
  let budget = normalizeUsage(b.budget == null ? JOIN_DEFAULTS.budget : plain(b.budget));
  if (!(budget.usd_cents > 0 || budget.calls > 0)) throw new HttpError(400, "budget_required");
  if (budget.usd_cents > MAX_BUDGET.usd_cents || budget.calls > MAX_BUDGET.calls || budget.deploys > 0)
    throw new HttpError(400, "join_budget_too_large", { max: MAX_BUDGET });
  let days = b.days == null ? JOIN_DEFAULTS.days : b.days;
  if (!Number.isInteger(days) || days < 1 || days > 30) throw new HttpError(400, "join_days_invalid", { min: 1, max: 30 });
  let tier = b.tier == null ? JOIN_DEFAULTS.tier : String(b.tier);
  if (!TIERS[tier] || tier === "guest" || tier === "house") throw new HttpError(400, "join_tier_invalid", { allowed: ["starter", "pro", "studio"] });
  if (days * 86400 > TIERS[tier].maxTtlSec)
    throw new HttpError(400, "join_days_exceed_tier", { tier, max_days: Math.floor(TIERS[tier].maxTtlSec / 86400) });
  let ttlSec = b.ttlSec == null ? JOIN_DEFAULTS.ttlSec : Number(b.ttlSec);
  if (!Number.isFinite(ttlSec) || ttlSec < 60 || ttlSec > 3600) throw new HttpError(400, "join_ttl_invalid", { min: 60, max: 3600 });
  return {
    name,
    sponsor,
    owner: text(b.owner, 120),
    purpose: text(b.purpose, 500),
    blueprint: text(b.blueprint, 64),
    tenant: text(b.tenant, 80), // optional: join into an existing tenant instead of creating one
    tenantName: text(b.tenantName, 80),
    caps,
    budget,
    days,
    tier,
    ttlSec: Math.floor(ttlSec),
  };
}

// Mint an invite. The code is returned ONCE here; only its hash is stored.
export async function mintInvite(body, createdBy = "admin") {
  let params = normalizeParams(body);
  if (params.tenant) {
    let t = await getTenant(params.tenant);
    if (!t) throw new HttpError(404, "tenant_not_found");
    if (t.status !== "active") throw new HttpError(403, "tenant_suspended");
  }
  let id = newId("ji");
  let code = `${id}.${randomBytes(24).toString("base64url")}`;
  let expiresAt = new Date(Date.now() + params.ttlSec * 1000);
  await sql`INSERT INTO join_invites (id, code_hash, params, expires_at, created_by)
    VALUES (${id}, ${sha256Hex(code)}, ${params}::jsonb, ${expiresAt.toISOString()}, ${createdBy})`;
  await recordEvent("join.invite_minted", { invite: id, name: params.name, caps: params.caps, budget: params.budget, days: params.days }, params.tenant, createdBy);
  return {
    invite: id,
    code, // shown once: put it in the /join URL fragment, never in a query string or a log
    name: params.name,
    joinPath: `/join#code=${encodeURIComponent(code)}&name=${encodeURIComponent(params.name)}`,
    scope: { caps: params.caps, budget: params.budget, days: params.days, sponsor: params.sponsor },
    expiresAt: expiresAt.toISOString(),
  };
}

// Accept a public key as JWK {kty:"OKP",crv:"Ed25519",x}, raw 32-byte base64url, or SPKI PEM.
// Returns { jwk, raw, fingerprint } or throws bad_public_key.
export function normalizePublicKey(input) {
  try {
    let keyObj;
    if (input && typeof input === "object" && !Array.isArray(input)) {
      if (input.kty !== "OKP" || input.crv !== "Ed25519" || typeof input.x !== "string") throw new Error("bad jwk");
      keyObj = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: input.x }, format: "jwk" });
    } else if (typeof input === "string" && input.includes("BEGIN PUBLIC KEY")) {
      keyObj = createPublicKey(input);
    } else if (typeof input === "string" && /^[A-Za-z0-9_-]{40,60}$/.test(input.trim())) {
      let raw = Buffer.from(input.trim(), "base64url");
      if (raw.length !== 32) throw new Error("bad raw key");
      keyObj = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") }, format: "jwk" });
    } else throw new Error("bad key form");
    if (keyObj.asymmetricKeyType !== "ed25519") throw new Error("not ed25519");
    let jwk = keyObj.export({ format: "jwk" });
    let raw = Buffer.from(jwk.x, "base64url");
    if (raw.length !== 32) throw new Error("bad key length");
    return {
      jwk: { kty: "OKP", crv: "Ed25519", x: jwk.x },
      keyObj,
      fingerprint: "SHA256:" + createHash("sha256").update(raw).digest("hex"),
    };
  } catch {
    throw new HttpError(400, "bad_public_key", { hint: "an Ed25519 public key as JWK {kty:OKP,crv:Ed25519,x}, raw base64url, or SPKI PEM" });
  }
}

// Redeem: one tap in, a seated agent out. Proof is checked BEFORE the atomic
// single-use claim, so a bad proof never burns the invite; the claim itself is
// one UPDATE ... WHERE used_at IS NULL, so two redeems can never both win.
export async function redeemInvite(body) {
  if (await isKillSwitchOn()) throw new HttpError(503, "runtime_paused");
  let b = plain(body);
  let code = typeof b.code === "string" ? b.code.trim() : "";
  if (!code || code.length > 200) throw new HttpError(400, "join_code_required");
  let row = (await sql`SELECT * FROM join_invites WHERE code_hash = ${sha256Hex(code)}`)[0];
  if (!row) throw new HttpError(404, "join_invite_not_found");
  if (row.used_at) throw new HttpError(409, "join_invite_used");
  if (new Date(row.expires_at).getTime() <= Date.now()) throw new HttpError(410, "join_invite_expired");
  let params = parseJson(row.params);
  if (b.name != null && String(b.name).trim().toLowerCase().replace(/-/g, ".") !== params.name)
    throw new HttpError(400, "join_name_mismatch", { hint: "this invite is for a different agent name" });
  let pub = normalizePublicKey(b.publicKey ?? b.public_key);
  let sig = typeof b.signature === "string" ? b.signature.trim() : "";
  let ok = false;
  try {
    ok = !!sig && nodeVerify(null, Buffer.from(joinProofMessage(row.id, params.name)), pub.keyObj, Buffer.from(sig, "base64url"));
  } catch {
    ok = false;
  }
  if (!ok) throw new HttpError(401, "join_bad_proof", { hint: "sign meshtool-join-v1\\n<inviteId>\\n<agentName> with the private half of publicKey (Ed25519, base64url signature)" });

  // Atomic single-use claim.
  let claimed = await sql`UPDATE join_invites SET used_at = now(), used_by = ${params.name}
    WHERE id = ${row.id} AND used_at IS NULL AND expires_at > now() RETURNING id`;
  if (!claimed.length) throw new HttpError(409, "join_invite_used");

  // Tenant: reuse the invite's tenant, or create one. The root token is minted
  // because the seat engine opens the tour under the tenant's live root grant;
  // the token itself is discarded here — never returned, never logged.
  let tenantId = params.tenant;
  if (!tenantId) {
    tenantId = newId("t");
    let targets = { railway: { projects: [], environments: ["production"] } };
    await sql`INSERT INTO tenants (id, name, tier, allowed_targets)
      VALUES (${tenantId}, ${(params.tenantName || params.name).slice(0, 80)}, ${params.tier}, ${targets}::jsonb)`;
    let tenant = await getTenant(tenantId);
    await mintRootGrant(tenant); // token deliberately dropped
    await recordEvent("tenant.created", { tier: params.tier, via: "join", invite: row.id }, tenantId, "join");
  }

  let minted = await mintSeat({
    tenant: tenantId,
    name: params.name,
    sponsor: params.sponsor,
    owner: params.owner || undefined,
    purpose: params.purpose || undefined,
    blueprint: params.blueprint || undefined,
    days: params.days,
    caps: params.caps,
    budget: params.budget,
    payment: { rail: "house", ref: row.id },
  });
  if (minted.status !== 201) throw new HttpError(409, "join_seat_replayed", { hint: "this invite already made a seat" });

  // Register the joiner's public key on the seat (the private half never left their device).
  await sql`UPDATE agents SET public_key = ${JSON.stringify(pub.jwk)}, key_fingerprint = ${pub.fingerprint}, key_registered_at = now(), updated_at = now()
    WHERE tenant = ${tenantId} AND sub = ${`agent:${params.name}`}`;

  let receipt = await issueReceipt({
    kind: "agent.joined",
    subject: `agent:${params.name}`,
    result: {
      seat: params.name,
      fingerprint: pub.fingerprint,
      caps: params.caps,
      budget: params.budget,
      days: params.days,
      key_exp: minted.body.key.exp,
    },
    evidence: [{ kind: "join_invite", ref: row.id }],
    tenant: tenantId,
    anonymous: true, // no tenant/grant ids in the signed body, so it can be published
    isPublic: true,
  });
  // Seat Certificate (W3C VC, JWS): issued alongside the receipt when an
  // issuer key is placed on this host; null (plainly reported) when not, so
  // join never fails — and a production certificate never appears — just
  // because certificates are not armed here.
  let certificate = await issueSeatCertificate({
    tenant: tenantId,
    sub: `agent:${params.name}`,
    name: params.name,
    fingerprint: pub.fingerprint,
    publicKeyJwk: pub.jwk,
    caps: params.caps,
    budget: params.budget,
    days: params.days,
    receiptId: receipt.receipt.id,
  });
  await recordEvent("agent.joined", { invite: row.id, sub: `agent:${params.name}`, fingerprint: pub.fingerprint, receipt: receipt.receipt.id, certificate: certificate?.id || null }, tenantId, "join");
  return {
    status: 201,
    body: {
      seat: { tenant: tenantId, sub: `agent:${params.name}`, name: params.name, status: minted.body.seat.status },
      key: minted.body.key, // shown once: the scoped 24h tour key
      tour: minted.body.tour,
      fingerprint: pub.fingerprint,
      publicKey: pub.jwk,
      receiptId: receipt.receipt.id,
      receipt,
      certificateId: certificate?.id || null,
      certificate,
      certificateStatus: certificate ? "issued" : "issuer_unconfigured",
      scope: { caps: params.caps, budget: params.budget, days: params.days },
    },
  };
}
