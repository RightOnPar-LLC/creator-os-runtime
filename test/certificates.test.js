// Seat Certificates (src/certificates.js, src/routes/certificates.js): join
// redeem issues a W3C Verifiable Credential in JWS form from the staging
// issuer; anyone can verify it against the published JWKS / did:web document
// with no auth and no trust in this server; freezing the seat revokes it and
// unfreezing restores it (unless expired or explicitly revoked).
// Double verification: the JWS signature is checked two independent ways —
// node:crypto manual verify, and WebCrypto subtle.verify — plus tamper cases.
// Own file, own bun process (test/run.mjs). Issuer is the harness's ephemeral
// staging key (CERT_ISSUER_EPHEMERAL=1), never a placed/production key.
import { describe, test, expect, afterAll } from "bun:test";
import { createHash, createPublicKey, generateKeyPairSync, sign as nodeSign, verify as nodeVerify } from "node:crypto";
import { req, admin, shutdown, dbQuery } from "./harness.js";
// Dynamic: a static import would load src/db.js before the harness sets DATABASE_URL.
const { certIssuerConfig, certIssuerInfo, didKeyFromJwk, issueSeatCertificate, loadCertIssuerKey } = await import("../src/certificates.js");
// `npm test` runs the server from src/, so this is the server's own module and its issuer key is loaded.
// `npm run test:dist` runs the bundled dist/runtime.js, so this src/ module is a second copy that nobody
// booted, and issueSeatCertificate would return null. Boot it (ephemeral staging key, from the harness env)
// only when it is unloaded: never re-key the server's own module. /verify checks each row against the
// issuer key stored on that row, so a certificate signed here verifies the same way in both modes.
const unloaded = (() => { try { return !certIssuerInfo().configured; } catch { return true; } })();
if (unloaded) loadCertIssuerKey();

afterAll(shutdown);

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  return { privateKey, publicKey: { kty: "OKP", crv: "Ed25519", x: jwk.x } };
}
const proof = (kp, inviteId, name) =>
  nodeSign(null, Buffer.from(`meshtool-join-v1\n${inviteId}\n${name}`), kp.privateKey).toString("base64url");

async function joinSeat(name) {
  const inv = (await admin("POST", "/api/admin/join/invites", { body: { name, sponsor: "dennis", purpose: "certificate test" } })).json;
  const kp = keypair();
  const r = await req("POST", "/api/join/redeem", {
    body: { code: inv.code, name, publicKey: kp.publicKey, signature: proof(kp, inv.invite, name) },
  });
  if (r.status !== 201) throw new Error("join failed " + r.status + " " + r.text);
  return { joined: r.json, kp };
}

// Method 1: node:crypto, manual JWS split.
function verifyNode(jws, jwk) {
  const [h, p, s] = jws.split(".");
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk.x }, format: "jwk" });
  return nodeVerify(null, Buffer.from(`${h}.${p}`), key, Buffer.from(s, "base64url"));
}
// Method 2: WebCrypto — a different implementation path from node:crypto.
async function verifyWebCrypto(jws, jwk) {
  const [h, p, s] = jws.split(".");
  const key = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: jwk.x }, { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "Ed25519" }, key, Buffer.from(s, "base64url"), new TextEncoder().encode(`${h}.${p}`));
}
const decode = (part) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

