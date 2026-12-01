//! comms-identity-service: NATS request/reply microservice for the
//! MeshTool Communications Platform (COMM-P6 Multi-tenant).
//!
//! Commands (request/reply, queue group `comms-identity-service`):
//!   mesh.identity.tenant.create / get
//!   mesh.identity.key.mint / revoke / verify
//!   mesh.identity.health
//!
//! Tenants + key hashes live in Postgres (tables `tenants`,
//! `tenant_keys`, see schema.sql). Only the SHA-256 hash of a key is
//! ever stored; the value is returned exactly once at mint time and is
//! never written to a file, a log, or a repo. Receipts carry only the
//! fingerprint (first 16 hex of the hash).
//!
//! Env:
//!   MESH_NATS_URL               NATS server (default nats://100.114.162.107:4222)
//!   MESH_NATS_NKEY_SEED_FILE   path to the nkey seed file (default
//!                             /home/meshtool/.config/agent-bus/nats-bridge.creds)
//!   MESH_IDENTITY_PG_HOST / PORT / USER / DB (defaults 127.0.0.1 / 5432 /
//!                             mesh_data / mesh_data)
//!   MESH_IDENTITY_PG_PASSWORD_FILE path to the Postgres password file, 0600
//!                             (default /home/meshtool/.config/comms/postgres-password)
//!
//! The seed and the Postgres password are read into memory at startup
//! and never logged.

mod service;
mod store;

