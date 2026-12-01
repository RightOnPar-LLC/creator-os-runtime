//! comms-media-service: NATS request/reply microservice for the MeshTool
//! Communications Platform (COMM-P3 Video path) — recording/egress.
//!
//! Commands (request/reply, queue group `comms-media-service`):
//!   mesh.media.record.start / stop
//! Events (published when a recording finalizes, success or failure):
//!   mesh.media.recording.ready  { ok, recording }
//!
//! Recording is real LiveKit egress, never a stub: start calls
//! LiveKit StartRoomCompositeEgress (room composite → file output in
//! the egress container's /out mount, shared with this host), stop
//! calls StopEgress, and a background finalize task waits for the
//! egress to complete, reads the finished file off disk, puts it into
//! the existing MESH_MEDIA object store as
//! `recordings/<recording_id>.mp4`, and emits the ready event. The
//! stop reply itself returns as soon as the egress is stopped; the
//! ready event is what proves the file landed.
//!
//! Env:
//!   MESH_NATS_URL             NATS server (default nats://100.114.162.107:4222)
//!   MESH_NATS_NKEY_SEED_FILE path to the nkey seed file (default
//!                           /home/meshtool/.config/agent-bus/nats-bridge.creds)
//!   MESH_MEDIA_BUCKET         object store bucket (default MESH_MEDIA)
//!   MESH_LIVEKIT_URL          LiveKit server (default http://127.0.0.1:7880)
//!   MESH_LIVEKIT_KEYS_FILE    LiveKit API key/secret file, mode 0600
//!                           (default /home/meshtool/.config/comms/livekit-keys)
//!   MESH_EGRESS_OUT_DIR       host dir the egress container writes to
//!                           (default /home/meshtool/comms-media/egress-out)
//!
//! Secrets are read into memory at startup and never logged.

mod livekit;
mod media;

use async_nats::jetstream::object_store::ObjectStore;
use futures::StreamExt;
use livekit::LiveKitClient;
use media::{
    MediaService, ReadyEvent, StartRequest, StopRequest, EVENT_READY, SUBJECT_START,
    SUBJECT_STOP,
};
use std::error::Error;
use std::sync::Arc;
use std::time::Duration;

struct AppState {
    client: async_nats::Client,
    service: Arc<MediaService>,
    livekit: Arc<LiveKitClient>,
    objects: ObjectStore,
    egress_out_dir: String,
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

fn ok_response(recording: &media::Recording) -> serde_json::Value {
    serde_json::json!({ "ok": true, "recording": recording })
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
    let media_bucket =
        std::env::var("MESH_MEDIA_BUCKET").unwrap_or_else(|_| "MESH_MEDIA".to_string());
    let livekit_url = std::env::var("MESH_LIVEKIT_URL")
        .unwrap_or_else(|_| "http://127.0.0.1:7880".to_string());
    let livekit_keys_file = std::env::var("MESH_LIVEKIT_KEYS_FILE").unwrap_or_else(|_| {
        "/home/meshtool/.config/comms/livekit-keys".to_string()
    });
    let egress_out_dir = std::env::var("MESH_EGRESS_OUT_DIR")
        .unwrap_or_else(|_| "/home/meshtool/comms-media/egress-out".to_string());

    let seed = load_seed(&seed_file)?;
    let client = async_nats::ConnectOptions::with_nkey(seed)
        .name("comms-media-service")
        .connect(&nats_url)
        .await?;
    println!("[media-service] connected to {nats_url}");

    let js = async_nats::jetstream::new(client.clone());
    let objects = js.get_object_store(&media_bucket).await?;
    println!("[media-service] object store open: {media_bucket}");

    let (lk_key, lk_secret) = livekit::load_keys(&livekit_keys_file)?;
    let livekit = Arc::new(LiveKitClient::new(livekit_url, lk_key, lk_secret));
    println!("[media-service] LiveKit client ready (egress)");

    let state = Arc::new(AppState {
        client: client.clone(),
        service: Arc::new(MediaService::new()),
        livekit,
        objects,
        egress_out_dir,
    });

    let subjects = [SUBJECT_START, SUBJECT_STOP];
    for subject in subjects {
        let client = client.clone();
        let state = state.clone();
        let mut sub = client
            .queue_subscribe(subject, media::QUEUE_GROUP.to_string())
            .await?;
        tokio::spawn(async move {
            while let Some(msg) = sub.next().await {
                let reply_to = msg.reply.clone();
                let payload = msg.payload.clone();
                let outcome = handle(&state, subject, &payload).await;
                // The ready event is emitted by the finalize task, not
                // here; start/stop replies carry no event.
                if let Some(reply) = reply_to {
                    let body = serde_json::to_vec(&outcome.response).unwrap_or_default();
                    if let Err(e) = client.publish(reply, body.into()).await {
                        eprintln!("[media-service] reply failed: {e}");
                    }
                }
            }
        });
    }
    println!(
        "[media-service] listening: {} (queue {})",
        subjects.join(", "),
        media::QUEUE_GROUP
    );

    tokio::signal::ctrl_c().await?;
    println!("[media-service] shutting down");
    Ok(())
}

struct Outcome {
    response: serde_json::Value,
}

async fn verify_room_exists(
    state: &Arc<AppState>,
    room_id: &str,
) -> Result<serde_json::Value, media::ServiceError> {
    let body = serde_json::to_vec(&serde_json::json!({ "room_id": room_id }))
        .map_err(|e| media::ServiceError::Store(e.to_string()))?;
    let resp = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        state.client.request("mesh.room.get", body.into()),
    )
    .await
    .map_err(|_| media::ServiceError::Store("mesh.room.get timed out".to_string()))?
    .map_err(|e| media::ServiceError::Store(format!("mesh.room.get failed: {e}")))?;
    let v: serde_json::Value = serde_json::from_slice(&resp.payload)
        .map_err(|e| media::ServiceError::Store(e.to_string()))?;
    if v.get("ok").and_then(|x| x.as_bool()) != Some(true) {
        return Err(media::ServiceError::NotFound);
    }
    Ok(v["room"].clone())
}

