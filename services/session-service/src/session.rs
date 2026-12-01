//! Session domain: the minimal session object, request validation, and the
//! lifecycle state machine. Pure logic over a `SessionStore` trait so unit
//! tests run without NATS. The JetStream KV implementation lives in
//! `store.rs`.
//!
//! Subjects (commands, request/reply):
//!   mesh.session.create / get / update / end / heartbeat
//! Events (published on mutation, never on read):
//!   mesh.session.created / updated / ended
//!
//! The service is lifecycle/state coordination only. It is not the call
//! database and it never stores call records, media, or billing state.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;

pub const BUCKET: &str = "MESH_SESSIONS";
pub const QUEUE_GROUP: &str = "comms-session-service";

pub const SUBJECT_CREATE: &str = "mesh.session.create";
pub const SUBJECT_GET: &str = "mesh.session.get";
pub const SUBJECT_UPDATE: &str = "mesh.session.update";
pub const SUBJECT_END: &str = "mesh.session.end";
pub const SUBJECT_HEARTBEAT: &str = "mesh.session.heartbeat";

pub const EVENT_CREATED: &str = "mesh.session.created";
pub const EVENT_UPDATED: &str = "mesh.session.updated";
pub const EVENT_ENDED: &str = "mesh.session.ended";

/// States: created -> active (first heartbeat) -> ended. Ended is terminal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionState {
    Created,
    Active,
    Ended,
}

/// Session kind. The `type` field is required on create.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionType {
    Voice,
    Video,
    Agent,
    Device,
}

/// The minimal session object, exactly as ordered in COMM-P1.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Session {
    pub session_id: String,
    pub tenant_id: String,
    #[serde(rename = "type")]
    pub kind: SessionType,
    pub state: SessionState,
    pub participants: Vec<String>,
    pub metadata: serde_json::Value,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CreateRequest {
    pub tenant_id: Option<String>,
    #[serde(rename = "type")]
    pub kind: Option<SessionType>,
    pub participants: Option<Vec<String>>,
    pub metadata: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct IdRequest {
    pub session_id: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UpdateRequest {
    pub session_id: String,
    pub participants: Option<Vec<String>>,
    pub metadata: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServiceError {
    BadRequest(String),
    NotFound,
    Ended,
    Store(String),
}

impl ServiceError {
    pub fn code(&self) -> &'static str {
        match self {
            ServiceError::BadRequest(_) => "bad_request",
            ServiceError::NotFound => "not_found",
            ServiceError::Ended => "ended",
            ServiceError::Store(_) => "internal",
        }
    }
}

impl std::fmt::Display for ServiceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ServiceError::BadRequest(d) => write!(f, "bad_request: {d}"),
            ServiceError::NotFound => write!(f, "not_found"),
            ServiceError::Ended => write!(f, "ended"),
            ServiceError::Store(d) => write!(f, "internal: {d}"),
        }
    }
}

impl std::error::Error for ServiceError {}

/// Storage backend. The service only ever needs put/get/delete by id; it
/// never scans the bucket and never stores anything but session records.
pub trait SessionStore: Send + Sync {
    async fn put(&self, id: &str, session: &Session) -> Result<(), ServiceError>;
    async fn get(&self, id: &str) -> Result<Option<Session>, ServiceError>;
    // Part of the store contract for operational use (raw KV probes, admin
    // tooling). The service itself never deletes a session record.
    #[allow(dead_code)]
    async fn delete(&self, id: &str) -> Result<(), ServiceError>;
}

/// In-memory store for unit tests.
pub struct MemoryStore {
    map: Mutex<HashMap<String, Session>>,
}

impl MemoryStore {
    pub fn new() -> Self {
        Self {
            map: Mutex::new(HashMap::new()),
        }
    }
}

impl Default for MemoryStore {
    fn default() -> Self {
        Self::new()
    }
}

impl SessionStore for MemoryStore {
    async fn put(&self, id: &str, session: &Session) -> Result<(), ServiceError> {
        self.map
            .lock()
            .map_err(|e| ServiceError::Store(e.to_string()))?
            .insert(id.to_string(), session.clone());
        Ok(())
    }

    async fn get(&self, id: &str) -> Result<Option<Session>, ServiceError> {
        Ok(self
            .map
            .lock()
            .map_err(|e| ServiceError::Store(e.to_string()))?
            .get(id)
            .cloned())
    }

    async fn delete(&self, id: &str) -> Result<(), ServiceError> {
        self.map
            .lock()
            .map_err(|e| ServiceError::Store(e.to_string()))?
            .remove(id);
        Ok(())
    }
}

