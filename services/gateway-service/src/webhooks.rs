//! Webhooks out: a tenant registers a loopback URL for the created
//! events; the gateway POSTs the event JSON to it when one fires.
//!
//! This job is loopback/internal only, so a registered URL must point
//! at loopback (127.0.0.0/8, ::1, or localhost). Anything else is
//! refused — public webhook egress is a later tap.

use chrono::{DateTime, Utc};
use serde::Serialize;
use uuid::Uuid;

use crate::error::ApiError;

pub const WEBHOOK_EVENTS_DEFAULT: &str = "session.created,call.created,room.created";

#[derive(Debug, Clone, Serialize)]
pub struct Webhook {
    pub webhook_id: String,
    pub tenant_id: String,
    pub url: String,
    pub events: String,
    pub created_at: DateTime<Utc>,
}

pub async fn ensure_webhooks_table(
    client: &tokio_postgres::Client,
) -> Result<(), tokio_postgres::Error> {
    client
        .batch_execute(
            "CREATE TABLE IF NOT EXISTS gateway_webhooks (
                webhook_id TEXT PRIMARY KEY,
                tenant_id TEXT NOT NULL,
                url TEXT NOT NULL,
                events TEXT NOT NULL DEFAULT 'session.created,call.created,room.created',
                created_at TIMESTAMPTZ NOT NULL DEFAULT now()
            );
            CREATE INDEX IF NOT EXISTS gateway_webhooks_tenant_idx
                ON gateway_webhooks (tenant_id);",
        )
        .await
}

/// A URL is acceptable only when its host is loopback.
pub fn url_is_loopback(url: &str) -> bool {
    let after_scheme = match url.split_once("://") {
        Some((scheme, rest)) if scheme == "http" || scheme == "https" => rest,
        _ => return false,
    };
    let hostport = after_scheme.split('/').next().unwrap_or("");
    let host = hostport
        .rsplit_once(':')
        .map(|(h, _)| h)
        .unwrap_or(hostport);
    let host = host.trim_matches(|c| c == '[' || c == ']');
    host == "localhost"
        || host == "127.0.0.1"
        || host.starts_with("127.")
        || host == "::1"
}

pub fn event_matches(events_csv: &str, event: &str) -> bool {
    events_csv.split(',').any(|e| e.trim() == event)
}

pub async fn register_webhook(
    client: &tokio_postgres::Client,
    tenant_id: &str,
    url: &str,
    events: &str,
) -> Result<Webhook, ApiError> {
    if !url_is_loopback(url) {
        return Err(ApiError::BadRequest(
            "webhook url must be loopback in this job".to_string(),
        ));
    }
    if url.len() > 512 {
        return Err(ApiError::BadRequest("webhook url too long".to_string()));
    }
    let hook = Webhook {
        webhook_id: Uuid::new_v4().to_string(),
        tenant_id: tenant_id.to_string(),
        url: url.to_string(),
        events: events.to_string(),
        created_at: Utc::now(),
    };
    client
        .execute(
            "INSERT INTO gateway_webhooks (webhook_id, tenant_id, url, events, created_at) \
             VALUES ($1, $2, $3, $4, $5)",
            &[
                &hook.webhook_id,
                &hook.tenant_id,
                &hook.url,
                &hook.events,
                &hook.created_at,
            ],
        )
        .await?;
    Ok(hook)
}

pub async fn list_webhooks(
    client: &tokio_postgres::Client,
    tenant_id: &str,
) -> Result<Vec<Webhook>, ApiError> {
    let rows = client
        .query(
            "SELECT webhook_id, tenant_id, url, events, created_at \
             FROM gateway_webhooks WHERE tenant_id = $1 ORDER BY created_at DESC",
            &[&tenant_id],
        )
        .await?;
    Ok(rows
        .iter()
        .map(|r| Webhook {
            webhook_id: r.get(0),
            tenant_id: r.get(1),
            url: r.get(2),
            events: r.get(3),
            created_at: r.get(4),
        })
        .collect())
}

pub async fn webhooks_for_tenant(
    client: &tokio_postgres::Client,
    tenant_id: &str,
) -> Result<Vec<Webhook>, ApiError> {
    list_webhooks(client, tenant_id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_url_policy() {
        assert!(url_is_loopback("http://127.0.0.1:18991/hook"));
        assert!(url_is_loopback("http://127.0.0.2:8080/x"));
        assert!(url_is_loopback("http://localhost:9000/hook"));
        assert!(url_is_loopback("http://[::1]:9000/hook"));
        assert!(url_is_loopback("https://127.0.0.1/hook"));
        assert!(!url_is_loopback("https://example.com/hook"));
        assert!(!url_is_loopback("http://100.114.162.107:9000/hook"));
        assert!(!url_is_loopback("http://192.168.1.5/hook"));
        assert!(!url_is_loopback("ftp://127.0.0.1/hook"));
        assert!(!url_is_loopback("not-a-url"));
    }

    #[test]
    fn event_matching() {
        assert!(event_matches("session.created,call.created", "call.created"));
        assert!(event_matches("session.created", "session.created"));
        assert!(!event_matches("session.created", "room.created"));
        assert!(!event_matches("", "session.created"));
    }
}
