//! Shared gateway state: the NATS client, the Postgres client, the
//! outbound HTTP client, and the per-tenant rate limiter.
//!
//! Every field is cheap to clone (Arcs + clients that are Clone), so
//! the state can be handed to axum as router state and shared by the
//! webhook delivery tasks. The rate limiter is one shared instance:
//! a fresh limiter per request would never fill a bucket.

use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex as AsyncMutex;

use crate::error::ApiError;
use crate::ratelimit::RateLimiter;

#[derive(Clone)]
pub struct AppState {
    pub nats: async_nats::Client,
    pub pg: Arc<AsyncMutex<tokio_postgres::Client>>,
    pub http: reqwest::Client,
    pub limiter: Arc<RateLimiter>,
}

impl AppState {
    pub fn new(
        nats: async_nats::Client,
        pg: tokio_postgres::Client,
        limiter: RateLimiter,
    ) -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .expect("reqwest client builds");
        Self {
            nats,
            pg: Arc::new(AsyncMutex::new(pg)),
            http,
            limiter: Arc::new(limiter),
        }
    }

    /// NATS request/reply with a 10s timeout. A response with
    /// `ok: false` is returned as-is (the caller maps the error code);
    /// a transport failure becomes an upstream error.
    pub async fn nats_request(
        &self,
        subject: &str,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, ApiError> {
        let bytes = serde_json::to_vec(&payload)
            .map_err(|e| ApiError::Upstream(format!("encode {subject}: {e}")))?;
        let resp = tokio::time::timeout(
            Duration::from_secs(10),
            self.nats.request(subject.to_string(), bytes.into()),
        )
        .await
        .map_err(|_| ApiError::Upstream(format!("{subject} timed out")))?
        .map_err(|e| ApiError::Upstream(format!("{subject}: {e}")))?;
        serde_json::from_slice(&resp.payload)
            .map_err(|e| ApiError::Upstream(format!("{subject} bad reply: {e}")))
    }

    /// Map a service reply's `ok: false` into the matching ApiError.
    /// `not_found` stays a 404; anything else is an upstream error.
    pub fn map_service_error(resp: &serde_json::Value) -> ApiError {
        match resp.get("error").and_then(|v| v.as_str()) {
            Some("not_found") => ApiError::NotFound,
            Some("bad_request") => ApiError::BadRequest(
                resp.get("detail")
                    .and_then(|v| v.as_str())
                    .unwrap_or("bad request")
                    .to_string(),
            ),
            Some(other) => ApiError::Upstream(format!("service error: {other}")),
            None => ApiError::Upstream("service error".to_string()),
        }
    }
}