async fn handle(state: &Arc<AppState>, subject: &str, payload: &[u8]) -> Outcome {
    let fail = |code: &str, detail: Option<String>| Outcome {
        response: err_response(code, detail),
    };
    match subject {
        SUBJECT_START => {
            let req: StartRequest = match serde_json::from_slice(payload) {
                Ok(r) => r,
                Err(e) => return fail("bad_request", Some(e.to_string())),
            };
            // 1. the room must exist (proves the room->recording link)
            let room = match verify_room_exists(state, &req.room_id).await {
                Ok(r) => r,
                Err(e) => return fail(e.code(), Some(e.to_string())),
            };
            let tenant_id = req
                .tenant_id
                .clone()
                .unwrap_or_else(|| {
                    room.get("tenant_id")
                        .and_then(|t| t.as_str())
                        .unwrap_or("default")
                        .to_string()
                });
            // 2. real LiveKit egress start. The recording_id is decided
            //    here so the egress filepath and the object key match.
            let recording_id = uuid::Uuid::new_v4().to_string();
            let filepath = media::egress_filepath(&recording_id);
            let egress_id = match state
                .livekit
                .start_room_composite_egress(&req.room_id, &filepath)
                .await
            {
                Ok(id) => id,
                Err(e) => {
                    return fail(
                        "internal",
                        Some(format!("LiveKit StartRoomCompositeEgress failed: {e}")),
                    )
                }
            };
            // 3. track it (also rejects a second active recording for
            //    the same room).
            match state
                .service
                .start_with_id(req.room_id.clone(), tenant_id, egress_id.clone(), recording_id)
            {
                Ok(rec) => Outcome {
                    response: ok_response(&rec),
                },
                Err(e) => {
                    // Tracking failed after egress started: stop the
                    // orphan egress, best-effort.
                    if let Err(stop_err) = state.livekit.stop_egress(&egress_id).await {
                        eprintln!(
                            "[media-service] orphan egress stop failed {egress_id}: {stop_err}"
                        );
                    }
                    fail(e.code(), Some(e.to_string()))
                }
            }
        }
        SUBJECT_STOP => {
            let req: StopRequest = match serde_json::from_slice(payload) {
                Ok(r) => r,
                Err(e) => return fail("bad_request", Some(e.to_string())),
            };
            let rec = match state.service.stop(&req.recording_id) {
                Ok(r) => r,
                Err(e) => return fail(e.code(), Some(e.to_string())),
            };
            // Stop the egress, then finalize in the background (wait for
            // the file, upload it, emit the ready event). The reply goes
            // out now with state stopped.
            if let Err(e) = state.livekit.stop_egress(&rec.egress_id).await {
                eprintln!(
                    "[media-service] StopEgress failed {}: {e}; finalize will still watch for the file",
                    rec.egress_id
                );
            }
            let finalize_state = state.clone();
            let recording_id = rec.recording_id.clone();
            tokio::spawn(async move {
                finalize_recording(finalize_state, recording_id).await;
            });
            Outcome {
                response: ok_response(&rec),
            }
        }
        _ => fail("bad_request", Some(format!("unknown subject {subject}"))),
    }
}

