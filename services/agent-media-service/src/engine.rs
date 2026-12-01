//! The conversational brain: the model-router's engine, reached through
//! the on-box model host.
//!
//! Why local Ollama and not ai.meshtool.ai: the router's public
//! `/v1/chat` requires a Cloudflare Turnstile bot token on every call
//! (verified in the model-router source on the VM,
//! `~/projects/model-router/src/index.js`, and by a live 403 probe),
//! which a headless service cannot mint. The router itself runs its
//! models through a model host; on this VM that host is the local
//! Ollama service (`ollama.service`, models `llama3.1:8b` /
//! `granite4.1:8b`), so the agent talks to the same engine family
//! locally — no cloud call, no credential invented, no bot check
//! bypassed. If Dw later gives the agent a router credential, the
//! engine URL/model below are the only two lines that change.

use std::error::Error;

pub struct EngineClient {
    base_url: String,
    model: String,
    http: reqwest::Client,
}

impl EngineClient {
    pub fn new(base_url: String, model: String) -> Self {
        Self {
            base_url: base_url.trim_end_matches('/').to_string(),
            model,
            http: reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(180))
                .build()
                .unwrap_or_else(|_| reqwest::Client::new()),
        }
    }

    pub fn model(&self) -> &str {
        &self.model
    }

    /// One chat turn. Returns the assistant's reply text.
    pub async fn chat(&self, user_text: &str) -> Result<String, Box<dyn Error + Send + Sync>> {
        let resp = self
            .http
            .post(format!("{}/api/chat", self.base_url))
            .json(&serde_json::json!({
                "model": self.model,
                "stream": false,
                "messages": [
                    { "role": "system", "content": "You are Mesh, the voice agent on the MeshTool communications platform. Answer in one or two short spoken sentences, plain words, no lists, no markdown." },
                    { "role": "user", "content": user_text },
                ],
            }))
            .send()
            .await?;
        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            return Err(format!("engine chat failed: HTTP {status}: {text}").into());
        }
        let v: serde_json::Value = serde_json::from_str(&text)?;
        let reply = v
            .get("message")
            .and_then(|m| m.get("content"))
            .and_then(|c| c.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if reply.is_empty() {
            return Err("engine returned an empty reply".into());
        }
        Ok(reply)
    }
}
