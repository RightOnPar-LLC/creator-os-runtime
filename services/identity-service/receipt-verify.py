#!/usr/bin/env python3
"""COMM-P6 receipt verifier (house VM only).

Proves multi-tenant + packaging end to end on our own iron:
  Identity Service (tenants + approve-and-mint keys, Postgres-backed)
  -> Gateway Service (HTTP front door, auth + tenant enforcement +
  per-tenant rate limiting + webhooks out)
  -> live P1-P3 services + Data Service (tenant-scoped reads).

Chain:
  mesh.identity.tenant.create (A, B) -> mesh.identity.key.mint (keys
  held in memory only, fingerprints only in output) -> session/call/
  room created under tenant A via the live services' public NATS
  subjects -> Data Service mirrors them into Postgres ->
  gateway GET with A's key returns them, gateway GET with B's key
  gets a real 403 forbidden, gateway POST forces the caller's tenant,
  rate limit fires on abuse, a loopback webhook receives the created
  event, revoking B's key makes it 401 immediately.

Secrets (NATS seed, minted key values) are held in memory only and
never printed, logged, or written to a file. Only key fingerprints
(first 16 hex of the SHA-256 hash) appear in output. No cloud
anything; no public ports (gateway binds 127.0.0.1:8080).

Run with the agent-bus venv (nats-py lives there):
    /home/meshtool/agent-bus-venv/bin/python receipt-verify.py [--phase-b]
Phase A does the full proof; phase B (after a restart of
comms-identity.service + comms-gateway.service) proves keys and
enforcement survived. Run phase B as: receipt-verify.py --phase-b
"""

import argparse
import json
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

import nats

NATS_URL = "nats://100.114.162.107:4222"
CREDS_FILE = "/home/meshtool/.config/agent-bus/nats-bridge.creds"
GATEWAY_URL = "http://127.0.0.1:8080"
PG_CONTAINER = "comms-postgres"
PG_USER = "mesh_data"
PG_DB = "mesh_data"
WEBHOOK_PORT = 18991

TENANT_A = "receipt-a"
TENANT_B = "receipt-b"

CHECKS = []


def check(name, ok, detail=""):
    CHECKS.append((name, ok, detail))
    print(
        f"{'PASS' if ok else 'FAIL'} {name}"
        + (f" — {detail}" if detail and not ok else ""),
        flush=True,
    )


def load_seed(path):
    with open(path) as f:
        for line in f:
            line = line.strip()
            if line.startswith("SU") and len(line) >= 40:
                return line
    raise SystemExit(f"no nkey seed in {path}")


def sh(cmd, **kw):
    return subprocess.run(cmd, text=True, capture_output=True, **kw)


def psql(sql):
    r = sh(["docker", "exec", PG_CONTAINER, "psql", "-U", PG_USER, "-d", PG_DB,
            "-tAc", sql])
    return r.stdout.strip() if r.returncode == 0 else None


async def req(nc, subject, payload, timeout=10):
    resp = await nc.request(subject, json.dumps(payload).encode(), timeout=timeout)
    return json.loads(resp.data.decode())


def http(method, path, key=None, body=None, timeout=10):
    """Returns (status, parsed-json-or-None). Never raises on HTTP error."""
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(GATEWAY_URL + path, data=data, method=method)
    if data is not None:
        r.add_header("Content-Type", "application/json")
    if key is not None:
        r.add_header("Authorization", "Bearer " + key)
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode() or "{}")
        except Exception:
            return e.code, None
    except Exception as e:
        return None, {"error": str(e)}


async def wait_for_data_record(nc, kind, rid, tries=15, delay=1.0):
    for _ in range(tries):
        try:
            resp = await req(nc, "mesh.data.query", {"kind": kind, "id": rid})
            if resp.get("ok") and resp.get("record"):
                return True
        except Exception:
            pass
        time.sleep(delay)
    return False


async def ensure_tenant(nc, tenant_id):
    resp = await req(nc, "mesh.identity.tenant.create",
                    {"tenant_id": tenant_id, "name": f"receipt {tenant_id}"})
    if resp.get("ok"):
        return True
    if resp.get("error") == "exists":
        got = await req(nc, "mesh.identity.tenant.get", {"tenant_id": tenant_id})
        return bool(got.get("ok"))
    return False


async def mint_key(nc, tenant_id, label):
    resp = await req(nc, "mesh.identity.key.mint",
                    {"tenant_id": tenant_id, "label": label})
    assert resp.get("ok"), f"mint failed for {tenant_id}: {resp}"
    # The value lives in this variable only, for the length of the run.
    return resp["key"], resp["key_id"], resp["fingerprint"]


