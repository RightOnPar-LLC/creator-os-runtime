//! HTTP routes: the external-shaped API in front of NATS.
//!
//! Every /v1/* route authenticates the caller's key (via the Identity
//! Service, over NATS), then rate-limits per key fingerprint, then
//! enforces tenancy:
//!
//! * Creates force `tenant_id` to the authenticated tenant — a body
//!   that smuggles another tenant's id is ignored, not honored.
//! * Single-record reads go through `mesh.data.query` and the returned
//!   record's `tenant_id` must equal the caller's tenant, or the
//!   gateway answers 403. The Data Service itself does not filter a
//!   single-id query by tenant, so this check is the enforcement
//!   point — additive, in the gateway, with no change to any existing
//!   service.
//! * Lists pass the authenticated tenant as the query's `tenant_id`,
//!   so a tenant only ever sees its own rows.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use serde_json::{Value, json};
use std::collections::HashMap;

use crate::auth::{AuthContext, authenticate};
use crate::error::ApiError;
use crate::state::AppState;
use crate::webhooks::{self, WEBHOOK_EVENTS_DEFAULT};

/// The tenant a record belongs to. Records predate nothing here — every
/// platform record carries tenant_id — but a missing field is treated
/// as the default tenant, never as a wildcard.
pub fn record_tenant(record: &Value) -> &str {
    record
        .get("tenant_id")
        .and_then(|v| v.as_str())
        .unwrap_or("default")
}

pub fn record_belongs_to(record: &Value, tenant_id: &str) -> bool {
    record_tenant(record) == tenant_id
}

async fn require_auth(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<AuthContext, ApiError> {
    let auth = authenticate(state, headers).await?;
    if !state.limiter.check(&auth.fingerprint) {
        return Err(ApiError::RateLimited);
    }
    Ok(auth)
}

fn clamp_limit(params: &HashMap<String, String>) -> i64 {
    params
        .get("limit")
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(20)
        .clamp(1, 100)
}

pub async fn health(
    State(state): State<AppState>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    match state
        .nats_request("mesh.identity.health", json!({}))
        .await
    {
        Ok(resp) if resp.get("ok").and_then(|v| v.as_bool()) == Some(true) => Ok((
            StatusCode::OK,
            Json(json!({ "ok": true, "service": "gateway", "identity": true })),
        )),
        Ok(_) => Ok((
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "ok": false, "service": "gateway", "identity": false })),
        )),
        Err(e) => Err(e),
    }
}

async fn create_record(
    state: &AppState,
    auth: &AuthContext,
    subject: &str,
    mut payload: Value,
    field: &str,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    // The tenant is forced from the authenticated key. Whatever the
    // caller put in the body is overwritten, never trusted.
    if let Value::Object(map) = &mut payload {
        map.insert(
            "tenant_id".to_string(),
            Value::String(auth.tenant_id.clone()),
        );
    }
    let resp = state.nats_request(subject, payload).await?;
    if resp.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return Err(AppState::map_service_error(&resp));
    }
    let record = resp.get(field).cloned().unwrap_or(Value::Null);
    Ok((StatusCode::CREATED, Json(json!({ "ok": true, field: record }))))
}

pub async fn create_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let auth = require_auth(&state, &headers).await?;
    let mut payload = json!({});
    if let Some(t) = body.get("type") {
        payload["type"] = t.clone();
    }
    if let Some(m) = body.get("metadata") {
        payload["metadata"] = m.clone();
    }
    create_record(&state, &auth, "mesh.session.create", payload, "session").await
}

pub async fn create_call(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let auth = require_auth(&state, &headers).await?;
    let from = body
        .get("from")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ApiError::BadRequest("from is required".to_string()))?;
    let to = body
        .get("to")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ApiError::BadRequest("to is required".to_string()))?;
    let payload = json!({ "from": from, "to": to });
    create_record(&state, &auth, "mesh.call.create", payload, "call").await
}

pub async fn create_room(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let auth = require_auth(&state, &headers).await?;
    let mut payload = json!({});
    if let Some(t) = body.get("type") {
        payload["type"] = t.clone();
    }
    create_record(&state, &auth, "mesh.room.create", payload, "room").await
}

