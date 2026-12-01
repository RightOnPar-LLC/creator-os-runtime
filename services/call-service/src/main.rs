//! comms-call-service: NATS request/reply microservice for the MeshTool
//! Communications Platform (COMM-P2 Voice Rail).
//!
//! Commands (request/reply, queue group `comms-call-service`):
//!   mesh.call.create / get / end
//! Events (published on mutation only):
//!   mesh.call.created / ended
//!
//! State lives in the JetStream KV bucket `MESH_CALLS` (one key per
//! call). Session state stays with the Session Service: every call is
//! created only after its session exists (mesh.session.create), and the
//! call links to it by `session_id`.
//!
//! FreeSWITCH link: an ESL client (see esl.rs) subscribes to
//! CHANNEL_CREATE / CHANNEL_ANSWER / CHANNEL_HANGUP on the internal
//! event socket. A real SIP leg through FreeSWITCH therefore drives the
//! same create/answer/end path as a NATS mesh.call.create. Ending a call
//! via NATS sends `uuid_kill` to FreeSWITCH when the channel is live.
//! The FreeSWITCH channel uuid is runtime linkage only (an in-memory map)
//! — it is never persisted in the call record.
//!
//! Env:
//!   MESH_NATS_URL             NATS server (default nats://100.114.162.107:4222)
//!   MESH_NATS_NKEY_SEED_FILE path to the nkey seed file (default
//!                           /home/meshtool/.config/agent-bus/nats-bridge.creds)
//!   MESH_CALLS_BUCKET         KV bucket (default MESH_CALLS)
//!   MESH_ESL_ADDR             FreeSWITCH event socket (default 127.0.0.1:8021)
//!   MESH_ESL_PASSWORD_FILE    path to the ESL password file, mode 0600
//!                           (default /home/meshtool/.config/comms/esl-password)
//!
//! The nkey seed and the ESL password are read into memory at startup and
//! never logged.

mod call;
mod esl;
mod store;

use call::{
    Call, CallService, CreateRequest, IdRequest, EVENT_CREATED, EVENT_ENDED,
    SUBJECT_CREATE, SUBJECT_END, SUBJECT_GET,
};
use esl::{ChannelEvent, EslClient};
use futures::StreamExt;
use std::collections::HashMap;
use std::error::Error;
use std::sync::Arc;
use store::JetStreamKvStore;
use tokio::sync::Mutex;

struct AppState<S: call::CallStore> {
    client: async_nats::Client,
    service: Arc<CallService<S>>,
    /// fs_uuid -> call_id, runtime linkage only.
    fs_map: Mutex<HashMap<String, String>>,
    /// ESL client once the link is up (None while FreeSWITCH is down).
    esl: Mutex<Option<Arc<EslClient>>>,
}

fn load_secret_file(path: &str, what: &str) -> Result<String, Box<dyn Error>> {
    let text = std::fs::read_to_string(path)?;
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with("SU") && line.len() >= 40 {
            return Ok(line.to_string());
        }
    }
    // ESL password file: whole file is the password (single line).
    let trimmed = text.trim();
    if !trimmed.is_empty() && what == "esl password" {
        return Ok(trimmed.to_string());
    }
    Err(format!("no {what} found in file: {path}").into())
}

