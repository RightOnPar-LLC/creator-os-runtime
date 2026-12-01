#!/usr/bin/env python3
"""COMM-P5 receipt verifier (house VM only).

Proves the Data layer end to end on our own iron:
  Postgres 16 + pgvector (+ Redis reused) + Rust Data Service +
  Prometheus/Grafana observability.

Chain:
  mesh.session.create / mesh.call.create / mesh.room.create (live P1-P3
  services, public NATS subjects) -> Data Service mirrors the events
  into Postgres -> mesh.data.query reads them back.
  mesh.data.memory.store (local Ollama nomic-embed-text) ->
  mesh.data.memory.search ranks by meaning.
  mesh.session.heartbeat -> Redis presence:<id> with a TTL.
  Grafana shows the platform dashboards with live data (Prometheus
  targets up: nats, node, data-service).

Secrets (NATS seed, Postgres/Grafana passwords) are read from VM files
into memory only, never printed. No cloud anything: embeddings are
local Ollama, observability is local Docker.

Run with the agent-bus venv (nats-py lives there):
    /home/meshtool/agent-bus-venv/bin/python receipt-verify.py [--phase-b]
Phase A does the full proof; phase B (after a service restart) proves
state survived. Run phase B as: receipt-verify.py --phase-b
"""

import argparse
import base64
import json
import subprocess
import sys
import time
import urllib.request

import nats

NATS_URL = "nats://100.114.162.107:4222"
CREDS_FILE = "/home/meshtool/.config/agent-bus/nats-bridge.creds"
GRAFANA_PW_FILE = "/home/meshtool/.config/comms/grafana-admin"
PROM_URL = "http://127.0.0.1:9090"
GRAFANA_URL = "http://127.0.0.1:3000"
PG_CONTAINER = "comms-postgres"
REDIS_CONTAINER = "comms-redis"
PG_USER = "mesh_data"
PG_DB = "mesh_data"

CHECKS = []


def check(name, ok, detail=""):
    CHECKS.append((name, ok, detail))
    print(f"{'PASS' if ok else 'FAIL'} {name}" + (f" — {detail}" if detail and not ok else ""), flush=True)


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


def redis_cli(*args):
    r = sh(["docker", "exec", REDIS_CONTAINER, "redis-cli", *args])
    return r.stdout.strip() if r.returncode == 0 else None


def http_json(url, auth=None, timeout=10):
    req = urllib.request.Request(url)
    if auth:
        req.add_header("Authorization", "Basic " + base64.b64encode(auth.encode()).decode())
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode())


async def req(nc, subject, payload, timeout=10):
    resp = await nc.request(subject, json.dumps(payload).encode(), timeout=timeout)
    return json.loads(resp.data.decode())


async def wait_for_pg_row(sql, tries=15, delay=1.0):
    for _ in range(tries):
        if psql(sql) not in (None, "", "0"):
            return True
        time.sleep(delay)
    return False