pub fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn validate_tenant_id(t: &str) -> Result<(), ServiceError> {
    if t.is_empty() || t.len() > 128 {
        return Err(ServiceError::BadRequest(
            "tenant_id must be 1-128 chars".to_string(),
        ));
    }
    Ok(())
}

fn validate_participants(p: &[String]) -> Result<(), ServiceError> {
    if p.len() > 64 {
        return Err(ServiceError::BadRequest(
            "at most 64 participants".to_string(),
        ));
    }
    for id in p {
        if id.is_empty() || id.len() > 128 {
            return Err(ServiceError::BadRequest(
                "participant ids must be 1-128 chars".to_string(),
            ));
        }
    }
    Ok(())
}

fn validate_metadata(m: &serde_json::Value) -> Result<(), ServiceError> {
    if !m.is_object() {
        return Err(ServiceError::BadRequest(
            "metadata must be a JSON object".to_string(),
        ));
    }
    Ok(())
}

/// The service. Each method returns the session plus the event subject to
/// publish afterwards, or `None` when no event is emitted (reads, and
/// heartbeats that change nothing).
pub struct SessionService<S: SessionStore> {
    store: S,
}

impl<S: SessionStore> SessionService<S> {
    pub fn new(store: S) -> Self {
        Self { store }
    }

    pub async fn create(
        &self,
        req: CreateRequest,
    ) -> Result<(Session, &'static str), ServiceError> {
        let kind = req.kind.ok_or_else(|| {
            ServiceError::BadRequest("type is required (voice|video|agent|device)".to_string())
        })?;
        let tenant_id = req.tenant_id.unwrap_or_else(|| "default".to_string());
        validate_tenant_id(&tenant_id)?;
        let participants = req.participants.unwrap_or_default();
        validate_participants(&participants)?;
        let metadata = req.metadata.unwrap_or_else(|| serde_json::json!({}));
        validate_metadata(&metadata)?;

        let now = now_iso();
        let session = Session {
            session_id: uuid::Uuid::new_v4().to_string(),
            tenant_id,
            kind,
            state: SessionState::Created,
            participants,
            metadata,
            created_at: now.clone(),
            updated_at: now,
        };
        self.store.put(&session.session_id, &session).await?;
        Ok((session, EVENT_CREATED))
    }

    pub async fn get(&self, id: &str) -> Result<Session, ServiceError> {
        self.store
            .get(id)
            .await?
            .ok_or(ServiceError::NotFound)
    }

    pub async fn update(
        &self,
        req: UpdateRequest,
    ) -> Result<(Session, &'static str), ServiceError> {
        let mut session = self.get(&req.session_id).await?;
        if session.state == SessionState::Ended {
            return Err(ServiceError::Ended);
        }
        if let Some(participants) = req.participants {
            validate_participants(&participants)?;
            session.participants = participants;
        }
        if let Some(metadata) = req.metadata {
            validate_metadata(&metadata)?;
            if let (Some(old), Some(new)) =
                (session.metadata.as_object_mut(), metadata.as_object())
            {
                for (k, v) in new {
                    old.insert(k.clone(), v.clone());
                }
            } else {
                session.metadata = metadata;
            }
        }
        session.updated_at = now_iso();
        self.store.put(&session.session_id, &session).await?;
        Ok((session, EVENT_UPDATED))
    }

    pub async fn heartbeat(
        &self,
        id: &str,
    ) -> Result<(Session, Option<&'static str>), ServiceError> {
        let mut session = self.get(id).await?;
        if session.state == SessionState::Ended {
            return Err(ServiceError::Ended);
        }
        let event = if session.state == SessionState::Created {
            session.state = SessionState::Active;
            Some(EVENT_UPDATED)
        } else {
            None
        };
        session.updated_at = now_iso();
        self.store.put(&session.session_id, &session).await?;
        Ok((session, event))
    }

