// Meshtool Seat Certificates: the join seat, packaged as a W3C Verifiable
// Credential in JWS form (Ed25519 / EdDSA) that anyone can check without
// trusting this server.
//
// What it proves: "this public key is seat X, its grant scope caps are Z,
// its budget is B, it expires at T, and the issuer below signed that."
// Non-transferable by construction: the credential names the seat's own
// public key (holder binding — presenting it means signing a challenge with
// the private half, which never leaves the joiner's device), it carries no
// bearer power of its own, and freezing the seat revokes it (see
// getCertificateStatus: freeze = revoked, unfreeze = valid again unless the
// certificate has expired or was explicitly revoked).
//
// Issuer key handling, deliberately NOT the receipts.js pattern (which
// auto-generates into `settings`): a certificate issuer is tier-zero, so
// this module never mints its own long-lived key silently. The key comes
// from CERT_ISSUER_KEY_FILE (a mode-600 file on the host, mounted read-only
// into the container) or CERT_ISSUER_KEY (PKCS8 PEM in env). With neither,
// the issuer is "unconfigured": join still works, no certificate is issued,
// and the JWKS / did:web endpoints answer 503 — so a production issuer can
// never appear without an operator placing a key on purpose (Dw's tap).
// CERT_ISSUER_EPHEMERAL=1 generates a throwaway in-memory key for tests/dev
// only; it is always labelled staging and dies with the process.
// CERT_ISSUER_ENV defaults to "staging" and is stamped into every
// credential; "production" additionally requires
// CERT_ISSUER_PROD_APPROVED=1 or boot refuses.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as nodeSign, verify as nodeVerify } from "node:crypto";
import { readFileSync } from "node:fs";
import { env } from "./config.js";
import { sql } from "./db.js";
import { HttpError, newId, nowSec, parseJson, toBase64Url } from "./util.js";

var CERT_ID_RE = /^cert_[A-Za-z0-9_-]{6,40}$/;
var B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

var state = null; // { source, environment, issuer, kid, fingerprint, privateKey, publicJwk }

// Pure config check, exported for tests: what environment/issuer would this
// env produce, and is it allowed? Throws on a production issuer without the
// explicit approval flag.
export function certIssuerConfig(e = env) {
  let environment = String(e.CERT_ISSUER_ENV || "staging").trim().toLowerCase();
  if (!["staging", "production"].includes(environment))
    throw new HttpError(500, "cert_issuer_env_invalid", { hint: "CERT_ISSUER_ENV is staging or production" });
  if (environment === "production" && e.CERT_ISSUER_PROD_APPROVED !== "1")
    throw new HttpError(500, "cert_issuer_prod_not_approved", {
      hint: "a production issuer key is an operator decision: set CERT_ISSUER_PROD_APPROVED=1 only with that approval",
    });
  let issuer =
    String(e.CERT_ISSUER_ID || "").trim() ||
    (environment === "production" ? "did:web:runtime.meshtool.ai:certificates" : "did:web:runtime.meshtool.ai:certificates:staging");
  return { environment, issuer };
}

export function loadCertIssuerKey() {
  let { environment, issuer } = certIssuerConfig(env);
  let pem = null,
    source = "unconfigured";
  if (env.CERT_ISSUER_KEY_FILE) {
    pem = readFileSync(String(env.CERT_ISSUER_KEY_FILE), "utf8"); // throws loud at boot if missing/unreadable
    source = "file";
  } else if (env.CERT_ISSUER_KEY) {
    pem = String(env.CERT_ISSUER_KEY).replace(/\\n/g, "\n");
    source = "env";
  } else if (env.CERT_ISSUER_EPHEMERAL === "1") {
    if (environment === "production")
      throw new HttpError(500, "cert_issuer_ephemeral_prod", { hint: "an ephemeral issuer key is staging/test only" });
    pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
    source = "ephemeral";
  }
  if (!pem) {
    state = { source, environment, issuer, kid: null, fingerprint: null, privateKey: null, publicJwk: null };
    return `${environment}:${source}`;
  }
  let privateKey = createPrivateKey(pem);
  if (privateKey.asymmetricKeyType !== "ed25519")
    throw new HttpError(500, "cert_issuer_key_not_ed25519", { hint: "the certificate issuer key must be Ed25519" });
  let jwk = createPublicKey(privateKey).export({ format: "jwk" });
  let fingerprint = "SHA256:" + createHash("sha256").update(Buffer.from(jwk.x, "base64url")).digest("hex");
  let kid = String(env.CERT_ISSUER_KID || "").trim() || `meshtool-cert-${environment}-${fingerprint.slice(7, 15)}`;
  state = {
    source,
    environment,
    issuer,
    kid,
    fingerprint,
    privateKey,
    publicJwk: { kty: "OKP", crv: "Ed25519", x: jwk.x, kid, use: "sig", alg: "EdDSA" },
  };
  // Fingerprint only, never key material.
  return `${environment}:${source}:${fingerprint.slice(0, 23)}`;
}

