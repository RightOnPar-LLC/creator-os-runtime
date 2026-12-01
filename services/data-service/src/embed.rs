//! Embeddings — local only.
//!
//! The embedder talks to the on-box Ollama host (port 11434) with an open
//! embedding model (`nomic-embed-text`, 768 dims). No cloud embedding API
//! is ever called. `StubEmbedder` is the deterministic stand-in for unit
//! tests.

use async_trait::async_trait;
use serde::Deserialize;

/// The embedding dimension `nomic-embed-text` produces. The `vector(768)`
/// column in `schema.sql` must match this.
pub const EMBED_DIM: usize = 768;

#[async_trait]
pub trait Embedder: Send + Sync {
    async fn embed(&self, text: &str) -> Result<Vec<f32>, String>;
    fn model(&self) -> &str;
    /// Liveness check: the model host answers and the model is listed.
    /// Defaults to true; the Ollama implementation checks for real.
    async fn check(&self) -> Result<bool, String> {
        Ok(true)
    }
}

#[derive(Debug, Deserialize)]
struct EmbedResponse {
    embedding: Vec<f32>,
}

/// Ollama `/api/embeddings` client.
pub struct OllamaEmbedder {
    client: reqwest::Client,
    base_url: String,
    model: String,
}

impl OllamaEmbedder {
    pub fn new(base_url: String, model: String) -> Self {
        Self {
            client: reqwest::Client::new(),
            base_url: base_url.trim_end_matches('/').to_string(),
            model,
        }
    }

    /// Cheap liveness check: the tags endpoint answers and the model is
    /// listed. Used by `mesh.data.health`.
    async fn ollama_check(&self) -> Result<bool, String> {
        let url = format!("{}/api/tags", self.base_url);
        let resp = self
            .client
            .get(&url)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Ok(false);
        }
        let body: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
        let present = body
            .get("models")
            .and_then(|m| m.as_array())
            .map(|models| {
                models.iter().any(|m| {
                    m.get("name")
                        .and_then(|n| n.as_str())
                        .map(|n| n == self.model || n.starts_with(&format!("{model}:", model = self.model)))
                        .unwrap_or(false)
                })
            })
            .unwrap_or(false);
        Ok(present)
    }
}

#[async_trait]
impl Embedder for OllamaEmbedder {
    async fn embed(&self, text: &str) -> Result<Vec<f32>, String> {
        let url = format!("{}/api/embeddings", self.base_url);
        let resp = self
            .client
            .post(&url)
            .json(&serde_json::json!({ "model": self.model, "prompt": text }))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("ollama embeddings HTTP {}", resp.status()));
        }
        let body: EmbedResponse = resp.json().await.map_err(|e| e.to_string())?;
        if body.embedding.len() != EMBED_DIM {
            return Err(format!(
                "ollama returned {} dims, expected {EMBED_DIM}",
                body.embedding.len()
            ));
        }
        Ok(body.embedding)
    }

    fn model(&self) -> &str {
        &self.model
    }

    async fn check(&self) -> Result<bool, String> {
        self.ollama_check().await
    }
}

/// Deterministic test embedder: hashes words into a small set of buckets
/// so texts sharing words land close together and unrelated texts land
/// far apart. Never used outside tests.
#[cfg(test)]
pub struct StubEmbedder;

#[cfg(test)]
#[async_trait]
impl Embedder for StubEmbedder {
    async fn embed(&self, text: &str) -> Result<Vec<f32>, String> {
        let mut v = vec![0f32; EMBED_DIM];
        for word in text.split_whitespace() {
            let w = word.trim_matches(|c: char| !c.is_alphanumeric()).to_lowercase();
            if w.is_empty() {
                continue;
            }
            let mut h: u64 = 0xcbf29ce484222325;
            for b in w.bytes() {
                h ^= b as u64;
                h = h.wrapping_mul(0x100000001b3);
            }
            let idx = (h % 64) as usize;
            v[idx] += 1.0;
        }
        let norm: f32 = v.iter().map(|x| x * x).sum::<f32>().sqrt();
        if norm > 0.0 {
            for x in v.iter_mut() {
                *x /= norm;
            }
        }
        Ok(v)
    }

    fn model(&self) -> &str {
        "stub-test"
    }
}
