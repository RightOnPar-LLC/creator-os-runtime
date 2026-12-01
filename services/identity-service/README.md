# Identity Service (COMM-P6)

Rust NATS microservice: the tenant registry + per-tenant keys for the
MeshTool Communications Platform.

## Subjects (request/reply, queue `comms-identity-service`)

| Subject | Request | Reply |
|---|---|---|
| `mesh.identity.tenant.create` | `{tenant_id?, name?}` | `{ok, tenant}` |
| `mesh.identity.tenant.get` | `{tenant_id}` | `{ok, tenant}` or `not_found` |
| `mesh.identity.key.mint` | `{tenant_id, label?}` | `{ok, key_id, tenant_id, fingerprint, label, key, created_at}` |
| `mesh.identity.key.revoke` | `{key_id}` | `{ok, key_id, revoked_at}` or `not_found` |
| `mesh.identity.key.verify` | `{key}` | `{ok, tenant_id, key_id, fingerprint}` or `unauthorized` |
| `mesh.identity.health` | `{}` | `{ok, postgres}` |

## Approve-and-mint (no manual key copy, ever)

Minting generates 32 random bytes, base64url-encodes them behind the
`mesh_` prefix, stores **only the SHA-256 hash** in Postgres
(`tenant_keys.key_hash`), and returns the value **once**, over NATS,
to the requesting caller. The value is never written to a file, a log,
or a repo. Receipts carry only the fingerprint (first 16 hex chars of
the hash). Revoke sets `revoked_at`; a revoked key fails `verify`
immediately, and the Gateway verifies on every request (no caching).

Tenant ids are `[A-Za-z0-9_-]`, 1..64 chars — the same rule the Data
Service enforces. A key can only be minted for a tenant that exists.

## State

Postgres `mesh_data` database, tables `tenants` + `tenant_keys`
(`schema.sql`, created at startup by the service). Same database and
credentials as the Data Service; no new database, no new password.

## Env

- `MESH_NATS_URL` (default `nats://100.114.162.107:4222`)
- `MESH_NATS_NKEY_SEED_FILE` (default `/home/meshtool/.config/agent-bus/nats-bridge.creds`)
- `MESH_IDENTITY_PG_HOST` / `PORT` / `USER` / `DB` (defaults `127.0.0.1` / `5432` / `mesh_data` / `mesh_data`)
- `MESH_IDENTITY_PG_PASSWORD_FILE` (default `/home/meshtool/.config/comms/postgres-password`, 0600)

## Build / install (house VM)

```sh
cargo build --release
sudo cp target/release/identity-service /home/meshtool/bin/identity-service
sudo cp comms-identity.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now comms-identity.service
```

## Verify

`receipt-verify.py` (run with `/home/meshtool/agent-bus-venv/bin/python`)
proves the whole COMM-P6 receipt, including the Gateway. `--phase-b`
re-proves after a service restart.