export function certIssuerInfo() {
  if (!state) throw new HttpError(503, "cert_issuer_unloaded");
  return {
    configured: !!state.privateKey,
    source: state.source,
    environment: state.environment,
    issuer: state.issuer,
    kid: state.kid,
    fingerprint: state.fingerprint,
  };
}

function requireIssuer() {
  if (!state?.privateKey)
    throw new HttpError(503, "cert_issuer_unconfigured", {
      hint: "no certificate issuer key is placed on this host; certificates are not being issued here",
      environment: state?.environment || "staging",
    });
  return state;
}

// did:key for an Ed25519 public key: z + base58btc(0xed01 || raw32).
export function didKeyFromJwk(jwk) {
  let raw = Buffer.from(String(jwk?.x || ""), "base64url");
  if (raw.length !== 32) throw new HttpError(400, "bad_public_key");
  let bytes = Buffer.concat([Buffer.from([0xed, 0x01]), raw]);
  let n = BigInt("0x" + bytes.toString("hex")),
    out = "";
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (let b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return "did:key:z" + out;
}

export function certJwks() {
  let s = requireIssuer();
  return { keys: [s.publicJwk] };
}

// The did:web document for the issuer DID. For the staging DID
// (did:web:runtime.meshtool.ai:certificates:staging) this is served at
// /certificates/staging/did.json, which is where did:web resolution looks.
export function certDidDocument() {
  let s = requireIssuer();
  let vm = `${s.issuer}#${s.kid}`;
  return {
    "@context": ["https://www.w3.org/ns/did/v1", "https://w3id.org/security/suites/jws-2020/v1"],
    id: s.issuer,
    verificationMethod: [{ id: vm, type: "JsonWebKey2020", controller: s.issuer, publicKeyJwk: s.publicJwk }],
    authentication: [vm],
    assertionMethod: [vm],
    service: [
      {
        id: `${s.issuer}#certificates`,
        type: "MeshtoolSeatCertificates",
        serviceEndpoint: {
          environment: s.environment,
          fingerprint: s.fingerprint,
          jwks: "/.well-known/certificates/jwks.json",
          verify: "/verify/<certificate-id>",
        },
      },
    ],
  };
}

// Issue the Seat Certificate for a freshly redeemed join seat. Returns null
// when no issuer key is placed (join must not fail because certificates are
// not armed on this host); the caller reports that plainly.
// The tenant id is stored for revocation lookup but never signed into the
// credential, so the certificate can be published without account ids.
export async function issueSeatCertificate({ tenant, sub, name, fingerprint, publicKeyJwk, caps, budget, days, receiptId }) {
  if (!state?.privateKey) return null;
  let s = state;
  let id = newId("cert");
  let iat = nowSec();
  let exp = iat + Math.max(0, Number.isFinite(Number(days)) ? Number(days) : 7) * 86400; // join validates days>=1; 0 is test-only expiry
  let validFrom = new Date(iat * 1000).toISOString();
  let validUntil = new Date(exp * 1000).toISOString();
  let subjectDid = didKeyFromJwk(publicKeyJwk);
  let vc = {
    "@context": ["https://www.w3.org/ns/credentials/v2"],
    id: `urn:meshtool:certificate:${id}`,
    type: ["VerifiableCredential", "MeshtoolSeatCertificate"],
    issuer: { id: s.issuer, name: `Meshtool (${s.environment} issuer)`, environment: s.environment },
    validFrom,
    validUntil,
    credentialSubject: {
      id: subjectDid,
      seat: sub,
      seatName: name,
      publicKeyFingerprint: fingerprint,
      publicKeyJwk: { kty: "OKP", crv: "Ed25519", x: publicKeyJwk.x },
      grantScope: { caps: [...caps], budget: { ...budget } },
      nonTransferable: true,
      holderBinding: "presenting this certificate requires signing a challenge with the seat private key; the certificate itself carries no bearer power",
    },
    credentialStatus: {
      id: `/verify/${id}`,
      type: "MeshtoolRevocationStatus",
      statusPurpose: "revocation",
      note: "freezing the seat revokes this certificate; unfreezing restores it unless it has expired or was explicitly revoked",
    },
    evidence: receiptId ? [{ type: "MeshtoolReceipt", id: receiptId, kind: "agent.joined" }] : [],
  };
  let header = { alg: "EdDSA", typ: "vc+jwt", kid: s.kid };
  let payload = { iss: s.issuer, sub: subjectDid, jti: id, iat, nbf: iat, exp, vc };
  let signingInput = `${toBase64Url(JSON.stringify(header))}.${toBase64Url(JSON.stringify(payload))}`;
  let jws = `${signingInput}.${nodeSign(null, Buffer.from(signingInput), s.privateKey).toString("base64url")}`;
  await sql`INSERT INTO seat_certificates
      (id, tenant, sub, jws, issuer, kid, issuer_fingerprint, issuer_jwk, seat_fingerprint, issued_at, expires_at)
    VALUES (${id}, ${tenant}, ${sub}, ${jws}, ${s.issuer}, ${s.kid}, ${s.fingerprint}, ${s.publicJwk}::jsonb,
      ${fingerprint}, ${validFrom}, ${validUntil})`;
  return {
    id,
    jws,
    credential: vc,
    issuer: s.issuer,
    environment: s.environment,
    kid: s.kid,
    issuerFingerprint: s.fingerprint,
    verifyPath: `/verify/${id}`,
    validFrom,
    validUntil,
  };
}

// Independent JWS check against a published JWK. Exported so tests (and the
// reference verifier) check the signature the way a stranger would: fetch
// the JWKS, rebuild the signing input, verify Ed25519. No server state.
export function verifyCertificateJws(jws, jwk) {
  try {
    let parts = String(jws || "").split(".");
    if (parts.length !== 3) return { valid: false, error: "not_a_jws" };
    let header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    let payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (header.alg !== "EdDSA") return { valid: false, error: "bad_alg", header };
    let key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk.x }, format: "jwk" });
    let signature = nodeVerify(null, Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], "base64url"));
    return { valid: signature, header, payload };
  } catch {
    return { valid: false, error: "unparseable_jws" };
  }
}

