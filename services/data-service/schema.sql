-- COMM-P5 Data layer schema — PostgreSQL 16 + pgvector.
-- One database carries both the business records and the vector memory
-- (no separate vector DB: the memory table is small, same-tenant
-- filtered, and pgvector's cosine search is the only vector op needed).
--
-- Applied by setup-postgres.py on the house VM. Safe to re-run
-- (CREATE IF NOT EXISTS throughout).

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS sessions (
    session_id  TEXT PRIMARY KEY,
    tenant_id   TEXT NOT NULL DEFAULT 'default',
    kind        TEXT NOT NULL DEFAULT '',
    state       TEXT NOT NULL DEFAULT '',
    raw         JSONB NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_tenant_idx ON sessions (tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS calls (
    call_id     TEXT PRIMARY KEY,
    session_id  TEXT NOT NULL DEFAULT '',
    tenant_id   TEXT NOT NULL DEFAULT 'default',
    state       TEXT NOT NULL DEFAULT '',
    raw         JSONB NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS calls_tenant_idx ON calls (tenant_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS calls_session_idx ON calls (session_id);

CREATE TABLE IF NOT EXISTS rooms (
    room_id     TEXT PRIMARY KEY,
    session_id  TEXT NOT NULL DEFAULT '',
    tenant_id   TEXT NOT NULL DEFAULT 'default',
    kind        TEXT NOT NULL DEFAULT '',
    state       TEXT NOT NULL DEFAULT '',
    raw         JSONB NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rooms_tenant_idx ON rooms (tenant_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS rooms_session_idx ON rooms (session_id);

-- Agent memory: nomic-embed-text produces 768-dim embeddings.
CREATE TABLE IF NOT EXISTS agent_memories (
    id          TEXT PRIMARY KEY,
    tenant_id   TEXT NOT NULL DEFAULT 'default',
    text        TEXT NOT NULL,
    embedding   vector(768) NOT NULL,
    metadata    JSONB NOT NULL DEFAULT '{}',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS memories_tenant_idx ON agent_memories (tenant_id, created_at DESC);
-- Cosine-similarity index. ivfflat needs rows + ANALYZE before it is
-- useful; with a handful of rows Postgres scans and stays correct.
-- Created only when the table already has rows (setup script handles it).