async fn get_one(
    state: &AppState,
    auth: &AuthContext,
    kind: &str,
    field: &str,
    id: &str,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let resp = state
        .nats_request("mesh.data.query", json!({ "kind": kind, "id": id }))
        .await?;
    if resp.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return Err(AppState::map_service_error(&resp));
    }
    let record = resp.get("record").cloned().unwrap_or(Value::Null);
    // Enforcement point: the Data Service returns a single-id record
    // without tenant filtering, so the gateway refuses to hand over a
    // record that belongs to another tenant. A denied read is a real
    // 403, not an empty 404.
    if !record_belongs_to(&record, &auth.tenant_id) {
        return Err(ApiError::Forbidden);
    }
    Ok((StatusCode::OK, Json(json!({ "ok": true, field: record }))))
}

pub async fn get_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let auth = require_auth(&state, &headers).await?;
    get_one(&state, &auth, "session", "session", &id).await
}

pub async fn get_call(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let auth = require_auth(&state, &headers).await?;
    get_one(&state, &auth, "call", "call", &id).await
}

pub async fn get_room(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let auth = require_auth(&state, &headers).await?;
    get_one(&state, &auth, "room", "room", &id).await
}

async fn list_records(
    state: &AppState,
    auth: &AuthContext,
    kind: &str,
    limit: i64,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    // The tenant in the query is the authenticated one — the caller
    // cannot ask for another tenant's rows.
    let resp = state
        .nats_request(
            "mesh.data.query",
            json!({ "kind": kind, "tenant_id": auth.tenant_id, "limit": limit }),
        )
        .await?;
    if resp.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return Err(AppState::map_service_error(&resp));
    }
    let records = resp.get("records").cloned().unwrap_or(Value::Null);
    Ok((StatusCode::OK, Json(json!({ "ok": true, "records": records }))))
}

pub async fn list_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let auth = require_auth(&state, &headers).await?;
    list_records(&state, &auth, "session", clamp_limit(&params)).await
}

pub async fn list_calls(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let auth = require_auth(&state, &headers).await?;
    list_records(&state, &auth, "call", clamp_limit(&params)).await
}

pub async fn list_rooms(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let auth = require_auth(&state, &headers).await?;
    list_records(&state, &auth, "room", clamp_limit(&params)).await
}

pub async fn register_webhook(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let auth = require_auth(&state, &headers).await?;
    let url = body
        .get("url")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ApiError::BadRequest("url is required".to_string()))?;
    let events = body
        .get("events")
        .and_then(|v| v.as_str())
        .unwrap_or(WEBHOOK_EVENTS_DEFAULT);
    let client = state.pg.lock().await;
    let hook = webhooks::register_webhook(&client, &auth.tenant_id, url, events).await?;
    Ok((StatusCode::CREATED, Json(json!({ "ok": true, "webhook": hook }))))
}

pub async fn list_webhooks_route(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let auth = require_auth(&state, &headers).await?;
    let client = state.pg.lock().await;
    let hooks = webhooks::list_webhooks(&client, &auth.tenant_id).await?;
    Ok((StatusCode::OK, Json(json!({ "ok": true, "webhooks": hooks }))))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tenant_check_on_records() {
        let a = json!({ "session_id": "1", "tenant_id": "alpha" });
        let b = json!({ "session_id": "2", "tenant_id": "beta" });
        let no_tenant = json!({ "session_id": "3" });
        assert!(record_belongs_to(&a, "alpha"));
        assert!(!record_belongs_to(&a, "beta"));
        assert!(!record_belongs_to(&b, "alpha"));
        // A record with no tenant field is the default tenant's.
        assert!(record_belongs_to(&no_tenant, "default"));
        assert!(!record_belongs_to(&no_tenant, "alpha"));
    }

    #[test]
    fn limit_clamping() {
        let mut p = HashMap::new();
        assert_eq!(clamp_limit(&p), 20);
        p.insert("limit".to_string(), "5".to_string());
        assert_eq!(clamp_limit(&p), 5);
        p.insert("limit".to_string(), "5000".to_string());
        assert_eq!(clamp_limit(&p), 100);
        p.insert("limit".to_string(), "0".to_string());
        assert_eq!(clamp_limit(&p), 1);
        p.insert("limit".to_string(), "junk".to_string());
        assert_eq!(clamp_limit(&p), 20);
    }
}
