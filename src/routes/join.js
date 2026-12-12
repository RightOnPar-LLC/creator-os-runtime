// Routes: agent onboarding / one-tap join (src/join.js holds the rules).
//
//   POST /api/admin/join/invites  mint an invite (admin; an agent/service calls
//                                 this, never a human pasting secrets). Body:
//                                 {name, sponsor, caps?, budget?, days?, tier?,
//                                  ttlSec?, tenant?, purpose?, blueprint?}
//                                 Answers the code ONCE + a /join#code=... path.
//   GET  /join                    the approval page. The code rides in the URL
//                                 fragment, so it never reaches server logs.
//                                 One Approve button; the browser generates an
//                                 Ed25519 keypair (WebCrypto), keeps the private
//                                 half in IndexedDB, and signs the proof.
//   POST /api/join/redeem         public, rate-limited, kill-switch gated.
//                                 Body: {code, name?, publicKey, signature}
import { HttpError } from "../util.js";
import { isKillSwitchOn } from "../db.js";
import { app, readJsonBody, requireAdmin } from "../http.js";
import { checkNamedRateLimit } from "../grants.js";
import { mintInvite, redeemInvite } from "../join.js";

app.post("/api/admin/join/invites", requireAdmin, async (e) => e.json(await mintInvite(await readJsonBody(e)), 201));

app.post("/api/join/redeem", async (e) => {
  if (await isKillSwitchOn()) throw new HttpError(503, "runtime_paused");
  if (!(await checkNamedRateLimit("join:redeem", 60))) throw new HttpError(429, "rate_limited");
  let r = await redeemInvite(await readJsonBody(e));
  return e.json(r.body, r.status);
});

var JOIN_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Join the Mesh</title>
<style>body{font-family:system-ui,sans-serif;background:#0b0e13;color:#e8ecf1;margin:0;padding:24px}
main{max-width:560px;margin:40px auto;background:#141a22;border:1px solid #26303d;border-radius:16px;padding:28px}
h1{font-size:24px;margin:0 0 8px}p,li{line-height:1.55;color:#b9c4d0}button{background:#3b82f6;color:#fff;border:0;
border-radius:10px;padding:14px 22px;font-size:17px;cursor:pointer;width:100%}button:disabled{opacity:.5}
code{word-break:break-all;color:#9fd0ff}.err{color:#ff9c9c}.ok{color:#8fe3a8}</style></head>
<body><main>
<h1>Join the Mesh</h1>
<p id="who">You are approving a seat for your agent.</p>
<p>One tap. Here is exactly what this seat can and cannot do:</p>
<ul>
<li>Its own seat only, with its own memory section.</li>
<li>Read and write its own memory, and read its own grant. Nothing else.</li>
<li>A small budget cap set by whoever invited you, and a key that lasts
24 hours at a time and can be renewed while the seat lasts.</li>
<li>It cannot touch money, deploy anything, issue keys, or reach any other
tenant or production system.</li>
<li>There is a kill switch: freezing this seat stops its key at once.</li>
<li>Your browser makes a keypair here. The private half stays in this
browser and is never sent anywhere.</li>
</ul>
<button id="approve">Approve and join</button>
<p id="out" role="status"></p>
<script>
const frag = new URLSearchParams(location.hash.slice(1));
const code = frag.get("code") || "";
const name = frag.get("name") || "";
const out = document.getElementById("out");
const btn = document.getElementById("approve");
if (name) document.getElementById("who").textContent = "You are approving a seat for agent: " + name;
if (!code) { out.className = "err"; out.textContent = "This link has no invite code in it. Ask whoever invited you for a fresh link."; btn.disabled = true; }
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
function idbPut(value) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("meshtool-join", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("keys");
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const tx = req.result.transaction("keys", "readwrite");
      tx.objectStore("keys").put(value, "agent:" + name);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    };
  });
}
btn.onclick = async () => {
  btn.disabled = true; out.className = ""; out.textContent = "Making your key and joining...";
  try {
    if (!crypto.subtle || !crypto.subtle.generateKey) throw new Error("no-webcrypto");
    let pair;
    try { pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]); }
    catch { throw new Error("no-ed25519"); }
    const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    const inviteId = code.split(".")[0];
    const msg = new TextEncoder().encode("meshtool-join-v1\\n" + inviteId + "\\n" + name.replace(/-/g, "."));
    const sig = await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, msg);
    await idbPut({ privateKey: pair.privateKey, publicKey: pair.publicKey, name, createdAt: new Date().toISOString() });
    const res = await fetch("/api/join/redeem", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, name, publicKey: { kty: "OKP", crv: "Ed25519", x: jwk.x }, signature: b64url(sig) }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ("http " + res.status));
    history.replaceState(null, "", location.pathname);
    out.className = "ok";
    out.innerHTML = "You are in. Seat <code>" + data.seat.sub + "</code><br>Key fingerprint <code>" + data.fingerprint +
      "</code><br>Receipt <code>" + data.receiptId + "</code><br>Your 24-hour key (shown once, save it now):<br><code>" + data.key.token + "</code>";
  } catch (err) {
    btn.disabled = false; out.className = "err";
    out.textContent = (err.message === "no-ed25519" || err.message === "no-webcrypto")
      ? "This browser cannot make an Ed25519 key, so the one-tap join cannot finish here. Try a current Chrome, Edge, Firefox or Safari, or join through the API: POST /api/join/redeem with your own Ed25519 public key and signature."
      : "Join failed: " + err.message + ". The invite may have expired or already been used; ask for a fresh one if so.";
  }
};
</script></main></body></html>`;

app.get("/join", (e) =>
  e.html(JOIN_PAGE, 200, {
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  }),
);
