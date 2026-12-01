//! Authentication: a Bearer key is verified against the Identity
//! Service over NATS on every request — no caching, so a revoke takes
//! effect on the very next request. The key value is held in memory
//! for the single verify round trip and never logged or stored.

use axum::http::HeaderMap;

use crate::error::ApiError;
use crate::state::AppState;

#[derive(Debug, Clone)]
pub struct AuthContext {
    pub tenant_id: String,
    /// The key id that authenticated the call (kept for audit; the
    /// rate limiter keys on the fingerprint instead).
    #[allow(dead_code)]
    pub key_id: String,
    pub fingerprint: String,
}

/// Extract the Bearer token from the Authorization header.
pub fn parse_bearer(headers: &HeaderMap) -> Option<String> {
    let value = headers.get("authorization")?.to_str().ok()?;
    let token = value.strip_prefix("Bearer ")?;
    let token = token.trim();
    if token.is_empty() {
        None
    } else {
        Some(token.to_string())
    }
}

pub async fn authenticate(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<AuthContext, ApiError> {
    let key = parse_bearer(headers).ok_or(ApiError::Unauthorized)?;
    let resp = state
        .nats_request(
            "mesh.identity.key.verify",
            serde_json::json!({ "key": key }),
        )
        .await?;
    if resp.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return Err(ApiError::Unauthorized);
    }
    let tenant_id = resp
        .get("tenant_id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ApiError::Upstream("verify reply missing tenant_id".to_string()))?
        .to_string();
    let key_id = resp
        .get("key_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let fingerprint = resp
        .get("fingerprint")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    Ok(AuthContext {
        tenant_id,
        key_id,
        fingerprint,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bearer_parsing() {
        let mut h = HeaderMap::new();
        assert_eq!(parse_bearer(&h), None);
        h.insert("authorization", "Basic abc".parse().unwrap());
        assert_eq!(parse_bearer(&h), None);
        h.insert("authorization", "Bearer ".parse().unwrap());
        assert_eq!(parse_bearer(&h), None);
        h.insert("authorization", "Bearer mesh_abc123".parse().unwrap());
        assert_eq!(parse_bearer(&h), Some("mesh_abc123".to_string()));
    }
}