// Public status for one certificate: valid | revoked | expired | invalid.
// Revocation is read live from the seat: frozen/quarantined seat (or a
// frozen blueprint above it) = revoked; unfreeze flips it back to valid
// unless the certificate expired meanwhile or was explicitly revoked
// (revoked_at, permanent). The stored issuer JWK is used for the signature
// check so status keeps working across issuer-key rotation/removal.
export async function getCertificateStatus(id) {
  if (!CERT_ID_RE.test(String(id || ""))) return null;
  let row = (await sql`SELECT * FROM seat_certificates WHERE id = ${id}`)[0];
  if (!row) return null;
  let issuerJwk = parseJson(row.issuer_jwk);
  let checked = verifyCertificateJws(row.jws, issuerJwk);
  let payload = checked.payload || {};
  let vc = payload.vc || {};
  let seat = (
    await sql`SELECT a.status, a.blueprint, b.status AS blueprint_status
      FROM agents a LEFT JOIN blueprints b ON b.tenant = a.tenant AND b.id = a.blueprint
      WHERE a.tenant = ${row.tenant} AND a.sub = ${row.sub}`
  )[0];
  let seatFrozen = !seat || seat.status === "frozen" || seat.status === "quarantined" || seat.blueprint_status === "frozen";
  let expired = Number(payload.exp || 0) <= nowSec();
  let status = !checked.valid
    ? "invalid"
    : row.revoked_at || seatFrozen
      ? "revoked"
      : expired
        ? "expired"
        : "valid";
  return {
    id: row.id,
    status,
    valid: status === "valid",
    checks: {
      signature: checked.valid,
      seat: seat ? seat.status : "missing",
      blueprint: seat?.blueprint_status || null,
      expired,
      explicitlyRevoked: !!row.revoked_at,
    },
    claims: {
      issuer: vc.issuer || row.issuer,
      seat: vc.credentialSubject?.seat || row.sub,
      seatName: vc.credentialSubject?.seatName || null,
      subject: vc.credentialSubject?.id || payload.sub || null,
      publicKeyFingerprint: vc.credentialSubject?.publicKeyFingerprint || row.seat_fingerprint,
      grantScope: vc.credentialSubject?.grantScope || null,
      nonTransferable: vc.credentialSubject?.nonTransferable === true,
      validFrom: vc.validFrom || null,
      validUntil: vc.validUntil || null,
    },
    credential: vc,
    jws: row.jws,
    kid: row.kid,
    issuerFingerprint: row.issuer_fingerprint,
    checkedAt: new Date().toISOString(),
  };
}
