//! Voice-turn orchestration: room audio -> STT -> engine -> MCP tool ->
//! TTS -> room audio.
//!
//! The bridge is real audio at both ends. `listen` captures the room's
//! audio with a LiveKit room-composite egress (the P3-proven call),
//! waits for the capture window while the caller speaks, then runs the
//! captured file through local faster-whisper STT. `speak` synthesizes
//! with local Piper TTS and publishes the audio back into the room as
//! a real LiveKit participant via the `lk` CLI. `turn` wires the whole
//! loop through the engine (local Ollama) and one real MCP tool call
//! (mesh_discover through the gateway) and speaks the grounded reply.
//!
//! Nothing here is a text shortcut: a turn with no captured audio, an
//! empty transcript, an engine failure, or a failed tool call returns
//! `ok: false` instead of a faked answer.

use crate::engine::EngineClient;
use crate::gateway::{self, AuditRecord};
use crate::livekit::LiveKitClient;
use crate::speech::SpeechClient;
use serde::{Deserialize, Serialize};
use std::error::Error;
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const SUBJECT_LISTEN: &str = "mesh.agent.media.listen";
pub const SUBJECT_SPEAK: &str = "mesh.agent.media.speak";
pub const SUBJECT_TURN: &str = "mesh.agent.media.turn";
pub const EVENT_LISTENED: &str = "mesh.agent.media.listened";
pub const EVENT_SPOKE: &str = "mesh.agent.media.spoke";
pub const EVENT_TURNED: &str = "mesh.agent.media.turned";

#[derive(Debug, Deserialize)]
pub struct ListenRequest {
    pub room_id: String,
    #[serde(default = "default_tenant")]
    pub tenant_id: String,
    #[serde(default = "default_window")]
    pub window_secs: u64,
}

#[derive(Debug, Deserialize)]
pub struct SpeakRequest {
    pub room_id: String,
    pub text: String,
    #[serde(default = "default_tenant")]
    pub tenant_id: String,
}

#[derive(Debug, Deserialize)]
pub struct TurnRequest {
    pub room_id: String,
    #[serde(default = "default_tenant")]
    pub tenant_id: String,
    #[serde(default = "default_window")]
    pub window_secs: u64,
}

fn default_tenant() -> String {
    "default".to_string()
}

fn default_window() -> u64 {
    15
}

