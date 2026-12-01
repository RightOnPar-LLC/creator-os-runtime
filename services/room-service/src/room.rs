//! Room domain: the minimal room object, request validation, and the
//! lifecycle state machine. Pure logic over a `RoomStore` trait so unit
//! tests run without NATS. The JetStream KV implementation lives in
//! `store.rs`; the LiveKit room API client lives in `livekit.rs`.
//!
//! Subjects (commands, request/reply):
//!   mesh.room.create / get / end
//! Events (published on mutation, never on read):
//!   mesh.room.created / ended
//!
//! The service is lifecycle/state coordination only. It owns the room
//! record (MESH_ROOMS) and the LiveKit room of the same name (room_id);
//! it never stores media. Every room links a session by `session_id` —
//! created via the Session Service's public subjects when the caller
//! does not supply one.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;

pub const BUCKET: &str = "MESH_ROOMS";
pub const QUEUE_GROUP: &str = "comms-room-service";

pub const SUBJECT_CREATE: &str = "mesh.room.create";
pub const SUBJECT_GET: &str = "mesh.room.get";
pub const SUBJECT_END: &str = "mesh.room.end";

pub const EVENT_CREATED: &str = "mesh.room.created";
pub const EVENT_ENDED: &str = "mesh.room.ended";

/// States: created -> ended (terminal). There is no `active` state: the
/// service has no participant feed from LiveKit, so it cannot know when
/// the first participant joins. Recording activity is the Media
/// Service's business, not the room record's.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RoomState {
    Created,
    Ended,
}

/// Room kind. Audio rooms carry the agent-media path (P4): the room's
/// audio is what the agent-media bridge listens to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RoomType {
    Video,
    Audio,
}

