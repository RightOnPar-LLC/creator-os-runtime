//! Record + vector-memory store for the Data Service.
//!
//! Postgres is the record of truth for history; NATS KV stays the live
//! coordination state. The `RecordStore` trait keeps the domain logic
//! testable without a database; `PostgresStore` is the real backend and
//! `MemoryStore` is the in-memory stand-in used by unit tests.
//!
//! Tables (see `schema.sql`):
//!   sessions / calls / rooms — one row per mirrored record, `raw` JSONB
//!     holds the exact record as it arrived over NATS.
//!   agent_memories — id, tenant_id, text, embedding vector(768),
//!     metadata JSONB, created_at.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
#[cfg(test)]
use std::collections::HashMap;
#[cfg(test)]
use std::sync::Mutex as StdMutex;
use tokio::sync::Mutex as AsyncMutex;

/// One mirrored business record: its id, tenant, and the exact JSON that
/// arrived over NATS.
#[derive(Debug, Clone)]
pub struct Record {
    pub id: String,
    pub tenant_id: String,
    pub raw: serde_json::Value,
}

/// One agent memory row.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryRecord {
    pub id: String,
    pub tenant_id: String,
    pub text: String,
    pub embedding: Vec<f32>,
    pub metadata: serde_json::Value,
    pub created_at: String,
}

/// A memory search hit: the stored text plus its cosine distance to the
/// query embedding (0 = identical direction, 2 = opposite).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryHit {
    pub id: String,
    pub tenant_id: String,
    pub text: String,
    pub metadata: serde_json::Value,
    pub distance: f64,
    pub created_at: String,
}

/// Row counts, for `mesh.data.health` and the metrics endpoint.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Counts {
    pub sessions: i64,
    pub calls: i64,
    pub rooms: i64,
    pub memories: i64,
}

#[derive(Debug, Clone)]
pub enum StoreError {
    #[allow(dead_code)]
    NotFound,
    Internal(String),
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StoreError::NotFound => write!(f, "not_found"),
            StoreError::Internal(d) => write!(f, "internal: {d}"),
        }
    }
}

impl std::error::Error for StoreError {}

impl From<tokio_postgres::Error> for StoreError {
    fn from(e: tokio_postgres::Error) -> Self {
        StoreError::Internal(e.to_string())
    }
}

#[async_trait]
pub trait RecordStore: Send + Sync {
    async fn upsert_session(&self, rec: &Record) -> Result<(), StoreError>;
    async fn upsert_call(&self, rec: &Record) -> Result<(), StoreError>;
    async fn upsert_room(&self, rec: &Record) -> Result<(), StoreError>;
    async fn get_session(&self, id: &str) -> Result<Option<serde_json::Value>, StoreError>;
    async fn get_call(&self, id: &str) -> Result<Option<serde_json::Value>, StoreError>;
    async fn get_room(&self, id: &str) -> Result<Option<serde_json::Value>, StoreError>;
    async fn list_sessions(
        &self,
        tenant_id: Option<&str>,
        limit: i64,
    ) -> Result<Vec<serde_json::Value>, StoreError>;
    async fn list_calls(
        &self,
        tenant_id: Option<&str>,
        limit: i64,
    ) -> Result<Vec<serde_json::Value>, StoreError>;
    async fn list_rooms(
        &self,
        tenant_id: Option<&str>,
        limit: i64,
    ) -> Result<Vec<serde_json::Value>, StoreError>;
    async fn store_memory(&self, mem: &MemoryRecord) -> Result<(), StoreError>;
    async fn search_memories(
        &self,
        tenant_id: Option<&str>,
        embedding: &[f32],
        limit: i64,
    ) -> Result<Vec<MemoryHit>, StoreError>;
    async fn counts(&self) -> Result<Counts, StoreError>;
}

/// Postgres backend: one `tokio-postgres` client behind a mutex. The
/// service is a low-rate mirror, not a hot path — a single connection is
/// enough and keeps the failure modes obvious.
pub struct PostgresStore {
    client: AsyncMutex<tokio_postgres::Client>,
}

impl PostgresStore {
    pub async fn connect(dsn: &str) -> Result<Self, StoreError> {
        let (client, connection) = tokio_postgres::connect(dsn, tokio_postgres::NoTls)
            .await
            .map_err(StoreError::from)?;
        tokio::spawn(async move {
            if let Err(e) = connection.await {
                eprintln!("[data-service] postgres connection error: {e}");
            }
        });
        Ok(Self {
            client: AsyncMutex::new(client),
        })
    }
}

