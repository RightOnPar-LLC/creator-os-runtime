//! comms-agent-media-service: NATS request/reply microservice for the
//! MeshTool Communications Platform (COMM-P4 Agent voice).
//!
//! Agent voice, on our own rails:
//!   LiveKit audio room -> egress capture -> local faster-whisper STT
//!   -> local Ollama engine -> MCP Capability Gateway (real tool call)
//!   -> local Piper TTS -> published back into the LiveKit room.
//!
//! Commands (request/reply, queue group `comms-agent-media`):
//!   mesh.agent.media.listen / speak / turn
//!   mesh.mcp.call / mesh.mcp.audit.get
//! Events (published on completion only):
//!   mesh.agent.media.listened / spoke / turned
//!   mesh.mcp.audit
//!
//! State: audit records live in the JetStream KV bucket `MESH_AUDIT`.
//! Room state is owned by the room service; this service only reads it
//! via `mesh.room.get` (live P3 service) before touching a room.
//!
//! Env:
//!   MESH_NATS_URL              NATS server (default nats://100.114.162.107:4222)
//!   MESH_NATS_NKEY_SEED_FILE   nkey seed file (default
//!                            /home/meshtool/.config/comms/agent-media-nats.creds)
//!   MESH_LIVEKIT_URL           LiveKit server (default http://127.0.0.1:7880)
//!   MESH_LIVEKIT_KEYS_FILE     LiveKit API key/secret file, mode 0600
//!                            (default /home/meshtool/.config/comms/livekit-keys)
//!   MESH_SPEECH_URL            local speech sidecar (default http://127.0.0.1:8899)
//!   MESH_ENGINE_URL            local Ollama (default http://127.0.0.1:11434)
//!   MESH_ENGINE_MODEL          Ollama model (default llama3.1:8b)
//!   MESH_LK_BIN                lk CLI (default /home/meshtool/build/lk)
//!   MESH_AGENT_WORKDIR         wav/ogg scratch (default /home/meshtool/comms-agent-media)
//!   MESH_EGRESS_OUT_DIR        egress file mount (default
//!                            /home/meshtool/comms-media/egress-out)
//!
//! Secrets are read into memory at startup and never logged.

mod audit;
mod engine;
mod gateway;
mod livekit;
mod service;
mod speech;

use audit::{AuditStore, JetStreamAuditStore};
use engine::EngineClient;
use futures::StreamExt;
use gateway::{AuditRecord, UpstreamServer};
use livekit::LiveKitClient;
use service::{AgentMedia, ListenRequest, SpeakRequest, TurnRequest};
use speech::SpeechClient;
use std::collections::HashMap;
use std::error::Error;
use std::sync::Arc;
use std::time::{Duration, Instant};

struct AppState {
    client: async_nats::Client,
    media: Arc<AgentMedia>,
    audits: Arc<dyn AuditStore>,
    policy: HashMap<String, HashMap<String, Vec<String>>>,
    servers: Vec<UpstreamServer>,
    http: reqwest::Client,
}

fn load_seed(path: &str) -> Result<String, Box<dyn Error + Send + Sync>> {
    let text = std::fs::read_to_string(path)?;
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with("SU") && line.len() >= 40 {
            return Ok(line.to_string());
        }
    }
    Err(format!("no nkey seed found in seed file: {path}").into())
}

fn ok_response(v: serde_json::Value) -> serde_json::Value {
    let mut m = serde_json::Map::new();
    m.insert("ok".to_string(), serde_json::Value::Bool(true));
    if let serde_json::Value::Object(o) = v {
        for (k, val) in o {
            m.insert(k, val);
        }
    }
    serde_json::Value::Object(m)
}

fn err_response(code: &str, detail: Option<String>) -> serde_json::Value {
    match detail {
        Some(d) => serde_json::json!({ "ok": false, "error": code, "detail": d }),
        None => serde_json::json!({ "ok": false, "error": code }),
    }
}

/// Verify a room exists via the live room service before touching it.
async fn verify_room(
    client: &async_nats::Client,
    room_id: &str,
) -> Result<(), Box<dyn Error + Send + Sync>> {
    let resp = tokio::time::timeout(
        Duration::from_secs(10),
        client.request(
            "mesh.room.get",
            serde_json::json!({ "room_id": room_id }).to_string().into(),
        ),
    )
    .await??;
    let v: serde_json::Value = serde_json::from_slice(&resp.payload)?;
    if v.get("ok").and_then(|o| o.as_bool()).unwrap_or(false) {
        Ok(())
    } else {
        Err(format!(
            "room {room_id} not found via mesh.room.get: {}",
            v.get("error").and_then(|e| e.as_str()).unwrap_or("?")
        )
        .into())
    }
}