use futures::StreamExt;
use service::{
    IdentityService, KeyMintRequest, KeyRevokeRequest, KeyVerifyRequest, ServiceError,
    TenantCreateRequest, TenantGetRequest, SUBJECT_HEALTH, SUBJECT_KEY_MINT,
    SUBJECT_KEY_REVOKE, SUBJECT_KEY_VERIFY, SUBJECT_TENANT_CREATE, SUBJECT_TENANT_GET,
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

fn load_password(path: &str) -> Result<String, Box<dyn Error>> {
    Ok(std::fs::read_to_string(path)?.trim().to_string())
}

fn ok(body: serde_json::Value) -> serde_json::Value {
    let mut map = serde_json::Map::new();
    map.insert("ok".to_string(), serde_json::Value::Bool(true));
    if let serde_json::Value::Object(fields) = body {
        for (k, v) in fields {
            map.insert(k, v);
        }
    }
    serde_json::Value::Object(map)
}

fn err_response(e: &ServiceError) -> serde_json::Value {
    match e {
        ServiceError::BadRequest(d) => {
            serde_json::json!({ "ok": false, "error": e.code(), "detail": d })
        }
        _ => serde_json::json!({ "ok": false, "error": e.code() }),
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let nats_url = std::env::var("MESH_NATS_URL")
        .unwrap_or_else(|_| "nats://100.114.162.107:4222".to_string());
    let seed_file = std::env::var("MESH_NATS_NKEY_SEED_FILE").unwrap_or_else(|_| {
        "/home/meshtool/.config/agent-bus/nats-bridge.creds".to_string()
    });
    let pg_host =
        std::env::var("MESH_IDENTITY_PG_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    let pg_port = std::env::var("MESH_IDENTITY_PG_PORT").unwrap_or_else(|_| "5432".to_string());
    let pg_user =
        std::env::var("MESH_IDENTITY_PG_USER").unwrap_or_else(|_| "mesh_data".to_string());
    let pg_db =
        std::env::var("MESH_IDENTITY_PG_DB").unwrap_or_else(|_| "mesh_data".to_string());
    let pg_password_file = std::env::var("MESH_IDENTITY_PG_PASSWORD_FILE").unwrap_or_else(|_| {
        "/home/meshtool/.config/comms/postgres-password".to_string()
    });

    let seed = load_seed(&seed_file)?;
    let pg_password = load_password(&pg_password_file)?;
    let dsn = format!(
        "host={pg_host} port={pg_port} user={pg_user} dbname={pg_db} password={pg_password}"
    );

    let pg = PostgresStore::connect(&dsn).await?;
    pg.ensure_schema().await?;
    println!("[identity-service] postgres up, schema ensured");

    let client = async_nats::ConnectOptions::with_nkey(seed)
        .name("comms-identity-service")
        .connect(&nats_url)
        .await?;
    println!("[identity-service] connected to {nats_url}");

    let service = Arc::new(IdentityService::new(pg));

    let subjects = [
        SUBJECT_TENANT_CREATE,
        SUBJECT_TENANT_GET,
        SUBJECT_KEY_MINT,
        SUBJECT_KEY_REVOKE,
        SUBJECT_KEY_VERIFY,
        SUBJECT_HEALTH,
    ];
    for subject in subjects {
        let client = client.clone();
        let service = service.clone();
        let mut sub = client
            .queue_subscribe(subject, service::QUEUE_GROUP.to_string())
            .await?;
        tokio::spawn(async move {
            while let Some(msg) = sub.next().await {
                let reply_to = msg.reply.clone();
                let payload = msg.payload.clone();
                let response = handle(&service, subject, &payload).await;
                if let Some(reply) = reply_to {
                    let body = serde_json::to_vec(&response).unwrap_or_default();
                    if let Err(e) = client.publish(reply, body.into()).await {
                        eprintln!("[identity-service] reply failed: {e}");
                    }
                }
            }
        });
    }
    println!(
        "[identity-service] listening: {} (queue {})",
        subjects.join(", "),
        service::QUEUE_GROUP
    );

    tokio::signal::ctrl_c().await?;
    println!("[identity-service] shutting down");
    Ok(())
}

async fn handle<S: store::IdentityStore>(
    service: &IdentityService<S>,
    subject: &str,
    payload: &[u8],
) -> serde_json::Value {
    let fail = |e: ServiceError| err_response(&e);
    match subject {
        SUBJECT_TENANT_CREATE => {
            let req: TenantCreateRequest = match serde_json::from_slice(payload) {
                Ok(r) => r,
                Err(e) => return fail(ServiceError::BadRequest(e.to_string())),
            };
            match service.create_tenant(req).await {
                Ok(t) => ok(serde_json::json!({ "tenant": t })),
                Err(e) => fail(e),
            }
        }
        SUBJECT_TENANT_GET => {
            let req: TenantGetRequest = match serde_json::from_slice(payload) {
                Ok(r) => r,
                Err(e) => return fail(ServiceError::BadRequest(e.to_string())),
            };
            match service.get_tenant(&req.tenant_id).await {
                Ok(t) => ok(serde_json::json!({ "tenant": t })),
                Err(e) => fail(e),
            }
        }
        SUBJECT_KEY_MINT => {
            let req: KeyMintRequest = match serde_json::from_slice(payload) {
                Ok(r) => r,
                Err(e) => return fail(ServiceError::BadRequest(e.to_string())),
            };
            match service.mint_key(req).await {
                Ok(m) => ok(serde_json::json!({
                    "key_id": m.key_id,
                    "tenant_id": m.tenant_id,
                    "fingerprint": m.fingerprint,
                    "label": m.label,
                    // The value is returned exactly once, here, over NATS.
                    // It is never stored, logged, or written to a file.
                    "key": m.key,
                    "created_at": m.created_at,
                })),
                Err(e) => fail(e),
            }
        }
        SUBJECT_KEY_REVOKE => {
            let req: KeyRevokeRequest = match serde_json::from_slice(payload) {
                Ok(r) => r,
                Err(e) => return fail(ServiceError::BadRequest(e.to_string())),
            };
            match service.revoke_key(&req.key_id).await {
                Ok(revoked_at) => ok(serde_json::json!({
                    "key_id": req.key_id,
                    "revoked_at": revoked_at,
                })),
                Err(e) => fail(e),
            }
        }
        SUBJECT_KEY_VERIFY => {
            let req: KeyVerifyRequest = match serde_json::from_slice(payload) {
                Ok(r) => r,
                Err(e) => return fail(ServiceError::BadRequest(e.to_string())),
            };
            match service.verify_key(&req.key).await {
                Ok(v) => ok(serde_json::json!({
                    "tenant_id": v.tenant_id,
                    "key_id": v.key_id,
                    "fingerprint": v.fingerprint,
                })),
                Err(e) => fail(e),
            }
        }
        SUBJECT_HEALTH => match service.health().await {
            Ok(()) => ok(serde_json::json!({ "postgres": true })),
            Err(e) => fail(e),
        },
        _ => fail(ServiceError::BadRequest(format!(
            "unknown subject {subject}"
        ))),
    }
}
