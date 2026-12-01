//! comms-gateway-service: the external HTTP front door for the MeshTool
//! Communications Platform (COMM-P6 Multi-tenant).
//!
//! HTTP (loopback only in this job — public ingress is a later tap):
//!   GET  /health                    liveness (checks the Identity Service)
//!   POST /v1/sessions | /v1/calls | /v1/rooms
//!   GET  /v1/sessions[/:id] | /v1/calls[/:id] | /v1/rooms[/:id]
//!   POST /v1/webhooks  +  GET /v1/webhooks
//!
//! Every /v1/* call needs `Authorization: Bearer <key>`. The key is
//! verified against the Identity Service over NATS on every request
//! (no caching — a revoke bites immediately), the caller's tenant is
//! resolved from it, and the gateway enforces tenancy on every read
//! and write (see routes.rs). Per-tenant rate limiting is a token
//! bucket per key fingerprint.
//!
//! Webhooks out: the gateway subscribes to the created events and
//! POSTs them to each tenant's registered loopback URLs.
//!
//! Env:
//!   MESH_NATS_URL               NATS server (default nats://100.114.162.107:4222)
//!   MESH_NATS_NKEY_SEED_FILE   path to the nkey seed file (default
//!                             /home/meshtool/.config/agent-bus/nats-bridge.creds)
//!   MESH_GATEWAY_ADDR           listen address (default 127.0.0.1:8080)
//!   MESH_GATEWAY_PG_HOST / PORT / USER / DB (defaults 127.0.0.1 / 5432 /
//!                             mesh_data / mesh_data)
//!   MESH_GATEWAY_PG_PASSWORD_FILE path to the Postgres password file, 0600
//!                             (default /home/meshtool/.config/comms/postgres-password)
//!   MESH_GATEWAY_RATE_CAPACITY  token bucket capacity (default 10)
//!   MESH_GATEWAY_RATE_REFILL    tokens per second (default 1)
//!
//! The seed and the Postgres password are read into memory at startup
//! and never logged.

mod auth;
mod error;
mod ratelimit;
mod routes;
mod state;
mod webhooks;

use axum::Router;
use axum::routing::{get, post};
use futures::StreamExt;
use std::error::Error;
use std::sync::Arc;

use ratelimit::RateLimiter;
use state::AppState;

/// The created events the gateway forwards to webhooks, with the
/// short event name used in webhook registrations.
const WEBHOOK_EVENTS: [(&str, &str); 3] = [
    ("mesh.session.created", "session.created"),
    ("mesh.call.created", "call.created"),
    ("mesh.room.created", "room.created"),
];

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

