#!/usr/bin/env python3
"""COMM-P3 receipt verifier. Phases:
  a  - NATS/JetStream/KV/object-store probes, room + media request/reply,
       session link, LiveKit room, headless WebRTC join (lk: demo video +
       real audio file), egress recording start/stop, recording ready
       event, object retrievable from MESH_MEDIA, room end, LiveKit room
       gone. Saves ids to STATE_FILE.
  b  - after the room/media service restarts: room still answers + matches,
       recording object still retrievable.
Usage: receipt-verify.py a|b
Prints PASS/FAIL lines. Exits non-zero on any FAIL.
Seed is read from the bridge creds file and used in memory only.
LiveKit creds are read from the comms keys file and used in memory only.
"""
import asyncio
import json
import os
import re
import subprocess
import sys
import time

from nats.aio.client import Client as NATS

CREDS = "/home/meshtool/.config/agent-bus/nats-bridge.creds"
LK_KEYS = "/home/meshtool/.config/comms/livekit-keys"
SERVER = "nats://100.114.162.107:4222"
LK_URL = "http://127.0.0.1:7880"
LK_BIN = "/home/meshtool/build/lk"
AUDIO_FILE = "/home/meshtool/comms-media/test/test-audio.ogg"
STATE_FILE = "/home/meshtool/comms-p3-state.json"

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
    m = re.search(r"-----BEGIN NKEY USER SEED-----\s*(\S+)\s*-----END NKEY USER SEED-----", text)
    if m:
        return m.group(1)
    m2 = re.search(r"\b(SU[A-Z0-9]{40,})\b", text)
    if m2:
        return m2.group(1)
    raise SystemExit("no nkey seed found in creds file")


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


async def connect():
    nc = NATS()
    await nc.connect(servers=[SERVER], nkeys_seed_str=load_seed(CREDS))
    return nc


def lk_room_table(env):
    """Returns {room_name: (participants, publishers)} from `lk room list`."""
    p = subprocess.run(
        [LK_BIN, "--url", LK_URL, "room", "list"],
        capture_output=True, text=True, env=env, timeout=30,
    )
    rooms = {}
    for line in p.stdout.splitlines():
        if "│" not in line or "RoomID" in line:
            continue
        cells = [c.strip() for c in line.split("│")[1:-1]]
        if len(cells) == 4 and cells[0].startswith("RM_"):
            try:
                rooms[cells[1]] = (int(cells[2]), int(cells[3]))
            except ValueError:
                pass
    return rooms