describe("seat certificates: issuer discovery", () => {
  test("JWKS and did:web document are public, staging-marked, and carry no private material", async () => {
    const jwks = await req("GET", "/.well-known/certificates/jwks.json");
    expect(jwks.status).toBe(200);
    expect(jwks.json.keys).toHaveLength(1);
    const key = jwks.json.keys[0];
    expect(key).toMatchObject({ kty: "OKP", crv: "Ed25519", use: "sig", alg: "EdDSA" });
    expect(key.kid).toContain("staging");
    expect(key.d).toBeUndefined();
    expect(jwks.text).not.toContain("PRIVATE");

    const did = await req("GET", "/certificates/staging/did.json");
    expect(did.status).toBe(200);
    expect(did.json.id).toBe("did:web:runtime.meshtool.ai:certificates:staging");
    expect(did.json.verificationMethod[0].publicKeyJwk.x).toBe(key.x);
    expect(did.json.assertionMethod[0]).toContain(key.kid);
    // fingerprint in the did doc is the sha256 of the raw public key
    const fp = "SHA256:" + createHash("sha256").update(Buffer.from(key.x, "base64url")).digest("hex");
    expect(did.json.service[0].serviceEndpoint.fingerprint).toBe(fp);
    expect(did.json.service[0].serviceEndpoint.environment).toBe("staging");
  });

  test("a production issuer is refused without the explicit approval flag", () => {
    expect(certIssuerConfig({}).environment).toBe("staging");
    expect(certIssuerConfig({}).issuer).toContain(":staging");
    expect(() => certIssuerConfig({ CERT_ISSUER_ENV: "production" })).toThrow();
    expect(certIssuerConfig({ CERT_ISSUER_ENV: "production", CERT_ISSUER_PROD_APPROVED: "1" }).environment).toBe("production");
    expect(() => certIssuerConfig({ CERT_ISSUER_ENV: "banana" })).toThrow();
  });

  test("seat subject is a did:key bound to the seat public key", () => {
    const kp = keypair();
    const did = didKeyFromJwk(kp.publicKey);
    expect(did.startsWith("did:key:z6Mk")).toBe(true); // Ed25519 did:key prefix
    expect(didKeyFromJwk(kp.publicKey)).toBe(did); // deterministic
    expect(didKeyFromJwk(keypair().publicKey)).not.toBe(did);
  });
});