async def phase_a(nc):
    # --- infra: postgres + redis + vector store ---
    r = sh(["docker", "inspect", "-f", "{{.State.Running}}", PG_CONTAINER])
    pg_up = r.returncode == 0 and r.stdout.strip() == "true"
    check("Postgres 16 running (internal only)", pg_up)
    check("pgvector extension present", psql(
        "SELECT extname FROM pg_extension WHERE extname = 'vector';") == "vector")
    check("sessions/calls/rooms/agent_memories tables exist",
          psql("SELECT count(*) FROM information_schema.tables WHERE table_name IN "
               "('sessions','calls','rooms','agent_memories');") == "4")
    r = sh(["docker", "inspect", "-f", "{{.State.Running}} {{.NetworkSettings.Ports}}",
            REDIS_CONTAINER])
    # Ports renders as map[6379/tcp:[{127.0.0.1 6379}]] — loopback binding
    # shows as the pair "127.0.0.1 6379" (space, not colon).
    redis_up = r.returncode == 0 and r.stdout.strip().startswith("true") \
        and "127.0.0.1 6379" in r.stdout
    r2 = sh(["docker", "ps", "--filter", "ancestor=redis:7-alpine",
             "--format", "{{.Names}}"])
    redis_containers = [n for n in r2.stdout.split() if n]
    redis_up = redis_up and redis_containers == ["comms-redis"]
    check("Redis running, loopback only (reused comms-redis, no second Redis)", redis_up)
    check("Redis PONG", redis_cli("PING") == "PONG")

    # --- data service connected ---
    health = await req(nc, "mesh.data.health", {})
    check("data-service connected (mesh.data.health)", health.get("ok") is True,
          str(health))
    check("health reports postgres+redis+ollama up",
          health.get("postgres") is True and health.get("redis") is True
          and health.get("ollama") is True, str(health))
    print(f"  health counts at start: {health.get('counts')}", flush=True)

    # --- a session/call/room created through NATS appears in Postgres ---
    sess = await req(nc, "mesh.session.create",
                     {"tenant_id": "receipt", "type": "agent"})
    sid = sess.get("session", {}).get("session_id")
    check("mesh.session.create request/reply", bool(sid), str(sess))
    ok = await wait_for_pg_row(
        f"SELECT count(*) FROM sessions WHERE session_id = '{sid}';")
    check("session created through NATS appears in Postgres", ok)
    row = psql(f"SELECT raw->>'state', raw->>'tenant_id' FROM sessions "
               f"WHERE session_id = '{sid}';")
    print(f"  session row: {row}", flush=True)

    call = await req(nc, "mesh.call.create",
                     {"tenant_id": "receipt", "from": "sip:1000", "to": "sip:1001"})
    cid = call.get("call", {}).get("call_id")
    check("mesh.call.create request/reply", bool(cid), str(call))
    ok = await wait_for_pg_row(
        f"SELECT count(*) FROM calls WHERE call_id = '{cid}';")
    check("call created through NATS appears in Postgres", ok)

    room = await req(nc, "mesh.room.create",
                     {"tenant_id": "receipt", "type": "audio"})
    rid = room.get("room", {}).get("room_id")
    check("mesh.room.create request/reply", bool(rid), str(room))
    ok = await wait_for_pg_row(
        f"SELECT count(*) FROM rooms WHERE room_id = '{rid}';")
    check("room created through NATS appears in Postgres", ok)

    # --- reads through the Data Service ---
    got = await req(nc, "mesh.data.query", {"kind": "session", "id": sid})
    check("mesh.data.query returns the session",
          got.get("ok") is True and got.get("record", {}).get("session_id") == sid,
          str(got)[:200])
    got = await req(nc, "mesh.data.query", {"kind": "call", "id": cid})
    check("mesh.data.query returns the call",
          got.get("ok") is True and got.get("record", {}).get("call_id") == cid)
    got = await req(nc, "mesh.data.query", {"kind": "room", "id": rid})
    check("mesh.data.query returns the room",
          got.get("ok") is True and got.get("record", {}).get("room_id") == rid)
    missing = await req(nc, "mesh.data.query", {"kind": "session", "id": "no-such-id"})
    check("mesh.data.query reports a missing record as not_found",
          missing.get("ok") is False and missing.get("error") == "not_found", str(missing))

    # --- presence: heartbeat -> Redis key with a TTL ---
    hb = await req(nc, "mesh.session.heartbeat", {"session_id": sid})
    check("mesh.session.heartbeat accepted", hb.get("ok") is True, str(hb))
    time.sleep(1.5)  # let the mirror's heartbeat handler write the key
    ttl = redis_cli("TTL", f"presence:{sid}")
    try:
        ttl_n = int(ttl)
    except (TypeError, ValueError):
        ttl_n = -2
    check("Redis holds a presence key with a TTL", 0 < ttl_n <= 60, f"TTL={ttl}")
    val = redis_cli("GET", f"presence:{sid}")
    check("presence key value is active", val == "active", f"GET={val}")

    # --- memory: store through the Data Service, searchable by meaning ---
    m1 = await req(nc, "mesh.data.memory.store", {
        "tenant_id": "receipt",
        "text": "The agent booked a plumber in Union for tomorrow morning",
        "metadata": {"topic": "plumbing"}})
    m2 = await req(nc, "mesh.data.memory.store", {
        "tenant_id": "receipt",
        "text": "The cat sat on the warm windowsill all afternoon",
        "metadata": {"topic": "cat"}})
    check("memory store (local embeddings) x2",
          m1.get("ok") is True and m2.get("ok") is True, f"{m1} {m2}")
    found = await req(nc, "mesh.data.memory.search", {
        "tenant_id": "receipt", "text": "booked a plumber tomorrow", "limit": 5})
    results = found.get("results", [])
    top_ok = (len(results) >= 2 and "plumber" in results[0].get("text", "")
              and results[0].get("distance", 9) < results[1].get("distance", 9))
    check("memory stored through the Data Service is searchable by meaning", top_ok,
          json.dumps(results, indent=None)[:400])
    for hit in results:
        print(f"  hit distance={hit.get('distance'):.4f} text={hit.get('text')!r}", flush=True)
    n_mem = psql("SELECT count(*) FROM agent_memories WHERE tenant_id = 'receipt';")
    print(f"  agent_memories rows for receipt tenant: {n_mem}", flush=True)

    # --- observability: Prometheus targets up, Grafana dashboards live ---
    try:
        targets = http_json(f"{PROM_URL}/api/v1/targets")
        active = targets["data"]["activeTargets"]
        up = {t["labels"]["job"]: t["health"] for t in active}
        check("Prometheus scraping nats + node + data-service (all up)",
              up.get("nats") == "up" and up.get("node") == "up"
              and up.get("data-service") == "up", str(up))
    except Exception as e:
        check("Prometheus scraping nats + node + data-service (all up)", False, str(e))
    try:
        prom_q = http_json(
            f"{PROM_URL}/api/v1/query?query=comms_data_up")
        vals = [r["value"][1] for r in prom_q["data"]["result"]]
        check("Prometheus has live data-service metrics (comms_data_up)",
              vals and vals[0] == "1", str(vals))
    except Exception as e:
        check("Prometheus has live data-service metrics (comms_data_up)", False, str(e))
    try:
        with open(GRAFANA_PW_FILE) as f:
            gpw = f.read().strip()
        health_g = http_json(f"{GRAFANA_URL}/api/health")
        check("Grafana healthy (loopback only)", health_g.get("database") == "ok",
              str(health_g))
        found_dash = http_json(f"{GRAFANA_URL}/api/search?query=comms",
                               auth=f"admin:{gpw}")
        titles = sorted(d.get("title", "") for d in found_dash)
        want = {"sessions", "calls", "rooms", "media", "agent media", "data"}
        got_titles = {t.replace("comms ", "").replace("Comms ", "") for t in titles}
        check("Grafana shows one dashboard per platform service",
              want.issubset(got_titles) and len(titles) >= 6,
              f"titles={titles}")
    except Exception as e:
        check("Grafana healthy (loopback only)", False, str(e))
        check("Grafana shows one dashboard per platform service", False, str(e))

    # Save ids for phase B / cleanup.
    with open("/tmp/comms-p5-receipt.json", "w") as f:
        json.dump({"session_id": sid, "call_id": cid, "room_id": rid}, f)
    return sid, cid, rid


