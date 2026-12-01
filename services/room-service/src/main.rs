//! comms-room-service: NATS request/reply microservice for the MeshTool
//! Communications Platform (COMM-P3 Video path).
//!
//! Commands (request/reply, queue group `comms-room-service`):
//!   mesh.room.create / get / end
//! Events (published on mutation only):
//!   mesh.room.created / ended
//!
//! State lives in the JetStream KV bucket `MESH_ROOMS` (one key per
//! room). Every room links a session: a supplied `session_id` is
//! verified via `mesh.session.get`; when none is supplied the service
//! creates one via `mesh.session.create` (type video for a video room,
//! voice for an audio room — the audio room is the P4 agent-media path).
//! The LiveKit room of the same name (room_id) is created on the local
//! LiveKit server at room create and deleted at room end. A LiveKit
//! failure on create fails the request (no fake room); on end the
//! delete is best-effort (the room may already be gone via empty
//! timeout) and never blocks the record's end.
//!
//! Env:
//!   MESH_NATS_URL             NATS server (default nats://100.114.162.107:4222)
//!   MESH_NATS_NKEY_SEED_FILE path to the nkey seed file (default
//!                           /home/meshtool/.config/agent-bus/nats-bridge.creds)
//!   MESH_ROOMS_BUCKET         KV bucket (default MESH_ROOMS)
//!   MESH_LIVEKIT_URL          LiveKit server (default http://127.0.0.1:7880)
//!   MESH_LIVEKIT_KEYS_FILE    LiveKit API key/secret file, mode 0600
//!                           (default /home/meshtool/.config/comms/livekit-keys)
//!
//! Secrets are read into memory at startup and never logged.

mod livekit;
mod room;
mod store;

use futures::StreamExt;
use livekit::LiveKitClient;
use room::{
    CreateRequest, IdRequest, Room, RoomService, RoomType, EVENT_CREATED, EVENT_ENDED,
    SUBJECT_CREATE, SUBJECT_END, SUBJECT_GET,
};
use std::error::Error;
use std::sync::Arc;
use store::JetStreamKvStore;

struct AppState<S: room::RoomStore> {
    client: async_nats::Client,
    service: Arc<RoomService<S>>,
    livekit: Arc<LiveKitClient>,
}

fn load_seed(path: &str) -> Result<String, Box<dyn Error>> {
    let text = std::fs::read_to_string(path)?;
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with("SU") && line.len() >= 40 {
            return Ok(line.to_string());
        }
    }
    Err(format!("no nkey seed found in seed file: {path}").into())
}

fn ok_response(room: &Room) -> serde_json::Value {
    serde_json::json!({ "ok": true, "room": room })
}