/// One gateway call, end to end: policy decision, upstream MCP call
/// when allowed, audit record written to KV + published as an event.
/// Always returns an audit record; the response carries the same
/// decision the audit carries.
async fn gateway_call(
    state: &Arc<AppState>,
    req: gateway::McpCallRequest,
) -> (serde_json::Value, AuditRecord) {
    let started = Instant::now();
    let token_present = |env: &str| std::env::var(env).is_ok();
    let (allowed, decision, detail) = gateway::decide(
        &state.policy,
        &state.servers,
        &req.tenant_id,
        &req.server,
        &req.tool,
        token_present,
    );
    if !allowed {
        let rec = service::audit_record(
            &req.tenant_id,
            &req.server,
            &req.tool,
            &req.arguments,
            false,
            &decision,
            None,
            None,
            detail.clone(),
            started.elapsed().as_millis() as u64,
        );
        return (err_response(&decision, detail), rec);
    }
    let server = state
        .servers
        .iter()
        .find(|s| s.name == req.server)
        .expect("decide() already proved the server is known");
    let token = server
        .token_env
        .and_then(|env| std::env::var(env).ok());
    match gateway::mcp_tools_call(&state.http, &server.url, token.as_deref(), &req.tool, &req.arguments)
        .await
    {
        Ok(text) => {
            let summary = gateway::summarize_result(&req.tool, &text);
            let rec = service::audit_record(
                &req.tenant_id,
                &req.server,
                &req.tool,
                &req.arguments,
                true,
                "allowed",
                Some("200".to_string()),
                Some(summary.clone()),
                None,
                started.elapsed().as_millis() as u64,
            );
            (
                ok_response(serde_json::json!({
                    "server": req.server, "tool": req.tool,
                    "result": text, "summary": summary,
                    "audit_id": rec.audit_id,
                })),
                rec,
            )
        }
        Err(e) => {
            let detail = format!("upstream MCP call failed: {e}");
            let rec = service::audit_record(
                &req.tenant_id,
                &req.server,
                &req.tool,
                &req.arguments,
                true,
                "allowed",
                None,
                None,
                Some(detail.clone()),
                started.elapsed().as_millis() as u64,
            );
            (err_response("upstream_failed", Some(detail)), rec)
        }
    }
}

async fn persist_audit(state: &Arc<AppState>, rec: &AuditRecord) {
    if let Err(e) = state.audits.put(rec).await {
        eprintln!("[agent-media] audit KV write failed: {e}");
    }
    if let Err(e) = state
        .client
        .publish(
            gateway::EVENT_AUDIT,
            serde_json::to_vec(rec).unwrap_or_default().into(),
        )
        .await
    {
        eprintln!("[agent-media] audit event publish failed: {e}");
    }
}

