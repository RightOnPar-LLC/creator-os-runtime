# comms-call-service

Rust NATS microservice for the MeshTool Communications Platform
(COMM-P2 Voice Rail). Owns call state; session state stays with the
Session Service (`services/session-service/`).

## Subjects

Commands (request/reply, queue `comms-call-service`):

```text
mesh.call.create
mesh.call.get
mesh.call.end
```

Events (published on mutation only):

```text
mesh.call.created
mesh.call.ended
```

## Call object

```json
{
  "call_id": "uuid",
  "session_id": "uuid",
  "tenant_id": "default",
  "from": "sip:...|pstn:...",
  "to": "sip:...|pstn:...",
  "state": "created",
  "created_at": "...",
  "updated_at": "..."
}
```

States: `created` → `active` (answered) → `ended` (terminal, idempotent).
Every call is created only after its session exists: the service calls
`mesh.session.create` (type `voice`) first and links by `session_id`.

## FreeSWITCH link (the real voice rail)

The service holds an ESL client to FreeSWITCH's internal event socket
(`MESH_ESL_ADDR`, default `127.0.0.1:8021`, loopback only):

- `CHANNEL_CREATE` → create session + call, publish `mesh.call.created`
- `CHANNEL_ANSWER` → call state `active`
- `CHANNEL_HANGUP` → end call, publish `mesh.call.ended`
- `mesh.call.end` via NATS → `uuid_kill` on the live channel, then end

The FreeSWITCH channel uuid is runtime linkage only (in-memory map) and
is never persisted in the call record.

## Env

```text
MESH_NATS_URL              NATS server (default nats://100.114.162.107:4222)
MESH_NATS_NKEY_SEED_FILE   nkey seed file (default
                           /home/meshtool/.config/agent-bus/nats-bridge.creds)
MESH_CALLS_BUCKET          KV bucket (default MESH_CALLS)
MESH_ESL_ADDR              FreeSWITCH event socket (default 127.0.0.1:8021)
MESH_ESL_PASSWORD_FILE     ESL password file, mode 0600 (default
                           /home/meshtool/.config/comms/esl-password)
```

The nkey seed and ESL password are read into memory at startup and never
logged. The service reuses the bridge nkey for now (same as COMM-P1); a
dedicated per-service nkey is a later decision.

## Run

```sh
cargo test            # unit tests, in-memory store, no NATS needed
cargo build --release
sudo cp target/release/call-service /home/meshtool/bin/call-service
sudo systemctl restart comms-call.service
```

## Receipt

`RECEIPT-2026-11-30.md` in this directory; verifier
`receipt-verify.py` (run on the house VM).
