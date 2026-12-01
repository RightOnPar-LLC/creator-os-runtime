//! comms-data-service: NATS request/reply microservice for the MeshTool
//! Communications Platform (COMM-P5 Data layer).
//!
//! Postgres is the record of truth for history; NATS KV stays the live
//! coordination state. This service mirrors session/call/room records from
//! the KV buckets into Postgres, serves reads, and stores/searches agent
//! memory embeddings (local Ollama only) in the same Postgres database
//! via pgvector. Presence lives in the reused `comms-redis` container
//! as TTL keys — ephemeral by design.
//!
//! Commands (request/reply, queue `comms-data-service`):
//!   mesh.data.query / memory.store / memory.search / presence.set / health
//! Events consumed (mirrored, never re-emitted):
//!   mesh.session.created / updated / ended (+ heartbeat -> presence)
//!   mesh.call.created / ended
//!   mesh.room.created / ended
//!
//! Env:
//!   MESH_NATS_URL              NATS server (default nats://100.114.162.107:4222)
//!   MESH_NATS_NKEY_SEED_FILE   path to the nkey seed file (default
//!                            /home/meshtool/.config/agent-bus/nats-bridge.creds)
//!   MESH_DATA_PG_HOST / PORT / USER / DB (defaults 127.0.0.1 / 5432 /
//!                            mesh_data / mesh_data)
//!   MESH_DATA_PG_PASSWORD_FILE path to the Postgres password file, 0600
//!                            (default /home/meshtool/.config/comms/postgres-password)
//!   MESH_DATA_REDIS_URL        (default redis://127.0.0.1:6379/)
//!   MESH_DATA_OLLAMA_URL       (default http://127.0.0.1:11434)
//!   MESH_DATA_EMBED_MODEL      (default nomic-embed-text)
//!   MESH_DATA_METRICS_ADDR     (default 127.0.0.1:9108)
//!
//! Secrets are read into memory at startup and never logged.

mod embed;
mod metrics;
mod presence;
mod service;
mod store;

use embed::{Embedder, OllamaEmbedder};
use futures::StreamExt;
use presence::{Presence, RedisPresence};
use service::{
    DataService, MemorySearchRequest, MemoryStoreRequest, PresenceSetRequest, QueryRequest,
    EVENT_CALL_CREATED, EVENT_CALL_ENDED, EVENT_ROOM_CREATED, EVENT_ROOM_ENDED,
    EVENT_SESSION_CREATED, EVENT_SESSION_ENDED, EVENT_SESSION_HEARTBEAT, EVENT_SESSION_UPDATED,
    SUBJECT_HEALTH, SUBJECT_MEMORY_SEARCH, SUBJECT_MEMORY_STORE, SUBJECT_PRESENCE_SET,
    SUBJECT_QUERY,
};
use std::error::Error;
use std::sync::Arc;
use store::PostgresStore;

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

fn load_password_file(path: &str) -> Result<String, Box<dyn Error>> {
    let text = std::fs::read_to_string(path)?;
    let pw = text.trim().to_string();
    if pw.is_empty() {
        return Err(format!("empty password file: {path}").into());
    }
    Ok(pw)
}

fn err_response(code: &str, detail: Option<String>) -> serde_json::Value {
    match detail {
        Some(d) => serde_json::json!({ "ok": false, "error": code, "detail": d }),
        None => serde_json::json!({ "ok": false, "error": code }),
    }
}