fn err_response(code: &str, detail: Option<String>) -> serde_json::Value {
    match detail {
        Some(d) => serde_json::json!({ "ok": false, "error": code, "detail": d }),
        None => serde_json::json!({ "ok": false, "error": code }),
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let nats_url = std::env::var("MESH_NATS_URL")
        .unwrap_or_else(|_| "nats://100.114.162.107:4222".to_string());
    let seed_file = std::env::var("MESH_NATS_NKEY_SEED_FILE").unwrap_or_else(|_| {
        "/home/meshtool/.config/agent-bus/nats-bridge.creds".to_string()
    });
    let bucket =
        std::env::var("MESH_ROOMS_BUCKET").unwrap_or_else(|_| room::BUCKET.to_string());
    let livekit_url = std::env::var("MESH_LIVEKIT_URL")
        .unwrap_or_else(|_| "http://127.0.0.1:7880".to_string());
    let livekit_keys_file = std::env::var("MESH_LIVEKIT_KEYS_FILE").unwrap_or_else(|_| {
        "/home/meshtool/.config/comms/livekit-keys".to_string()
    });

    let seed = load_seed(&seed_file)?;
    let client = async_nats::ConnectOptions::with_nkey(seed)
        .name("comms-room-service")
        .connect(&nats_url)
        .await?;
    println!("[room-service] connected to {nats_url}");

    let js = async_nats::jetstream::new(client.clone());
    let kv = js.get_key_value(&bucket).await?;
    println!("[room-service] KV bucket open: {bucket}");

    let (lk_key, lk_secret) = livekit::load_keys(&livekit_keys_file)?;
    let livekit = Arc::new(LiveKitClient::new(livekit_url, lk_key, lk_secret));
    println!("[room-service] LiveKit client ready");

    let state = Arc::new(AppState {
        client: client.clone(),
        service: Arc::new(RoomService::new(JetStreamKvStore::new(kv))),
        livekit,
    });

    let subjects = [SUBJECT_CREATE, SUBJECT_GET, SUBJECT_END];
    for subject in subjects {
        let client = client.clone();
        let state = state.clone();
        let mut sub = client
            .queue_subscribe(subject, room::QUEUE_GROUP.to_string())
            .await?;
        tokio::spawn(async move {
            while let Some(msg) = sub.next().await {
                let reply_to = msg.reply.clone();
                let payload = msg.payload.clone();
                let outcome = handle(&state, subject, &payload).await;
                if let Some((event_subject, room)) = &outcome.event {
                    let body = serde_json::to_vec(room).unwrap_or_default();
                    if let Err(e) = client.publish(event_subject.clone(), body.into()).await {
                        eprintln!("[room-service] event publish failed {event_subject}: {e}");
                    }
                }
                if let Some(reply) = reply_to {
                    let body = serde_json::to_vec(&outcome.response).unwrap_or_default();
                    if let Err(e) = client.publish(reply, body.into()).await {
                        eprintln!("[room-service] reply failed: {e}");
                    }
                }
            }
        });
    }
    println!(
        "[room-service] listening: {} (queue {})",
        subjects.join(", "),
        room::QUEUE_GROUP
    );

    tokio::signal::ctrl_c().await?;
    println!("[room-service] shutting down");
    Ok(())
}

struct Outcome {
    response: serde_json::Value,
    event: Option<(String, Room)>,
}

/// Resolve the session for a room create: verify a supplied session_id
/// via mesh.session.get, or create one via mesh.session.create (type
/// video for a video room, voice for an audio room).
async fn resolve_session<S: room::RoomStore>(
    state: &Arc<AppState<S>>,
    req: &CreateRequest,
) -> Result<String, room::ServiceError> {
    if let Some(session_id) = &req.session_id {
        let body = serde_json::to_vec(&serde_json::json!({ "session_id": session_id }))
            .map_err(|e| room::ServiceError::Store(e.to_string()))?;
        let resp = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            state.client.request("mesh.session.get", body.into()),
        )
        .await
        .map_err(|_| room::ServiceError::Store("mesh.session.get timed out".to_string()))?
        .map_err(|e| room::ServiceError::Store(format!("mesh.session.get failed: {e}")))?;
        let v: serde_json::Value = serde_json::from_slice(&resp.payload)
            .map_err(|e| room::ServiceError::Store(e.to_string()))?;
        if v.get("ok").and_then(|x| x.as_bool()) != Some(true) {
            return Err(room::ServiceError::NotFound);
        }
        return Ok(session_id.clone());
    }
    let kind = match req.kind.unwrap_or(RoomType::Video) {
        RoomType::Video => "video",
        RoomType::Audio => "voice",
    };
    let tenant = req.tenant_id.clone().unwrap_or_else(|| "default".to_string());
    let body = serde_json::to_vec(&serde_json::json!({
        "tenant_id": tenant,
        "type": kind,
    }))
    .map_err(|e| room::ServiceError::Store(e.to_string()))?;
    let resp = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        state.client.request("mesh.session.create", body.into()),
    )
    .await
    .map_err(|_| room::ServiceError::Store("mesh.session.create timed out".to_string()))?
    .map_err(|e| {
        room::ServiceError::Store(format!("mesh.session.create failed: {e}"))
    })?;
    let v: serde_json::Value = serde_json::from_slice(&resp.payload)
        .map_err(|e| room::ServiceError::Store(e.to_string()))?;
    if v.get("ok").and_then(|x| x.as_bool()) != Some(true) {
        return Err(room::ServiceError::Store(format!(
            "mesh.session.create refused: {v}"
        )));
    }
    v["session"]["session_id"]
        .as_str()
        .map(|s| s.to_string())
        .ok_or_else(|| {
            room::ServiceError::Store("mesh.session.create reply had no session_id".to_string())
        })
}

