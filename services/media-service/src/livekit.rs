//! Minimal LiveKit server API client (Twirp/JSON over HTTP) — egress
//! calls only: Egress StartRoomCompositeEgress / StopEgress /
//! ListEgress. Auth is the same locally-minted HS256 JWT as the Room
//! Service (see room-service/src/livekit.rs): `iss`/`sub` are the API
//! key and the `video` claim carries the full admin grants.
//!
//! Egress quirk, proved on the VM 2026-11-30: the `file_type` enum in
//! the JSON request does not accept the string "WEBM" (the server
//! echoes `DEFAULT_FILETYPE` and writes MP4 anyway). The service
//! therefore omits `file_type` entirely and takes the proven default:
//! the egress writes `<recording_id>.mp4` (H.264 + AAC composite).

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
/// `LIVEKIT_API_SECRET=...`. Values are never logged.
pub fn load_keys(path: &str) -> Result<(String, String), Box<dyn Error>> {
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
            http: reqwest::Client::new(),
        }
    }

    fn api_token(&self) -> Result<String, Box<dyn Error>> {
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
    ) -> Result<serde_json::Value, Box<dyn Error>> {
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
    /// egress container, e.g. `/out/<recording_id>.mp4`). Returns the
    /// egress id.
    pub async fn start_room_composite_egress(
        &self,
        room_name: &str,
        filepath: &str,
    ) -> Result<String, Box<dyn Error>> {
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
    pub async fn stop_egress(&self, egress_id: &str) -> Result<String, Box<dyn Error>> {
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
    pub async fn egress_status(&self, egress_id: &str) -> Result<String, Box<dyn Error>> {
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