#[derive(Debug, Clone, Serialize)]
pub struct ListenOutcome {
    pub transcript: String,
    pub language: String,
    pub audio_secs: f64,
    pub egress_id: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SpeakOutcome {
    pub audio_secs: f64,
    pub ogg_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct TurnOutcome {
    pub transcript: String,
    pub reply: String,
    pub tool: String,
    pub tool_summary: String,
    pub audio_secs: f64,
}

pub struct AgentMedia {
    pub livekit: Arc<LiveKitClient>,
    pub speech: Arc<SpeechClient>,
    pub engine: Arc<EngineClient>,
    pub lk_bin: String,
    pub workdir: String,
    pub egress_out_dir: String,
}

impl AgentMedia {
    /// Capture `window_secs` of room audio via composite egress and
    /// transcribe it with local STT. The caller must speak during the
    /// window (the verifier publishes the question right after sending
    /// this request). Fails honestly when the egress aborts (no
    /// publisher in the room) or the file never finalizes.
    pub async fn listen(
        &self,
        room_id: &str,
        window_secs: u64,
    ) -> Result<ListenOutcome, Box<dyn Error + Send + Sync>> {
        let capture_id = uuid::Uuid::new_v4().to_string();
        let filepath = format!("/out/{capture_id}.mp4");
        eprintln!("[agent-media] listen room={room_id} window={window_secs}s: starting egress");
        let egress_id = self
            .livekit
            .start_room_composite_egress(room_id, &filepath)
            .await
            .map_err(|e| format!("egress start failed: {e}"))?;
        eprintln!("[agent-media] listen room={room_id}: egress {egress_id} active, capturing");
        tokio::time::sleep(Duration::from_secs(window_secs)).await;
        let _ = self.livekit.stop_egress(&egress_id).await;
        let host_path = format!("{}/{capture_id}.mp4", self.egress_out_dir);
        let host_path = self.wait_for_egress_file(&egress_id, &host_path).await?;
        let audio = tokio::fs::read(&host_path).await?;
        if audio.is_empty() {
            return Err("egress file is empty".into());
        }
        eprintln!("[agent-media] listen room={room_id}: captured {} bytes, transcribing", audio.len());
        let (transcript, language, audio_secs) = self.speech.stt(audio).await?;
        eprintln!("[agent-media] listen room={room_id}: transcript={transcript:?}");
        Ok(ListenOutcome {
            transcript,
            language,
            audio_secs,
            egress_id,
        })
    }

    /// Wait for the egress to finish and its file to stop growing.
    async fn wait_for_egress_file(
        &self,
        egress_id: &str,
        host_path: &str,
    ) -> Result<String, Box<dyn Error + Send + Sync>> {
        let deadline = Instant::now() + Duration::from_secs(60);
        let mut last_size: Option<u64> = None;
        let mut stable = 0;
        loop {
            let status = self.livekit.egress_status(egress_id).await.unwrap_or_default();
            if status == "EGRESS_FAILED" || status == "EGRESS_ABORTED" {
                return Err(format!("egress ended {status} — no room audio captured").into());
            }
            if let Ok(meta) = tokio::fs::metadata(host_path).await {
                if Some(meta.len()) == last_size {
                    stable += 1;
                } else {
                    stable = 0;
                    last_size = Some(meta.len());
                }
                if status == "EGRESS_COMPLETE" && stable >= 1 && meta.len() > 0 {
                    return Ok(host_path.to_string());
                }
            }
            if Instant::now() > deadline {
                return Err(format!(
                    "egress file {host_path} did not finalize (last status '{status}')"
                )
                .into());
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }

    /// Synthesize `text` with local Piper TTS and publish the audio
    /// into the room as a real LiveKit participant (`lk join-room
    /// --publish`). Returns the spoken audio length.
    pub async fn speak(&self, room_id: &str, text: &str) -> Result<SpeakOutcome, Box<dyn Error + Send + Sync>> {
        let wav = self.speech.tts(text).await?;
        let id = uuid::Uuid::new_v4().to_string();
        let wav_path = format!("{}/{id}.wav", self.workdir);
        let ogg_path = format!("{}/{id}.ogg", self.workdir);
        tokio::fs::write(&wav_path, &wav).await?;
        let ff = tokio::process::Command::new("ffmpeg")
            .args([
                "-y", "-v", "error", "-i", &wav_path,
                "-c:a", "libopus", "-b:a", "64k", &ogg_path,
            ])
            .output()
            .await?;
        if !ff.status.success() {
            return Err(format!(
                "ffmpeg wav->opus failed: {}",
                String::from_utf8_lossy(&ff.stderr)
            )
            .into());
        }
        let ogg_meta = tokio::fs::metadata(&ogg_path).await?;
        let ogg_bytes = ogg_meta.len();
        let secs = wav_duration_secs(&wav).unwrap_or(0.0);

        let lk = tokio::process::Command::new(&self.lk_bin)
            .args([
                "join-room",
                "--room",
                room_id,
                "--identity",
                "agent-media",
                "--publish",
                &ogg_path,
                "--exit-after-publish",
                "--yes",
            ])
            .env("LIVEKIT_URL", self.livekit.base_url())
            .env("LIVEKIT_API_KEY", self.livekit.api_key())
            .env("LIVEKIT_API_SECRET", self.livekit.api_secret())
            .output()
            .await?;
        if !lk.status.success() {
            return Err(format!(
                "lk publish failed: {}",
                String::from_utf8_lossy(&lk.stderr)
            )
            .into());
        }
        Ok(SpeakOutcome {
            audio_secs: secs,
            ogg_bytes,
        })
    }

    /// One full voice turn: hear -> think -> use a tool -> answer.
    /// `mcp_call` is the gateway call (injected so the turn stays
    /// testable without NATS): it takes (server, tool, arguments_json)
    /// and returns (summary, raw_result_text).
    pub async fn turn<F, Fut>(
        &self,
        room_id: &str,
        window_secs: u64,
        mut mcp_call: F,
    ) -> Result<TurnOutcome, Box<dyn Error + Send + Sync>>
    where
        F: FnMut(&str, &str, serde_json::Value) -> Fut,
        Fut: std::future::Future<Output = Result<(String, String), Box<dyn Error + Send + Sync>>>,
    {
        let heard = self.listen(room_id, window_secs).await?;
        let transcript = heard.transcript.trim().to_string();
        if transcript.is_empty() {
            return Err("empty transcript — nothing was heard in the room".into());
        }
        eprintln!("[agent-media] turn room={room_id}: heard {transcript:?}, asking engine");
        let reply = self.engine.chat(&transcript).await?;
        eprintln!("[agent-media] turn room={room_id}: engine replied, calling MCP tool");
        let (tool_summary, _raw) = mcp_call("market", "mesh_discover", serde_json::json!({})).await?;
        eprintln!("[agent-media] turn room={room_id}: tool {tool_summary}, speaking");
        let grounded = format!("{} {}", reply.trim(), spoken_tool_clause(&tool_summary));
        let spoken = self.speak(room_id, &grounded).await?;
        eprintln!("[agent-media] turn room={room_id}: spoke {audio_secs}s", audio_secs = spoken.audio_secs);
        Ok(TurnOutcome {
            transcript,
            reply: grounded,
            tool: "market/mesh_discover".to_string(),
            tool_summary,
            audio_secs: spoken.audio_secs,
        })
    }
}

/// Read a wav duration from its header (Piper writes standard PCM wav).
/// Returns None when the header is not parseable.
pub fn wav_duration_secs(wav: &[u8]) -> Option<f64> {
    if wav.len() < 44 || &wav[0..4] != b"RIFF" || &wav[8..12] != b"WAVE" {
        return None;
    }
    let byte_rate = u32::from_le_bytes(wav[28..32].try_into().ok()?) as f64;
    let data_len = u32::from_le_bytes(wav[40..44].try_into().ok()?) as f64;
    if byte_rate == 0.0 {
        return None;
    }
    Some(data_len / byte_rate)
}

/// Compose the grounded spoken reply from the engine reply and the
/// tool summary. Kept pure for unit tests.
pub fn compose_reply(engine_reply: &str, tool_summary: &str) -> String {
    format!("{} {}", engine_reply.trim(), spoken_tool_clause(tool_summary))
}

/// Turn a gateway tool summary into a speakable clause, e.g.
/// "mesh_discover count=40" -> "I found 40 capabilities listed right now."
pub fn spoken_tool_clause(tool_summary: &str) -> String {
    if let Some(rest) = tool_summary.strip_prefix("mesh_discover count=") {
        if let Ok(n) = rest.trim().parse::<u64>() {
            return format!("I found {n} capabilities listed right now.");
        }
    }
    format!("The tool call returned: {tool_summary}.")
}

pub fn audit_record(
    tenant_id: &str,
    server: &str,
    tool: &str,
    arguments: &serde_json::Value,
    allowed: bool,
    decision: &str,
    upstream_status: Option<String>,
    result_summary: Option<String>,
    error: Option<String>,
    ms: u64,
) -> AuditRecord {
    let argument_keys = arguments
        .as_object()
        .map(|o| o.keys().cloned().collect())
        .unwrap_or_default();
    AuditRecord {
        audit_id: uuid::Uuid::new_v4().to_string(),
        ts: chrono::Utc::now(),
        tenant_id: tenant_id.to_string(),
        server: server.to_string(),
        tool: tool.to_string(),
        argument_keys,
        allowed,
        decision: decision.to_string(),
        upstream_status,
        result_summary,
        error,
        ms,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compose_reply_joins_engine_and_tool() {
        let r = compose_reply("Hello there.", "mesh_discover count=40");
        assert_eq!(r, "Hello there. I found 40 capabilities listed right now.");
    }

    #[test]
    fn spoken_tool_clause_falls_back_on_unknown_summary() {
        let r = spoken_tool_clause("something odd");
        assert!(r.contains("something odd"));
    }

    #[test]
    fn wav_duration_parses_piper_header() {
        // 22050 Hz mono 16-bit, 22050 samples = 1.0s of data.
        let mut wav = Vec::new();
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&u32::to_le_bytes(22050 * 2 + 36));
        wav.extend_from_slice(b"WAVE");
        wav.extend_from_slice(b"fmt ");
        wav.extend_from_slice(&u32::to_le_bytes(16));
        wav.extend_from_slice(&u16::to_le_bytes(1));
        wav.extend_from_slice(&u16::to_le_bytes(1));
        wav.extend_from_slice(&u32::to_le_bytes(22050));
        wav.extend_from_slice(&u32::to_le_bytes(22050 * 2));
        wav.extend_from_slice(&u16::to_le_bytes(2));
        wav.extend_from_slice(&u16::to_le_bytes(16));
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&u32::to_le_bytes(22050 * 2));
        wav.extend_from_slice(&vec![0u8; 22050 * 2]);
        let secs = wav_duration_secs(&wav).unwrap();
        assert!((secs - 1.0).abs() < 0.001);
    }

    #[test]
    fn wav_duration_rejects_garbage() {
        assert!(wav_duration_secs(b"not a wav file at all..............").is_none());
    }

    #[test]
    fn audit_record_carries_keys_not_values() {
        let rec = audit_record(
            "default",
            "market",
            "mesh_discover",
            &serde_json::json!({"query": "secret-value", "limit": 5}),
            true,
            "allowed",
            Some("200".into()),
            Some("mesh_discover count=40".into()),
            None,
            123,
        );
        assert_eq!(rec.argument_keys, vec!["limit".to_string(), "query".to_string()]);
        assert!(rec.allowed);
        assert_eq!(rec.decision, "allowed");
    }
}