/// Parse an RFC3339 timestamp out of a record, falling back to now.
/// The raw JSONB column always holds the exact original value; this is
/// only for the indexed `created_at`/`updated_at` columns.
fn parse_ts(raw: &serde_json::Value, field: &str) -> chrono::DateTime<chrono::Utc> {
    raw.get(field)
        .and_then(|v| v.as_str())
        .and_then(|s| s.parse::<chrono::DateTime<chrono::Utc>>().ok())
        .unwrap_or_else(chrono::Utc::now)
}

fn kind_of(raw: &serde_json::Value) -> String {
    raw.get("type")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

fn state_of(raw: &serde_json::Value) -> String {
    raw.get("state")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

fn str_field(raw: &serde_json::Value, field: &str) -> String {
    raw.get(field)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

/// Render an embedding as a pgvector literal: `[0.123456,-0.012345,...]`.
pub fn embedding_literal(embedding: &[f32]) -> String {
    let parts: Vec<String> = embedding.iter().map(|v| format!("{v:.6}")).collect();
    format!("[{}]", parts.join(","))
}

#[async_trait]
impl RecordStore for PostgresStore {
    async fn upsert_session(&self, rec: &Record) -> Result<(), StoreError> {
        let created = parse_ts(&rec.raw, "created_at");
        let updated = parse_ts(&rec.raw, "updated_at");
        let kind = kind_of(&rec.raw);
        let state = state_of(&rec.raw);
        let client = self.client.lock().await;
        client
            .execute(
                "INSERT INTO sessions (session_id, tenant_id, kind, state, raw, created_at, updated_at) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7) \
                 ON CONFLICT (session_id) DO UPDATE SET tenant_id = EXCLUDED.tenant_id, kind = EXCLUDED.kind, \
                 state = EXCLUDED.state, raw = EXCLUDED.raw, updated_at = EXCLUDED.updated_at",
                &[&rec.id, &rec.tenant_id, &kind, &state, &rec.raw, &created, &updated],
            )
            .await?;
        Ok(())
    }

    async fn upsert_call(&self, rec: &Record) -> Result<(), StoreError> {
        let created = parse_ts(&rec.raw, "created_at");
        let updated = parse_ts(&rec.raw, "updated_at");
        let session_id = str_field(&rec.raw, "session_id");
        let state = state_of(&rec.raw);
        let client = self.client.lock().await;
        client
            .execute(
                "INSERT INTO calls (call_id, session_id, tenant_id, state, raw, created_at, updated_at) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7) \
                 ON CONFLICT (call_id) DO UPDATE SET session_id = EXCLUDED.session_id, \
                 tenant_id = EXCLUDED.tenant_id, state = EXCLUDED.state, raw = EXCLUDED.raw, \
                 updated_at = EXCLUDED.updated_at",
                &[&rec.id, &session_id, &rec.tenant_id, &state, &rec.raw, &created, &updated],
            )
            .await?;
        Ok(())
    }

    async fn upsert_room(&self, rec: &Record) -> Result<(), StoreError> {
        let created = parse_ts(&rec.raw, "created_at");
        let updated = parse_ts(&rec.raw, "updated_at");
        let session_id = str_field(&rec.raw, "session_id");
        let kind = kind_of(&rec.raw);
        let state = state_of(&rec.raw);
        let client = self.client.lock().await;
        client
            .execute(
                "INSERT INTO rooms (room_id, session_id, tenant_id, kind, state, raw, created_at, updated_at) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
                 ON CONFLICT (room_id) DO UPDATE SET session_id = EXCLUDED.session_id, \
                 tenant_id = EXCLUDED.tenant_id, kind = EXCLUDED.kind, state = EXCLUDED.state, \
                 raw = EXCLUDED.raw, updated_at = EXCLUDED.updated_at",
                &[&rec.id, &session_id, &rec.tenant_id, &kind, &state, &rec.raw, &created, &updated],
            )
            .await?;
        Ok(())
    }

    async fn get_session(&self, id: &str) -> Result<Option<serde_json::Value>, StoreError> {
        let client = self.client.lock().await;
        let row = client
            .query_opt("SELECT raw FROM sessions WHERE session_id = $1", &[&id])
            .await?;
        Ok(row.map(|r| r.get(0)))
    }

    async fn get_call(&self, id: &str) -> Result<Option<serde_json::Value>, StoreError> {
        let client = self.client.lock().await;
        let row = client
            .query_opt("SELECT raw FROM calls WHERE call_id = $1", &[&id])
            .await?;
        Ok(row.map(|r| r.get(0)))
    }

    async fn get_room(&self, id: &str) -> Result<Option<serde_json::Value>, StoreError> {
        let client = self.client.lock().await;
        let row = client
            .query_opt("SELECT raw FROM rooms WHERE room_id = $1", &[&id])
            .await?;
        Ok(row.map(|r| r.get(0)))
    }

    async fn list_sessions(
        &self,
        tenant_id: Option<&str>,
        limit: i64,
    ) -> Result<Vec<serde_json::Value>, StoreError> {
        let client = self.client.lock().await;
        let rows = client
            .query(
                "SELECT raw FROM sessions WHERE ($1::text IS NULL OR tenant_id = $1) \
                 ORDER BY updated_at DESC LIMIT $2",
                &[&tenant_id, &limit],
            )
            .await?;
        Ok(rows.iter().map(|r| r.get(0)).collect())
    }

    async fn list_calls(
        &self,
        tenant_id: Option<&str>,
        limit: i64,
    ) -> Result<Vec<serde_json::Value>, StoreError> {
        let client = self.client.lock().await;
        let rows = client
            .query(
                "SELECT raw FROM calls WHERE ($1::text IS NULL OR tenant_id = $1) \
                 ORDER BY updated_at DESC LIMIT $2",
                &[&tenant_id, &limit],
            )
            .await?;
        Ok(rows.iter().map(|r| r.get(0)).collect())
    }

    async fn list_rooms(
        &self,
        tenant_id: Option<&str>,
        limit: i64,
    ) -> Result<Vec<serde_json::Value>, StoreError> {
        let client = self.client.lock().await;
        let rows = client
            .query(
                "SELECT raw FROM rooms WHERE ($1::text IS NULL OR tenant_id = $1) \
                 ORDER BY updated_at DESC LIMIT $2",
                &[&tenant_id, &limit],
            )
            .await?;
        Ok(rows.iter().map(|r| r.get(0)).collect())
    }

    async fn store_memory(&self, mem: &MemoryRecord) -> Result<(), StoreError> {
        let created: chrono::DateTime<chrono::Utc> = mem
            .created_at
            .parse()
            .unwrap_or_else(|_| chrono::Utc::now());
        let lit = embedding_literal(&mem.embedding);
        let client = self.client.lock().await;
        // NOTE: `$4::text::vector`, not `$4::vector` — tokio-postgres
        // infers the parameter type from the cast, and it cannot encode
        // a Rust String as `vector`. Casting through text lets Postgres
        // parse the literal itself.
        client
            .execute(
                "INSERT INTO agent_memories (id, tenant_id, text, embedding, metadata, created_at) \
                 VALUES ($1, $2, $3, $4::text::vector, $5, $6)",
                &[&mem.id, &mem.tenant_id, &mem.text, &lit, &mem.metadata, &created],
            )
            .await?;
        Ok(())
    }

    async fn search_memories(
        &self,
        tenant_id: Option<&str>,
        embedding: &[f32],
        limit: i64,
    ) -> Result<Vec<MemoryHit>, StoreError> {
        let lit = embedding_literal(embedding);
        let client = self.client.lock().await;
        let rows = client
            .query(
                "SELECT id, tenant_id, text, metadata, created_at, embedding <=> $1::text::vector AS distance \
                 FROM agent_memories WHERE ($2::text IS NULL OR tenant_id = $2) \
                 ORDER BY distance ASC LIMIT $3",
                &[&lit, &tenant_id, &limit],
            )
            .await?;
        Ok(rows
            .iter()
            .map(|r| {
                let created: chrono::DateTime<chrono::Utc> = r.get(4);
                MemoryHit {
                    id: r.get(0),
                    tenant_id: r.get(1),
                    text: r.get(2),
                    metadata: r.get(3),
                    distance: r.get(5),
                    created_at: created.to_rfc3339(),
                }
            })
            .collect())
    }

    async fn counts(&self) -> Result<Counts, StoreError> {
        let client = self.client.lock().await;
        let row = client
            .query_one(
                "SELECT (SELECT count(*) FROM sessions), (SELECT count(*) FROM calls), \
                 (SELECT count(*) FROM rooms), (SELECT count(*) FROM agent_memories)",
                &[],
            )
            .await?;
        Ok(Counts {
            sessions: row.get(0),
            calls: row.get(1),
            rooms: row.get(2),
            memories: row.get(3),
        })
    }
}

/// In-memory `RecordStore` for unit tests. Memory search is exact cosine
/// distance computed in Rust, mirroring the `<=>` ordering Postgres does.
#[cfg(test)]
pub struct MemoryStore {
    sessions: StdMutex<HashMap<String, serde_json::Value>>,
    calls: StdMutex<HashMap<String, serde_json::Value>>,
    rooms: StdMutex<HashMap<String, serde_json::Value>>,
    memories: StdMutex<Vec<MemoryRecord>>,
}

#[cfg(test)]
impl MemoryStore {
    pub fn new() -> Self {
        Self {
            sessions: StdMutex::new(HashMap::new()),
            calls: StdMutex::new(HashMap::new()),
            rooms: StdMutex::new(HashMap::new()),
            memories: StdMutex::new(Vec::new()),
        }
    }
}

#[cfg(test)]
fn cosine_distance(a: &[f32], b: &[f32]) -> f64 {
    let mut dot = 0f64;
    let mut na = 0f64;
    let mut nb = 0f64;
    for (x, y) in a.iter().zip(b.iter()) {
        let (x, y) = (*x as f64, *y as f64);
        dot += x * y;
        na += x * x;
        nb += y * y;
    }
    if na == 0.0 || nb == 0.0 {
        return 1.0;
    }
    1.0 - dot / (na.sqrt() * nb.sqrt())
}

#[cfg(test)]
#[async_trait]
impl RecordStore for MemoryStore {
    async fn upsert_session(&self, rec: &Record) -> Result<(), StoreError> {
        self.sessions
            .lock()
            .unwrap()
            .insert(rec.id.clone(), rec.raw.clone());
        Ok(())
    }

    async fn upsert_call(&self, rec: &Record) -> Result<(), StoreError> {
        self.calls
            .lock()
            .unwrap()
            .insert(rec.id.clone(), rec.raw.clone());
        Ok(())
    }

    async fn upsert_room(&self, rec: &Record) -> Result<(), StoreError> {
        self.rooms
            .lock()
            .unwrap()
            .insert(rec.id.clone(), rec.raw.clone());
        Ok(())
    }

    async fn get_session(&self, id: &str) -> Result<Option<serde_json::Value>, StoreError> {
        Ok(self.sessions.lock().unwrap().get(id).cloned())
    }

    async fn get_call(&self, id: &str) -> Result<Option<serde_json::Value>, StoreError> {
        Ok(self.calls.lock().unwrap().get(id).cloned())
    }

    async fn get_room(&self, id: &str) -> Result<Option<serde_json::Value>, StoreError> {
        Ok(self.rooms.lock().unwrap().get(id).cloned())
    }

    async fn list_sessions(
        &self,
        tenant_id: Option<&str>,
        limit: i64,
    ) -> Result<Vec<serde_json::Value>, StoreError> {
        let map = self.sessions.lock().unwrap();
        let mut out: Vec<serde_json::Value> = map
            .values()
            .filter(|v| {
                tenant_id.is_none_or(|t| v.get("tenant_id").and_then(|x| x.as_str()) == Some(t))
            })
            .cloned()
            .collect();
        out.truncate(limit.max(0) as usize);
        Ok(out)
    }

    async fn list_calls(
        &self,
        tenant_id: Option<&str>,
        limit: i64,
    ) -> Result<Vec<serde_json::Value>, StoreError> {
        let map = self.calls.lock().unwrap();
        let mut out: Vec<serde_json::Value> = map
            .values()
            .filter(|v| {
                tenant_id.is_none_or(|t| v.get("tenant_id").and_then(|x| x.as_str()) == Some(t))
            })
            .cloned()
            .collect();
        out.truncate(limit.max(0) as usize);
        Ok(out)
    }

    async fn list_rooms(
        &self,
        tenant_id: Option<&str>,
        limit: i64,
    ) -> Result<Vec<serde_json::Value>, StoreError> {
        let map = self.rooms.lock().unwrap();
        let mut out: Vec<serde_json::Value> = map
            .values()
            .filter(|v| {
                tenant_id.is_none_or(|t| v.get("tenant_id").and_then(|x| x.as_str()) == Some(t))
            })
            .cloned()
            .collect();
        out.truncate(limit.max(0) as usize);
        Ok(out)
    }

    async fn store_memory(&self, mem: &MemoryRecord) -> Result<(), StoreError> {
        self.memories.lock().unwrap().push(mem.clone());
        Ok(())
    }

    async fn search_memories(
        &self,
        tenant_id: Option<&str>,
        embedding: &[f32],
        limit: i64,
    ) -> Result<Vec<MemoryHit>, StoreError> {
        let mems = self.memories.lock().unwrap();
        let mut hits: Vec<MemoryHit> = mems
            .iter()
            .filter(|m| tenant_id.is_none_or(|t| m.tenant_id == t))
            .map(|m| MemoryHit {
                id: m.id.clone(),
                tenant_id: m.tenant_id.clone(),
                text: m.text.clone(),
                metadata: m.metadata.clone(),
                distance: cosine_distance(embedding, &m.embedding),
                created_at: m.created_at.clone(),
            })
            .collect();
        hits.sort_by(|a, b| a.distance.partial_cmp(&b.distance).unwrap());
        hits.truncate(limit.max(0) as usize);
        Ok(hits)
    }

    async fn counts(&self) -> Result<Counts, StoreError> {
        Ok(Counts {
            sessions: self.sessions.lock().unwrap().len() as i64,
            calls: self.calls.lock().unwrap().len() as i64,
            rooms: self.rooms.lock().unwrap().len() as i64,
            memories: self.memories.lock().unwrap().len() as i64,
        })
    }
}
