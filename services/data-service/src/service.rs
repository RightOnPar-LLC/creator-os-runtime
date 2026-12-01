//! Data Service domain logic: mirroring, reads, agent memory.
//!
//! Pure over the `RecordStore` / `Embedder` / `Presence` traits so unit
//! tests run without NATS, Postgres, Redis, or Ollama.
//!
//! Subjects (commands, request/reply, queue `comms-data-service`):
//!   mesh.data.query          {kind: session|call|room, id} or
//!                            {kind, tenant_id?, limit?} for a list
//!   mesh.data.memory.store   {tenant_id?, text, metadata?}
//!   mesh.data.memory.search  {tenant_id?, text, limit?}
//!   mesh.data.presence.set  {session_id, ttl_seconds?}
//!   mesh.data.health         {} -> {ok, postgres, redis, ollama, counts}
//!
//! Events consumed (mirrored into Postgres; never re-emitted):
//!   mesh.session.created / updated / ended
//!   mesh.call.created / ended
//!   mesh.room.created / ended
//!   mesh.session.heartbeat (refreshes the Redis presence key)

use crate::embed::{Embedder, EMBED_DIM};
use crate::metrics::{bump, Metrics};
use crate::presence::{Presence, DEFAULT_PRESENCE_TTL_SECS};
use crate::store::{Counts, MemoryHit, MemoryRecord, Record, RecordStore, StoreError};
use serde::Deserialize;
use std::sync::Arc;

pub const QUEUE_GROUP: &str = "comms-data-service";

pub const SUBJECT_QUERY: &str = "mesh.data.query";
pub const SUBJECT_MEMORY_STORE: &str = "mesh.data.memory.store";
pub const SUBJECT_MEMORY_SEARCH: &str = "mesh.data.memory.search";
pub const SUBJECT_PRESENCE_SET: &str = "mesh.data.presence.set";
pub const SUBJECT_HEALTH: &str = "mesh.data.health";

pub const EVENT_SESSION_CREATED: &str = "mesh.session.created";
pub const EVENT_SESSION_UPDATED: &str = "mesh.session.updated";
pub const EVENT_SESSION_ENDED: &str = "mesh.session.ended";
pub const EVENT_CALL_CREATED: &str = "mesh.call.created";
pub const EVENT_CALL_ENDED: &str = "mesh.call.ended";
pub const EVENT_ROOM_CREATED: &str = "mesh.room.created";
pub const EVENT_ROOM_ENDED: &str = "mesh.room.ended";
pub const EVENT_SESSION_HEARTBEAT: &str = "mesh.session.heartbeat";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServiceError {
    BadRequest(String),
    NotFound,
    Internal(String),
}

impl ServiceError {
    pub fn code(&self) -> &'static str {
        match self {
            ServiceError::BadRequest(_) => "bad_request",
            ServiceError::NotFound => "not_found",
            ServiceError::Internal(_) => "internal",
        }
    }
}

impl std::fmt::Display for ServiceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ServiceError::BadRequest(d) => write!(f, "bad_request: {d}"),
            ServiceError::NotFound => write!(f, "not_found"),
            ServiceError::Internal(d) => write!(f, "internal: {d}"),
        }
    }
}

impl std::error::Error for ServiceError {}

