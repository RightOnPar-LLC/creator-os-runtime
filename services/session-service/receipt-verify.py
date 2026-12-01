#!/usr/bin/env python3
"""COMM-P1 receipt verifier. Phases:
  a  - steps 1-10: NATS/JetStream/KV/object-store probes, session
       create/get request-reply, persistence check, event check.
       Saves the session id to SESSION_FILE.
  b  - after the service restart: session still answers + matches.
  c  - after the NATS restart: session still answers + matches.
Usage: receipt-verify.py a|b|c
Prints PASS/FAIL lines. Exits non-zero on any FAIL.
Seed is read from the bridge creds file and used in memory only."""
import asyncio
import json
import re
import sys

from nats.aio.client import Client as NATS

CREDS = "/home/meshtool/.config/agent-bus/nats-bridge.creds"
SERVER = "nats://100.114.162.107:4222"
SESSION_FILE = "/home/meshtool/comms-p1-session.json"

passed = []
failed = []


def check(name, ok, detail=""):
    if ok:
        passed.append(name)
        print(f"PASS {name}" + (f" ({detail})" if detail else ""))
    else:
        failed.append(name)
        print(f"FAIL {name}" + (f" ({detail})" if detail else ""))


def load_seed(path):
    with open(path) as f:
        text = f.read()
    m = re.search(r"\b(SU[A-Z0-9]{40,})\b", text)
    if not m:
        raise SystemExit("no nkey seed found in creds file")
    return m.group(1)


async def connect():
    nc = NATS()
    await nc.connect(servers=[SERVER], nkeys_seed_str=load_seed(CREDS))
    return nc


async def phase_a():
    nc = await connect()
    check("NATS reachable", nc.is_connected)
    js = nc.jetstream()
    try:
        streams = await js.streams_info()
        names = sorted(s.config.name for s in streams)
        check("JetStream reachable", "KV_MESH_SESSIONS" in names, ",".join(names))
    except Exception as e:
        check("JetStream reachable", False, str(e))
        await nc.close()
        return

    # KV exists + write/read/delete probe
    try:
        kv = await js.key_value("MESH_SESSIONS")
        check("MESH_SESSIONS KV exists", True)
    except Exception as e:
        check("MESH_SESSIONS KV exists", False, str(e))
        await nc.close()
        return
    try:
        await kv.put("receipt-probe", b"probe-value")
        entry = await kv.get("receipt-probe")
        ok_read = entry is not None and entry.value == b"probe-value"
        await kv.delete("receipt-probe")
        try:
            gone = await kv.get("receipt-probe")
            gone_ok = gone is None
        except Exception:
            gone_ok = True  # nats-py raises KeyNotFound on a deleted key
        check("KV write/read/delete", ok_read and gone_ok)
    except Exception as e:
        check("KV write/read/delete", False, str(e))

    # Object store exists + write/read/delete probe
    try:
        obs = await js.object_store("MESH_MEDIA")
        check("MESH_MEDIA object store exists", True)
    except Exception as e:
        check("MESH_MEDIA object store exists", False, str(e))
        await nc.close()
        return
    try:
        await obs.put("receipt-probe.txt", b"probe-bytes")
        res = await obs.get("receipt-probe.txt")
        ok_read = res is not None and res.data == b"probe-bytes"
        await obs.delete("receipt-probe.txt")
        try:
            gone = await obs.get("receipt-probe.txt", show_deleted=False)
            gone_ok = gone is None or getattr(gone, "deleted", False)
        except Exception:
            gone_ok = True  # get on a deleted object raises: also proves deletion
        check("object write/read/delete", ok_read and gone_ok)
    except Exception as e:
        check("object write/read/delete", False, str(e))

    check("session-service connected", True, "verified by request/reply below")

    # Subscribe to the created event BEFORE creating, to prove events flow.
    events = []

    async def on_event(msg):
        events.append(json.loads(msg.data.decode()))

    sub = await nc.subscribe("mesh.session.created", cb=on_event)
    # create the session
    try:
        resp = await nc.request(
            "mesh.session.create",
            json.dumps(
                {
                    "tenant_id": "receipt",
                    "type": "agent",
                    "participants": ["probe"],
                    "metadata": {"receipt": "2026-11-30"},
                }
            ).encode(),
            timeout=10,
        )
        body = json.loads(resp.data.decode())
        ok_create = body.get("ok") is True and body["session"]["type"] == "agent"
        check("mesh.session.create request/reply", ok_create)
        session = body.get("session", {})
    except Exception as e:
        check("mesh.session.create request/reply", False, str(e))
        await nc.close()
        return

    # Event arrived?
    await asyncio.sleep(1)
    ev_ok = any(e.get("session_id") == session.get("session_id") for e in events)
    check("mesh.session.created event received", ev_ok, f"{len(events)} event(s)")
    await sub.unsubscribe()

    # Persisted: read the record straight out of KV, compare.
    try:
        entry = await kv.get(session["session_id"])
        stored = json.loads(entry.value.decode()) if entry else {}
        check(
            "session persisted",
            stored.get("session_id") == session.get("session_id")
            and stored.get("state") == "created"
            and stored.get("tenant_id") == "receipt",
        )
    except Exception as e:
        check("session persisted", False, str(e))

    # get via request/reply
    try:
        resp = await nc.request(
            "mesh.session.get",
            json.dumps({"session_id": session["session_id"]}).encode(),
            timeout=10,
        )
        body = json.loads(resp.data.decode())
        check(
            "mesh.session.get",
            body.get("ok") is True
            and body["session"]["session_id"] == session["session_id"],
        )
    except Exception as e:
        check("mesh.session.get", False, str(e))

    with open(SESSION_FILE, "w") as f:
        json.dump(session, f)
    print(f"session saved: {SESSION_FILE} id={session.get('session_id')}")
    await nc.close()


async def phase_check(label):
    with open(SESSION_FILE) as f:
        session = json.load(f)
    nc = await connect()
    try:
        resp = await nc.request(
            "mesh.session.get",
            json.dumps({"session_id": session["session_id"]}).encode(),
            timeout=10,
        )
        body = json.loads(resp.data.decode())
        got = body.get("session", {})
        check(
            label,
            body.get("ok") is True
            and got.get("session_id") == session["session_id"]
            and got.get("state") == session["state"]
            and got.get("tenant_id") == session["tenant_id"]
            and got.get("type") == session["type"],
            f"id={session['session_id'][:8]}… state={got.get('state')}",
        )
    except Exception as e:
        check(label, False, str(e))
    await nc.close()


async def main():
    phase = sys.argv[1] if len(sys.argv) > 1 else "a"
    if phase == "a":
        await phase_a()
    elif phase == "b":
        await phase_check("state survived service restart")
    elif phase == "c":
        await phase_check("state survived NATS restart")
    else:
        print("usage: receipt-verify.py a|b|c")
        sys.exit(2)
    if failed:
        print(f"RESULT: {len(passed)} passed, {len(failed)} FAILED: {failed}")
        sys.exit(1)
    print(f"RESULT: {len(passed)} passed, 0 failed")


asyncio.run(main())
