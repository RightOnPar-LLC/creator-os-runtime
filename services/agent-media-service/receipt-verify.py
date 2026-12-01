#!/usr/bin/env python3
"""COMM-P4 receipt verifier (house VM only).

Proves one voice turn where the agent hears (local STT transcript from
real room audio), uses a tool (a real MCP call through the gateway,
audited), and answers (local TTS audio played back into the room).

Chain:
  lk publish (Piper-spoken question, real Opus audio) -> LiveKit audio room
  -> agent-media listen (composite egress capture -> faster-whisper STT)
  -> local Ollama engine -> gateway mesh.mcp.call (market/mesh_discover,
  real MCP tools/call, audited in MESH_AUDIT) -> Piper TTS -> lk publish
  back into the room -> capture egress proves the TTS audio landed.

A keeper participant (`lk join-room --publish-demo`) stays in the room
during every voice phase so the egress always has a live publisher
(an egress started with no publishers aborts after ~12s, P3 finding).

Secrets (LiveKit keys, NATS seed) are read from VM files into memory
only, never printed. No cloud speech, no SignalWire, no LiveKit SIP.
"""

import asyncio
import json
import os
import re
import subprocess
import sys
import threading
import time
import urllib.request

import jwt
import nats

NATS_URL = "nats://100.114.162.107:4222"
CREDS_FILE = "/home/meshtool/.config/agent-bus/nats-bridge.creds"
LK_KEYS_FILE = "/home/meshtool/.config/comms/livekit-keys"
LK_URL = "http://127.0.0.1:7880"
LK_BIN = "/home/meshtool/build/lk"
SPEECH_URL = "http://127.0.0.1:8899"
OLLAMA_URL = "http://127.0.0.1:11434"
EGRESS_OUT = "/home/meshtool/comms-media/egress-out"
PIPER_BIN = "/home/meshtool/comms-tts/piper/piper"
PIPER_MODEL = "/home/meshtool/comms-tts/en_US-lessac-medium.onnx"
WORK = "/tmp/comms-p4-receipt"

CHECKS = []


def check(name: str, ok: bool, detail: str = ""):
    CHECKS.append((name, ok, detail))
    print(f"{'PASS' if ok else 'FAIL'} {name}" + (f" — {detail}" if detail and not ok else ""), flush=True)


def load_seed(path: str) -> str:
    with open(path) as f:
        for line in f:
            line = line.strip()
            if line.startswith("SU") and len(line) >= 40:
                return line
    raise SystemExit(f"no nkey seed in {path}")


def load_lk_keys(path: str):
    key = secret = None
    with open(path) as f:
        for line in f:
            line = line.strip()
            if line.startswith("LIVEKIT_API_KEY="):
                key = line.split("=", 1)[1].strip()
            elif line.startswith("LIVEKIT_API_SECRET="):
                secret = line.split("=", 1)[1].strip()
    if not key or not secret:
        raise SystemExit("LiveKit keys not found")
    return key, secret


LK_KEY, LK_SECRET = load_lk_keys(LK_KEYS_FILE)


def lk_token() -> str:
    now = int(time.time())
    return jwt.encode(
        {
            "iss": LK_KEY, "sub": LK_KEY, "jti": os.urandom(8).hex(),
            "exp": now + 3600, "nbf": now - 5,
            "video": {
                "roomCreate": True, "roomJoin": True, "roomList": True,
                "roomRecord": True, "roomAdmin": True, "ingressAdmin": True,
                "egressAdmin": True, "canPublish": True, "canSubscribe": True,
                "canPublishData": True, "canUpdateOwnMetadata": True,
                "recorder": True, "agent": True,
            },
        },
        LK_SECRET, algorithm="HS256",
    )