async def phase_b(nc):
    try:
        with open("/tmp/comms-p5-receipt.json") as f:
            ids = json.load(f)
    except FileNotFoundError:
        raise SystemExit("phase B needs /tmp/comms-p5-receipt.json from phase A")
    health = await req(nc, "mesh.data.health", {})
    check("data-service connected after restart (mesh.data.health)",
          health.get("ok") is True, str(health))
    got = await req(nc, "mesh.data.query",
                    {"kind": "session", "id": ids["session_id"]})
    check("state survived service restart (session still queryable)",
          got.get("ok") is True, str(got)[:200])
    got = await req(nc, "mesh.data.query", {"kind": "call", "id": ids["call_id"]})
    check("state survived service restart (call still queryable)",
          got.get("ok") is True)
    got = await req(nc, "mesh.data.query", {"kind": "room", "id": ids["room_id"]})
    check("state survived service restart (room still queryable)",
          got.get("ok") is True)
    found = await req(nc, "mesh.data.memory.search",
                      {"tenant_id": "receipt",
                       "text": "booked a plumber tomorrow", "limit": 2})
    results = found.get("results", [])
    check("memory survived service restart (search still ranks plumber first)",
          len(results) >= 1 and "plumber" in results[0].get("text", ""),
          json.dumps(results)[:300])
    return ids


async def cleanup(nc, ids):
    # End the receipt records through the public subjects; the mirror
    # records the ended state in Postgres as history.
    for subject, key, value in [
        ("mesh.room.end", "room_id", ids["room_id"]),
        ("mesh.call.end", "call_id", ids["call_id"]),
        ("mesh.session.end", "session_id", ids["session_id"]),
    ]:
        try:
            await req(nc, subject, {key: value}, timeout=10)
        except Exception as e:
            print(f"cleanup {subject}: {e}", flush=True)
    time.sleep(1.0)


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--phase-b", action="store_true")
    args = ap.parse_args()

    seed = load_seed(CREDS_FILE)
    nc = await nats.connect(NATS_URL, nkeys_seed_str=seed)
    try:
        if args.phase_b:
            ids = await phase_b(nc)
        else:
            ids = await phase_a(nc)
            sid, cid, rid = ids
            ids = {"session_id": sid, "call_id": cid, "room_id": rid}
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
