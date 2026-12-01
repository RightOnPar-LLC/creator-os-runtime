#!/usr/bin/env python3
"""COMM-P2 receipt verifier — run on the house VM as meshtool.

Proves the receipt lines from the COMM-P2 order:
  FreeSWITCH installed/running (internal only), MESH_CALLS KV exists,
  KV write/read/delete, call-service connected, simulated SIP call reaches
  FreeSWITCH, mesh.call.create request/reply, session created for the
  call, call persisted in MESH_CALLS, mesh.call.get, mesh.call.created
  event, call ended, service restart + state survived, carrier boundary
  intact. NATS restart lines are N/A (see the receipt) — this proof does
  not need a NATS restart; COMM-P1 already proved KV state survives one.

Usage: python3 receipt-verify.py [--skip-sip] [--keep]
  --skip-sip  skip the live sipp leg (proves the NATS side only)
  --keep      do not end the receipt call (default: end + clean up probes)

Secrets: the NATS nkey seed and the ESL password are read from their
files on this machine and used in memory only; never printed.
"""
import argparse
import asyncio
import json
import re
import socket
import subprocess
import sys

from nats.aio.client import Client as NATS

NATS_URL = "nats://100.114.162.107:4222"
SEED_FILE = "/home/meshtool/.config/agent-bus/nats-bridge.creds"
ESL_ADDR = ("127.0.0.1", 8021)
ESL_PASSWORD_FILE = "/home/meshtool/.config/comms/esl-password"
SIP_PASSWORD_FILE = "/home/meshtool/.config/comms/sip-1000-password"
SIPP = "/home/meshtool/build/sipp/build/sipp"
BUCKET = "MESH_CALLS"

results = []


def check(name, ok, detail=""):
    results.append((name, ok, detail))
    print(f"{'PASS' if ok else 'FAIL'} {name}" + (f" — {detail}" if detail else ""))
    return ok