def lk_api(path: str, body: dict) -> dict:
    req = urllib.request.Request(
        LK_URL + path,
        data=json.dumps(body).encode(),
        headers={"Authorization": f"Bearer {lk_token()}", "Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read().decode())


def egress_start(room: str) -> str:
    v = lk_api("/twirp/livekit.Egress/StartRoomCompositeEgress", {
        "room_name": room,
        "file_outputs": [{"filepath": f"/out/p4-{room[:8]}-{int(time.time())}.mp4"}],
    })
    return v["egress_id"]


def egress_stop(eid: str):
    try:
        lk_api("/twirp/livekit.Egress/StopEgress", {"egress_id": eid})
    except Exception:
        pass


def egress_status(eid: str) -> str:
    try:
        v = lk_api("/twirp/livekit.Egress/ListEgress", {"egress_id": eid})
        items = v.get("items") or []
        return (items[0].get("status") if items else "") or ""
    except Exception:
        return ""


def egress_wait_complete(eid: str, timeout=60) -> str:
    """Wait for EGRESS_COMPLETE and return the host-side file path."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        st = egress_status(eid)
        if st in ("EGRESS_FAILED", "EGRESS_ABORTED"):
            raise RuntimeError(f"egress ended {st}")
        # file lands in the shared egress-out dir; find newest p4-*.mp4
        cands = [f for f in os.listdir(EGRESS_OUT) if f.startswith("p4-") and f.endswith(".mp4")]
        if st == "EGRESS_COMPLETE" and cands:
            newest = max(cands, key=lambda f: os.path.getmtime(os.path.join(EGRESS_OUT, f)))
            return os.path.join(EGRESS_OUT, newest)
        time.sleep(1)
    raise RuntimeError(f"egress {eid} did not complete (last status {egress_status(eid)})")


def http_json(url: str, method="GET", body=None, timeout=30):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode())


def http_bytes(url: str, data: bytes, timeout=60) -> bytes:
    req = urllib.request.Request(url, data=data, method="POST",
                                 headers={"Content-Type": "application/octet-stream"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def ffprobe_audio_secs(path: str) -> float:
    p = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "a:0",
         "-show_entries", "stream=duration", "-of", "csv=p=0", path],
        capture_output=True, text=True, timeout=30)
    try:
        return float(p.stdout.strip())
    except ValueError:
        return 0.0


def stt_file(path: str) -> str:
    with open(path, "rb") as f:
        raw = f.read()
    out = json.loads(http_bytes(f"{SPEECH_URL}/stt", raw))
    return out.get("text", "")


def run(cmd, env_extra=None, timeout=120):
    env = dict(os.environ)
    env.update(env_extra or {})
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, env=env)


class Keeper:
    """A persistent demo-video publisher so the room never empties."""

    def __init__(self, room: str):
        self.proc = None
        self.room = room

    def __enter__(self):
        env = {"LIVEKIT_URL": LK_URL, "LIVEKIT_API_KEY": LK_KEY, "LIVEKIT_API_SECRET": LK_SECRET}
        self.proc = subprocess.Popen(
            [LK_BIN, "join-room", "--room", self.room, "--identity", "receipt-keeper",
             "--publish-demo", "--yes"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env={**os.environ, **env})
        time.sleep(3)
        return self

    def __exit__(self, *a):
        if self.proc:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.proc.kill()


async def main():
    os.makedirs(WORK, exist_ok=True)
    seed = load_seed(CREDS_FILE)
    nc = await nats.connect(NATS_URL, nkeys_seed_str=seed)
    js = nc.jetstream()

    async def req(subject: str, payload: dict, timeout: float = 30):
        msg = await nc.request(subject, json.dumps(payload).encode(), timeout=timeout)
        return json.loads(msg.data.decode())

    # ---------- Phase A: prereqs ----------
    try:
        await js.key_value("MESH_AUDIT")
        check("MESH_AUDIT KV exists", True)
    except Exception as e:
        check("MESH_AUDIT KV exists", False, str(e)[:200])

    try:
        h = http_json(f"{SPEECH_URL}/health")
        check("STT/TTS services running on the VM", h.get("ok") is True,
              f"health={h}")
    except Exception as e:
        check("STT/TTS services running on the VM", False, str(e)[:200])

    try:
        tags = http_json(f"{OLLAMA_URL}/api/tags")
        models = [m["name"] for m in tags.get("models", [])]
        check("engine reachable (local Ollama)", "llama3.1:8b" in models, f"models={models}")
    except Exception as e:
        check("engine reachable (local Ollama)", False, str(e)[:200])

    try:
        r = await req("mesh.mcp.audit.get", {"audit_id": "does-not-exist"})
        check("agent-media service connected", r.get("error") == "not_found", str(r)[:200])
    except Exception as e:
        check("agent-media service connected", False, str(e)[:200])

    try:
        r = await req("mesh.room.get", {"room_id": "does-not-exist"})
        check("room service connected", r.get("error") == "not_found", str(r)[:200])
    except Exception as e:
        check("room service connected", False, str(e)[:200])

    try:
        with urllib.request.urlopen(LK_URL + "/", timeout=5) as resp:
            check("LiveKit running (internal only)", resp.status == 200, f"HTTP {resp.status}")
    except Exception as e:
        check("LiveKit running (internal only)", False, str(e)[:200])

    # ---------- Phase B: gateway ----------
    audit_id = None
    try:
        r = await req("mesh.mcp.call", {"server": "market", "tool": "mesh_discover",
                                        "arguments": {}, "tenant_id": "receipt"}, timeout=60)
        ok = r.get("ok") is True
        count = None
        if ok:
            try:
                count = json.loads(r.get("result", "")).get("count")
            except Exception:
                count = None
        audit_id = r.get("audit_id")
        check("gateway connected (real MCP call)", ok and isinstance(count, int) and count > 0,
              f"count={count} audit_id={audit_id} err={r.get('error')} {str(r.get('detail',''))[:150]}")
    except Exception as e:
        check("gateway connected (real MCP call)", False, str(e)[:200])

    try:
        r = await req("mesh.mcp.audit.get", {"audit_id": audit_id})
        a = r.get("audit", {}) if r.get("ok") else {}
        check("audit record retrievable", r.get("ok") is True and a.get("tool") == "mesh_discover"
              and a.get("allowed") is True and a.get("server") == "market",
              f"audit={str(a)[:200]}")
    except Exception as e:
        check("audit record retrievable", False, str(e)[:200])

    try:
        r = await req("mesh.mcp.call", {"server": "market", "tool": "mesh_signup",
                                        "arguments": {"handle": "must-not-be-created"},
                                        "tenant_id": "receipt"}, timeout=30)
        check("gateway rejects a non-allow-listed tool", r.get("ok") is False
              and r.get("error") == "policy_denied", str(r)[:200])
    except Exception as e:
        check("gateway rejects a non-allow-listed tool", False, str(e)[:200])

    try:
        r = await req("mesh.mcp.call", {"server": "memory", "tool": "agent-memory",
                                        "arguments": {}, "tenant_id": "receipt"}, timeout=30)
        check("gateway reports memory server credential block honestly",
              r.get("ok") is False and r.get("error") == "upstream_auth_required",
              str(r)[:200])
    except Exception as e:
        check("gateway reports memory server credential block honestly", False, str(e)[:200])

    # ---------- Phase C: voice ----------
    # Build the spoken question with local Piper TTS (real speech audio).
    question_wav = f"{WORK}/question.wav"
    question_ogg = f"{WORK}/question.ogg"
    q = "What capabilities can you discover for me?"
    subprocess.run([PIPER_BIN, "--model", PIPER_MODEL, "--output_file", question_wav],
                   input=q.encode(), capture_output=True, check=True, timeout=60)
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", question_wav,
                    "-c:a", "libopus", "-b:a", "64k", question_ogg],
                   check=True, timeout=60)
    check("question audio built (local Piper TTS)", os.path.getsize(question_ogg) > 1000,
          f"{os.path.getsize(question_ogg)} bytes")

    room_id = None
    try:
        r = await req("mesh.room.create", {"tenant_id": "receipt", "type": "audio"}, timeout=30)
        room_id = r.get("room", {}).get("room_id")
        check("audio room created via NATS with a session linked",
              r.get("ok") is True and room_id
              and r.get("room", {}).get("session_id"), str(r)[:200])
    except Exception as e:
        check("audio room created via NATS with a session linked", False, str(e)[:200])

    if room_id:
        lk_env = {"LIVEKIT_URL": LK_URL, "LIVEKIT_API_KEY": LK_KEY, "LIVEKIT_API_SECRET": LK_SECRET}

        def publish_question():
            return run([LK_BIN, "join-room", "--room", room_id, "--identity", "receipt-asker",
                        "--publish", question_ogg, "--exit-after-publish", "--yes"],
                       env_extra=lk_env, timeout=90)

        # C1: listen leg — service captures the room while we speak into it.
        # The listen request runs as an asyncio task (same connection, same
        # loop — no threads sharing the client) while lk publishes in
        # a worker thread so the loop stays alive.
        with Keeper(room_id):
            listen_task = asyncio.create_task(req(
                "mesh.agent.media.listen",
                {"room_id": room_id, "tenant_id": "receipt", "window_secs": 15},
                timeout=120))
            await asyncio.sleep(3)  # let the egress arm
            pub = await asyncio.to_thread(publish_question)
            r = await listen_task
            transcript = (r.get("transcript") or "")
            check("agent hears (local STT transcript from real room audio)",
                  r.get("ok") is True and "abilit" in transcript.lower()
                  and "discover" in transcript.lower(),
                  f"transcript={transcript!r} lk_rc={pub.returncode} err={r.get('error')} {str(r.get('detail',''))[:150]}")

            # C2: speak leg — TTS published into the room, capture proves it landed.
            try:
                eid = egress_start(room_id)
                time.sleep(2)
                r = await req("mesh.agent.media.speak",
                              {"room_id": room_id, "tenant_id": "receipt",
                               "text": "Testing one two three, the agent speaks."},
                              timeout=90)
                time.sleep(2)
                egress_stop(eid)
                f = egress_wait_complete(eid)
                secs = ffprobe_audio_secs(f)
                cap_text = stt_file(f)
                check("agent answers (local TTS audio played back into the room)",
                      r.get("ok") is True and secs > 0.5
                      and ("testing" in cap_text.lower() or "agent" in cap_text.lower()),
                      f"audio_secs={r.get('audio_secs')} captured={secs}s stt={cap_text!r}")
            except Exception as e:
                check("agent answers (local TTS audio played back into the room)", False, str(e)[:200])

            # C3: full turn — hear, engine, real MCP tool, speak.
            # No second capture egress is armed here: LiveKit refuses a
            # second concurrent composite egress on one room (HTTP 503,
            # proved), so the turn's own listen egress is the only one
            # running. The reply landing in the room is proved by
            # composition: C2 proved this exact speak path (same code,
            # same lk publish) puts TTS audio into the room, and the
            # turn's published ogg is STT'd back below to prove its
            # content is the grounded reply.
            try:
                turn_task = asyncio.create_task(req(
                    "mesh.agent.media.turn",
                    {"room_id": room_id, "tenant_id": "receipt", "window_secs": 15},
                    timeout=180))
                await asyncio.sleep(3)
                pub = await asyncio.to_thread(publish_question)
                r = await turn_task
                reply = r.get("reply", "")
                m = re.search(r"count=(\d+)", r.get("tool_summary", "") or "")
                n = m.group(1) if m else None
                heard_ok = "abilit" in (r.get("transcript") or "").lower()
                tool_ok = r.get("tool") == "market/mesh_discover" and n is not None
                ogg_text = ""
                if r.get("ok") is True:
                    oggs = [f for f in os.listdir("/home/meshtool/comms-agent-media")
                            if f.endswith(".ogg")]
                    newest = max(oggs, key=lambda f: os.path.getmtime(
                        os.path.join("/home/meshtool/comms-agent-media", f)))
                    ogg_text = stt_file(os.path.join("/home/meshtool/comms-agent-media", newest))
                spoken_ok = (n is not None and n in ogg_text
                             and "capabilit" in ogg_text.lower())
                check("one voice turn: hears + uses a tool + answers",
                      r.get("ok") is True and heard_ok and tool_ok and spoken_ok,
                      f"transcript={r.get('transcript')!r} reply={reply!r} "
                      f"tool_summary={r.get('tool_summary')!r} lk_rc={pub.returncode} "
                      f"published_ogg_stt={ogg_text!r}")
            except Exception as e:
                check("one voice turn: hears + uses a tool + answers", False, str(e)[:300])

        # C4: room end.
        try:
            r = await req("mesh.room.end", {"room_id": room_id}, timeout=30)
            check("room ended", r.get("ok") is True and r.get("room", {}).get("state") == "ended",
                  str(r)[:200])
        except Exception as e:
            check("room ended", False, str(e)[:200])

    # ---------- Phase D: restart, audit survives ----------
    try:
        subprocess.run(["sudo", "systemctl", "restart", "comms-agent-media.service"],
                       check=True, timeout=60)
        for _ in range(30):
            time.sleep(1)
            p = subprocess.run(["systemctl", "is-active", "comms-agent-media.service"],
                               capture_output=True, text=True)
            if p.stdout.strip() == "active":
                break
        r = await req("mesh.mcp.audit.get", {"audit_id": audit_id}, timeout=30)
        check("service restart, audit survived",
              r.get("ok") is True and r.get("audit", {}).get("tool") == "mesh_discover",
              str(r)[:200])
    except Exception as e:
        check("service restart, audit survived", False, str(e)[:200])

    await nc.close()
    failed = [c for c in CHECKS if not c[1]]
    print(f"\n{len(CHECKS) - len(failed)}/{len(CHECKS)} checks passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    asyncio.run(main())