impl From<StoreError> for ServiceError {
    fn from(e: StoreError) -> Self {
        match e {
            StoreError::NotFound => ServiceError::NotFound,
            StoreError::Internal(d) => ServiceError::Internal(d),
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct QueryRequest {
    pub kind: String,
    pub id: Option<String>,
    pub tenant_id: Option<String>,
    pub limit: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct MemoryStoreRequest {
    pub tenant_id: Option<String>,
    pub text: String,
    pub metadata: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
pub struct MemorySearchRequest {
    pub tenant_id: Option<String>,
    pub text: String,
    pub limit: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct PresenceSetRequest {
    pub session_id: String,
    pub ttl_seconds: Option<u64>,
}

/// Extract a `Record` from a raw event payload. The id field differs per
/// kind (`session_id` / `call_id` / `room_id`); tenant defaults to
/// `default`, matching the session/call/room services.
pub fn record_from_payload(
    kind: &str,
    payload: &[u8],
) -> Result<Record, ServiceError> {
    let raw: serde_json::Value = serde_json::from_slice(payload)
        .map_err(|e| ServiceError::BadRequest(format!("invalid JSON: {e}")))?;
    let id_field = match kind {
        "session" => "session_id",
        "call" => "call_id",
        "room" => "room_id",
        _ => return Err(ServiceError::BadRequest(format!("unknown kind {kind}"))),
    };
    let id = raw
        .get(id_field)
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ServiceError::BadRequest(format!("missing {id_field}")))?
        .to_string();
    let tenant_id = raw
        .get("tenant_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("default")
        .to_string();
    Ok(Record {
        id,
        tenant_id,
        raw,
    })
}

fn validate_tenant_id(tenant_id: &str) -> Result<(), ServiceError> {
    if tenant_id.is_empty() || tenant_id.len() > 64 {
        return Err(ServiceError::BadRequest(
            "tenant_id must be 1..64 chars".to_string(),
        ));
    }
    if !tenant_id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(ServiceError::BadRequest(
            "tenant_id must be [A-Za-z0-9_-]".to_string(),
        ));
    }
    Ok(())
}

fn clamp_limit(limit: Option<i64>) -> i64 {
    match limit {
        Some(n) if n > 0 => n.min(100),
        _ => 10,
    }
}

pub struct DataService<S, E, P> {
    store: Arc<S>,
    embedder: Arc<E>,
    presence: Arc<P>,
    pub metrics: Arc<Metrics>,
}

impl<S, E, P> DataService<S, E, P>
where
    S: RecordStore,
    E: Embedder,
    P: Presence,
{
    pub fn new(store: Arc<S>, embedder: Arc<E>, presence: Arc<P>) -> Self {
        Self {
            store,
            embedder,
            presence,
            metrics: Arc::new(Metrics::new()),
        }
    }

    /// Mirror one event payload into Postgres. Returns `Ok(false)` when
    /// the payload carries no usable id (a heartbeat-shaped event, for
    /// example) so the caller can fall through to presence handling.
    pub async fn mirror(&self, kind: &str, payload: &[u8]) -> Result<bool, ServiceError> {
        let rec = match record_from_payload(kind, payload) {
            Ok(r) => r,
            Err(_) => return Ok(false),
        };
        let res = match kind {
            "session" => self.store.upsert_session(&rec).await,
            "call" => self.store.upsert_call(&rec).await,
            "room" => self.store.upsert_room(&rec).await,
            _ => return Ok(false),
        };
        match res {
            Ok(()) => {
                match kind {
                    "session" => bump(&self.metrics.mirrored_sessions),
                    "call" => bump(&self.metrics.mirrored_calls),
                    "room" => bump(&self.metrics.mirrored_rooms),
                    _ => {}
                }
                Ok(true)
            }
            Err(e) => {
                bump(&self.metrics.mirror_errors);
                Err(e.into())
            }
        }
    }

    /// Refresh presence for a heartbeat payload (`{session_id}`).
    pub async fn heartbeat_presence(&self, payload: &[u8]) -> Result<(), ServiceError> {
        let raw: serde_json::Value = serde_json::from_slice(payload)
            .map_err(|e| ServiceError::BadRequest(format!("invalid JSON: {e}")))?;
        let session_id = raw
            .get("session_id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ServiceError::BadRequest("missing session_id".to_string()))?;
        self.presence
            .set(session_id, DEFAULT_PRESENCE_TTL_SECS)
            .await
            .map_err(ServiceError::Internal)?;
        bump(&self.metrics.presence_sets);
        Ok(())
    }

    /// A session ended: drop its presence key (the mirror keeps the
    /// ended record in Postgres as history).
    pub async fn session_ended(&self, payload: &[u8]) -> Result<(), ServiceError> {
        let mirrored = self.mirror("session", payload).await?;
        if mirrored {
            if let Ok(rec) = record_from_payload("session", payload) {
                let _ = self.presence.clear(&rec.id).await;
            }
        }
        Ok(())
    }

    pub async fn query(&self, req: QueryRequest) -> Result<serde_json::Value, ServiceError> {
        bump(&self.metrics.queries_total);
        let limit = clamp_limit(req.limit);
        match req.kind.as_str() {
            "session" | "call" | "room" => {}
            other => {
                return Err(ServiceError::BadRequest(format!(
                    "kind must be session|call|room, got {other}"
                )))
            }
        }
        if let Some(id) = req.id {
            let found = match req.kind.as_str() {
                "session" => self.store.get_session(&id).await?,
                "call" => self.store.get_call(&id).await?,
                "room" => self.store.get_room(&id).await?,
                _ => unreachable!(),
            };
            return match found {
                Some(raw) => Ok(serde_json::json!({ "ok": true, "record": raw })),
                None => Err(ServiceError::NotFound),
            };
        }
        if let Some(t) = &req.tenant_id {
            validate_tenant_id(t)?;
        }
        let rows = match req.kind.as_str() {
            "session" => self.store.list_sessions(req.tenant_id.as_deref(), limit).await?,
            "call" => self.store.list_calls(req.tenant_id.as_deref(), limit).await?,
            "room" => self.store.list_rooms(req.tenant_id.as_deref(), limit).await?,
            _ => unreachable!(),
        };
        Ok(serde_json::json!({ "ok": true, "records": rows }))
    }

    pub async fn memory_store(
        &self,
        req: MemoryStoreRequest,
    ) -> Result<serde_json::Value, ServiceError> {
        let tenant_id = req.tenant_id.unwrap_or_else(|| "default".to_string());
        validate_tenant_id(&tenant_id)?;
        let text = req.text.trim().to_string();
        if text.is_empty() || text.len() > 8000 {
            return Err(ServiceError::BadRequest(
                "text must be 1..8000 chars".to_string(),
            ));
        }
        let embedding = self.embedder.embed(&text).await.map_err(|e| {
            bump(&self.metrics.embed_errors);
            ServiceError::Internal(e)
        })?;
        if embedding.len() != EMBED_DIM {
            return Err(ServiceError::Internal(format!(
                "embedder returned {} dims, expected {EMBED_DIM}",
                embedding.len()
            )));
        }
        let mem = MemoryRecord {
            id: uuid::Uuid::new_v4().to_string(),
            tenant_id,
            text,
            embedding,
            metadata: req.metadata.unwrap_or(serde_json::json!({})),
            created_at: chrono::Utc::now().to_rfc3339(),
        };
        self.store.store_memory(&mem).await?;
        bump(&self.metrics.memory_stored_total);
        Ok(serde_json::json!({
            "ok": true,
            "memory": {
                "id": mem.id,
                "tenant_id": mem.tenant_id,
                "text": mem.text,
                "created_at": mem.created_at,
            }
        }))
    }

    pub async fn memory_search(
        &self,
        req: MemorySearchRequest,
    ) -> Result<serde_json::Value, ServiceError> {
        if let Some(t) = &req.tenant_id {
            validate_tenant_id(t)?;
        }
        let text = req.text.trim().to_string();
        if text.is_empty() {
            return Err(ServiceError::BadRequest("text must not be empty".to_string()));
        }
        let embedding = self.embedder.embed(&text).await.map_err(|e| {
            bump(&self.metrics.embed_errors);
            ServiceError::Internal(e)
        })?;
        let hits: Vec<MemoryHit> = self
            .store
            .search_memories(req.tenant_id.as_deref(), &embedding, clamp_limit(req.limit))
            .await?;
        bump(&self.metrics.memory_searches_total);
        Ok(serde_json::json!({ "ok": true, "results": hits }))
    }

    pub async fn presence_set(
        &self,
        req: PresenceSetRequest,
    ) -> Result<serde_json::Value, ServiceError> {
        if req.session_id.is_empty() {
            return Err(ServiceError::BadRequest("session_id required".to_string()));
        }
        let ttl = req.ttl_seconds.unwrap_or(DEFAULT_PRESENCE_TTL_SECS).clamp(5, 3600);
        self.presence
            .set(&req.session_id, ttl)
            .await
            .map_err(ServiceError::Internal)?;
        bump(&self.metrics.presence_sets);
        Ok(serde_json::json!({
            "ok": true,
            "session_id": req.session_id,
            "ttl_seconds": ttl,
        }))
    }

    pub async fn counts(&self) -> Result<Counts, ServiceError> {
        Ok(self.store.counts().await?)
    }

    /// Health for `mesh.data.health`: Postgres + Redis must be up for
    /// `ok: true`; Ollama is reported separately (memory is degraded
    /// without it, mirroring is not).
    pub async fn health(&self) -> serde_json::Value {
        let counts = self.store.counts().await.ok();
        let pg_ok = counts.is_some();
        let redis_ok = self.presence.ping().await.is_ok();
        let ollama_ok = self.embedder.check().await.unwrap_or(false);
        serde_json::json!({
            "ok": pg_ok && redis_ok,
            "postgres": pg_ok,
            "redis": redis_ok,
            "ollama": ollama_ok,
            "embed_model": self.embedder.model(),
            "counts": counts,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::embed::StubEmbedder;
    use crate::presence::MemoryPresence;
    use crate::store::MemoryStore;
    use serde_json::json;
    use std::time::Duration;

    fn svc() -> DataService<MemoryStore, StubEmbedder, MemoryPresence> {
        DataService::new(
            Arc::new(MemoryStore::new()),
            Arc::new(StubEmbedder),
            Arc::new(MemoryPresence::new()),
        )
    }

    fn session_json(id: &str, tenant: &str, state: &str) -> serde_json::Value {
        json!({
            "session_id": id, "tenant_id": tenant, "type": "agent",
            "state": state, "participants": [], "metadata": {},
            "created_at": "2026-12-01T00:00:00Z", "updated_at": "2026-12-01T00:00:00Z",
        })
    }

    #[tokio::test]
    async fn mirror_session_upserts_and_query_returns_it() {
        let s = svc();
        let payload = serde_json::to_vec(&session_json("s-1", "receipt", "created")).unwrap();
        assert!(s.mirror("session", &payload).await.unwrap());
        let out = s
            .query(QueryRequest {
                kind: "session".into(),
                id: Some("s-1".into()),
                tenant_id: None,
                limit: None,
            })
            .await
            .unwrap();
        assert_eq!(out["record"]["session_id"], "s-1");
        assert_eq!(out["record"]["state"], "created");
    }

    #[tokio::test]
    async fn mirror_session_update_overwrites_state() {
        let s = svc();
        let created = serde_json::to_vec(&session_json("s-2", "receipt", "created")).unwrap();
        s.mirror("session", &created).await.unwrap();
        let ended = serde_json::to_vec(&session_json("s-2", "receipt", "ended")).unwrap();
        s.mirror("session", &ended).await.unwrap();
        let out = s
            .query(QueryRequest {
                kind: "session".into(),
                id: Some("s-2".into()),
                tenant_id: None,
                limit: None,
            })
            .await
            .unwrap();
        assert_eq!(out["record"]["state"], "ended");
    }

    #[tokio::test]
    async fn query_missing_id_is_not_found() {
        let s = svc();
        let err = s
            .query(QueryRequest {
                kind: "call".into(),
                id: Some("nope".into()),
                tenant_id: None,
                limit: None,
            })
            .await
            .unwrap_err();
        assert_eq!(err, ServiceError::NotFound);
    }

    #[tokio::test]
    async fn query_bad_kind_is_bad_request() {
        let s = svc();
        let err = s
            .query(QueryRequest {
                kind: "invoice".into(),
                id: None,
                tenant_id: None,
                limit: None,
            })
            .await
            .unwrap_err();
        assert!(matches!(err, ServiceError::BadRequest(_)));
    }

    #[tokio::test]
    async fn query_list_filters_by_tenant() {
        let s = svc();
        for (id, tenant) in [("a-1", "alpha"), ("a-2", "beta")] {
            let p = serde_json::to_vec(&session_json(id, tenant, "created")).unwrap();
            s.mirror("session", &p).await.unwrap();
        }
        let out = s
            .query(QueryRequest {
                kind: "session".into(),
                id: None,
                tenant_id: Some("alpha".into()),
                limit: None,
            })
            .await
            .unwrap();
        let records = out["records"].as_array().unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0]["tenant_id"], "alpha");
    }

    #[tokio::test]
    async fn mirror_call_and_room_records() {
        let s = svc();
        let call = json!({
            "call_id": "c-1", "session_id": "s-1", "tenant_id": "receipt",
            "from": "sip:1000", "to": "sip:1001", "state": "created",
            "created_at": "2026-12-01T00:00:00Z", "updated_at": "2026-12-01T00:00:00Z",
        });
        let room = json!({
            "room_id": "r-1", "session_id": "s-1", "tenant_id": "receipt",
            "type": "video", "participants": [], "state": "created",
            "created_at": "2026-12-01T00:00:00Z", "updated_at": "2026-12-01T00:00:00Z",
        });
        assert!(s
            .mirror("call", &serde_json::to_vec(&call).unwrap())
            .await
            .unwrap());
        assert!(s
            .mirror("room", &serde_json::to_vec(&room).unwrap())
            .await
            .unwrap());
        let counts = s.counts().await.unwrap();
        assert_eq!(counts.calls, 1);
        assert_eq!(counts.rooms, 1);
    }

    #[tokio::test]
    async fn mirror_payload_without_id_returns_false() {
        let s = svc();
        let ok = s.mirror("session", b"{\"tenant_id\": \"x\"}").await.unwrap();
        assert!(!ok);
        let counts = s.counts().await.unwrap();
        assert_eq!(counts.sessions, 0);
    }

    #[tokio::test]
    async fn memory_store_then_search_ranks_shared_words_first() {
        let s = svc();
        s.memory_store(MemoryStoreRequest {
            tenant_id: Some("receipt".into()),
            text: "The agent booked a plumber in Union for tomorrow".into(),
            metadata: None,
        })
        .await
        .unwrap();
        s.memory_store(MemoryStoreRequest {
            tenant_id: Some("receipt".into()),
            text: "The cat sat on the warm windowsill all afternoon".into(),
            metadata: None,
        })
        .await
        .unwrap();
        let out = s
            .memory_search(MemorySearchRequest {
                tenant_id: Some("receipt".into()),
                text: "booked a plumber tomorrow".into(),
                limit: None,
            })
            .await
            .unwrap();
        let results = out["results"].as_array().unwrap();
        assert_eq!(results.len(), 2);
        assert!(results[0]["text"].as_str().unwrap().contains("plumber"));
        assert!(results[0]["distance"].as_f64().unwrap() < results[1]["distance"].as_f64().unwrap());
    }

    #[tokio::test]
    async fn memory_search_scoped_by_tenant() {
        let s = svc();
        s.memory_store(MemoryStoreRequest {
            tenant_id: Some("alpha".into()),
            text: "alpha only memory about plumbing".into(),
            metadata: None,
        })
        .await
        .unwrap();
        let out = s
            .memory_search(MemorySearchRequest {
                tenant_id: Some("beta".into()),
                text: "plumbing".into(),
                limit: None,
            })
            .await
            .unwrap();
        assert_eq!(out["results"].as_array().unwrap().len(), 0);
    }

    #[tokio::test]
    async fn memory_store_rejects_empty_text() {
        let s = svc();
        let err = s
            .memory_store(MemoryStoreRequest {
                tenant_id: None,
                text: "   ".into(),
                metadata: None,
            })
            .await
            .unwrap_err();
        assert!(matches!(err, ServiceError::BadRequest(_)));
    }

    #[tokio::test]
    async fn heartbeat_sets_presence_with_ttl() {
        let presence = Arc::new(MemoryPresence::new());
        let s = DataService::new(
            Arc::new(MemoryStore::new()),
            Arc::new(StubEmbedder),
            presence.clone(),
        );
        s.heartbeat_presence(b"{\"session_id\": \"hb-1\"}").await.unwrap();
        assert!(presence.ttl("hb-1", 60).is_some());
        assert!(presence.ttl("hb-1", 60).unwrap() <= Duration::from_secs(60));
    }

    #[tokio::test]
    async fn presence_set_and_session_end_clears_it() {
        let presence = Arc::new(MemoryPresence::new());
        let s = DataService::new(
            Arc::new(MemoryStore::new()),
            Arc::new(StubEmbedder),
            presence.clone(),
        );
        s.presence_set(PresenceSetRequest {
            session_id: "p-1".into(),
            ttl_seconds: Some(120),
        })
        .await
        .unwrap();
        assert!(presence.ttl("p-1", 120).is_some());
        let ended = serde_json::to_vec(&session_json("p-1", "receipt", "ended")).unwrap();
        s.session_ended(&ended).await.unwrap();
        assert!(presence.ttl("p-1", 120).is_none());
    }

    #[test]
    fn metrics_render_has_all_counters() {
        let s = svc();
        let text = s.metrics.render();
        for name in [
            "comms_data_mirrored_sessions_total",
            "comms_data_queries_total",
            "comms_data_memory_stored_total",
            "comms_data_up 1",
        ] {
            assert!(text.contains(name), "missing {name}");
        }
    }

    #[test]
    fn record_from_payload_defaults_tenant() {
        let rec = record_from_payload("session", b"{\"session_id\": \"x-1\"}").unwrap();
        assert_eq!(rec.id, "x-1");
        assert_eq!(rec.tenant_id, "default");
    }
}
