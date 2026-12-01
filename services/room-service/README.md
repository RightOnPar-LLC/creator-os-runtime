# Room Service — COMM-P3 Video path

NATS request/reply microservice for the MeshTool Communications Platform.
Lifecycle/state coordination for video/audio rooms, backed by the local
self-hosted LiveKit server. It is **not** the media database: it stores
only the minimal room record, never media bytes.

## Layout

```text
creator-os-runtime/
  services/room-service/        this crate (binary `room-service`)
  services/media-service/       recording/egress (companion service)
  infrastructure/livekit/       LiveKit install notes + example configs
```

## Room object

```json
{
  "room_id": "uuid",
  "session_id": "uuid",
  "tenant_id": "default",
  "type": "video|audio",
  "participants": [],
  "state": "created",
  "created_at": "...",
  "updated_at": "..."
}
```

States: `created` → `ended` (terminal). There is no `active` state: the
service has no participant feed from LiveKit. Ended rooms stay readable;
`end` is idempotent. The LiveKit room of the same name (`room_id`) is
created on the local LiveKit server at room create and deleted at room
end. Audio rooms are the P4 agent-media path: the room's audio is what
the agent-media bridge will listen to.

Every room links a session: a supplied `session_id` is verified via
`mesh.session.get`; when none is supplied the service creates one via
`mesh.session.create` (type `video` for a video room, `voice` for an
audio room).

## Subjects

Commands — request/reply, queue group `comms-room-service`:

| Subject | Request | Reply |
|---|---|---|
| `mesh.room.create` | `{tenant_id?, type?, session_id?, participants?}` (`type` defaults to `video`) | `{ok, room}` / `{ok:false, error}` |
| `mesh.room.get` | `{room_id}` | `{ok, room}` |
| `mesh.room.end` | `{room_id}` | `{ok, room}` |

Errors: `bad_request`, `not_found`, `ended`, `internal`. A LiveKit
failure on create fails the request (no fake room); on end the LiveKit
delete is best-effort and never blocks the record's end.

Events — published on mutation only, never on read:

| Event | When |
|---|---|
| `mesh.room.created` | create |
| `mesh.room.ended` | end (once; repeat ends emit nothing) |

## LiveKit (house VM, internal only)

- Server `livekit/livekit-server:v1.8.4`, container `livekit`, HTTP
  `127.0.0.1:7880` (loopback-only via `--bind 127.0.0.1`), RTC TCP
  7881 + UDP 50000–50099 (bound on the host's interfaces — the VM has
  no public interface; see `infrastructure/livekit/README.md`).
- Egress `livekit/egress:v1.8.4`, container `livekit-egress`.
- Redis `redis:7-alpine`, container `comms-redis`, `127.0.0.1:6379` —
  the psrpc message bus egress requires (egress panics without it) and
  the server uses so it can reach egress. Pulled forward from Phase 5;
  it carries no business data, only transient psrpc messages.
- API key/secret: generated on the VM, `/home/meshtool/.config/comms/livekit-keys`
  (0600). Never in the repo, never in chat.
- **No LiveKit SIP installed.** No public ports.

## Receipt

`receipt-verify.py a|b` (run on the house VM with the venv python
`/home/meshtool/agent-bus-venv/bin/python`). Phase a runs the full
proving leg: room create via NATS with a session linked, LiveKit room
exists, headless `lk` join publishing demo video + a real audio file,
egress recording start/stop, recording retrievable from MESH_MEDIA,
room end, LiveKit room gone. Phase b runs after a service restart.
Receipt: `RECEIPT-2026-11-30.md` in this directory.