    pub async fn end(
        &self,
        id: &str,
    ) -> Result<(Session, Option<&'static str>), ServiceError> {
        let mut session = self.get(id).await?;
        if session.state == SessionState::Ended {
            // Idempotent: already ended, no second event.
            return Ok((session, None));
        }
        session.state = SessionState::Ended;
        session.updated_at = now_iso();
        self.store.put(&session.session_id, &session).await?;
        Ok((session, Some(EVENT_ENDED)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn create_req(kind: SessionType) -> CreateRequest {
        CreateRequest {
            tenant_id: None,
            kind: Some(kind),
            participants: None,
            metadata: None,
        }
    }

    #[tokio::test]
    async fn create_defaults_tenant_and_state() {
        let svc = SessionService::new(MemoryStore::new());
        let (s, event) = svc.create(create_req(SessionType::Voice)).await.unwrap();
        assert_eq!(event, EVENT_CREATED);
        assert_eq!(s.tenant_id, "default");
        assert_eq!(s.state, SessionState::Created);
        assert_eq!(s.participants.len(), 0);
        assert_eq!(s.metadata, json!({}));
        assert_eq!(s.created_at, s.updated_at);
        // session_id parses as a uuid
        assert!(uuid::Uuid::parse_str(&s.session_id).is_ok());
    }

    #[tokio::test]
    async fn create_requires_type() {
        let svc = SessionService::new(MemoryStore::new());
        let req = CreateRequest {
            tenant_id: None,
            kind: None,
            participants: None,
            metadata: None,
        };
        let err = svc.create(req).await.unwrap_err();
        assert_eq!(err.code(), "bad_request");
    }

    #[tokio::test]
    async fn create_rejects_non_object_metadata() {
        let svc = SessionService::new(MemoryStore::new());
        let req = CreateRequest {
            tenant_id: None,
            kind: Some(SessionType::Agent),
            participants: None,
            metadata: Some(json!("nope")),
        };
        assert_eq!(svc.create(req).await.unwrap_err().code(), "bad_request");
    }

    #[tokio::test]
    async fn get_missing_is_not_found() {
        let svc = SessionService::new(MemoryStore::new());
        assert_eq!(
            svc.get("does-not-exist").await.unwrap_err(),
            ServiceError::NotFound
        );
    }

    #[tokio::test]
    async fn round_trip_create_get() {
        let svc = SessionService::new(MemoryStore::new());
        let (created, _) = svc
            .create(CreateRequest {
                tenant_id: Some("acme".to_string()),
                kind: Some(SessionType::Video),
                participants: Some(vec!["alice".to_string()]),
                metadata: Some(json!({"room": "r1"})),
            })
            .await
            .unwrap();
        let got = svc.get(&created.session_id).await.unwrap();
        assert_eq!(got, created);
        assert_eq!(got.tenant_id, "acme");
    }

    #[tokio::test]
    async fn update_merges_metadata_and_replaces_participants() {
        let svc = SessionService::new(MemoryStore::new());
        let (created, _) = svc
            .create(CreateRequest {
                tenant_id: None,
                kind: Some(SessionType::Voice),
                participants: Some(vec!["a".to_string()]),
                metadata: Some(json!({"a": 1, "b": 2})),
            })
            .await
            .unwrap();
        let (updated, event) = svc
            .update(UpdateRequest {
                session_id: created.session_id.clone(),
                participants: Some(vec!["b".to_string(), "c".to_string()]),
                metadata: Some(json!({"b": 20, "c": 30})),
            })
            .await
            .unwrap();
        assert_eq!(event, EVENT_UPDATED);
        assert_eq!(updated.participants, vec!["b", "c"]);
        assert_eq!(updated.metadata, json!({"a": 1, "b": 20, "c": 30}));
        assert_eq!(updated.state, SessionState::Created);
    }

    #[tokio::test]
    async fn heartbeat_moves_created_to_active_once() {
        let svc = SessionService::new(MemoryStore::new());
        let (created, _) = svc.create(create_req(SessionType::Device)).await.unwrap();
        let (s1, ev1) = svc.heartbeat(&created.session_id).await.unwrap();
        assert_eq!(s1.state, SessionState::Active);
        assert_eq!(ev1, Some(EVENT_UPDATED));
        let (s2, ev2) = svc.heartbeat(&created.session_id).await.unwrap();
        assert_eq!(s2.state, SessionState::Active);
        assert_eq!(ev2, None);
    }

    #[tokio::test]
    async fn end_is_terminal_and_idempotent() {
        let svc = SessionService::new(MemoryStore::new());
        let (created, _) = svc.create(create_req(SessionType::Agent)).await.unwrap();
        let (ended, ev) = svc.end(&created.session_id).await.unwrap();
        assert_eq!(ended.state, SessionState::Ended);
        assert_eq!(ev, Some(EVENT_ENDED));
        // second end: same session, no second event
        let (again, ev2) = svc.end(&created.session_id).await.unwrap();
        assert_eq!(again.state, SessionState::Ended);
        assert_eq!(ev2, None);
        // update and heartbeat on an ended session are refused
        assert_eq!(
            svc.update(UpdateRequest {
                session_id: created.session_id.clone(),
                participants: None,
                metadata: Some(json!({"x": 1})),
            })
            .await
            .unwrap_err(),
            ServiceError::Ended
        );
        assert_eq!(
            svc.heartbeat(&created.session_id).await.unwrap_err(),
            ServiceError::Ended
        );
        // get still returns the ended record
        let got = svc.get(&created.session_id).await.unwrap();
        assert_eq!(got.state, SessionState::Ended);
    }
}
