#!/usr/bin/env python3
"""Cold-start verifier for the COMM-P6 compose stack (house VM only).

Run AFTER `docker compose up` (see cold-start.sh): proves every
platform service answers from the compose stack — NATS, FreeSWITCH
(ESL + a real sipp call), LiveKit (`lk room list`), all seven Rust
services + the speech sidecar + Ollama, Postgres, Redis, and the
observability stack — with the systemd platform stopped.

Secrets (NATS seed, ESL/SIP passwords, LiveKit keys) are read from VM
files into memory only, never printed. No cloud anything; no public
ports (every check is loopback or the tailnet NATS address).

Run with the agent-bus venv (nats-py lives there):
    /home/meshtool/agent-bus-venv/bin/python cold-start-verify.py [--skip-sip]
"""

import argparse
import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

import nats

NATS_URL = "nats://100.114.162.107:4222"
CREDS_FILE = "/home/meshtool/.config/agent-bus/nats-bridge.creds"
ESL_ADDR = ("127.0.0.1", 8021)
ESL_PASSWORD_FILE = "/home/meshtool/.config/comms/esl-password"
SIP_PASSWORD_FILE = "/home/meshtool/.config/comms/sip-1000-password"
SIPP = "/home/meshtool/build/sipp/build/sipp"
LK_BIN = "/home/meshtool/build/lk"
LK_URL = "http://127.0.0.1:7880"
LK_KEYS = "/home/meshtool/.config/comms/livekit-keys"
COMPOSE_FILE = "/home/meshtool/projects/creator-os-runtime/deploy/compose/docker-compose.yml"

EXPECTED_CONTAINERS = [
    "comms-nats-1", "comms-freeswitch-1", "comms-livekit-1",
    "comms-livekit-egress-1", "comms-redis-1", "comms-postgres-1",
    "comms-prometheus-1", "comms-grafana-1", "comms-nats-exporter-1",
    "comms-node-exporter-1", "comms-ollama-1",
    "comms-session-service-1", "comms-call-service-1",
    "comms-room-service-1", "comms-media-service-1",
    "comms-speech-1", "comms-agent-media-service-1",
    "comms-data-service-1", "comms-identity-service-1",
    "comms-gateway-service-1",
]

CHECKS = []


def check(name, ok, detail=""):
    CHECKS.append((name, ok, detail))
    print(
        f"{'PASS' if ok else 'FAIL'} {name}"
        + (f" — {detail}" if detail and not ok else ""),
        flush=True,
    )


def load_secret(path, prefix=None):
    """First non-empty line of a 0600 secret file (same as the P2/P5
    verifiers). With a prefix, the first line starting with it."""
    with open(path) as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            if prefix is None or line.startswith(prefix):
                return line
    raise SystemExit(f"no secret found in {path}")


def load_seed(path):
    return load_secret(path, prefix="SU")


def sh(cmd, **kw):
    return subprocess.run(cmd, text=True, capture_output=True, **kw)