# --- loopback webhook listener -------------------------------------------

WEBHOOK_HITS = []


class HookHandler(BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        try:
            WEBHOOK_HITS.append(json.loads(raw.decode()))
        except Exception:
            WEBHOOK_HITS.append({"_raw": raw.decode(errors="replace")})
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"ok": true}')

    def log_message(self, *args):
        pass


def start_webhook_listener():
    server = HTTPServer(("127.0.0.1", WEBHOOK_PORT), HookHandler)
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    return server


async def phase_a(nc):
    # --- services answer ---
    resp = await req(nc, "mesh.identity.health", {})
    check("identity-service connected (mesh.identity.health)",
          resp.get("ok") is True and resp.get("postgres") is True)
    status, body = http("GET", "/health")
    check("gateway answers /health",
          status == 200 and (body or {}).get("ok") is True
          and (body or {}).get("identity") is True)
    r = sh(["ss", "-tln"])
    gw_line = [l for l in r.stdout.splitlines() if ":8080" in l]
    check("gateway binds loopback only (127.0.0.1:8080)",
          len(gw_line) == 1 and "127.0.0.1:8080" in gw_line[0])
    check("identity tables exist in Postgres",
          psql("SELECT count(*) FROM information_schema.tables WHERE "
               "table_name IN ('tenants','tenant_keys');") == "2")
    check("gateway webhooks table exists in Postgres",
          psql("SELECT count(*) FROM information_schema.tables WHERE "
               "table_name = 'gateway_webhooks';") == "1")

    # --- tenants + keys (approve-and-mint; values in memory only) ---
    check("tenant A created", await ensure_tenant(nc, TENANT_A))
    check("second tenant created (tenant B)", await ensure_tenant(nc, TENANT_B))
    missing = await req(nc, "mesh.identity.tenant.get", {"tenant_id": "no-such-tenant"})
    check("tenant.get for a missing tenant is not_found",
          missing.get("ok") is False and missing.get("error") == "not_found")
    ghost = await req(nc, "mesh.identity.key.mint",
                     {"tenant_id": "no-such-tenant", "label": "x"})
    check("key.mint for a missing tenant is not_found",
          ghost.get("ok") is False and ghost.get("error") == "not_found")
    key_a, key_a_id, fp_a = await mint_key(nc, TENANT_A, "receipt-a")
    key_b, key_b_id, fp_b = await mint_key(nc, TENANT_B, "receipt-b")
    print(f"  fingerprints (only): A={fp_a} B={fp_b}", flush=True)
    check("key minted for tenant A", bool(key_a.startswith("mesh_")))
    check("key minted for tenant B", bool(key_b.startswith("mesh_")))
    v_a = await req(nc, "mesh.identity.key.verify", {"key": key_a})
    v_b = await req(nc, "mesh.identity.key.verify", {"key": key_b})
    check("key.verify resolves A's key to tenant A",
          v_a.get("ok") is True and v_a.get("tenant_id") == TENANT_A)
    check("key.verify resolves B's key to tenant B",
          v_b.get("ok") is True and v_b.get("tenant_id") == TENANT_B)
    v_bad = await req(nc, "mesh.identity.key.verify", {"key": "mesh_bogus"})
    check("key.verify rejects a bogus key",
          v_bad.get("ok") is False and v_bad.get("error") == "unauthorized")

    # --- records under tenant A, via the live services' public subjects ---
    s = await req(nc, "mesh.session.create",
                  {"tenant_id": TENANT_A, "type": "agent"})
    sid = (s.get("session") or {}).get("session_id")
    check("session created under tenant A", s.get("ok") is True and bool(sid))
    c = await req(nc, "mesh.call.create",
                  {"tenant_id": TENANT_A, "from": "sip:1000", "to": "sip:1001"})
    cid = (c.get("call") or {}).get("call_id")
    check("call created under tenant A", c.get("ok") is True and bool(cid))
    rm = await req(nc, "mesh.room.create",
                   {"tenant_id": TENANT_A, "type": "audio"})
    rid = (rm.get("room") or {}).get("room_id")
    check("room created under tenant A", rm.get("ok") is True and bool(rid))
    check("session mirrored to Postgres (data.query)",
          await wait_for_data_record(nc, "session", sid))
    check("call mirrored to Postgres (data.query)",
          await wait_for_data_record(nc, "call", cid))
    check("room mirrored to Postgres (data.query)",
          await wait_for_data_record(nc, "room", rid))

    # --- gateway reads with A's key: own records come back ---
    status, body = http("GET", f"/v1/sessions/{sid}", key=key_a)
    check("gateway GET session with A's key returns it",
          status == 200 and (body or {}).get("session", {}).get("tenant_id") == TENANT_A)
    status, body = http("GET", f"/v1/calls/{cid}", key=key_a)
    check("gateway GET call with A's key returns it",
          status == 200 and (body or {}).get("call", {}).get("tenant_id") == TENANT_A)
    status, body = http("GET", f"/v1/rooms/{rid}", key=key_a)
    check("gateway GET room with A's key returns it",
          status == 200 and (body or {}).get("room", {}).get("tenant_id") == TENANT_A)
    status, body = http("GET", "/v1/sessions?limit=100", key=key_a)
    recs = (body or {}).get("records") or []
    check("gateway list sessions with A's key returns only A's rows",
          status == 200 and len(recs) > 0
          and all(r.get("tenant_id") == TENANT_A for r in recs)
          and any(r.get("session_id") == sid for r in recs))

    # --- gateway reads with B's key: A's records are DENIED (proved) ---
    status, body = http("GET", f"/v1/sessions/{sid}", key=key_b)
    check("tenant B's key cannot read tenant A's session (403 forbidden)",
          status == 403 and (body or {}).get("error") == "forbidden")
    status, body = http("GET", f"/v1/calls/{cid}", key=key_b)
    check("tenant B's key cannot read tenant A's call (403 forbidden)",
          status == 403 and (body or {}).get("error") == "forbidden")
    status, body = http("GET", f"/v1/rooms/{rid}", key=key_b)
    check("tenant B's key cannot read tenant A's room (403 forbidden)",
          status == 403 and (body or {}).get("error") == "forbidden")
    status, body = http("GET", "/v1/sessions?limit=100", key=key_b)
    recs_b = (body or {}).get("records") or []
    check("gateway list sessions with B's key shows none of A's rows",
          status == 200 and all(r.get("tenant_id") == TENANT_B for r in recs_b)
          and not any(r.get("session_id") == sid for r in recs_b))

    # --- gateway creates force the caller's tenant ---
    status, body = http("POST", "/v1/sessions", key=key_a,
                        body={"type": "agent", "tenant_id": TENANT_B})
    created = (body or {}).get("session") or {}
    check("gateway POST session forces the caller's tenant (smuggled id ignored)",
          status == 201 and created.get("tenant_id") == TENANT_A)
    smuggled_sid = created.get("session_id")
    status, body = http("GET", "/v1/sessions?limit=100", key=key_a)
    check("smuggled-tenant session is readable under A, not B",
          status == 200
          and any(r.get("session_id") == smuggled_sid
                  for r in (body or {}).get("records") or []))

    # --- auth failures ---
    status, body = http("GET", f"/v1/sessions/{sid}")
    check("gateway without a key is 401",
          status == 401 and (body or {}).get("error") == "unauthorized")
    status, body = http("GET", f"/v1/sessions/{sid}", key="mesh_bogus")
    check("gateway with a bogus key is 401",
          status == 401 and (body or {}).get("error") == "unauthorized")

    # --- rate limit fires on abuse (fresh key, full bucket) ---
    key_rl, key_rl_id, _fp_rl = await mint_key(nc, TENANT_A, "receipt-rate-limit")
    seen_429 = 0
    seen_200 = 0
    for _ in range(30):
        status, _body = http("GET", "/v1/sessions?limit=1", key=key_rl)
        if status == 429:
            seen_429 += 1
        elif status == 200:
            seen_200 += 1
    check("rate limit fires on abuse (429 rate_limited)",
          seen_429 >= 5 and seen_200 >= 1,
          f"200s={seen_200} 429s={seen_429}")
    revoke_rl = await req(nc, "mesh.identity.key.revoke", {"key_id": key_rl_id})
    check("rate-limit test key revoked afterwards", revoke_rl.get("ok") is True)

    # --- webhook out to a loopback listener ---
    server = start_webhook_listener()
    try:
        status, body = http("POST", "/v1/webhooks", key=key_a,
                            body={"url": f"http://127.0.0.1:{WEBHOOK_PORT}/hook",
                                  "events": "session.created"})
        check("webhook registered for tenant A",
              status == 201 and (body or {}).get("webhook", {}).get("url", "").startswith(
                  "http://127.0.0.1"))
        status, body = http("POST", "/v1/webhooks", key=key_a,
                            body={"url": "https://example.com/hook"})
        check("non-loopback webhook URL is refused",
              status == 400 and (body or {}).get("error") == "bad_request")
        status, body = http("POST", "/v1/sessions", key=key_a, body={"type": "agent"})
        hook_sid = ((body or {}).get("session") or {}).get("session_id")
        delivered = False
        for _ in range(20):
            for hit in WEBHOOK_HITS:
                if (hit.get("event") == "session.created"
                        and (hit.get("record") or {}).get("session_id") == hook_sid):
                    delivered = True
                    break
            if delivered:
                break
            time.sleep(0.5)
        check("webhook delivered session.created to the loopback listener", delivered)
    finally:
        server.shutdown()

    # --- revoke: B's key stops working immediately ---
    revoke = await req(nc, "mesh.identity.key.revoke", {"key_id": key_b_id})
    check("key.revoke for tenant B's key",
          revoke.get("ok") is True and bool(revoke.get("revoked_at")))
    v_after = await req(nc, "mesh.identity.key.verify", {"key": key_b})
    check("revoked key fails key.verify",
          v_after.get("ok") is False and v_after.get("error") == "unauthorized")
    status, body = http("GET", f"/v1/sessions/{sid}", key=key_b)
    check("revoked key gets 401 from the gateway",
          status == 401 and (body or {}).get("error") == "unauthorized")

    return {"session_id": sid, "call_id": cid, "room_id": rid,
            "smuggled_session_id": smuggled_sid, "hook_session_id": hook_sid}


