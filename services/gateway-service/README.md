# Gateway Service (COMM-P6)

Rust HTTP service: the external front door for the MeshTool
Communications Platform. HTTP in, NATS out.

Loopback only in this job (`127.0.0.1:8080` by default) — public
ingress is a later tap.

## Routes

| Method | Route | Auth | What it does |
|---|---|---|---|
| GET | `/health` | none | liveness; checks the Identity Service over NATS |
| POST | `/v1/sessions` | Bearer key | `mesh.session.create` with the caller's tenant forced |
| GET | `/v1/sessions/:id` | Bearer key | tenant-scoped read (403 on another tenant's record) |
| GET | `/v1/sessions` | Bearer key | list, tenant-scoped |
| POST | `/v1/calls` | Bearer key | `mesh.call.create` (`from`, `to`), tenant forced |
| GET | `/v1/calls/:id`, `/v1/calls` | Bearer key | tenant-scoped read / list |
| POST | `/v1/rooms` | Bearer key | `mesh.room.create`, tenant forced |
| GET | `/v1/rooms/:id`, `/v1/rooms` | Bearer key | tenant-scoped read / list |
| POST | `/v1/webhooks` | Bearer key | register a loopback webhook URL for created events |
| GET | `/v1/webhooks` | Bearer key | list own webhooks |

## Tenancy enforcement (the point of this service)

The Gateway is the enforcement point, and it is additive — no
existing service was modified:

1. **Authenticate**: every `/v1/*` call verifies the Bearer key
   against the Identity Service over NATS (`mesh.identity.key.verify`)
   on every request. No caching, so a revoke bites immediately.
2. **Rate-limit**: token bucket per key fingerprint (default capacity
   10, refill 1/s). Abuse gets `429 rate_limited` + `Retry-After: 1`.
3. **Enforce**: creates force `tenant_id` to the authenticated
   tenant (a smuggled tenant id in the body is overwritten).
   Single-record reads go through `mesh.data.query`, which does not
   filter a single-id query by tenant — so the Gateway compares the
   returned record's `tenant_id` to the caller's tenant and answers
   **403 forbidden** on a mismatch (a real denial, not an empty 404).
   Lists pass the authenticated tenant as the query's `tenant_id`.

## Webhooks out

The Gateway subscribes to `mesh.session.created`, `mesh.call.created`,
and `mesh.room.created` and POSTs `{event, tenant_id, record}` to
each registered URL for that tenant whose event list matches.
Registered URLs must be loopback (`127.0.0.0/8`, `::1`, `localhost`)
in this job — public webhook egress is a later tap. Delivery failures
are logged, never fatal.

## Env

- `MESH_NATS_URL` (default `nats://100.114.162.107:4222`)
- `MESH_NATS_NKEY_SEED_FILE` (default `/home/meshtool/.config/agent-bus/nats-bridge.creds`)
- `MESH_GATEWAY_ADDR` (default `127.0.0.1:8080`)
- `MESH_GATEWAY_PG_HOST` / `PORT` / `USER` / `DB` (defaults `127.0.0.1` / `5432` / `mesh_data` / `mesh_data`)
- `MESH_GATEWAY_PG_PASSWORD_FILE` (default `/home/meshtool/.config/comms/postgres-password`, 0600)
- `MESH_GATEWAY_RATE_CAPACITY` (default `10`), `MESH_GATEWAY_RATE_REFILL` (default `1`)

Webhook registrations live in Postgres table `gateway_webhooks`
(created at startup by the service).

## Build / install (house VM)

```sh
cargo build --release
sudo cp target/release/gateway-service /home/meshtool/bin/gateway-service
sudo cp comms-gateway.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now comms-gateway.service
```

## Verify

`../identity-service/receipt-verify.py` proves the COMM-P6 receipt
end to end (identity + gateway + tenant enforcement + rate limit +
webhooks). `--phase-b` re-proves after a service restart.