def http_get(url, timeout=10):
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            return resp.status, resp.read().decode(errors="replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode(errors="replace")
    except Exception as e:
        return None, str(e)


def http_json(url, timeout=10):
    status, body = http_get(url, timeout=timeout)
    try:
        return status, json.loads(body)
    except Exception:
        return status, None


async def req(nc, subject, payload, timeout=10):
    resp = await nc.request(subject, json.dumps(payload).encode(), timeout=timeout)
    return json.loads(resp.data.decode())


async def req_retry(nc, subject, payload, tries=6, delay=5.0, timeout=10):
    """NATS request with retries: under compose, services restart into
    place after NATS comes up, so a probe that finds no responders in
    the first seconds is a startup race, not a failure. Returns the
    last response, or raises the last error."""
    last_exc = None
    for _ in range(tries):
        try:
            return await req(nc, subject, payload, timeout=timeout)
        except Exception as e:
            last_exc = e
            time.sleep(delay)
    raise last_exc


async def esl_api_retry(command, password, tries=12, delay=5.0):
    """ESL probe with retries: FreeSWITCH is the slowest starter in
    the stack (source build, many modules)."""
    last_exc = None
    for _ in range(tries):
        try:
            return esl_api(command, password)
        except Exception as e:
            last_exc = e
            time.sleep(delay)
    raise last_exc


def esl_api(command, password, timeout=10):
    """Minimal ESL inbound-socket probe: auth + one api command."""
    s = socket.create_connection(ESL_ADDR, timeout=timeout)
    f = s.makefile("rwb", buffering=0)

    def read_block():
        headers = {}
        while True:
            line = f.readline().decode("utf-8", "replace")
            if not line:
                raise ConnectionError("ESL closed")
            line = line.rstrip("\r\n")
            if not line:
                break
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()
        length = int(headers.get("content-length", "0") or 0)
        body = f.read(length).decode("utf-8", "replace") if length else ""
        return headers, body

    try:
        headers, _ = read_block()
        assert headers.get("content-type") == "auth/request", headers
        f.write(f"auth {password}\n\n".encode())
        headers, _ = read_block()
        assert headers.get("reply-text", "").startswith("+OK"), headers
        f.write(f"api {command}\n\n".encode())
        headers, body = read_block()
        return headers, body
    finally:
        s.close()


def load_lk_keys(path):
    env = dict(os.environ)
    with open(path) as f:
        for line in f:
            line = line.strip()
            if line.startswith("LIVEKIT_API_KEY="):
                env["LIVEKIT_API_KEY"] = line.split("=", 1)[1]
            elif line.startswith("LIVEKIT_API_SECRET="):
                env["LIVEKIT_API_SECRET"] = line.split("=", 1)[1]
    return env


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--skip-sip", action="store_true")
    args = ap.parse_args()

    seed = load_seed(CREDS_FILE)

    # --- compose containers are the ones running ---
    r = sh(["docker", "ps", "--format", "{{.Names}}"])
    running = set(r.stdout.split())
    missing = [c for c in EXPECTED_CONTAINERS if c not in running]
    check("all 20 compose containers running", not missing,
          f"missing: {missing}" if missing else "")

    nc = await nats.connect(NATS_URL, nkeys_seed_str=seed)
    try:
        # --- NATS spine ---
        status, _ = http_get("http://127.0.0.1:8222/healthz")
        check("NATS monitoring answers (/healthz)", status == 200)
        js = nc.jetstream()
        for bucket in ["MESH_SESSIONS", "MESH_CALLS",
                       "MESH_ROOMS", "MESH_AUDIT"]:
            try:
                kv = await js.key_value(bucket)
                info = await kv.status()
                check(f"KV bucket {bucket} exists", info is not None)
            except Exception as e:
                check(f"KV bucket {bucket} exists", False, str(e))
        try:
            # MESH_MEDIA is an object store, not a KV bucket (P1).
            obj = await js.object_store("MESH_MEDIA")
            info = await obj.status()
            check("object store MESH_MEDIA exists", info is not None)
        except Exception as e:
            check("object store MESH_MEDIA exists", False, str(e))

        # --- one probe per Rust service (not_found proves it answers) ---
        probes = [
            ("session-service", "mesh.session.get", {"session_id": "missing"}),
            ("call-service", "mesh.call.get", {"call_id": "missing"}),
            ("room-service", "mesh.room.get", {"room_id": "missing"}),
            ("media-service", "mesh.media.record.start", {"room_id": "missing"}),
            ("agent-media-service", "mesh.mcp.audit.get", {"audit_id": "missing"}),
            ("data-service", "mesh.data.health", {}),
            ("identity-service", "mesh.identity.health", {}),
        ]
        for name, subject, payload in probes:
            try:
                resp = await req_retry(nc, subject, payload)
                if subject.endswith("health"):
                    ok = resp.get("ok") is True
                else:
                    ok = resp.get("ok") is False and resp.get("error") == "not_found"
                check(f"{name} answers ({subject})", ok, str(resp)[:120])
            except Exception as e:
                check(f"{name} answers ({subject})", False, str(e))

        # --- gateway (HTTP) ---
        status, body = http_json("http://127.0.0.1:8080/health")
        check("gateway answers /health from compose",
              status == 200 and (body or {}).get("ok") is True)

        # --- FreeSWITCH: ESL + a real sipp call ---
        esl_password = load_secret(ESL_PASSWORD_FILE)
        try:
            _h, body = await esl_api_retry("status", esl_password)
            check("FreeSWITCH answers ESL (api status UP)", "UP" in body, body[:80])
        except Exception as e:
            check("FreeSWITCH answers ESL (api status UP)", False, str(e))
        if not args.skip_sip:
            sip_password = load_secret(SIP_PASSWORD_FILE)
            # Subscribe for the created event before dialing, and FLUSH:
            # without the flush the SUB may still be in flight when the
            # call happens and the event is missed (P2 lesson — the
            # dialplan hangs up after 5s, so the race is real).
            sub = await nc.subscribe("mesh.call.created")
            await nc.flush()
            proc = sh([SIPP, "-sn", "uac", "-m", "1", "-s", "1001",
                       "-au", "1000", "-ap", sip_password,
                       "-i", "127.0.0.1", "127.0.0.1"],
                      timeout=60)
            created = None
            try:
                msg = await sub.next_msg(timeout=15)
                created = json.loads(msg.data.decode())
            except Exception:
                created = None
            check("sipp call 1000 -> 1001 reaches compose FreeSWITCH",
                  proc.returncode == 0 and created is not None,
                  f"sipp rc={proc.returncode}, created={'yes' if created else 'no'}")
            await sub.unsubscribe()

        # --- LiveKit ---
        env = load_lk_keys(LK_KEYS)
        p = sh([LK_BIN, "--url", LK_URL, "room", "list"],
               env=env, timeout=30)
        check("LiveKit answers (lk room list)", p.returncode == 0,
              p.stderr.strip()[:120])

        # --- speech sidecar + Ollama ---
        status, body = http_json("http://127.0.0.1:8899/health")
        check("speech sidecar answers /health",
              status == 200 and (body or {}).get("ok") is True)
        status, body = http_json("http://127.0.0.1:11434/api/tags")
        models = [m.get("name") for m in (body or {}).get("models") or []]
        check("Ollama answers /api/tags (models present)",
              status == 200 and len(models) > 0, f"models={models}")

        # --- Postgres + Redis (through compose service names) ---
        r = sh(["docker", "compose", "-f", COMPOSE_FILE, "exec", "-T",
                "postgres", "psql", "-U", "mesh_data", "-d", "mesh_data",
                "-tAc", "SELECT 1"])
        check("Postgres answers (SELECT 1)", r.returncode == 0
              and r.stdout.strip() == "1")
        r = sh(["docker", "compose", "-f", COMPOSE_FILE, "exec", "-T",
                "redis", "redis-cli", "ping"])
        check("Redis answers (PING)", r.returncode == 0
              and r.stdout.strip() == "PONG")

        # --- observability ---
        status, body = http_get("http://127.0.0.1:9090/-/healthy")
        check("Prometheus answers (/-/healthy)",
              status == 200 and "Healthy" in body)
        status, body = http_json("http://127.0.0.1:3000/api/health")
        check("Grafana answers (/api/health)",
              status == 200 and (body or {}).get("database") == "ok")
        status, body = http_get("http://127.0.0.1:7777/metrics")
        check("NATS exporter answers (/metrics)",
              status == 200 and "nats" in body.lower())
        status, body = http_get("http://127.0.0.1:9100/metrics")
        check("node exporter answers (/metrics)",
              status == 200 and "node_" in body)
        status, body = http_get("http://127.0.0.1:9108/metrics")
        check("data-service metrics answer (/metrics)",
              status == 200 and "comms_data" in body)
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
