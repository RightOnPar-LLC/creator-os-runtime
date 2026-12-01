//! Call domain: the minimal call object, request validation, and the
//! lifecycle state machine. Pure logic over a `CallStore` trait so unit
//! tests run without NATS. The JetStream KV implementation lives in
//! `store.rs`. The FreeSWITCH ESL link lives in `esl.rs`; the NATS
//! request/reply wiring lives in `main.rs`.
//!
//! Subjects (commands, request/reply):
//!   mesh.call.create / get / end
//! Events (published on mutation, never on read):
//!   mesh.call.created / ended
//!
//! The Call Service owns call state only. Session state stays with the
//! Session Service; a call links to its session by `session_id`. The
//! FreeSWITCH channel uuid is runtime linkage only (an in-memory map in
//! main.rs) — it is never persisted in the call record, so the stored
//! object is exactly the minimal object from the COMM-P2 order.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;

pub const BUCKET: &str = "MESH_CALLS";
pub const QUEUE_GROUP: &str = "comms-call-service";

pub const SUBJECT_CREATE: &str = "mesh.call.create";
pub const SUBJECT_GET: &str = "mesh.call.get";
pub const SUBJECT_END: &str = "mesh.call.end";

pub const EVENT_CREATED: &str = "mesh.call.created";
pub const EVENT_ENDED: &str = "mesh.call.ended";

/// States: created -> active (answered) -> ended. Ended is terminal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CallState {
    Created,
    Active,
    Ended,
}