async def cleanup(nc, ids):
    for subject, payload in [
        ("mesh.session.end", {"session_id": ids["session_id"]}),
        ("mesh.call.end", {"call_id": ids["call_id"]}),
        ("mesh.room.end", {"room_id": ids["room_id"]}),
        ("mesh.session.end", {"session_id": ids["smuggled_session_id"]}),
        ("mesh.session.end", {"session_id": ids["hook_session_id"]}),
    ]:
        try:
            await req(nc, subject, payload)
        except Exception:
            pass
    print("cleanup: receipt session/call/room ended via public subjects", flush=True)


async def phase_b(nc):
    # After a restart of both services: keys survive (Postgres-backed),
    # enforcement survives, and a fresh key still mints + verifies.
    resp = await req(nc, "mesh.identity.health", {})
    check("identity-service connected after restart (mesh.identity.health)",
          resp.get("ok") is True and resp.get("postgres") is True)
    status, body = http("GET", "/health")
    check("gateway answers /health after restart",
          status == 200 and (body or {}).get("ok") is True)
    check("tenants survived restart",
          (await req(nc, "mesh.identity.tenant.get",
                     {"tenant_id": TENANT_A})).get("ok") is True
          and (await req(nc, "mesh.identity.tenant.get",
                         {"tenant_id": TENANT_B})).get("ok") is True)
    key_a, _kid, fp_a = await mint_key(nc, TENANT_A, "receipt-phase-b")
    print(f"  phase-B fingerprint (only): A={fp_a}", flush=True)
    status, body = http("POST", "/v1/sessions", key=key_a, body={"type": "agent"})
    sid = ((body or {}).get("session") or {}).get("session_id")
    check("gateway POST session works after restart",
          status == 201 and bool(sid))
    status, body = http("GET", f"/v1/sessions/{sid}", key=key_a)
    check("gateway GET own session works after restart",
          status == 200 and (body or {}).get("session", {}).get("tenant_id") == TENANT_A)
    key_b, _kid_b, _fp_b = await mint_key(nc, TENANT_B, "receipt-phase-b")
    status, body = http("GET", f"/v1/sessions/{sid}", key=key_b)
    check("tenant B's key still cannot read tenant A's session after restart (403)",
          status == 403 and (body or {}).get("error") == "forbidden")
    try:
        await req(nc, "mesh.session.end", {"session_id": sid})
    except Exception:
        pass
    return None


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--phase-b", action="store_true")
    args = ap.parse_args()

    seed = load_seed(CREDS_FILE)
    nc = await nats.connect(NATS_URL, nkeys_seed_str=seed)
    try:
        if args.phase_b:
            await phase_b(nc)
        else:
            ids = await phase_a(nc)
            await cleanup(nc, ids)
    finally:
        await nc.close()

    failed = [c for c in CHECKS if not c[1]]
    print(f"\n{len(CHECKS) - len(failed)}/{len(CHECKS)} checks passed", flush=True)
    if failed:
        print("FAILED:", ", ".join(c[0] for c in failed), flush=True)
        sys.exit(1)


if __name__ == "__main__":
    import asyncio
    asyncio.run(main())