/// Wait for the egress to finish, then move its file into MESH_MEDIA
/// and emit `mesh.media.recording.ready`. Runs in the background after
/// a stop; never blocks the stop reply.
async fn finalize_recording(state: Arc<AppState>, recording_id: String) {
    let rec = match state.service.get(&recording_id) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("[media-service] finalize: recording {recording_id} lost: {e}");
            return;
        }
    };
    let fail_with = |state: Arc<AppState>, rec: media::Recording, why: String| async move {
        eprintln!(
            "[media-service] finalize failed {}: {why}",
            rec.recording_id
        );
        match state.service.mark_failed(&rec.recording_id, why) {
            Ok(failed) => {
                let ev = ReadyEvent {
                    ok: false,
                    recording: failed,
                };
                let body = serde_json::to_vec(&ev).unwrap_or_default();
                if let Err(e) = state.client.publish(EVENT_READY, body.into()).await {
                    eprintln!("[media-service] ready event publish failed: {e}");
                }
            }
            Err(e) => eprintln!("[media-service] mark_failed failed: {e}"),
        }
    };

    // 1. egress must reach a terminal state (COMPLETE, or FAILED/ABORTED).
    let deadline = tokio::time::Instant::now() + Duration::from_secs(90);
    let terminal = loop {
        match state.livekit.egress_status(&rec.egress_id).await {
            Ok(status) => {
                if status == "EGRESS_COMPLETE" {
                    break Some(true);
                }
                if status == "EGRESS_FAILED" || status == "EGRESS_ABORTED" {
                    break Some(false);
                }
                // STARTING / ACTIVE / ENDING / unknown: keep waiting.
            }
            Err(e) => {
                eprintln!(
                    "[media-service] egress status check failed {}: {e}",
                    rec.egress_id
                );
            }
        }
        if tokio::time::Instant::now() >= deadline {
            break None;
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    };
    match terminal {
        Some(false) => {
            fail_with(
                state.clone(),
                rec.clone(),
                format!("egress {} ended FAILED/ABORTED", rec.egress_id),
            )
            .await;
            return;
        }
        None => {
            fail_with(
                state.clone(),
                rec.clone(),
                format!("egress {} never reached a terminal state", rec.egress_id),
            )
            .await;
            return;
        }
        Some(true) => {}
    }

    // 2. the file must exist and stop growing (egress finalizes it on
    //    completion; a still-growing file is not done).
    let host_path = format!(
        "{}/{}",
        state.egress_out_dir.trim_end_matches('/'),
        format!("{}.mp4", rec.recording_id)
    );
    let file_deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    let mut last_size: Option<u64> = None;
    let size = loop {
        match tokio::fs::metadata(&host_path).await {
            Ok(meta) => {
                let s = meta.len();
                if Some(s) == last_size && s > 0 {
                    break Some(s);
                }
                last_size = Some(s);
            }
            Err(_) => {
                last_size = None;
            }
        }
        if tokio::time::Instant::now() >= file_deadline {
            break None;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    };
    let size = match size {
        Some(s) => s,
        None => {
            fail_with(
                state.clone(),
                rec.clone(),
                format!("egress output file never appeared/stable: {host_path}"),
            )
            .await;
            return;
        }
    };

    // 3. upload the finished file into MESH_MEDIA.
    let bytes = match tokio::fs::read(&host_path).await {
        Ok(b) => b,
        Err(e) => {
            fail_with(state.clone(), rec.clone(), format!("read egress file failed: {e}"))
                .await;
            return;
        }
    };
    if bytes.len() as u64 != size {
        eprintln!(
            "[media-service] file grew during read {} ({} -> {} bytes); uploading what was read",
            rec.recording_id,
            size,
            bytes.len()
        );
    }
    let key = media::object_key(&rec.recording_id);
    let mut reader = std::io::Cursor::new(bytes);
    if let Err(e) = state.objects.put(key.as_str(), &mut reader).await {
        fail_with(
            state.clone(),
            rec.clone(),
            format!("MESH_MEDIA put {key} failed: {e}"),
        )
        .await;
        return;
    }

    // 4. mark ready + emit the event.
    match state
        .service
        .mark_ready(&rec.recording_id, key.clone(), size)
    {
        Ok(ready) => {
            println!(
                "[media-service] recording ready {} ({} bytes -> {key})",
                rec.recording_id, size
            );
            let ev = ReadyEvent {
                ok: true,
                recording: ready,
            };
            let body = serde_json::to_vec(&ev).unwrap_or_default();
            if let Err(e) = state.client.publish(EVENT_READY, body.into()).await {
                eprintln!("[media-service] ready event publish failed: {e}");
            }
        }
        Err(e) => eprintln!("[media-service] mark_ready failed: {e}"),
    }
}