async def phase_a():
    nc = await connect()
    env = load_lk_keys(LK_KEYS)
    check("NATS reachable", nc.is_connected)
    js = nc.jetstream()
    try:
        streams = await js.streams_info()
        names = sorted(s.config.name for s in streams)
        check("JetStream reachable", "KV_MESH_ROOMS" in names, ",".join(names))
    except Exception as e:
        check("JetStream reachable", False, str(e))
        await nc.close()
        return

    # MESH_ROOMS KV exists + write/read/delete probe
    try:
        kv = await js.key_value("MESH_ROOMS")
        check("MESH_ROOMS KV exists", True)
    except Exception as e:
        check("MESH_ROOMS KV exists", False, str(e))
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

    # MESH_MEDIA object store exists + write/read/delete probe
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
            gone_ok = True
        check("object write/read/delete", ok_read and gone_ok)
    except Exception as e:
        check("object write/read/delete", False, str(e))

    # Services connected: a get for a missing id must answer not_found
    # (proves the service is listening, not just NATS).
    try:
        resp = await nc.request("mesh.room.get", json.dumps({"room_id": "missing"}).encode(), timeout=10)
        body = json.loads(resp.data.decode())
        check("room-service connected", body.get("ok") is False and body.get("error") == "not_found", str(body)[:80])
    except Exception as e:
        check("room-service connected", False, str(e))
    try:
        resp = await nc.request("mesh.media.record.start", json.dumps({"room_id": "missing"}).encode(), timeout=10)
        body = json.loads(resp.data.decode())
        check("media-service connected", body.get("ok") is False and body.get("error") == "not_found", str(body)[:80])
    except Exception as e:
        check("media-service connected", False, str(e))

    # Subscribe to events BEFORE creating, to prove events flow.
    created_events, ended_events, ready_events = [], [], []

    async def on_created(msg):
        created_events.append(json.loads(msg.data.decode()))

    async def on_ended(msg):
        ended_events.append(json.loads(msg.data.decode()))

    async def on_ready(msg):
        ready_events.append(json.loads(msg.data.decode()))

    sub_c = await nc.subscribe("mesh.room.created", cb=on_created)
    sub_e = await nc.subscribe("mesh.room.ended", cb=on_ended)
    sub_r = await nc.subscribe("mesh.media.recording.ready", cb=on_ready)

    # Create the room (no session_id: the service creates one, type video).
    room = None
    try:
        resp = await nc.request(
            "mesh.room.create",
            json.dumps({"tenant_id": "receipt", "type": "video", "participants": ["probe"]}).encode(),
            timeout=15,
        )
        body = json.loads(resp.data.decode())
        ok_create = body.get("ok") is True and body["room"]["type"] == "video"
        check("mesh.room.create request/reply", ok_create, str(body)[:120])
        room = body.get("room", {})
    except Exception as e:
        check("mesh.room.create request/reply", False, str(e))
        await nc.close()
        return

    await asyncio.sleep(1)
    ev_ok = any(e.get("room_id") == room.get("room_id") for e in created_events)
    check("mesh.room.created event received", ev_ok, f"{len(created_events)} event(s)")

    # Session linked: the room's session exists via the Session Service, type video.
    try:
        resp = await nc.request(
            "mesh.session.get",
            json.dumps({"session_id": room["session_id"]}).encode(),
            timeout=10,
        )
        body = json.loads(resp.data.decode())
        check(
            "room created with session linked",
            body.get("ok") is True
            and body["session"]["session_id"] == room["session_id"]
            and body["session"]["type"] == "video",
            f"session={room.get('session_id','')[:8]}…",
        )
    except Exception as e:
        check("room created with session linked", False, str(e))

    # Persisted: read the record straight out of KV, compare.
    try:
        entry = await kv.get(room["room_id"])
        stored = json.loads(entry.value.decode()) if entry else {}
        check(
            "room persisted",
            stored.get("room_id") == room.get("room_id")
            and stored.get("state") == "created"
            and stored.get("session_id") == room.get("session_id"),
        )
    except Exception as e:
        check("room persisted", False, str(e))

    # LiveKit room exists (same name as room_id).
    try:
        rooms = lk_room_table(env)
        check("LiveKit room exists", room["room_id"] in rooms, f"{len(rooms)} room(s)")
    except Exception as e:
        check("LiveKit room exists", False, str(e))

    # Headless WebRTC join: lk publishes demo video + the real audio file.
    lk_proc = None
    lk_log = open("/tmp/lk-receipt-join.log", "w")
    try:
        lk_proc = subprocess.Popen(
            [LK_BIN, "--url", LK_URL, "join-room", "--room", room["room_id"],
             "--identity", "receipt-probe", "--publish-demo",
             "--publish", AUDIO_FILE],
            stdout=lk_log, stderr=subprocess.STDOUT, env=env,
        )
        publishers_ok = False
        for _ in range(15):
            await asyncio.sleep(2)
            try:
                rooms = lk_room_table(env)
                parts, pubs = rooms.get(room["room_id"], (0, 0))
                if pubs >= 1:
                    publishers_ok = True
                    break
            except Exception:
                pass
        check("headless WebRTC client joined with media", publishers_ok, "publishers>=1")
        if not publishers_ok:
            await nc.close()
            return
    except Exception as e:
        check("headless WebRTC client joined with media", False, str(e))
        await nc.close()
        return

    # Recording start/stop through the Media Service (real LiveKit egress).
    recording = None
    try:
        resp = await nc.request(
            "mesh.media.record.start",
            json.dumps({"room_id": room["room_id"]}).encode(),
            timeout=15,
        )
        body = json.loads(resp.data.decode())
        ok_start = body.get("ok") is True and body["recording"]["state"] == "recording"
        check("media recording started", ok_start, str(body)[:150])
        recording = body.get("recording", {})
    except Exception as e:
        check("media recording started", False, str(e))
    if recording:
        # Record ~12s of real media (demo video loops; audio file is 8s).
        await asyncio.sleep(12)
        try:
            resp = await nc.request(
                "mesh.media.record.stop",
                json.dumps({"recording_id": recording["recording_id"]}).encode(),
                timeout=15,
            )
            body = json.loads(resp.data.decode())
            check(
                "media recording stopped",
                body.get("ok") is True and body["recording"]["state"] == "stopped",
                str(body)[:120],
            )
        except Exception as e:
            check("media recording stopped", False, str(e))

        # Wait for the ready event (egress finalize + upload, up to 180s).
        ready = None
        for _ in range(90):
            await asyncio.sleep(2)
            ready = next(
                (e for e in ready_events if e.get("recording", {}).get("recording_id") == recording["recording_id"]),
                None,
            )
            if ready is not None:
                break
        check(
            "mesh.media.recording.ready event received",
            ready is not None and ready.get("ok") is True,
            str(ready)[:150] if ready else "no event",
        )
        if ready and ready.get("ok") is True:
            object_key = ready["recording"].get("object_key")
            recording["object_key"] = object_key
            # Retrievable from MESH_MEDIA: fetch it back, verify MP4.
            try:
                res = await obs.get(object_key)
                data = res.data if res is not None else b""
                is_mp4 = len(data) > 100_000 and data[4:8] == b"ftyp"
                check(
                    "recording retrievable from MESH_MEDIA",
                    is_mp4,
                    f"{object_key} {len(data)} bytes",
                )
                recording["size_bytes"] = len(data)
            except Exception as e:
                check("recording retrievable from MESH_MEDIA", False, str(e))

    # End the room.
    try:
        if lk_proc is not None:
            lk_proc.terminate()
            try:
                lk_proc.wait(timeout=5)
            except Exception:
                lk_proc.kill()
        resp = await nc.request(
            "mesh.room.end",
            json.dumps({"room_id": room["room_id"]}).encode(),
            timeout=15,
        )
        body = json.loads(resp.data.decode())
        check(
            "room ended",
            body.get("ok") is True and body["room"]["state"] == "ended",
            str(body)[:120],
        )
    except Exception as e:
        check("room ended", False, str(e))
    await asyncio.sleep(1)
    ev_ok = any(e.get("room_id") == room.get("room_id") for e in ended_events)
    check("mesh.room.ended event received", ev_ok, f"{len(ended_events)} event(s)")

    # LiveKit room gone (DeleteRoom on end).
    try:
        gone_ok = False
        for _ in range(5):
            rooms = lk_room_table(env)
            if room["room_id"] not in rooms:
                gone_ok = True
                break
            await asyncio.sleep(2)
        check("LiveKit room deleted on end", gone_ok)
    except Exception as e:
        check("LiveKit room deleted on end", False, str(e))

    await sub_c.unsubscribe()
    await sub_e.unsubscribe()
    await sub_r.unsubscribe()

    with open(STATE_FILE, "w") as f:
        json.dump({"room": room, "recording": recording}, f)
    print(f"state saved: {STATE_FILE} room={room.get('room_id')} recording={recording.get('recording_id') if recording else None}")
    await nc.close()


