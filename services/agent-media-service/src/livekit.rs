//! Minimal LiveKit server API client (Twirp/JSON over HTTP) for the
//! agent-media service.
//!
//! Only the calls this service needs: Egress StartRoomCompositeEgress /
//! StopEgress / ListEgress (room-audio capture for STT). Auth is a
//! locally-minted HS256 JWT with the full admin `video` grants (the shape
//! LiveKit's own server SDKs mint — a bare iss/sub token is rejected
//! 401 "permissions denied"). This is the same pattern as the P3
//! room/media services; the code is written fresh here, not copied in,
//! because this branch is built from origin/master (no P3 code in it).
//!
//! The API key/secret are read from a VM config file (0600) at startup
//! and never logged. No LiveKit SIP is used anywhere here.

use serde::Serialize;
use std::error::Error;
use std::time::{SystemTime, UNIX_EPOCH};

/// Admin video grants for API tokens (LiveKit server SDK shape).
fn admin_grants() -> serde_json::Value {
    serde_json::json!({
        "roomCreate": true,
        "roomJoin": true,
        "roomList": true,
        "roomRecord": true,
        "roomAdmin": true,
        "ingressAdmin": true,
        "egressAdmin": true,
        "canPublish": true,
        "canSubscribe": true,
        "canPublishData": true,
        "canUpdateOwnMetadata": true,
        "recorder": true,
        "agent": true
    })
}

#[derive(Debug, Serialize)]
struct ApiClaims {
    iss: String,
    sub: String,
    jti: String,
    exp: usize,
    nbf: usize,
    video: serde_json::Value,
}

pub struct LiveKitClient {
    base_url: String,
    api_key: String,
    api_secret: String,
    http: reqwest::Client,
}

/// Parse the keys file: lines `LIVEKIT_API_KEY=...` /
/// `LIVEKIT_API_SECRET=...`.
pub fn load_keys(path: &str) -> Result<(String, String), Box<dyn Error + Send + Sync>> {
    let text = std::fs::read_to_string(path)?;
    let mut key = None;
    let mut secret = None;
    for line in text.lines() {
        let line = line.trim();
        if let Some(v) = line.strip_prefix("LIVEKIT_API_KEY=") {
            key = Some(v.trim().to_string());
        } else if let Some(v) = line.strip_prefix("LIVEKIT_API_SECRET=") {
            secret = Some(v.trim().to_string());
        }
    }
    match (key, secret) {
        (Some(k), Some(s)) if !k.is_empty() && !s.is_empty() => Ok((k, s)),
        _ => Err(format!("LiveKit API key/secret not found in {path}").into()),
    }
}

impl LiveKitClient {
    pub fn new(base_url: String, api_key: String, api_secret: String) -> Self {
        Self {
            base_url: base_url.trim_end_matches('/').to_string(),
            api_key,
            api_secret,
            http: reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(30))
                .build()
                .unwrap_or_else(|_| reqwest::Client::new()),
        }
    }

    pub fn api_key(&self) -> &str {
        &self.api_key
    }

    pub fn api_secret(&self) -> &str {
        &self.api_secret
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    fn api_token(&self) -> Result<String, Box<dyn Error + Send + Sync>> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)?
            .as_secs() as usize;
        let claims = ApiClaims {
            iss: self.api_key.clone(),
            sub: self.api_key.clone(),
            jti: uuid::Uuid::new_v4().to_string(),
            exp: now + 3600,
            nbf: now.saturating_sub(5),
            video: admin_grants(),
        };
        let token = jsonwebtoken::encode(
            &jsonwebtoken::Header::new(jsonwebtoken::Algorithm::HS256),
            &claims,
            &jsonwebtoken::EncodingKey::from_secret(self.api_secret.as_bytes()),
        )?;
        Ok(token)
    }

    async fn post(
        &self,
        path: &str,
        body: serde_json::Value,
    ) -> Result<serde_json::Value, Box<dyn Error + Send + Sync>> {
        let token = self.api_token()?;
        let resp = self
            .http
            .post(format!("{}{}", self.base_url, path))
            .bearer_auth(token)
            .json(&body)
            .send()
            .await?;
        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            return Err(format!("LiveKit {path} failed: HTTP {status}: {text}").into());
        }
        let value: serde_json::Value = serde_json::from_str(&text)?;
        Ok(value)
    }

    /// Start a room-composite egress writing to `filepath` (inside the
    /// egress container, e.g. `/out/<id>.mp4`). This is the exact call
    /// the P3 media service proved; the agent service uses it to capture
    /// room audio for STT. Returns the egress id.
    pub async fn start_room_composite_egress(
        &self,
        room_name: &str,
        filepath: &str,
    ) -> Result<String, Box<dyn Error + Send + Sync>> {
        let v = self
            .post(
                "/twirp/livekit.Egress/StartRoomCompositeEgress",
                serde_json::json!({
                    "room_name": room_name,
                    "file_outputs": [{ "filepath": filepath }],
                }),
            )
            .await?;
        v.get("egress_id")
            .and_then(|s| s.as_str())
            .map(|s| s.to_string())
            .ok_or_else(|| "StartRoomCompositeEgress reply had no egress_id".into())
    }

    /// Stop an egress. Returns the status string from the reply.
    pub async fn stop_egress(&self, egress_id: &str) -> Result<String, Box<dyn Error + Send + Sync>> {
        let v = self
            .post(
                "/twirp/livekit.Egress/StopEgress",
                serde_json::json!({ "egress_id": egress_id }),
            )
            .await?;
        Ok(v
            .get("status")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string())
    }

    /// Current status of an egress (`EGRESS_ACTIVE`, `EGRESS_COMPLETE`,
    /// `EGRESS_FAILED`, `EGRESS_ABORTED`, ...), or "" when unknown.
    pub async fn egress_status(&self, egress_id: &str) -> Result<String, Box<dyn Error + Send + Sync>> {
        let v = self
            .post(
                "/twirp/livekit.Egress/ListEgress",
                serde_json::json!({ "egress_id": egress_id }),
            )
            .await?;
        let status = v
            .get("items")
            .and_then(|i| i.as_array())
            .and_then(|items| items.first())
            .and_then(|i| i.get("status"))
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string();
        Ok(status)
    }
}
