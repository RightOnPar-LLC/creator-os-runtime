# Data Service — COMM-P5 Data layer

NATS request/reply microservice for the MeshTool Communications Platform.
Postgres is the record of truth for history; NATS KV stays the live
coordination state.

## What it does

- **Mirrors** session/call/room records from the NATS KV buckets
  (`MESH_SESSIONS`, `MESH_CALLS`, `MESH_ROOMS`) into Postgres 16, by
  subscribing to the created/updated/ended events the session/call/room
  services already emit, and by **backfilling** existing KV records on
  start. One row per record; `raw` JSONB holds the exact record.
- **Serves reads** (`mesh.data.query`): one record by id, or a list
  filtered by tenant.
- **Agent memory** (`mesh.data.memory.store` / `search`): text is
  embedded by the on-box Ollama host (`nomic-embed-text`, 768 dims,
  open weights, no cloud) and stored in the same Postgres database
  via pgvector; search ranks by cosine distance (`<=>`).
- **Presence** (`mesh.data.presence.set`, plus `mesh.session.heartbeat`
  events): `presence:<session_id>` keys in the **reused**
  `comms-redis` container (pulled forward in P3 for LiveKit egress),
  TTL 60s by default. Ephemeral by design — no business records in
  Redis. Session end clears the key.
- **Metrics**: Prometheus text on loopback `127.0.0.1:9108/metrics`
  (`comms_data_*`), scraped by the platform Prometheus.

## One database, not two

The order allows a separate vector DB only if a concrete reason is
proved. None was: the memory table is tenant-filtered and small,
pgvector's cosine search is the only vector operation, and keeping
records + memory in one Postgres means one backup, one credential,
and memory rows join to business records by `tenant_id`. The receipt
records this as the decision.

## Subjects

Request/reply (queue `comms-data-service`):

```text
mesh.data.query          {kind: session|call|room, id} or {kind, tenant_id?, limit?}
mesh.data.memory.store   {tenant_id?, text, metadata?}
mesh.data.memory.search  {tenant_id?, text, limit?}
mesh.data.presence.set  {session_id, ttl_seconds?}
mesh.data.health         {} -> {ok, postgres, redis, ollama, embed_model, counts}
```

Events consumed (never re-emitted):

```text
mesh.session.created / updated / ended, mesh.session.heartbeat
mesh.call.created / ended
mesh.room.created / ended
```

## Install (house VM)

```sh
# Postgres 16 + pgvector (generates the password into 0600 files, applies schema.sql)
python3 setup-postgres.py

# Observability (Prometheus + Grafana + exporters)
bash ../infrastructure/observability/setup-observability.sh

# Build + install the service
source ~/.cargo/env
cargo build --release
cp target/release/data-service /home/meshtool/bin/data-service
sudo cp comms-data.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now comms-data.service
```

Secrets (locations only, never values): Postgres password
`/home/meshtool/.config/comms/postgres-password` (0600),
`postgres-env` (0600, docker `--env-file`); Grafana admin password
`/home/meshtool/.config/comms/grafana-admin` (0600); NATS seed
`/home/meshtool/.config/agent-bus/nats-bridge.creds` (unchanged).

## Verify

```sh
python3 /home/meshtool/agent-bus-venv/bin/python receipt-verify.py
# (or: /home/meshtool/agent-bus-venv/bin/python receipt-verify.py)
```

See `RECEIPT-2026-11-30.md` for the proved run.