fn ok_response(call: &Call) -> serde_json::Value {
    serde_json::json!({ "ok": true, "call": call })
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
        std::env::var("MESH_CALLS_BUCKET").unwrap_or_else(|_| call::BUCKET.to_string());
    let esl_addr = std::env::var("MESH_ESL_ADDR")
        .unwrap_or_else(|_| "127.0.0.1:8021".to_string());
    let esl_password_file = std::env::var("MESH_ESL_PASSWORD_FILE").unwrap_or_else(|_| {
        "/home/meshtool/.config/comms/esl-password".to_string()
    });

    let seed = load_secret_file(&seed_file, "nkey seed")?;
    let client = async_nats::ConnectOptions::with_nkey(seed)
        .name("comms-call-service")
        .connect(&nats_url)
        .await?;
    println!("[call-service] connected to {nats_url}");

    let js = async_nats::jetstream::new(client.clone());
    let kv = js.get_key_value(&bucket).await?;
    println!("[call-service] KV bucket open: {bucket}");

    let state = Arc::new(AppState {
        client: client.clone(),
        service: Arc::new(CallService::new(JetStreamKvStore::new(kv))),
        fs_map: Mutex::new(HashMap::new()),
        esl: Mutex::new(None),
    });

    // FreeSWITCH ESL link in the background: retries forever until the
    // socket is up, then drives the event loop. The service answers NATS
    // the whole time; the ESL link coming up later is normal.
    {
        let state = state.clone();
        let esl_password = load_secret_file(&esl_password_file, "esl password")
            .unwrap_or_else(|e| {
                eprintln!("[call-service] ESL password file unreadable: {e}; ESL link disabled");
                String::new()
            });
        tokio::spawn(async move {
            if esl_password.is_empty() {
                return;
            }
            // Reconnect forever: a FreeSWITCH restart closes the socket,
            // and the link must come back on its own (no-downtime rule).
            // Channels do not survive a FreeSWITCH restart, so any
            // fs_map entries from the old link refer to dead channels.
            loop {
                let (esl, mut rx) =
                    EslClient::connect(esl_addr.clone(), esl_password.clone()).await;
                {
                    let mut slot = state.esl.lock().await;
                    *slot = Some(esl);
                }
                while let Some(ev) = rx.recv().await {
                    handle_fs_event(&state, ev).await;
                }
                eprintln!("[call-service] ESL event stream ended; reconnecting in 5s");
                {
                    let mut slot = state.esl.lock().await;
                    *slot = None;
                }
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            }
        });
    }

    let subjects = [SUBJECT_CREATE, SUBJECT_GET, SUBJECT_END];
    for subject in subjects {
        let client = client.clone();
        let state = state.clone();
        let mut sub = client
            .queue_subscribe(subject, call::QUEUE_GROUP.to_string())
            .await?;
        tokio::spawn(async move {
            while let Some(msg) = sub.next().await {
                let reply_to = msg.reply.clone();
                let payload = msg.payload.clone();
                let outcome = handle(&state, subject, &payload).await;
                if let Some((event_subject, call)) = &outcome.event {
                    let body = serde_json::to_vec(call).unwrap_or_default();
                    if let Err(e) = client.publish(event_subject.clone(), body.into()).await {
                        eprintln!("[call-service] event publish failed {event_subject}: {e}");
                    }
                }
                if let Some(reply) = reply_to {
                    let body = serde_json::to_vec(&outcome.response).unwrap_or_default();
                    if let Err(e) = client.publish(reply, body.into()).await {
                        eprintln!("[call-service] reply failed: {e}");
                    }
                }
            }
        });
    }
    println!(
        "[call-service] listening: {} (queue {})",
        subjects.join(", "),
        call::QUEUE_GROUP
    );

    tokio::signal::ctrl_c().await?;
    println!("[call-service] shutting down");
    Ok(())
}

struct Outcome {
    response: serde_json::Value,
    event: Option<(String, Call)>,
}

/// Create the session for a call, then the call record. One code path for
/// both triggers (NATS mesh.call.create and FreeSWITCH CHANNEL_CREATE), so
/// a call never exists without its session.
async fn create_call<S: call::CallStore>(
    state: &Arc<AppState<S>>,
    req: CreateRequest,
    fs_uuid: Option<String>,
) -> Result<(Call, &'static str), call::ServiceError> {
    // 1. session first (mesh.session.create, request/reply, 5s timeout)
    let session_req = serde_json::json!({
        "tenant_id": req.tenant_id.clone().unwrap_or_else(|| "default".to_string()),
        "type": "voice",
        "participants": [req.from.clone(), req.to.clone()],
        "metadata": { "via": "mesh.call" },
    });
    let session_body = serde_json::to_vec(&session_req)
        .map_err(|e| call::ServiceError::Store(e.to_string()))?;
    let resp = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        state
            .client
            .request("mesh.session.create", session_body.into()),
    )
    .await
    .map_err(|_| call::ServiceError::Store("mesh.session.create timed out".to_string()))?
    .map_err(|e| call::ServiceError::Store(format!("mesh.session.create failed: {e}")))?;
    let session_json: serde_json::Value = serde_json::from_slice(&resp.payload)
        .map_err(|e| call::ServiceError::Store(e.to_string()))?;
    if session_json.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return Err(call::ServiceError::Store(format!(
            "mesh.session.create refused: {session_json}"
        )));
    }
    let session_id = session_json["session"]["session_id"]
        .as_str()
        .ok_or_else(|| {
            call::ServiceError::Store("mesh.session.create reply had no session_id".to_string())
        })?
        .to_string();

    // 2. call record, linked by session_id
    let (call, event) = state.service.create(req, session_id).await?;
    if let Some(uuid) = fs_uuid {
        let mut map = state.fs_map.lock().await;
        map.insert(uuid, call.call_id.clone());
    }
    Ok((call, event))
}

