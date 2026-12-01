# Session Service — COMM-P1 Session Spine

NATS request/reply microservice for the MeshTool Communications Platform.
Lifecycle/state coordination for sessions. It is **not** the call database:
it stores only the minimal session record, never call records, media, or
billing state.

## Layout (per the COMM-P1 order)

```text
creator-os-runtime/
  services/session-service/     this crate (binary `session-service`)
  deploy/systemd/comms-session.service
```

Future services (`call-service`, `room-service`, …) and shared crates
(`crates/mesh-session`, …) slot into the same layout; the domain logic here
is factored as modules ready to extract into `crates/mesh-session` later.
Existing runtime code was not moved.

## Session object

```json
{
  "session_id": "uuid",
  "tenant_id": "default",
  "type": "voice|video|agent|device",
  "state": "created",
  "participants": [],
  "metadata": {},
  "created_at": "...",
  "updated_at": "..."
}
```

States: `created` → `active` (first heartbeat) → `ended` (terminal).
Ended sessions stay readable; `end` is idempotent.

## Subjects

Commands — request/reply, queue group `comms-session-service`:

| Subject | Request | Reply |
|---|---|---|
| `mesh.session.create` | `{tenant_id?, type, participants?, metadata?}` | `{ok, session}` / `{ok:false, error}` |
| `mesh.session.get` | `{session_id}` | `{ok, session}` |
| `mesh.session.update` | `{session_id, participants?, metadata?}` (metadata merges) | `{ok, session}` |
| `mesh.session.end` | `{session_id}` | `{ok, session}` |
| `mesh.session.heartbeat` | `{session_id}` | `{ok, session}` |

`type` is required on create. `tenant_id` defaults to `default`.
Errors: `bad_request`, `not_found`, `ended`, `internal`.

Events — published on mutation only, never on read:

| Event | When |
|---|---|
| `mesh.session.created` | create |
| `mesh.session.updated` | update; first heartbeat (`created` → `active`) |
| `mesh.session.ended` | end (once; repeat ends emit nothing) |

## State

JetStream KV bucket `MESH_SESSIONS`, one key per session (`session_id`).
The bucket is created out of band (Phase 1 setup); the service fails loudly
at startup if it does not exist.

## Run

```sh
cargo build --release
MESH_NATS_URL=nats://100.114.162.107:4222 \
MESH_NATS_NKEY_SEED_FILE=/home/meshtool/.config/agent-bus/nats-bridge.creds \
./target/release/session-service
```

Env defaults match the house VM. The seed file path is env-only; the seed
value is never logged. On the VM the service runs under systemd
(`deploy/systemd/comms-session.service`, `Restart=always`).

## Tests

```sh
cargo test
```

Unit tests run against an in-memory store — no NATS needed. Live proof is
the receipt: `RECEIPT-2026-11-30.md` in this directory.

## Notes

- Slice 1 reuses the bridge nkey (the only nkey on the VM with JetStream
  rights). A dedicated per-service nkey is a follow-up: it needs a NATS
  server config change + restart, which is a Phase 1+ decision, not this
  slice.
- Event publish failure is logged but does not fail the request: the KV
  write is the truth; the event is best-effort.
