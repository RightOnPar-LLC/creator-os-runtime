//! comms-session-service: NATS request/reply microservice for the MeshTool
//! Communications Platform (COMM-P1 Session Spine).
//!
//! Commands (request/reply, queue group `comms-session-service`):
//!   mesh.session.create / get / update / end / heartbeat
//! Events (published on mutation only):
//!   mesh.session.created / updated / ended
//!
//! State lives in the JetStream KV bucket `MESH_SESSIONS` (one key per
//! session). The service never touches AGENTBUS, MESH_TASKS, or any other
//! stream.
//!
//! Env:
//!   MESH_NATS_URL             NATS server (default nats://100.114.162.107:4222)
//!   MESH_NATS_NKEY_SEED_FILE path to the nkey seed file (default
//!                           /home/meshtool/.config/agent-bus/nats-bridge.creds)
//!   MESH_SESSIONS_BUCKET      KV bucket (default MESH_SESSIONS)
//!
//! The seed is read into memory at startup and never logged.

mod session;
mod store;

use futures::StreamExt;
use session::{
    CreateRequest, IdRequest, SessionService, UpdateRequest, EVENT_CREATED,
    EVENT_UPDATED, SUBJECT_CREATE, SUBJECT_END, SUBJECT_GET, SUBJECT_HEARTBEAT, SUBJECT_UPDATE,
};
use std::error::Error;
use std::sync::Arc;
use store::JetStreamKvStore;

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

fn ok_response(session: &session::Session) -> serde_json::Value {
    serde_json::json!({ "ok": true, "session": session })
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
    let bucket = std::env::var("MESH_SESSIONS_BUCKET")
        .unwrap_or_else(|_| session::BUCKET.to_string());

    let seed = load_seed(&seed_file)?;
    let client = async_nats::ConnectOptions::with_nkey(seed)
        .name("comms-session-service")
        .connect(&nats_url)
        .await?;
    println!("[session-service] connected to {nats_url}");

    let js = async_nats::jetstream::new(client.clone());
    let kv = js.get_key_value(&bucket).await?;
    println!("[session-service] KV bucket open: {bucket}");

    let service = Arc::new(SessionService::new(JetStreamKvStore::new(kv)));

    let subjects = [
        SUBJECT_CREATE,
        SUBJECT_GET,
        SUBJECT_UPDATE,
        SUBJECT_END,
        SUBJECT_HEARTBEAT,
    ];
    for subject in subjects {
        let client = client.clone();
        let service = service.clone();
        let mut sub = client
            .queue_subscribe(subject, session::QUEUE_GROUP.to_string())
            .await?;
        tokio::spawn(async move {
            while let Some(msg) = sub.next().await {
                let reply_to = msg.reply.clone();
                let payload = msg.payload.clone();
                let outcome = handle(&service, subject, &payload).await;
                // Publish the event first (mutation already persisted),
                // then answer the request.
                if let Some((event_subject, session)) = &outcome.event {
                    let body = serde_json::to_vec(session).unwrap_or_default();
                    if let Err(e) = client.publish(event_subject.clone(), body.into()).await {
                        eprintln!("[session-service] event publish failed {event_subject}: {e}");
                    }
                }
                if let Some(reply) = reply_to {
                    let body = serde_json::to_vec(&outcome.response).unwrap_or_default();
                    if let Err(e) = client.publish(reply, body.into()).await {
                        eprintln!("[session-service] reply failed: {e}");
                    }
                }
            }
        });
    }
    println!("[session-service] listening: {} (queue {})", subjects.join(", "), session::QUEUE_GROUP);

    tokio::signal::ctrl_c().await?;
    println!("[session-service] shutting down");
    Ok(())
}

struct Outcome {
    response: serde_json::Value,
    event: Option<(String, session::Session)>,
}

async fn handle<S: session::SessionStore>(
    service: &SessionService<S>,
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
            match service.create(req).await {
                Ok((s, _)) => Outcome {
                    response: ok_response(&s),
                    event: Some((EVENT_CREATED.to_string(), s)),
                },
                Err(e) => fail(e.code(), error_detail(&e)),
            }
        }
        SUBJECT_GET => {
            let req: IdRequest = match serde_json::from_slice(payload) {
                Ok(r) => r,
                Err(e) => return fail("bad_request", Some(e.to_string())),
            };
            match service.get(&req.session_id).await {
                Ok(s) => Outcome {
                    response: ok_response(&s),
                    event: None,
                },
                Err(e) => fail(e.code(), error_detail(&e)),
            }
        }
        SUBJECT_UPDATE => {
            let req: UpdateRequest = match serde_json::from_slice(payload) {
                Ok(r) => r,
                Err(e) => return fail("bad_request", Some(e.to_string())),
            };
            match service.update(req).await {
                Ok((s, _)) => Outcome {
                    response: ok_response(&s),
                    event: Some((EVENT_UPDATED.to_string(), s)),
                },
                Err(e) => fail(e.code(), error_detail(&e)),
            }
        }
        SUBJECT_END => {
            let req: IdRequest = match serde_json::from_slice(payload) {
                Ok(r) => r,
                Err(e) => return fail("bad_request", Some(e.to_string())),
            };
            match service.end(&req.session_id).await {
                Ok((s, ev)) => Outcome {
                    response: ok_response(&s),
                    event: ev.map(|e| (e.to_string(), s)),
                },
                Err(e) => fail(e.code(), error_detail(&e)),
            }
        }
        SUBJECT_HEARTBEAT => {
            let req: IdRequest = match serde_json::from_slice(payload) {
                Ok(r) => r,
                Err(e) => return fail("bad_request", Some(e.to_string())),
            };
            match service.heartbeat(&req.session_id).await {
                Ok((s, ev)) => Outcome {
                    response: ok_response(&s),
                    event: ev.map(|e| (e.to_string(), s)),
                },
                Err(e) => fail(e.code(), error_detail(&e)),
            }
        }
        _ => fail("bad_request", Some(format!("unknown subject {subject}"))),
    }
}

fn error_detail(e: &session::ServiceError) -> Option<String> {
    match e {
        session::ServiceError::BadRequest(d) => Some(d.clone()),
        session::ServiceError::Store(d) => Some(d.clone()),
        _ => None,
    }
}
