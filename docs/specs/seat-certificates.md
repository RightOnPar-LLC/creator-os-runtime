# Meshtool Seat Certificates (slice 1, staging issuer)

A seat made by one-tap join (`src/join.js`) also gets a **Seat Certificate**:
a W3C Verifiable Credential (VC 2.0 data model) carried as a JWS
(`typ: vc+jwt`, Ed25519/`EdDSA`), issued at join redeem alongside the signed
`agent.joined` receipt. It proves: this public key is seat X, its grant scope
caps are Z, its budget is B, it expires at T, and the issuer signed that.

**Non-transferable.** The credential names the seat's own public key
(subject `did:key:z6Mk…`, holder binding: presenting it means signing a
challenge with the private half, which never leaves the joiner's device).
The certificate itself carries no bearer power and no tenant/account ids, so
it can be published.

## Endpoints (all public, no auth, no secret material)

| Endpoint | What |
|---|---|
| `GET /.well-known/certificates/jwks.json` | Issuer public key(s). (`/.well-known/jwks.json` remains the OIDC key.) |
| `GET /certificates/staging/did.json` | did:web document for `did:web:runtime.meshtool.ai:certificates:staging` |
| `GET /verify/<cert_id>` | `{status: valid\|revoked\|expired, valid, checks, claims, credential, jws, kid, issuerFingerprint}`. Receipt ids on the same path still get the human verify page. |
| `GET /api/certificates/<cert_id>` | Same JSON, machine alias. |

## Revocation semantics (defined + tested)

- **Freeze the seat** (or its blueprint) → `GET /verify/<id>` answers
  `revoked` immediately. The signature check still passes; the seat is stopped.
- **Unfreeze** → back to `valid`, unless the certificate expired meanwhile.
- **Explicit revocation** (`seat_certificates.revoked_at`) is permanent;
  unfreeze never restores it.
- **Expiry** is the seat's tour length (`days` at join); past it, `expired`.
- A tampered stored JWS answers `invalid` (signature check fails).

## Issuer key: staging first, production is an operator decision

The issuer key is never auto-generated into the database. It is placed by an
operator as a mode-600 file on the host, mounted read-only into the
container, and pointed at with `CERT_ISSUER_KEY_FILE` (or `CERT_ISSUER_KEY`
PEM in env). With no key placed the issuer is *unconfigured*: join still
works, `certificate: null` + `certificateStatus: "issuer_unconfigured"` is
reported plainly, and the JWKS/did endpoints answer 503 — a production
issuer can never appear by accident.

- `CERT_ISSUER_ENV` defaults to `staging` and is stamped into every
  credential (`issuer.environment`, kid `meshtool-cert-staging-<fp8>`).
- `CERT_ISSUER_ENV=production` additionally requires
  `CERT_ISSUER_PROD_APPROVED=1`, or boot refuses. Placing a production
  issuer key is Dw's tap.
- `CERT_ISSUER_EPHEMERAL=1` makes a throwaway in-memory staging key
  (tests/dev only; refused for production).
- Only the public-key fingerprint (`SHA256:<hex>` of the raw key) is ever
  logged or reported. Key material never appears in code, logs, or receipts.
- Each certificate row keeps the issuer public JWK that signed it, so status
  checks survive issuer-key rotation or removal.

## Verify it yourself (no trust in this server)

1. Fetch `/.well-known/certificates/jwks.json`, pick the key by `kid`.
2. Split the JWS on `.`; Ed25519-verify `header.payload` against that key.
3. Read the claims from the payload's `vc.credentialSubject`.
4. Check live status at `GET /verify/<id>` (revocation/expiry are live state;
   the signature alone does not prove the seat is unfrozen).

Tests double-verify the signature two independent ways (node:crypto and
WebCrypto) plus tamper cases: `test/certificates.test.js`.

## Not in this slice

Capability/Job/Verifier certificates, Bitstring Status List, transparency
log, ERC-8004 registration, production issuer key, any public claim. See the
certificates strategy note (2026-12-12) for build order.