async fn handle<S: call::CallStore>(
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
            match create_call(state, req, None).await {
                Ok((c, _)) => Outcome {
                    response: ok_response(&c),
                    event: Some((EVENT_CREATED.to_string(), c)),
                },
                Err(e) => fail(e.code(), error_detail(&e)),
            }
        }
        SUBJECT_GET => {
            let req: IdRequest = match serde_json::from_slice(payload) {
                Ok(r) => r,
                Err(e) => return fail("bad_request", Some(e.to_string())),
            };
            match state.service.get(&req.call_id).await {
                Ok(c) => Outcome {
                    response: ok_response(&c),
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
            // If the channel is live in FreeSWITCH, kill it first so the
            // far end hangs up too.
            let fs_uuid = {
                let map = state.fs_map.lock().await;
                map.iter()
                    .find(|(_, cid)| *cid == &req.call_id)
                    .map(|(uuid, _)| uuid.clone())
            };
            if let Some(uuid) = fs_uuid {
                let esl = state.esl.lock().await.clone();
                if let Some(esl) = esl {
                    match esl.api(&format!("uuid_kill {uuid}")).await {
                        Ok(body) => println!("[call-service] uuid_kill {uuid}: {}", body.trim()),
                        Err(e) => eprintln!("[call-service] uuid_kill {uuid} failed: {e}"),
                    }
                }
                let mut map = state.fs_map.lock().await;
                map.retain(|_, cid| cid != &req.call_id);
            }
            match state.service.end(&req.call_id).await {
                Ok((c, ev)) => Outcome {
                    response: ok_response(&c),
                    event: ev.map(|e| (e.to_string(), c)),
                },
                Err(e) => fail(e.code(), error_detail(&e)),
            }
        }
        _ => fail("bad_request", Some(format!("unknown subject {subject}"))),
    }
}

/// One FreeSWITCH channel event off the ESL link.
async fn handle_fs_event<S: call::CallStore>(state: &Arc<AppState<S>>, ev: ChannelEvent) {
    match ev.name.as_str() {
        "CHANNEL_CREATE" => {
            let from = if ev.caller.is_empty() {
                "sip:unknown@127.0.0.1".to_string()
            } else {
                format!("sip:{}@127.0.0.1", ev.caller)
            };
            let to = if ev.destination.is_empty() {
                "sip:unknown@127.0.0.1".to_string()
            } else {
                format!("sip:{}@127.0.0.1", ev.destination)
            };
            let req = CreateRequest {
                tenant_id: Some("default".to_string()),
                from,
                to,
            };
            match create_call(state, req, Some(ev.fs_uuid.clone())).await {
                Ok((call, _)) => {
                    let body = serde_json::to_vec(&call).unwrap_or_default();
                    if let Err(e) = state
                        .client
                        .publish(EVENT_CREATED.to_string(), body.into())
                        .await
                    {
                        eprintln!("[call-service] event publish failed {EVENT_CREATED}: {e}");
                    }
                    println!(
                        "[call-service] FS CHANNEL_CREATE {} -> call {}",
                        ev.fs_uuid, call.call_id
                    );
                }
                Err(e) => eprintln!(
                    "[call-service] FS CHANNEL_CREATE {}: call create failed: {e}",
                    ev.fs_uuid
                ),
            }
        }
        "CHANNEL_ANSWER" => {
            let call_id = {
                let map = state.fs_map.lock().await;
                map.get(&ev.fs_uuid).cloned()
            };
            if let Some(id) = call_id {
                match state.service.answer(&id).await {
                    Ok(c) => println!(
                        "[call-service] FS CHANNEL_ANSWER {} -> call {} active",
                        ev.fs_uuid, c.call_id
                    ),
                    Err(e) => eprintln!(
                        "[call-service] FS CHANNEL_ANSWER {}: answer failed: {e}",
                        ev.fs_uuid
                    ),
                }
            }
        }
        "CHANNEL_HANGUP" => {
            let call_id = {
                let mut map = state.fs_map.lock().await;
                map.remove(&ev.fs_uuid)
            };
            if let Some(id) = call_id {
                match state.service.end(&id).await {
                    Ok((call, ev_opt)) => {
                        if ev_opt.is_some() {
                            let body = serde_json::to_vec(&call).unwrap_or_default();
                            if let Err(e) = state
                                .client
                                .publish(EVENT_ENDED.to_string(), body.into())
                                .await
                            {
                                eprintln!(
                                    "[call-service] event publish failed {EVENT_ENDED}: {e}"
                                );
                            }
                        }
                        println!(
                            "[call-service] FS CHANNEL_HANGUP {} -> call {} ended",
                            ev.fs_uuid, call.call_id
                        );
                    }
                    Err(e) => eprintln!(
                        "[call-service] FS CHANNEL_HANGUP {}: end failed: {e}",
                        ev.fs_uuid
                    ),
                }
            }
        }
        _ => {}
    }
}

fn error_detail(e: &call::ServiceError) -> Option<String> {
    match e {
        call::ServiceError::BadRequest(d) => Some(d.clone()),
        call::ServiceError::Store(d) => Some(d.clone()),
        _ => None,
    }
}