/// The minimal call object, exactly as ordered in COMM-P2.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Call {
    pub call_id: String,
    pub session_id: String,
    pub tenant_id: String,
    pub from: String,
    pub to: String,
    pub state: CallState,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CreateRequest {
    pub tenant_id: Option<String>,
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct IdRequest {
    pub call_id: String,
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
/// never scans the bucket and never stores anything but call records.
pub trait CallStore: Send + Sync {
    async fn put(&self, id: &str, call: &Call) -> Result<(), ServiceError>;
    async fn get(&self, id: &str) -> Result<Option<Call>, ServiceError>;
    // Part of the store contract for operational use (raw KV probes, admin
    // tooling). The service itself never deletes a call record.
    #[allow(dead_code)]
    async fn delete(&self, id: &str) -> Result<(), ServiceError>;
}

/// In-memory store for unit tests.
pub struct MemoryStore {
    map: Mutex<HashMap<String, Call>>,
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

impl CallStore for MemoryStore {
    async fn put(&self, id: &str, call: &Call) -> Result<(), ServiceError> {
        self.map
            .lock()
            .map_err(|e| ServiceError::Store(e.to_string()))?
            .insert(id.to_string(), call.clone());
        Ok(())
    }

    async fn get(&self, id: &str) -> Result<Option<Call>, ServiceError> {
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

fn validate_endpoint(e: &str, field: &str) -> Result<(), ServiceError> {
    if e.is_empty() || e.len() > 256 {
        return Err(ServiceError::BadRequest(format!(
            "{field} must be 1-256 chars"
        )));
    }
    Ok(())
}

/// The service. Each method returns the call plus the event subject to
/// publish afterwards, or `None` when no event is emitted (reads).
///
/// `create` takes the already-linked `session_id`: the caller (main.rs) is
/// responsible for creating the session via mesh.session.create first, so
/// a call never exists without its session.
pub struct CallService<S: CallStore> {
    store: S,
}

impl<S: CallStore> CallService<S> {
    pub fn new(store: S) -> Self {
        Self { store }
    }

    pub async fn create(
        &self,
        req: CreateRequest,
        session_id: String,
    ) -> Result<(Call, &'static str), ServiceError> {
        let tenant_id = req.tenant_id.unwrap_or_else(|| "default".to_string());
        validate_tenant_id(&tenant_id)?;
        validate_endpoint(&req.from, "from")?;
        validate_endpoint(&req.to, "to")?;
        if session_id.is_empty() {
            return Err(ServiceError::BadRequest(
                "session_id is required".to_string(),
            ));
        }

        let now = now_iso();
        let call = Call {
            call_id: uuid::Uuid::new_v4().to_string(),
            session_id,
            tenant_id,
            from: req.from,
            to: req.to,
            state: CallState::Created,
            created_at: now.clone(),
            updated_at: now,
        };
        self.store.put(&call.call_id, &call).await?;
        Ok((call, EVENT_CREATED))
    }

    pub async fn get(&self, id: &str) -> Result<Call, ServiceError> {
        self.store.get(id).await?.ok_or(ServiceError::NotFound)
    }

    /// Mark answered. No event: the order defines events only for
    /// created/ended.
    pub async fn answer(&self, id: &str) -> Result<Call, ServiceError> {
        let mut call = self.get(id).await?;
        if call.state == CallState::Ended {
            return Err(ServiceError::Ended);
        }
        if call.state == CallState::Created {
            call.state = CallState::Active;
            call.updated_at = now_iso();
            self.store.put(&call.call_id, &call).await?;
        }
        Ok(call)
    }

    pub async fn end(&self, id: &str) -> Result<(Call, Option<&'static str>), ServiceError> {
        let mut call = self.get(id).await?;
        if call.state == CallState::Ended {
            // Idempotent: already ended, no second event.
            return Ok((call, None));
        }
        call.state = CallState::Ended;
        call.updated_at = now_iso();
        self.store.put(&call.call_id, &call).await?;
        Ok((call, Some(EVENT_ENDED)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn create_req() -> CreateRequest {
        CreateRequest {
            tenant_id: None,
            from: "sip:1000@127.0.0.1".to_string(),
            to: "sip:1001@127.0.0.1".to_string(),
        }
    }

    fn session_id() -> String {
        uuid::Uuid::new_v4().to_string()
    }

    #[tokio::test]
    async fn create_defaults_tenant_and_state() {
        let svc = CallService::new(MemoryStore::new());
        let (c, event) = svc.create(create_req(), session_id()).await.unwrap();
        assert_eq!(event, EVENT_CREATED);
        assert_eq!(c.tenant_id, "default");
        assert_eq!(c.state, CallState::Created);
        assert_eq!(c.created_at, c.updated_at);
        assert!(uuid::Uuid::parse_str(&c.call_id).is_ok());
        assert!(uuid::Uuid::parse_str(&c.session_id).is_ok());
        // stored object round-trips as the ordered JSON shape
        let v = serde_json::to_value(&c).unwrap();
        assert_eq!(
            v,
            json!({
                "call_id": c.call_id,
                "session_id": c.session_id,
                "tenant_id": "default",
                "from": "sip:1000@127.0.0.1",
                "to": "sip:1001@127.0.0.1",
                "state": "created",
                "created_at": c.created_at,
                "updated_at": c.updated_at,
            })
        );
    }

    #[tokio::test]
    async fn create_rejects_empty_from() {
        let svc = CallService::new(MemoryStore::new());
        let req = CreateRequest {
            tenant_id: None,
            from: "".to_string(),
            to: "sip:1001@127.0.0.1".to_string(),
        };
        assert_eq!(
            svc.create(req, session_id()).await.unwrap_err().code(),
            "bad_request"
        );
    }

    #[tokio::test]
    async fn create_rejects_empty_session() {
        let svc = CallService::new(MemoryStore::new());
        assert_eq!(
            svc.create(create_req(), "".to_string())
                .await
                .unwrap_err()
                .code(),
            "bad_request"
        );
    }

    #[tokio::test]
    async fn get_missing_is_not_found() {
        let svc = CallService::new(MemoryStore::new());
        assert_eq!(
            svc.get("does-not-exist").await.unwrap_err(),
            ServiceError::NotFound
        );
    }

    #[tokio::test]
    async fn round_trip_create_get() {
        let svc = CallService::new(MemoryStore::new());
        let (created, _) = svc
            .create(
                CreateRequest {
                    tenant_id: Some("acme".to_string()),
                    from: "pstn:+13602920116".to_string(),
                    to: "sip:1001@127.0.0.1".to_string(),
                },
                session_id(),
            )
            .await
            .unwrap();
        let got = svc.get(&created.call_id).await.unwrap();
        assert_eq!(got, created);
        assert_eq!(got.tenant_id, "acme");
    }

    #[tokio::test]
    async fn answer_moves_created_to_active_once() {
        let svc = CallService::new(MemoryStore::new());
        let (created, _) = svc.create(create_req(), session_id()).await.unwrap();
        let a1 = svc.answer(&created.call_id).await.unwrap();
        assert_eq!(a1.state, CallState::Active);
        let a2 = svc.answer(&created.call_id).await.unwrap();
        assert_eq!(a2.state, CallState::Active);
    }

    #[tokio::test]
    async fn end_is_terminal_and_idempotent() {
        let svc = CallService::new(MemoryStore::new());
        let (created, _) = svc.create(create_req(), session_id()).await.unwrap();
        let (ended, ev) = svc.end(&created.call_id).await.unwrap();
        assert_eq!(ended.state, CallState::Ended);
        assert_eq!(ev, Some(EVENT_ENDED));
        let (again, ev2) = svc.end(&created.call_id).await.unwrap();
        assert_eq!(again.state, CallState::Ended);
        assert_eq!(ev2, None);
        // answer on an ended call is refused
        assert_eq!(
            svc.answer(&created.call_id).await.unwrap_err(),
            ServiceError::Ended
        );
        // get still returns the ended record
        let got = svc.get(&created.call_id).await.unwrap();
        assert_eq!(got.state, CallState::Ended);
    }

    #[tokio::test]
    async fn end_missing_is_not_found() {
        let svc = CallService::new(MemoryStore::new());
        assert_eq!(
            svc.end("does-not-exist").await.unwrap_err(),
            ServiceError::NotFound
        );
    }
}