/// The minimal room object, exactly as ordered in COMM-P3.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Room {
    pub room_id: String,
    pub session_id: String,
    pub tenant_id: String,
    #[serde(rename = "type")]
    pub kind: RoomType,
    pub participants: Vec<String>,
    pub state: RoomState,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CreateRequest {
    pub tenant_id: Option<String>,
    #[serde(rename = "type")]
    pub kind: Option<RoomType>,
    pub session_id: Option<String>,
    pub participants: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct IdRequest {
    pub room_id: String,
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
/// never scans the bucket and never stores anything but room records.
pub trait RoomStore: Send + Sync {
    async fn put(&self, id: &str, room: &Room) -> Result<(), ServiceError>;
    async fn get(&self, id: &str) -> Result<Option<Room>, ServiceError>;
    // Part of the store contract for operational use (raw KV probes, admin
    // tooling). The service itself never deletes a room record.
    #[allow(dead_code)]
    async fn delete(&self, id: &str) -> Result<(), ServiceError>;
}

/// In-memory store for unit tests.
pub struct MemoryStore {
    map: Mutex<HashMap<String, Room>>,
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

impl RoomStore for MemoryStore {
    async fn put(&self, id: &str, room: &Room) -> Result<(), ServiceError> {
        self.map
            .lock()
            .map_err(|e| ServiceError::Store(e.to_string()))?
            .insert(id.to_string(), room.clone());
        Ok(())
    }

    async fn get(&self, id: &str) -> Result<Option<Room>, ServiceError> {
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

/// The service. Each method returns the room plus the event subject to
/// publish afterwards, or `None` when no event is emitted (reads, and
/// ends of an already-ended room).
pub struct RoomService<S: RoomStore> {
    store: S,
}

impl<S: RoomStore> RoomService<S> {
    pub fn new(store: S) -> Self {
        Self { store }
    }

    /// Create a room already linked to a session. The caller (main.rs)
    /// resolves the session first — verifying a supplied session_id, or
    /// creating one via mesh.session.create — so this method never talks
    /// to NATS itself and stays unit-testable.
    pub async fn create(
        &self,
        req: CreateRequest,
        session_id: String,
    ) -> Result<(Room, &'static str), ServiceError> {
        let room_id = uuid::Uuid::new_v4().to_string();
        self.create_with_id(req, session_id, room_id).await
    }

    /// Create with a caller-chosen room_id. main.rs uses this so the
    /// LiveKit room name and the KV key are the same id (the LiveKit
    /// room is created first, then the record).
    pub async fn create_with_id(
        &self,
        req: CreateRequest,
        session_id: String,
        room_id: String,
    ) -> Result<(Room, &'static str), ServiceError> {
        let kind = req.kind.unwrap_or(RoomType::Video);
        let tenant_id = req.tenant_id.unwrap_or_else(|| "default".to_string());
        validate_tenant_id(&tenant_id)?;
        let participants = req.participants.unwrap_or_default();
        validate_participants(&participants)?;

        let now = now_iso();
        let room = Room {
            room_id,
            session_id,
            tenant_id,
            kind,
            state: RoomState::Created,
            participants,
            created_at: now.clone(),
            updated_at: now,
        };
        self.store.put(&room.room_id, &room).await?;
        Ok((room, EVENT_CREATED))
    }

    pub async fn get(&self, id: &str) -> Result<Room, ServiceError> {
        self.store.get(id).await?.ok_or(ServiceError::NotFound)
    }

    pub async fn end(&self, id: &str) -> Result<(Room, Option<&'static str>), ServiceError> {
        let mut room = self.get(id).await?;
        if room.state == RoomState::Ended {
            // Idempotent: already ended, no second event.
            return Ok((room, None));
        }
        room.state = RoomState::Ended;
        room.updated_at = now_iso();
        self.store.put(&room.room_id, &room).await?;
        Ok((room, Some(EVENT_ENDED)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn create_req(kind: RoomType) -> CreateRequest {
        CreateRequest {
            tenant_id: None,
            kind: Some(kind),
            session_id: None,
            participants: None,
        }
    }

    #[tokio::test]
    async fn create_defaults_tenant_video_and_state() {
        let svc = RoomService::new(MemoryStore::new());
        let (r, event) = svc
            .create(create_req(RoomType::Video), "sess-1".to_string())
            .await
            .unwrap();
        assert_eq!(event, EVENT_CREATED);
        assert_eq!(r.tenant_id, "default");
        assert_eq!(r.kind, RoomType::Video);
        assert_eq!(r.state, RoomState::Created);
        assert_eq!(r.session_id, "sess-1");
        assert_eq!(r.participants.len(), 0);
        assert_eq!(r.created_at, r.updated_at);
        assert!(uuid::Uuid::parse_str(&r.room_id).is_ok());
    }

    #[tokio::test]
    async fn create_defaults_to_video_when_type_missing() {
        let svc = RoomService::new(MemoryStore::new());
        let req = CreateRequest {
            tenant_id: None,
            kind: None,
            session_id: None,
            participants: None,
        };
        let (r, _) = svc.create(req, "sess-1".to_string()).await.unwrap();
        assert_eq!(r.kind, RoomType::Video);
    }

    #[tokio::test]
    async fn create_audio_room_keeps_type() {
        let svc = RoomService::new(MemoryStore::new());
        let (r, _) = svc
            .create(create_req(RoomType::Audio), "sess-2".to_string())
            .await
            .unwrap();
        assert_eq!(r.kind, RoomType::Audio);
    }

    #[tokio::test]
    async fn create_rejects_too_many_participants() {
        let svc = RoomService::new(MemoryStore::new());
        let req = CreateRequest {
            tenant_id: None,
            kind: Some(RoomType::Video),
            session_id: None,
            participants: Some((0..65).map(|i| format!("p{i}")).collect()),
        };
        assert_eq!(
            svc.create(req, "sess-1".to_string()).await.unwrap_err().code(),
            "bad_request"
        );
    }

    #[tokio::test]
    async fn get_missing_is_not_found() {
        let svc = RoomService::new(MemoryStore::new());
        assert_eq!(
            svc.get("does-not-exist").await.unwrap_err(),
            ServiceError::NotFound
        );
    }

    #[tokio::test]
    async fn round_trip_create_get() {
        let svc = RoomService::new(MemoryStore::new());
        let (created, _) = svc
            .create(
                CreateRequest {
                    tenant_id: Some("acme".to_string()),
                    kind: Some(RoomType::Video),
                    session_id: Some("sess-9".to_string()),
                    participants: Some(vec!["alice".to_string()]),
                },
                "sess-9".to_string(),
            )
            .await
            .unwrap();
        let got = svc.get(&created.room_id).await.unwrap();
        assert_eq!(got, created);
        assert_eq!(got.tenant_id, "acme");
        // room JSON matches the ordered shape exactly
        let v = serde_json::to_value(&got).unwrap();
        assert_eq!(v["type"], json!("video"));
        assert_eq!(v["state"], json!("created"));
        assert!(v.get("room_id").is_some() && v.get("session_id").is_some());
    }

    #[tokio::test]
    async fn end_is_terminal_and_idempotent() {
        let svc = RoomService::new(MemoryStore::new());
        let (created, _) = svc
            .create(create_req(RoomType::Video), "sess-1".to_string())
            .await
            .unwrap();
        let (ended, ev) = svc.end(&created.room_id).await.unwrap();
        assert_eq!(ended.state, RoomState::Ended);
        assert_eq!(ev, Some(EVENT_ENDED));
        let (again, ev2) = svc.end(&created.room_id).await.unwrap();
        assert_eq!(again.state, RoomState::Ended);
        assert_eq!(ev2, None);
        // get still returns the ended record
        let got = svc.get(&created.room_id).await.unwrap();
        assert_eq!(got.state, RoomState::Ended);
    }

    #[tokio::test]
    async fn end_missing_is_not_found() {
        let svc = RoomService::new(MemoryStore::new());
        assert_eq!(
            svc.end("does-not-exist").await.unwrap_err(),
            ServiceError::NotFound
        );
    }
}
