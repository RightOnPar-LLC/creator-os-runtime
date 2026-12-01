CREATE TABLE IF NOT EXISTS tenants (
    tenant_id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Per-tenant API keys. Only the SHA-256 hash of a key is ever stored;
-- the value itself is returned exactly once, at mint time, over NATS,
-- and is never written to a file, a log, or a repo.
CREATE TABLE IF NOT EXISTS tenant_keys (
    key_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id),
    key_hash TEXT NOT NULL UNIQUE,
    fingerprint TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS tenant_keys_tenant_idx ON tenant_keys (tenant_id);
CREATE INDEX IF NOT EXISTS tenant_keys_hash_idx ON tenant_keys (key_hash);
