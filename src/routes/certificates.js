// Routes: Meshtool Seat Certificates (src/certificates.js holds the rules).
// All PUBLIC, no auth, no secret material — verification is the product.
//
//   GET /.well-known/certificates/jwks.json   issuer public key(s) for JWS checks
//                                             (/.well-known/jwks.json stays the OIDC key)
//   GET /certificates/staging/did.json        did:web document for the staging issuer
//                                             DID (did:web:...:certificates:staging)
//   GET /verify/:id                           certificate ids (cert_*) answer JSON:
//                                             valid|revoked|expired + claims + JWS.
//                                             Any other id falls through to the
//                                             receipt verify page (routes/receipts.js),
//                                             so this file registers BEFORE receipts.
//   GET /api/certificates/:id                 same JSON, machine-shaped alias
import { app } from "../http.js";
import { HttpError } from "../util.js";
import { checkNamedRateLimit } from "../grants.js";
import { certDidDocument, certJwks, getCertificateStatus } from "../certificates.js";

var PUBLIC_CORS = { "access-control-allow-origin": "*", "cache-control": "public, max-age=300" };

app.get("/.well-known/certificates/jwks.json", (e) => e.json(certJwks(), 200, PUBLIC_CORS));

app.get("/certificates/staging/did.json", (e) =>
  e.json(certDidDocument(), 200, { ...PUBLIC_CORS, "content-type": "application/did+json" }),
);

async function certificateStatus(e, id) {
  if (!(await checkNamedRateLimit("certificates:verify", 600))) throw new HttpError(429, "rate_limited");
  let out = await getCertificateStatus(id);
  if (!out) throw new HttpError(404, "certificate_not_found");
  return e.json(out, 200, { "access-control-allow-origin": "*", "cache-control": "no-store" });
}

app.get("/verify/:id", async (e, next) => {
  let id = e.req.param("id");
  if (!String(id).startsWith("cert_")) return next(); // receipt ids keep their human page
  return certificateStatus(e, id);
});

app.get("/api/certificates/:id", (e) => certificateStatus(e, e.req.param("id")));
