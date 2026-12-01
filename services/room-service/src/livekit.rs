//! Minimal LiveKit server API client (Twirp/JSON over HTTP).
//!
//! Only the calls this service needs: RoomService CreateRoom /
//! DeleteRoom. Auth is a locally-minted HS256 JWT: `iss`/`sub` are the
//! API key and the `video` claim carries the full admin grants (this is
//! what LiveKit's own server SDKs mint for API calls — a bare
//! iss/sub token is rejected with 401 "permissions denied").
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

    /// Create the LiveKit room named `room_id`. Returns the room sid.
    pub async fn create_room(&self, room_id: &str) -> Result<String, Box<dyn Error>> {
        let v = self
            .post(
                "/twirp/livekit.RoomService/CreateRoom",
                serde_json::json!({ "name": room_id }),
            )
            .await?;
        v.get("sid")
            .and_then(|s| s.as_str())
            .map(|s| s.to_string())
            .ok_or_else(|| "LiveKit CreateRoom reply had no sid".into())
    }

    /// Delete the LiveKit room. Best-effort from the caller's side: the
    /// server returns an error when the room is already gone (empty
    /// timeout), which is not a failure of the room record's end.
    pub async fn delete_room(&self, room_id: &str) -> Result<(), Box<dyn Error>> {
        self.post(
            "/twirp/livekit.RoomService/DeleteRoom",
            serde_json::json!({ "room": room_id }),
        )
        .await?;
        Ok(())
    }
}