/// Backfill one KV bucket into Postgres. Read-only against NATS: the
/// service reads the keys the session/call/room services own, through the
/// public bucket, and upserts them. Returns the number backfilled.
async fn backfill<S, E, P>(
    js: &async_nats::jetstream::Context,
    svc: &DataService<S, E, P>,
    bucket: &str,
    kind: &str,
) -> Result<u64, Box<dyn Error>>
where
    S: store::RecordStore + 'static,
    E: embed::Embedder + 'static,
    P: presence::Presence + 'static,
{
    let kv = js.get_key_value(bucket).await?;
    let mut keys = kv.keys().await?;
    let mut n = 0u64;
    while let Some(key) = keys.next().await {
        let key = key?;
        if let Some(value) = kv.get(&key).await? {
            match svc.mirror(kind, &value).await {
                Ok(true) => n += 1,
                Ok(false) => {}
                Err(e) => eprintln!("[data-service] backfill {kind} {key}: {e}"),
            }
        }
    }
    Ok(n)
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let nats_url = std::env::var("MESH_NATS_URL")
        .unwrap_or_else(|_| "nats://100.114.162.107:4222".to_string());
    let seed_file = std::env::var("MESH_NATS_NKEY_SEED_FILE").unwrap_or_else(|_| {
        "/home/meshtool/.config/agent-bus/nats-bridge.creds".to_string()
    });
    let pg_host =
        std::env::var("MESH_DATA_PG_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    let pg_port = std::env::var("MESH_DATA_PG_PORT").unwrap_or_else(|_| "5432".to_string());
    let pg_user =
        std::env::var("MESH_DATA_PG_USER").unwrap_or_else(|_| "mesh_data".to_string());
    let pg_db = std::env::var("MESH_DATA_PG_DB").unwrap_or_else(|_| "mesh_data".to_string());
    let pg_pw_file = std::env::var("MESH_DATA_PG_PASSWORD_FILE").unwrap_or_else(|_| {
        "/home/meshtool/.config/comms/postgres-password".to_string()
    });
    let redis_url = std::env::var("MESH_DATA_REDIS_URL")
        .unwrap_or_else(|_| "redis://127.0.0.1:6379/".to_string());
    let ollama_url = std::env::var("MESH_DATA_OLLAMA_URL")
        .unwrap_or_else(|_| "http://127.0.0.1:11434".to_string());
    let embed_model = std::env::var("MESH_DATA_EMBED_MODEL")
        .unwrap_or_else(|_| "nomic-embed-text".to_string());
    let metrics_addr = std::env::var("MESH_DATA_METRICS_ADDR")
        .unwrap_or_else(|_| "127.0.0.1:9108".to_string());

    let pg_password = load_password_file(&pg_pw_file)?;
    let dsn = format!(
        "host={pg_host} port={pg_port} user={pg_user} password={pg_password} dbname={pg_db}"
    );
    let pg_store = Arc::new(PostgresStore::connect(&dsn).await?);
    println!("[data-service] postgres connected: {pg_host}:{pg_port}/{pg_db}");

    let redis_presence = Arc::new(RedisPresence::connect(&redis_url).await?);
    redis_presence.ping().await?;
    println!("[data-service] redis connected: {redis_url}");

    let embedder = Arc::new(OllamaEmbedder::new(ollama_url.clone(), embed_model.clone()));
    match embedder.check().await {
        Ok(true) => println!("[data-service] ollama model present: {embed_model}"),
        Ok(false) => eprintln!(
            "[data-service] WARNING: ollama model {embed_model} not listed at {ollama_url} — memory store/search will fail until it is pulled"
        ),
        Err(e) => eprintln!("[data-service] WARNING: ollama check failed: {e}"),
    }

    let seed = load_seed(&seed_file)?;
    let client = async_nats::ConnectOptions::with_nkey(seed)
        .name("comms-data-service")
        .connect(&nats_url)
        .await?;
    println!("[data-service] connected to {nats_url}");

    let js = async_nats::jetstream::new(client.clone());
    let svc = Arc::new(DataService::new(
        pg_store.clone(),
        embedder.clone(),
        redis_presence.clone(),
    ));

    // Backfill: mirror whatever the live services already hold in KV.
    for (bucket, kind) in [
        ("MESH_SESSIONS", "session"),
        ("MESH_CALLS", "call"),
        ("MESH_ROOMS", "room"),
    ] {
        match backfill(&js, &svc, bucket, kind).await {
            Ok(n) => {
                metrics::add(&svc.metrics.backfilled_total, n);
                println!("[data-service] backfilled {n} {kind} records from {bucket}");
            }
            Err(e) => eprintln!("[data-service] backfill {bucket} failed: {e}"),
        }
    }

    // Metrics endpoint (loopback only): /metrics + /health.
    {
        let svc = svc.clone();
        let metrics_addr = metrics_addr.clone();
        tokio::spawn(async move {
            if let Err(e) = serve_metrics(&metrics_addr, svc).await {
                eprintln!("[data-service] metrics server failed: {e}");
            }
        });
    }

    // Event subscriptions (plain subscribe, single instance).
    let events: [(&str, &str); 8] = [
        (EVENT_SESSION_CREATED, "session"),
        (EVENT_SESSION_UPDATED, "session"),
        (EVENT_SESSION_ENDED, "session-ended"),
        (EVENT_CALL_CREATED, "call"),
        (EVENT_CALL_ENDED, "call"),
        (EVENT_ROOM_CREATED, "room"),
        (EVENT_ROOM_ENDED, "room"),
        (EVENT_SESSION_HEARTBEAT, "heartbeat"),
    ];
    for (subject, kind) in events {
        let client = client.clone();
        let svc = svc.clone();
        let kind = kind.to_string();
        let subject = subject.to_string();
        let mut sub = client.subscribe(subject.clone()).await?;
        tokio::spawn(async move {
            while let Some(msg) = sub.next().await {
                let payload = msg.payload.clone();
                let res = match kind.as_str() {
                    "session-ended" => svc.session_ended(&payload).await.map(|_| ()),
                    "heartbeat" => svc.heartbeat_presence(&payload).await,
                    _ => svc.mirror(&kind, &payload).await.map(|_| ()),
                };
                if let Err(e) = res {
                    eprintln!("[data-service] event {subject}: {e}");
                }
            }
        });
    }
    println!("[data-service] subscribed to session/call/room events");

    // Request/reply commands (queue group).
    let commands = [
        SUBJECT_QUERY,
        SUBJECT_MEMORY_STORE,
        SUBJECT_MEMORY_SEARCH,
        SUBJECT_PRESENCE_SET,
        SUBJECT_HEALTH,
    ];
    for subject in commands {
        let client = client.clone();
        let svc = svc.clone();
        let mut sub = client
            .queue_subscribe(subject, service::QUEUE_GROUP.to_string())
            .await?;
        tokio::spawn(async move {
            while let Some(msg) = sub.next().await {
                let reply_to = msg.reply.clone();
                let payload = msg.payload.clone();
                let response = handle_command(&svc, subject, &payload).await;
                if let Some(reply) = reply_to {
                    let body = serde_json::to_vec(&response).unwrap_or_default();
                    if let Err(e) = client.publish(reply, body.into()).await {
                        eprintln!("[data-service] reply failed: {e}");
                    }
                }
            }
        });
    }
    println!(
        "[data-service] listening: {} (queue {})",
        commands.join(", "),
        service::QUEUE_GROUP
    );

    tokio::signal::ctrl_c().await?;
    println!("[data-service] shutting down");
    Ok(())
}

async fn handle_command<S, E, P>(
    svc: &DataService<S, E, P>,
    subject: &str,
    payload: &[u8],
) -> serde_json::Value
where
    S: store::RecordStore + 'static,
    E: embed::Embedder + 'static,
    P: presence::Presence + 'static,
{
    let fail = |e: &service::ServiceError| {
        err_response(e.code(), Some(e.to_string()))
    };
    match subject {
        SUBJECT_QUERY => {
            let req: QueryRequest = match serde_json::from_slice(payload) {
                Ok(r) => r,
                Err(e) => return err_response("bad_request", Some(e.to_string())),
            };
            match svc.query(req).await {
                Ok(v) => v,
                Err(e) => fail(&e),
            }
        }
        SUBJECT_MEMORY_STORE => {
            let req: MemoryStoreRequest = match serde_json::from_slice(payload) {
                Ok(r) => r,
                Err(e) => return err_response("bad_request", Some(e.to_string())),
            };
            match svc.memory_store(req).await {
                Ok(v) => v,
                Err(e) => fail(&e),
            }
        }
        SUBJECT_MEMORY_SEARCH => {
            let req: MemorySearchRequest = match serde_json::from_slice(payload) {
                Ok(r) => r,
                Err(e) => return err_response("bad_request", Some(e.to_string())),
            };
            match svc.memory_search(req).await {
                Ok(v) => v,
                Err(e) => fail(&e),
            }
        }
        SUBJECT_PRESENCE_SET => {
            let req: PresenceSetRequest = match serde_json::from_slice(payload) {
                Ok(r) => r,
                Err(e) => return err_response("bad_request", Some(e.to_string())),
            };
            match svc.presence_set(req).await {
                Ok(v) => v,
                Err(e) => fail(&e),
            }
        }
        SUBJECT_HEALTH => svc.health().await,
        _ => err_response("bad_request", Some(format!("unknown subject {subject}"))),
    }
}

async fn serve_metrics<S, E, P>(
    addr: &str,
    svc: Arc<DataService<S, E, P>>,
) -> Result<(), Box<dyn Error>>
where
    S: store::RecordStore + 'static,
    E: embed::Embedder + 'static,
    P: presence::Presence + 'static,
{
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind(addr).await?;
    println!("[data-service] metrics on http://{addr}/metrics");
    loop {
        let (mut socket, _) = listener.accept().await?;
        let svc = svc.clone();
        tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            let n = match socket.read(&mut buf).await {
                Ok(n) => n,
                Err(_) => return,
            };
            let req = String::from_utf8_lossy(&buf[..n]);
            let first = req.lines().next().unwrap_or("");
            let (status, body) = if first.starts_with("GET /metrics") {
                ("200 OK", svc.metrics.render())
            } else if first.starts_with("GET /health") {
                let ok = svc.counts().await.is_ok();
                let body = if ok { "ok\n" } else { "degraded\n" };
                (
                    if ok { "200 OK" } else { "503 Service Unavailable" },
                    body.to_string(),
                )
            } else {
                ("404 Not Found", "not found\n".to_string())
            };
            let resp = format!(
                "HTTP/1.1 {status}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = socket.write_all(resp.as_bytes()).await;
        });
    }
}
