//! Recording domain: the recording record and its state machine.
//!
//! Recordings are tracked in memory only while in flight. The durable
//! artifact is the finished file in the MESH_MEDIA object store, and
//! the `mesh.media.recording.ready` event carries its object key. A
//! service restart loses in-flight recordings (they can be re-started);
//! finished recordings survive in the object store — that is the
//! restart-survival property the receipt checks.
//!
//! States: recording -> stopped -> ready | failed. Failed is terminal.
//! Stopping twice and marking a non-stopped recording ready are errors.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;

pub const QUEUE_GROUP: &str = "comms-media-service";

pub const SUBJECT_START: &str = "mesh.media.record.start";
pub const SUBJECT_STOP: &str = "mesh.media.record.stop";

pub const EVENT_READY: &str = "mesh.media.recording.ready";

/// The recording object key in MESH_MEDIA. One file per recording.
pub fn object_key(recording_id: &str) -> String {
    format!("recordings/{recording_id}.mp4")
}

/// The egress output path inside the egress container's /out mount.
pub fn egress_filepath(recording_id: &str) -> String {
    format!("/out/{recording_id}.mp4")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RecordingState {
    Recording,
    Stopped,
    Ready,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Recording {
    pub recording_id: String,
    pub room_id: String,
    pub tenant_id: String,
    pub egress_id: String,
    pub state: RecordingState,
    pub object_key: Option<String>,
    pub size_bytes: Option<u64>,
    pub error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct StartRequest {
    pub room_id: String,
    pub tenant_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct StopRequest {
    pub recording_id: String,
}

/// The ready event body: the recording plus an explicit ok flag so a
/// failed finalize is visible on the bus, not silent.
#[derive(Debug, Clone, Serialize)]
pub struct ReadyEvent {
    pub ok: bool,
    pub recording: Recording,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServiceError {
    BadRequest(String),
    NotFound,
    Store(String),
}

impl ServiceError {
    pub fn code(&self) -> &'static str {
        match self {
            ServiceError::BadRequest(_) => "bad_request",
            ServiceError::NotFound => "not_found",
            ServiceError::Store(_) => "internal",
        }
    }
}

impl std::fmt::Display for ServiceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ServiceError::BadRequest(d) => write!(f, "bad_request: {d}"),
            ServiceError::NotFound => write!(f, "not_found"),
            ServiceError::Store(d) => write!(f, "internal: {d}"),
        }
    }
}

impl std::error::Error for ServiceError {}

pub fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// In-memory recording tracker.
pub struct MediaService {
    map: Mutex<HashMap<String, Recording>>,
}

impl MediaService {
    pub fn new() -> Self {
        Self {
            map: Mutex::new(HashMap::new()),
        }
    }

    pub fn start(
        &self,
        room_id: String,
        tenant_id: String,
        egress_id: String,
    ) -> Result<Recording, ServiceError> {
        let recording_id = uuid::Uuid::new_v4().to_string();
        self.start_with_id(room_id, tenant_id, egress_id, recording_id)
    }

    /// Start with a caller-chosen recording_id. main.rs uses this so
    /// the egress filepath and the object key match the recording id
    /// (the egress is started first, then the record).
    pub fn start_with_id(
        &self,
        room_id: String,
        tenant_id: String,
        egress_id: String,
        recording_id: String,
    ) -> Result<Recording, ServiceError> {
        let mut map = self
            .map
            .lock()
            .map_err(|e| ServiceError::Store(e.to_string()))?;
        if map.values().any(|r| {
            r.room_id == room_id && r.state == RecordingState::Recording
        }) {
            return Err(ServiceError::BadRequest(format!(
                "room {room_id} already has an active recording"
            )));
        }
        let now = now_iso();
        let rec = Recording {
            recording_id,
            room_id,
            tenant_id,
            egress_id,
            state: RecordingState::Recording,
            object_key: None,
            size_bytes: None,
            error: None,
            created_at: now.clone(),
            updated_at: now,
        };
        map.insert(rec.recording_id.clone(), rec.clone());
        Ok(rec)
    }

    pub fn get(&self, id: &str) -> Result<Recording, ServiceError> {
        self.map
            .lock()
            .map_err(|e| ServiceError::Store(e.to_string()))?
            .get(id)
            .cloned()
            .ok_or(ServiceError::NotFound)
    }

    pub fn stop(&self, id: &str) -> Result<Recording, ServiceError> {
        let mut map = self
            .map
            .lock()
            .map_err(|e| ServiceError::Store(e.to_string()))?;
        let rec = map.get_mut(id).ok_or(ServiceError::NotFound)?;
        if rec.state != RecordingState::Recording {
            return Err(ServiceError::BadRequest(format!(
                "recording {id} is {:?}, not recording",
                rec.state
            )));
        }
        rec.state = RecordingState::Stopped;
        rec.updated_at = now_iso();
        Ok(rec.clone())
    }

    pub fn mark_ready(
        &self,
        id: &str,
        object_key: String,
        size_bytes: u64,
    ) -> Result<Recording, ServiceError> {
        let mut map = self
            .map
            .lock()
            .map_err(|e| ServiceError::Store(e.to_string()))?;
        let rec = map.get_mut(id).ok_or(ServiceError::NotFound)?;
        if rec.state != RecordingState::Stopped {
            return Err(ServiceError::BadRequest(format!(
                "recording {id} is {:?}, not stopped",
                rec.state
            )));
        }
        rec.state = RecordingState::Ready;
        rec.object_key = Some(object_key);
        rec.size_bytes = Some(size_bytes);
        rec.updated_at = now_iso();
        Ok(rec.clone())
    }

    pub fn mark_failed(&self, id: &str, error: String) -> Result<Recording, ServiceError> {
        let mut map = self
            .map
            .lock()
            .map_err(|e| ServiceError::Store(e.to_string()))?;
        let rec = map.get_mut(id).ok_or(ServiceError::NotFound)?;
        if rec.state == RecordingState::Ready {
            return Err(ServiceError::BadRequest(format!(
                "recording {id} is already ready"
            )));
        }
        rec.state = RecordingState::Failed;
        rec.error = Some(error);
        rec.updated_at = now_iso();
        Ok(rec.clone())
    }
}

impl Default for MediaService {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn start_creates_recording_state() {
        let svc = MediaService::new();
        let r = svc
            .start("room-1".to_string(), "default".to_string(), "EG_1".to_string())
            .unwrap();
        assert_eq!(r.state, RecordingState::Recording);
        assert_eq!(r.room_id, "room-1");
        assert_eq!(r.egress_id, "EG_1");
        assert!(r.object_key.is_none());
        assert!(uuid::Uuid::parse_str(&r.recording_id).is_ok());
        // object key / egress path naming
        assert_eq!(object_key(&r.recording_id), format!("recordings/{}.mp4", r.recording_id));
        assert_eq!(
            egress_filepath(&r.recording_id),
            format!("/out/{}.mp4", r.recording_id)
        );
    }

    #[tokio::test]
    async fn second_active_recording_for_room_is_rejected() {
        let svc = MediaService::new();
        svc.start("room-1".to_string(), "default".to_string(), "EG_1".to_string())
            .unwrap();
        let err = svc
            .start("room-1".to_string(), "default".to_string(), "EG_2".to_string())
            .unwrap_err();
        assert_eq!(err.code(), "bad_request");
        // a different room is fine
        svc.start("room-2".to_string(), "default".to_string(), "EG_3".to_string())
            .unwrap();
    }

    #[tokio::test]
    async fn stop_requires_recording_state() {
        let svc = MediaService::new();
        let r = svc
            .start("room-1".to_string(), "default".to_string(), "EG_1".to_string())
            .unwrap();
        let stopped = svc.stop(&r.recording_id).unwrap();
        assert_eq!(stopped.state, RecordingState::Stopped);
        // second stop is rejected
        assert_eq!(
            svc.stop(&r.recording_id).unwrap_err().code(),
            "bad_request"
        );
        // unknown id is not found
        assert_eq!(svc.stop("nope").unwrap_err(), ServiceError::NotFound);
    }

    #[tokio::test]
    async fn ready_requires_stopped_state() {
        let svc = MediaService::new();
        let r = svc
            .start("room-1".to_string(), "default".to_string(), "EG_1".to_string())
            .unwrap();
        // not stopped yet
        assert_eq!(
            svc.mark_ready(&r.recording_id, object_key(&r.recording_id), 123)
                .unwrap_err()
                .code(),
            "bad_request"
        );
        svc.stop(&r.recording_id).unwrap();
        let ready = svc
            .mark_ready(&r.recording_id, object_key(&r.recording_id), 12345)
            .unwrap();
        assert_eq!(ready.state, RecordingState::Ready);
        assert_eq!(ready.object_key, Some(object_key(&r.recording_id)));
        assert_eq!(ready.size_bytes, Some(12345));
    }

    #[tokio::test]
    async fn failed_is_terminal_and_visible() {
        let svc = MediaService::new();
        let r = svc
            .start("room-1".to_string(), "default".to_string(), "EG_1".to_string())
            .unwrap();
        svc.stop(&r.recording_id).unwrap();
        let failed = svc
            .mark_failed(&r.recording_id, "egress aborted".to_string())
            .unwrap();
        assert_eq!(failed.state, RecordingState::Failed);
        assert_eq!(failed.error, Some("egress aborted".to_string()));
        // a ready recording cannot be failed afterwards
        let r2 = svc
            .start("room-2".to_string(), "default".to_string(), "EG_2".to_string())
            .unwrap();
        svc.stop(&r2.recording_id).unwrap();
        svc.mark_ready(&r2.recording_id, object_key(&r2.recording_id), 10)
            .unwrap();
        assert_eq!(
            svc.mark_failed(&r2.recording_id, "too late".to_string())
                .unwrap_err()
                .code(),
            "bad_request"
        );
    }

    #[tokio::test]
    async fn after_stop_room_can_record_again() {
        let svc = MediaService::new();
        let r = svc
            .start("room-1".to_string(), "default".to_string(), "EG_1".to_string())
            .unwrap();
        svc.stop(&r.recording_id).unwrap();
        // new recording for the same room is allowed once the old one stopped
        svc.start("room-1".to_string(), "default".to_string(), "EG_9".to_string())
            .unwrap();
    }

    #[tokio::test]
    async fn get_missing_is_not_found() {
        let svc = MediaService::new();
        assert_eq!(svc.get("nope").unwrap_err(), ServiceError::NotFound);
    }
}