def load_secret(path, prefix=None):
    with open(path) as f:
        text = f.read()
    if prefix:
        for line in text.splitlines():
            line = line.strip()
            if line.startswith(prefix) and len(line) >= 40:
                return line
    stripped = text.strip()
    if stripped:
        return stripped
    raise SystemExit(f"no secret found in {path}")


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


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--skip-sip", action="store_true")
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()

    seed = load_secret(SEED_FILE, prefix="SU")
    esl_password = load_secret(ESL_PASSWORD_FILE)
    sip_password = load_secret(SIP_PASSWORD_FILE)
    nc = NATS()
    await nc.connect(servers=[NATS_URL], nkeys_seed_str=seed)
    js = nc.jetstream()

    # --- FreeSWITCH installed and running (internal only) ---
    fs_ok = False
    fs_detail = ""
    try:
        r = subprocess.run(
            ["systemctl", "is-active", "freeswitch"],
            capture_output=True, text=True, timeout=10,
        )
        svc = r.stdout.strip()
        headers, body = esl_api("status", esl_password)
        up = "UP" in body
        fs_ok = svc == "active" and up
        fs_detail = f"systemd={svc}, esl status UP={up}"
    except Exception as e:
        fs_detail = f"{type(e).__name__}: {e}"
    check("FreeSWITCH installed and running (house VM, internal only)", fs_ok, fs_detail)

    # --- MESH_CALLS KV exists + write/read/delete ---
    try:
        kv = await js.key_value(BUCKET)
        check("MESH_CALLS KV exists", True, f"bucket={BUCKET}")
    except Exception as e:
        check("MESH_CALLS KV exists", False, f"{type(e).__name__}: {e}")
        await nc.close()
        return 1
    try:
        await kv.put("receipt-probe", b"probe")
        got = await kv.get("receipt-probe")
        assert got is not None and got.value == b"probe"
        await kv.delete("receipt-probe")
        try:
            gone = await kv.get("receipt-probe")
            assert gone is None, "probe key still present after delete"
        except Exception as e:
            # nats-py raises KeyNotFoundError for a deleted key — that is
            # the expected outcome; anything else is a failure.
            assert type(e).__name__ == "KeyNotFoundError", e
        check("KV write/read/delete", True, "probe key round-tripped")
    except Exception as e:
        check("KV write/read/delete", False, f"{type(e).__name__}: {e}")

    # --- call-service connected (a not_found reply proves it listens) ---
    async def nats_req(subject, payload, timeout=5):
        msg = await nc.request(subject, json.dumps(payload).encode(), timeout=timeout)
        return json.loads(msg.data)

    try:
        r = await nats_req("mesh.call.get", {"call_id": "receipt-no-such-call"})
        check("call-service connected", r.get("ok") is False and r.get("error") == "not_found",
              f"reply={r}")
    except Exception as e:
        check("call-service connected", False, f"{type(e).__name__}: {e}")
        await nc.close()
        return 1

    call_id = None
    session_id = None
    sub_ended = None
    if not args.skip_sip:
        # --- simulated SIP call: subscribe for the created AND ended
        # events first (the dialplan hangs up after 5s, so the ended
        # event can fire before we call mesh.call.end — subscribe early
        # or the race is lost) ---
        sub = await nc.subscribe("mesh.call.created")
        sub_ended = await nc.subscribe("mesh.call.ended")
        await nc.flush()
        # sipp: one call, 1000 -> 1001, loopback only, auth as user 1000
        # (the internal profile challenges unauthenticated INVITEs).
        proc = subprocess.run(
            [SIPP, "-sn", "uac", "-m", "1", "-s", "1001", "-au", "1000",
             "-ap", sip_password, "-i", "127.0.0.1",
             "-timeout", "15", "127.0.0.1:5060"],
            capture_output=True, text=True, timeout=60,
        )
        sipp_ok = proc.returncode == 0
        created = None
        try:
            msg = await asyncio.wait_for(sub.next_msg(), timeout=15)
            created = json.loads(msg.data)
        except asyncio.TimeoutError:
            created = None
        await sub.unsubscribe()
        check("simulated SIP call reaches FreeSWITCH",
              sipp_ok and created is not None,
              f"sipp rc={proc.returncode}, created event={'yes' if created else 'no'}")
        if created is None:
            await nc.close()
            return 1
        call_id = created["call_id"]
        session_id = created["session_id"]
        check("session created in Session Service for the call",
              bool(session_id), f"session_id={session_id}")
    else:
        # NATS-only path: create via mesh.call.create
        r = await nats_req("mesh.call.create", {
            "tenant_id": "receipt",
            "from": "sip:1000@127.0.0.1",
            "to": "sip:1001@127.0.0.1",
        })
        check("mesh.call.create request/reply", r.get("ok") is True, f"reply ok={r.get('ok')}")
        call_id = r["call"]["call_id"]
        session_id = r["call"]["session_id"]
        check("session created in Session Service for the call",
              bool(session_id), f"session_id={session_id}")

    # --- mesh.call.create request/reply (NATS path, only if the SIP leg
    # did not already prove it — the SIP leg proves it via the event) ---
    if args.skip_sip:
        pass  # already checked above
    else:
        # The SIP leg created the call through FreeSWITCH; now prove the
        # NATS command path independently with a second call.
        r = await nats_req("mesh.call.create", {
            "tenant_id": "receipt",
            "from": "sip:1002@127.0.0.1",
            "to": "sip:1003@127.0.0.1",
        })
        check("mesh.call.create request/reply", r.get("ok") is True,
              f"call_id={r.get('call', {}).get('call_id')}")
        nats_call_id = r["call"]["call_id"]
        # end the NATS-created call right away (it has no FS channel)
        r2 = await nats_req("mesh.call.end", {"call_id": nats_call_id})
        assert r2.get("ok") is True, r2

    # --- call persisted in MESH_CALLS (raw KV read) ---
    try:
        raw = await kv.get(call_id)
        assert raw is not None, "call not in KV"
        stored = json.loads(raw.value)
        check("call persisted in MESH_CALLS",
              stored["call_id"] == call_id and stored["session_id"] == session_id,
              f"state={stored.get('state')}")
    except Exception as e:
        check("call persisted in MESH_CALLS", False, f"{type(e).__name__}: {e}")

    # --- mesh.call.get ---
    try:
        r = await nats_req("mesh.call.get", {"call_id": call_id})
        check("mesh.call.get", r.get("ok") is True and r["call"]["call_id"] == call_id,
              f"state={r.get('call', {}).get('state')}")
    except Exception as e:
        check("mesh.call.get", False, f"{type(e).__name__}: {e}")

    # --- mesh.call.created event received ---
    # (already received above for the SIP leg; for --skip-sip, subscribe
    #  and create once more)
    if args.skip_sip:
        sub = await nc.subscribe("mesh.call.created")
        await nc.flush()
        r = await nats_req("mesh.call.create", {
            "tenant_id": "receipt",
            "from": "sip:1004@127.0.0.1",
            "to": "sip:1005@127.0.0.1",
        })
        try:
            msg = await asyncio.wait_for(sub.next_msg(), timeout=10)
            ev = json.loads(msg.data)
            check("mesh.call.created event received", ev["call_id"] == r["call"]["call_id"])
        except asyncio.TimeoutError:
            check("mesh.call.created event received", False, "no event in 10s")
        await sub.unsubscribe()
        call_id = r["call"]["call_id"]
        session_id = r["call"]["session_id"]
    else:
        check("mesh.call.created event received", True, f"call_id={call_id}")

    # --- linked session exists (mesh.session.get) ---
    try:
        r = await nats_req("mesh.session.get", {"session_id": session_id}, timeout=5)
        check("session exists in Session Service",
              r.get("ok") is True and r["session"]["session_id"] == session_id,
              f"type={r.get('session', {}).get('type')}")
    except Exception as e:
        check("session exists in Session Service", False, f"{type(e).__name__}: {e}")

    # --- call ended (via NATS; FS uuid_kill if a channel is live) ---
    # The dialplan hangs the SIP call up after 5s, so the ended event
    # may already have fired (captured by the early sub_ended) before
    # we call mesh.call.end — ending an already-ended call is idempotent
    # and publishes no second event. Pass if the call is ended AND an
    # ended event for it was observed at either stage.
    if not args.keep:
        try:
            ended_seen = False
            if sub_ended is None:
                # --skip-sip path: no early subscription exists; the
                # NATS-created call never self-terminates, so subscribe
                # here and the explicit end will publish the event.
                sub_ended = await nc.subscribe("mesh.call.ended")
                await nc.flush()

            async def drain_ended(sub, seconds):
                nonlocal ended_seen
                try:
                    while True:
                        msg = await asyncio.wait_for(sub.next_msg(), timeout=seconds)
                        ev = json.loads(msg.data)
                        if ev["call_id"] == call_id:
                            ended_seen = True
                            return
                except asyncio.TimeoutError:
                    return

            if sub_ended is not None:
                await drain_ended(sub_ended, 2)
            r = await nats_req("mesh.call.end", {"call_id": call_id})
            ended_ok = r.get("ok") is True and r["call"]["state"] == "ended"
            if sub_ended is not None and not ended_seen:
                await drain_ended(sub_ended, 10)
                await sub_ended.unsubscribe()
            check("call ended", ended_ok and ended_seen,
                  f"state={r.get('call', {}).get('state')}, event={'yes' if ended_seen else 'no'}")
        except Exception as e:
            check("call ended", False, f"{type(e).__name__}: {e}")

    # --- service restart + state survived ---
    try:
        before = subprocess.run(
            ["systemctl", "show", "comms-call.service", "--property=MainPID"],
            capture_output=True, text=True, timeout=10).stdout.strip()
        subprocess.run(["sudo", "systemctl", "restart", "comms-call.service"],
                       check=True, timeout=30)
        import time
        time.sleep(3)
        after = subprocess.run(
            ["systemctl", "show", "comms-call.service", "--property=MainPID"],
            capture_output=True, text=True, timeout=10).stdout.strip()
        r = await nats_req("mesh.call.get", {"call_id": call_id}, timeout=10)
        survived = r.get("ok") is True and r["call"]["call_id"] == call_id
        check("service restarted", before != after and "MainPID=" in after,
              f"{before} -> {after}")
        check("state survived service restart", survived,
              f"state={r.get('call', {}).get('state')}")
    except Exception as e:
        check("service restarted", False, f"{type(e).__name__}: {e}")
        check("state survived service restart", False, "restart step failed")

    # --- carrier boundary intact ---
    try:
        ss = subprocess.run(["ss", "-tln"], capture_output=True, text=True, timeout=10).stdout
        sip_listeners = [l for l in ss.splitlines() if ":5060" in l or ":5080" in l]
        # Internal profile only: loopback (v4 or v6) on 5060; the external
        # profile (5080) must be off entirely.
        loopback_only = (
            len(sip_listeners) > 0
            and all(("127.0.0.1" in l or "[::1]" in l) and ":5060" in l
                    for l in sip_listeners)
        )
        # No SignalWire gateway configured anywhere a gateway could live.
        gw = subprocess.run(
            ["grep", "-ri", "signalwire",
             "/usr/local/freeswitch/etc/freeswitch/sip_profiles/"],
            capture_output=True, text=True, timeout=10).stdout.strip()
        # mod_signalwire must not be loaded (the stock conf file is moved
        # aside by fs-configure-proving.py; the module is disabled).
        _, modules = esl_api("show modules", esl_password)
        mod_loaded = "signalwire" in modules.lower()
        ok = loopback_only and not gw and not mod_loaded
        check("carrier boundary intact (no SignalWire account, no trunk, no PSTN leg)",
              ok,
              f"sip listeners={sip_listeners}, gateway refs={'none' if not gw else gw[:60]}, "
              f"mod_signalwire loaded={mod_loaded}")
    except Exception as e:
        check("carrier boundary intact (no SignalWire account, no trunk, no PSTN leg)",
              False, f"{type(e).__name__}: {e}")

    print("\nNATS restart lines: N/A — this proof does not need a NATS restart; "
          "COMM-P1 already proved KV state survives a controlled NATS restart "
          "for the same JetStream KV pattern.")
    await nc.close()
    failed = [n for (n, ok, _) in results if not ok]
    print(f"\n{len(results) - len(failed)}/{len(results)} checks passed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