describe("seat certificates: issued at join redeem", () => {
  let joined, kp, issuerKey;

  test("redeem returns a Seat Certificate VC in JWS form with the scoped claims", async () => {
    ({ joined, kp } = await joinSeat("cert.proof"));
    expect(joined.certificateStatus).toBe("issued");
    const cert = joined.certificate;
    expect(cert.id).toStartWith("cert_");
    expect(joined.certificateId).toBe(cert.id);
    expect(cert.environment).toBe("staging");
    expect(cert.verifyPath).toBe(`/verify/${cert.id}`);
    const [h, p] = cert.jws.split(".");
    expect(decode(h)).toMatchObject({ alg: "EdDSA", typ: "vc+jwt" });
    const payload = decode(p);
    expect(payload.iss).toBe("did:web:runtime.meshtool.ai:certificates:staging");
    expect(payload.jti).toBe(cert.id);
    expect(payload.exp - payload.iat).toBe(7 * 86400); // seat days
    const vc = payload.vc;
    expect(vc["@context"]).toContain("https://www.w3.org/ns/credentials/v2");
    expect(vc.type).toEqual(["VerifiableCredential", "MeshtoolSeatCertificate"]);
    expect(vc.issuer.environment).toBe("staging");
    expect(vc.credentialSubject.seat).toBe("agent:cert.proof");
    expect(vc.credentialSubject.id).toStartWith("did:key:z6Mk");
    expect(vc.credentialSubject.publicKeyFingerprint).toBe(joined.fingerprint);
    expect(vc.credentialSubject.publicKeyJwk.x).toBe(kp.publicKey.x);
    expect(vc.credentialSubject.grantScope.caps).toEqual(["memory.read", "memory.write", "grant.read"]);
    expect(vc.credentialSubject.grantScope.budget).toEqual({ usd_cents: 100, calls: 200, deploys: 0 });
    expect(vc.credentialSubject.nonTransferable).toBe(true);
    expect(vc.evidence[0].id).toBe(joined.receiptId);
    // no account ids signed into the publishable credential
    expect(cert.jws).not.toContain(joined.seat.tenant);
    expect(JSON.stringify(vc)).not.toContain(joined.seat.tenant);
  });

  test("double verification: node:crypto and WebCrypto both accept; tampering fails both", async () => {
    issuerKey = (await req("GET", "/.well-known/certificates/jwks.json")).json.keys[0];
    const jws = joined.certificate.jws;
    expect(verifyNode(jws, issuerKey)).toBe(true);
    expect(await verifyWebCrypto(jws, issuerKey)).toBe(true);
    // tamper: widen the caps in the payload, keep the signature
    const [h, p, s] = jws.split(".");
    const payload = decode(p);
    payload.vc.credentialSubject.grantScope.caps.push("payments.x402");
    const forged = `${h}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${s}`;
    expect(verifyNode(forged, issuerKey)).toBe(false);
    expect(await verifyWebCrypto(forged, issuerKey)).toBe(false);
    // a different key does not verify the real certificate
    const other = keypair().publicKey;
    expect(verifyNode(jws, other)).toBe(false);
    expect(await verifyWebCrypto(jws, other)).toBe(false);
  });

  test("public GET /verify/<id> answers valid + claims with no auth and no secrets", async () => {
    const r = await req("GET", `/verify/${joined.certificateId}`);
    expect(r.status).toBe(200);
    expect(r.json.status).toBe("valid");
    expect(r.json.valid).toBe(true);
    expect(r.json.checks.signature).toBe(true);
    expect(r.json.claims.seat).toBe("agent:cert.proof");
    expect(r.json.claims.publicKeyFingerprint).toBe(joined.fingerprint);
    expect(r.json.claims.grantScope.caps).toEqual(["memory.read", "memory.write", "grant.read"]);
    expect(r.json.claims.nonTransferable).toBe(true);
    expect(r.json.jws).toBe(joined.certificate.jws);
    expect(r.text).not.toContain("PRIVATE");
    expect(r.text).not.toContain(joined.key.token);
    // machine alias agrees; unknown id is a plain 404
    const alias = await req("GET", `/api/certificates/${joined.certificateId}`);
    expect(alias.json.status).toBe("valid");
    expect((await req("GET", "/verify/cert_nope_nope")).status).toBe(404);
    // receipt ids still get their human verify page (fall-through intact)
    const page = await req("GET", `/verify/${joined.receiptId}`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
  });

  test("freeze revokes, unfreeze restores (defined behavior)", async () => {
    await admin("POST", "/api/admin/identity/freeze", { body: { tenant: joined.seat.tenant, sub: "agent:cert.proof", reason: "certificate test" } });
    const frozen = await req("GET", `/verify/${joined.certificateId}`);
    expect(frozen.json.status).toBe("revoked");
    expect(frozen.json.valid).toBe(false);
    expect(frozen.json.checks.signature).toBe(true); // signature still good; the seat is stopped
    await admin("POST", "/api/admin/identity/unfreeze", { body: { tenant: joined.seat.tenant, sub: "agent:cert.proof" } });
    const restored = await req("GET", `/verify/${joined.certificateId}`);
    expect(restored.json.status).toBe("valid");
  });

  test("explicit revocation is permanent: unfreeze does not restore it", async () => {
    await dbQuery("UPDATE seat_certificates SET revoked_at = now(), revoked_reason = 'test' WHERE id = $1", [joined.certificateId]);
    const r = await req("GET", `/verify/${joined.certificateId}`);
    expect(r.json.status).toBe("revoked");
    expect(r.json.checks.explicitlyRevoked).toBe(true);
  });

  test("an expired certificate answers expired, and the signed receipt still verifies", async () => {
    const seat = (await dbQuery("SELECT tenant, sub FROM agents WHERE sub = 'agent:cert.proof'")).rows[0];
    const expired = await issueSeatCertificate({
      tenant: seat.tenant,
      sub: seat.sub,
      name: "cert.proof",
      fingerprint: joined.fingerprint,
      publicKeyJwk: kp.publicKey,
      caps: ["memory.read"],
      budget: { usd_cents: 100, calls: 200, deploys: 0 },
      days: 0, // exp == iat: already expired at check time after a tick
      receiptId: joined.receiptId,
    });
    await new Promise((r) => setTimeout(r, 1100));
    const r = await req("GET", `/verify/${expired.id}`);
    expect(r.json.status).toBe("expired");
    expect(r.json.valid).toBe(false);
    expect(r.json.checks.signature).toBe(true);
    // the agent.joined receipt from the same redeem still verifies end to end
    const receipt = await req("POST", "/api/receipts/verify", {
      body: { receipt: joined.receipt.receipt, sig: joined.receipt.sig, kid: joined.receipt.kid },
    });
    expect(receipt.json.valid).toBe(true);
  });
});
