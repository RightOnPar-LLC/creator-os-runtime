//! Client for the local speech sidecar (`scripts/speech-server.py`,
//! systemd `comms-speech.service`, loopback only).
//!
//! The sidecar owns the models: faster-whisper `tiny` (STT, CPU int8)
//! and Piper `en_US-lessac-medium` (TTS). Both are open source and run
//! on the house VM; no cloud speech service is ever called.

use std::error::Error;

pub struct SpeechClient {
    base_url: String,
    http: reqwest::Client,
}

impl SpeechClient {
    pub fn new(base_url: String) -> Self {
        Self {
            base_url: base_url.trim_end_matches('/').to_string(),
            http: reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(120))
                .build()
                .unwrap_or_else(|_| reqwest::Client::new()),
        }
    }

    pub async fn health(&self) -> Result<serde_json::Value, Box<dyn Error + Send + Sync>> {
        let resp = self
            .http
            .get(format!("{}/health", self.base_url))
            .send()
            .await?;
        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            return Err(format!("speech /health failed: HTTP {status}: {text}").into());
        }
        Ok(serde_json::from_str(&text)?)
    }

    /// Transcribe `audio` (any container ffmpeg understands: wav, ogg,
    /// mp4). Returns (transcript, language, audio_seconds).
    pub async fn stt(&self, audio: Vec<u8>) -> Result<(String, String, f64), Box<dyn Error + Send + Sync>> {
        let resp = self
            .http
            .post(format!("{}/stt", self.base_url))
            .header("Content-Type", "application/octet-stream")
            .body(audio)
            .send()
            .await?;
        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            return Err(format!("speech /stt failed: HTTP {status}: {text}").into());
        }
        let v: serde_json::Value = serde_json::from_str(&text)?;
        Ok((
            v.get("text").and_then(|t| t.as_str()).unwrap_or("").to_string(),
            v.get("language").and_then(|t| t.as_str()).unwrap_or("").to_string(),
            v.get("duration").and_then(|d| d.as_f64()).unwrap_or(0.0),
        ))
    }

    /// Synthesize `text` to wav bytes (Piper, 22050 Hz mono).
    pub async fn tts(&self, text: &str) -> Result<Vec<u8>, Box<dyn Error + Send + Sync>> {
        let resp = self
            .http
            .post(format!("{}/tts", self.base_url))
            .json(&serde_json::json!({ "text": text }))
            .send()
            .await?;
        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await?;
            return Err(format!("speech /tts failed: HTTP {status}: {body}").into());
        }
        Ok(resp.bytes().await?.to_vec())
    }
}