async def phase_b():
    with open(STATE_FILE) as f:
        state = json.load(f)
    room, recording = state["room"], state.get("recording") or {}
    nc = await connect()
    js = nc.jetstream()
    try:
        resp = await nc.request(
            "mesh.room.get",
            json.dumps({"room_id": room["room_id"]}).encode(),
            timeout=10,
        )
        body = json.loads(resp.data.decode())
        got = body.get("room", {})
        check(
            "state survived service restart",
            body.get("ok") is True
            and got.get("room_id") == room["room_id"]
            and got.get("state") == "ended"
            and got.get("session_id") == room.get("session_id"),
            f"state={got.get('state')}",
        )
    except Exception as e:
        check("state survived service restart", False, str(e))
    if recording.get("object_key"):
        try:
            obs = await js.object_store("MESH_MEDIA")
            res = await obs.get(recording["object_key"])
            data = res.data if res is not None else b""
            check(
                "recording survived service restart (still in MESH_MEDIA)",
                len(data) == recording.get("size_bytes") and data[4:8] == b"ftyp",
                f"{len(data)} bytes",
            )
        except Exception as e:
            check("recording survived service restart (still in MESH_MEDIA)", False, str(e))
    await nc.close()


async def main():
    phase = sys.argv[1] if len(sys.argv) > 1 else "a"
    if phase == "a":
        await phase_a()
    elif phase == "b":
        await phase_b()
    else:
        print("usage: receipt-verify.py a|b")
        sys.exit(2)
    if failed:
        print(f"RESULT: {len(passed)} passed, {len(failed)} FAILED: {failed}")
        sys.exit(1)
    print(f"RESULT: {len(passed)} passed, 0 failed")


asyncio.run(main())