async fn handle(state: &Arc<AppState>, subject: &str, payload: &[u8]) -> serde_json::Value {
    match subject {
        service::SUBJECT_LISTEN => {
            let req: ListenRequest = match serde_json::from_slice(payload) {
                Ok(r) => r,
                Err(e) => return err_response("bad_request", Some(e.to_string())),
            };
            if let Err(e) = verify_room(&state.client, &req.room_id).await {
                return err_response("room_not_found", Some(e.to_string()));
            }
            match state.media.listen(&req.room_id, req.window_secs).await {
                Ok(out) => {
                    let v = ok_response(serde_json::json!({
                        "room_id": req.room_id, "transcript": out.transcript,
                        "language": out.language, "audio_secs": out.audio_secs,
                        "egress_id": out.egress_id,
                    }));
                    let _ = state
                        .client
                        .publish(service::EVENT_LISTENED, serde_json::to_vec(&v).unwrap_or_default().into())
                        .await;
                    v
                }
                Err(e) => err_response("listen_failed", Some(e.to_string())),
            }
        }
        service::SUBJECT_SPEAK => {
            let req: SpeakRequest = match serde_json::from_slice(payload) {
                Ok(r) => r,
                Err(e) => return err_response("bad_request", Some(e.to_string())),
            };
            if let Err(e) = verify_room(&state.client, &req.room_id).await {
                return err_response("room_not_found", Some(e.to_string()));
            }
            match state.media.speak(&req.room_id, &req.text).await {
                Ok(out) => {
                    let v = ok_response(serde_json::json!({
                        "room_id": req.room_id, "audio_secs": out.audio_secs,
                        "ogg_bytes": out.ogg_bytes,
                    }));
                    let _ = state
                        .client
                        .publish(service::EVENT_SPOKE, serde_json::to_vec(&v).unwrap_or_default().into())
                        .await;
                    v
                }
                Err(e) => err_response("speak_failed", Some(e.to_string())),
            }
        }
        service::SUBJECT_TURN => {
            let req: TurnRequest = match serde_json::from_slice(payload) {
                Ok(r) => r,
                Err(e) => return err_response("bad_request", Some(e.to_string())),
            };
            if let Err(e) = verify_room(&state.client, &req.room_id).await {
                return err_response("room_not_found", Some(e.to_string()));
            }
            let tenant_id = req.tenant_id.clone();
            let state2 = state.clone();
            let mcp = move |server: &str, tool: &str, arguments: serde_json::Value| {
                let state3 = state2.clone();
                let tenant_id = tenant_id.clone();
                let server = server.to_string();
                let tool = tool.to_string();
                async move {
                    let (resp, rec) = gateway_call(
                        &state3,
                        gateway::McpCallRequest {
                            server: server.clone(),
                            tool: tool.clone(),
                            arguments,
                            tenant_id,
                        },
                    )
                    .await;
                    persist_audit(&state3, &rec).await;
                    if rec.allowed && rec.error.is_none() {
                        let summary = rec.result_summary.clone().unwrap_or_default();
                        let raw = resp
                            .get("result")
                            .and_then(|r| r.as_str())
                            .unwrap_or("")
                            .to_string();
                        Ok((summary, raw))
                    } else {
                        Err(format!(
                            "gateway call failed: {}",
                            rec.error.clone().unwrap_or(rec.decision)
                        )
                        .into())
                    }
                }
            };
            match state.media.turn(&req.room_id, req.window_secs, mcp).await {
                Ok(out) => {
                    let v = ok_response(serde_json::json!({
                        "room_id": req.room_id, "transcript": out.transcript,
                        "reply": out.reply, "tool": out.tool,
                        "tool_summary": out.tool_summary,
                        "audio_secs": out.audio_secs,
                    }));
                    let _ = state
                        .client
                        .publish(service::EVENT_TURNED, serde_json::to_vec(&v).unwrap_or_default().into())
                        .await;
                    v
                }
                Err(e) => err_response("turn_failed", Some(e.to_string())),
            }
        }
        gateway::SUBJECT_CALL => {
            let req: gateway::McpCallRequest = match serde_json::from_slice(payload) {
                Ok(r) => r,
                Err(e) => return err_response("bad_request", Some(e.to_string())),
            };
            let (resp, rec) = gateway_call(state, req).await;
            persist_audit(state, &rec).await;
            let mut resp = resp;
            if let serde_json::Value::Object(ref mut m) = resp {
                m.insert(
                    "audit_id".to_string(),
                    serde_json::Value::String(rec.audit_id.clone()),
                );
            }
            resp
        }
        gateway::SUBJECT_AUDIT_GET => {
            let v: serde_json::Value = match serde_json::from_slice(payload) {
                Ok(v) => v,
                Err(e) => return err_response("bad_request", Some(e.to_string())),
            };
            let id = match v.get("audit_id").and_then(|i| i.as_str()) {
                Some(i) => i,
                None => return err_response("bad_request", Some("audit_id required".into())),
            };
            match state.audits.get(id).await {
                Ok(Some(rec)) => ok_response(serde_json::json!({ "audit": rec })),
                Ok(None) => err_response("not_found", None),
                Err(e) => err_response("audit_read_failed", Some(e.to_string())),
            }
        }
        _ => err_response("unknown_subject", Some(subject.to_string())),
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error + Send + Sync>> {
    let nats_url = std::env::var("MESH_NATS_URL")
        .unwrap_or_else(|_| "nats://100.114.162.107:4222".to_string());
    let seed_file = std::env::var("MESH_NATS_NKEY_SEED_FILE").unwrap_or_else(|_| {
        "/home/meshtool/.config/comms/agent-media-nats.creds".to_string()
    });
    let livekit_url = std::env::var("MESH_LIVEKIT_URL")
        .unwrap_or_else(|_| "http://127.0.0.1:7880".to_string());
    let livekit_keys_file = std::env::var("MESH_LIVEKIT_KEYS_FILE").unwrap_or_else(|_| {
        "/home/meshtool/.config/comms/livekit-keys".to_string()
    });
    let speech_url = std::env::var("MESH_SPEECH_URL")
        .unwrap_or_else(|_| "http://127.0.0.1:8899".to_string());
    let engine_url = std::env::var("MESH_ENGINE_URL")
        .unwrap_or_else(|_| "http://127.0.0.1:11434".to_string());
    let engine_model =
        std::env::var("MESH_ENGINE_MODEL").unwrap_or_else(|_| "llama3.1:8b".to_string());
    let lk_bin =
        std::env::var("MESH_LK_BIN").unwrap_or_else(|_| "/home/meshtool/build/lk".to_string());
    let workdir = std::env::var("MESH_AGENT_WORKDIR")
        .unwrap_or_else(|_| "/home/meshtool/comms-agent-media".to_string());
    let egress_out_dir = std::env::var("MESH_EGRESS_OUT_DIR")
        .unwrap_or_else(|_| "/home/meshtool/comms-media/egress-out".to_string());

    let seed = load_seed(&seed_file)?;
    let client = async_nats::ConnectOptions::with_nkey(seed)
        .name("comms-agent-media-service")
        .connect(&nats_url)
        .await?;
    println!("[agent-media] connected to {nats_url}");

    let js = async_nats::jetstream::new(client.clone());
    let kv = js.get_key_value(gateway::AUDIT_BUCKET).await?;
    println!("[agent-media] KV bucket open: {}", gateway::AUDIT_BUCKET);

    let (lk_key, lk_secret) = livekit::load_keys(&livekit_keys_file)?;
    let livekit = Arc::new(LiveKitClient::new(livekit_url, lk_key, lk_secret));
    println!("[agent-media] LiveKit client ready");

    let speech = Arc::new(SpeechClient::new(speech_url.clone()));
    let mut speech_health = None;
    for _ in 0..15 {
        match speech.health().await {
            Ok(h) => {
                speech_health = Some(h);
                break;
            }
            Err(_) => tokio::time::sleep(Duration::from_secs(2)).await,
        }
    }
    let speech_health = speech_health
        .ok_or("speech sidecar did not answer /health after ~30s")?;
    println!("[agent-media] speech sidecar ready: {speech_health}");

    tokio::fs::create_dir_all(&workdir).await?;

    let state = Arc::new(AppState {
        client: client.clone(),
        media: Arc::new(AgentMedia {
            livekit,
            speech,
            engine: Arc::new(EngineClient::new(engine_url, engine_model)),
            lk_bin,
            workdir,
            egress_out_dir,
        }),
        audits: Arc::new(JetStreamAuditStore::new(kv)),
        policy: gateway::default_policy(),
        servers: gateway::upstream_servers(),
        http: reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(60))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new()),
    });

    let subjects = [
        service::SUBJECT_LISTEN,
        service::SUBJECT_SPEAK,
        service::SUBJECT_TURN,
        gateway::SUBJECT_CALL,
        gateway::SUBJECT_AUDIT_GET,
    ];
    for subject in subjects {
        let state = state.clone();
        let mut sub = client
            .queue_subscribe(subject, gateway::QUEUE_GROUP.to_string())
            .await?;
        tokio::spawn(async move {
            while let Some(msg) = sub.next().await {
                let reply_to = msg.reply.clone();
                let payload = msg.payload.clone();
                let outcome = handle(&state, subject, &payload).await;
                if let Some(reply) = reply_to {
                    let bytes = serde_json::to_vec(&outcome).unwrap_or_default();
                    if let Err(e) = state.client.publish(reply, bytes.into()).await {
                        eprintln!("[agent-media] reply failed: {e}");
                    }
                }
            }
        });
    }
    println!("[agent-media] listening: mesh.agent.media.listen/speak/turn, mesh.mcp.call, mesh.mcp.audit.get");
    tokio::signal::ctrl_c().await?;
    Ok(())
}