fn load_password(path: &str) -> Result<String, Box<dyn Error>> {
    Ok(std::fs::read_to_string(path)?.trim().to_string())
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let nats_url = std::env::var("MESH_NATS_URL")
        .unwrap_or_else(|_| "nats://100.114.162.107:4222".to_string());
    let seed_file = std::env::var("MESH_NATS_NKEY_SEED_FILE").unwrap_or_else(|_| {
        "/home/meshtool/.config/agent-bus/nats-bridge.creds".to_string()
    });
    let addr =
        std::env::var("MESH_GATEWAY_ADDR").unwrap_or_else(|_| "127.0.0.1:8080".to_string());
    let pg_host =
        std::env::var("MESH_GATEWAY_PG_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    let pg_port = std::env::var("MESH_GATEWAY_PG_PORT").unwrap_or_else(|_| "5432".to_string());
    let pg_user =
        std::env::var("MESH_GATEWAY_PG_USER").unwrap_or_else(|_| "mesh_data".to_string());
    let pg_db =
        std::env::var("MESH_GATEWAY_PG_DB").unwrap_or_else(|_| "mesh_data".to_string());
    let pg_password_file = std::env::var("MESH_GATEWAY_PG_PASSWORD_FILE").unwrap_or_else(|_| {
        "/home/meshtool/.config/comms/postgres-password".to_string()
    });
    let rate_capacity: f64 = std::env::var("MESH_GATEWAY_RATE_CAPACITY")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(10.0);
    let rate_refill: f64 = std::env::var("MESH_GATEWAY_RATE_REFILL")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1.0);

    let seed = load_seed(&seed_file)?;
    let pg_password = load_password(&pg_password_file)?;
    let dsn = format!(
        "host={pg_host} port={pg_port} user={pg_user} dbname={pg_db} password={pg_password}"
    );
    let (pg_client, pg_connection) =
        tokio_postgres::connect(&dsn, tokio_postgres::NoTls).await?;
    tokio::spawn(async move {
        if let Err(e) = pg_connection.await {
            eprintln!("[gateway] postgres connection error: {e}");
        }
    });
    webhooks::ensure_webhooks_table(&pg_client).await?;
    println!("[gateway] postgres up, webhooks table ensured");

    let nats = async_nats::ConnectOptions::with_nkey(seed)
        .name("comms-gateway-service")
        .connect(&nats_url)
        .await?;
    println!("[gateway] connected to {nats_url}");

    let app_state = Arc::new(AppState::new(
        nats.clone(),
        pg_client,
        RateLimiter::new(rate_capacity, rate_refill),
    ));

    // Webhook delivery: one subscriber per created event. A delivery
    // failure is logged, never fatal — the event is already durable
    // in NATS/Postgres and the caller can re-read it.
    for (subject, event_name) in WEBHOOK_EVENTS {
        let nats = nats.clone();
        let app_state = app_state.clone();
        let event_name = event_name.to_string();
        let subject = subject.to_string();
        let mut sub = nats
            .queue_subscribe(subject.clone(), "comms-gateway-webhooks".to_string())
            .await?;
        tokio::spawn(async move {
            while let Some(msg) = sub.next().await {
                deliver(&app_state, &event_name, &msg.payload).await;
            }
        });
        println!("[gateway] webhook subscriber on {subject}");
    }

    let app = Router::new()
        .route("/health", get(routes::health))
        .route("/v1/sessions", post(routes::create_session).get(routes::list_sessions))
        .route("/v1/sessions/{id}", get(routes::get_session))
        .route("/v1/calls", post(routes::create_call).get(routes::list_calls))
        .route("/v1/calls/{id}", get(routes::get_call))
        .route("/v1/rooms", post(routes::create_room).get(routes::list_rooms))
        .route("/v1/rooms/{id}", get(routes::get_room))
        .route(
            "/v1/webhooks",
            post(routes::register_webhook).get(routes::list_webhooks_route),
        )
        .with_state((*app_state).clone());

    let listener = tokio::net::TcpListener::bind(&addr).await?;
    println!("[gateway] listening on {addr} (loopback only)");
    axum::serve(listener, app).await?;
    Ok(())
}

async fn deliver(state: &AppState, event_name: &str, payload: &[u8]) {
    let record: serde_json::Value = match serde_json::from_slice(payload) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("[gateway] webhook: bad event payload: {e}");
            return;
        }
    };
    let tenant_id = routes::record_tenant(&record);
    let hooks = {
        let client = state.pg.lock().await;
        match webhooks::webhooks_for_tenant(&client, tenant_id).await {
            Ok(h) => h,
            Err(e) => {
                eprintln!("[gateway] webhook: list failed for {tenant_id}: {e:?}");
                return;
            }
        }
    };
    for hook in hooks {
        if !webhooks::event_matches(&hook.events, event_name) {
            continue;
        }
        let body = serde_json::json!({
            "event": event_name,
            "tenant_id": tenant_id,
            "record": record,
        });
        match state.http.post(&hook.url).json(&body).send().await {
            Ok(resp) => {
                let status = resp.status();
                if !status.is_success() {
                    eprintln!(
                        "[gateway] webhook to {} returned {status} for {event_name}",
                        hook.url
                    );
                }
            }
            Err(e) => {
                eprintln!("[gateway] webhook to {} failed for {event_name}: {e}", hook.url);
            }
        }
    }
}