async fn handle<S: room::RoomStore>(
    state: &Arc<AppState<S>>,
    subject: &str,
    payload: &[u8],
) -> Outcome {
    let fail = |code: &str, detail: Option<String>| Outcome {
        response: err_response(code, detail),
        event: None,
    };
    match subject {
        SUBJECT_CREATE => {
            let req: CreateRequest = match serde_json::from_slice(payload) {
                Ok(r) => r,
                Err(e) => return fail("bad_request", Some(e.to_string())),
            };
            // 1. session first (verify or create)
            let session_id = match resolve_session(state, &req).await {
                Ok(id) => id,
                Err(e) => return fail(e.code(), error_detail(&e)),
            };
            // 2. LiveKit room (room_id is decided here so the LiveKit
            //    name and the KV key are the same id).
            let room_id = uuid::Uuid::new_v4().to_string();
            if let Err(e) = state.livekit.create_room(&room_id).await {
                return fail("internal", Some(format!("LiveKit CreateRoom failed: {e}")));
            }
            // 3. room record, with the pre-created LiveKit name.
            match state.service.create_with_id(req, session_id, room_id.clone()).await {
                Ok((r, _)) => Outcome {
                    response: ok_response(&r),
                    event: Some((EVENT_CREATED.to_string(), r)),
                },
                Err(e) => {
                    // KV failed after the LiveKit room exists: remove the
                    // orphan LiveKit room, best-effort.
                    if let Err(dl) = state.livekit.delete_room(&room_id).await {
                        eprintln!("[room-service] orphan LiveKit room cleanup failed {room_id}: {dl}");
                    }
                    fail(e.code(), error_detail(&e))
                }
            }
        }
        SUBJECT_GET => {
            let req: IdRequest = match serde_json::from_slice(payload) {
                Ok(r) => r,
                Err(e) => return fail("bad_request", Some(e.to_string())),
            };
            match state.service.get(&req.room_id).await {
                Ok(r) => Outcome {
                    response: ok_response(&r),
                    event: None,
                },
                Err(e) => fail(e.code(), error_detail(&e)),
            }
        }
        SUBJECT_END => {
            let req: IdRequest = match serde_json::from_slice(payload) {
                Ok(r) => r,
                Err(e) => return fail("bad_request", Some(e.to_string())),
            };
            match state.service.end(&req.room_id).await {
                Ok((r, ev)) => {
                    // Best-effort LiveKit delete: the room may already be
                    // gone (empty timeout). Never blocks the record's end.
                    if let Err(e) = state.livekit.delete_room(&req.room_id).await {
                        eprintln!(
                            "[room-service] LiveKit DeleteRoom best-effort failed {}: {e}",
                            req.room_id
                        );
                    }
                    Outcome {
                        response: ok_response(&r),
                        event: ev.map(|e| (e.to_string(), r)),
                    }
                }
                Err(e) => fail(e.code(), error_detail(&e)),
            }
        }
        _ => fail("bad_request", Some(format!("unknown subject {subject}"))),
    }
}

fn error_detail(e: &room::ServiceError) -> Option<String> {
    match e {
        room::ServiceError::BadRequest(d) => Some(d.clone()),
        room::ServiceError::Store(d) => Some(d.clone()),
        _ => None,
    }
}
