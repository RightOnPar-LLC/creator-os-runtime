//! Presence — ephemeral state in the reused Redis (`comms-redis`).
//!
//! Presence keys are `presence:<session_id>` = `active` with a TTL.
//! They are ephemeral by design: a key that is not refreshed expires on
//! its own, so Redis never becomes a second source of truth. This module
//! never stores business records in Redis.

use async_trait::async_trait;
#[cfg(test)]
use std::collections::HashMap;
#[cfg(test)]
use std::sync::Mutex as StdMutex;
#[cfg(test)]
use std::time::{Duration, Instant};
use tokio::sync::Mutex as AsyncMutex;

pub const PRESENCE_PREFIX: &str = "presence:";
pub const DEFAULT_PRESENCE_TTL_SECS: u64 = 60;

pub fn presence_key(session_id: &str) -> String {
    format!("{PRESENCE_PREFIX}{session_id}")
}

#[async_trait]
pub trait Presence: Send + Sync {
    /// Mark a session present for `ttl_secs` (refreshes the TTL).
    async fn set(&self, session_id: &str, ttl_secs: u64) -> Result<(), String>;
    /// Drop the presence key (session ended).
    async fn clear(&self, session_id: &str) -> Result<(), String>;
    /// Liveness check for `mesh.data.health`.
    async fn ping(&self) -> Result<(), String>;
}

/// Redis backend over a multiplexed async connection.
pub struct RedisPresence {
    conn: AsyncMutex<redis::aio::MultiplexedConnection>,
}

impl RedisPresence {
    pub async fn connect(url: &str) -> Result<Self, String> {
        let client = redis::Client::open(url).map_err(|e| e.to_string())?;
        let conn = client
            .get_multiplexed_async_connection()
            .await
            .map_err(|e| e.to_string())?;
        Ok(Self {
            conn: AsyncMutex::new(conn),
        })
    }
}

#[async_trait]
impl Presence for RedisPresence {
    async fn set(&self, session_id: &str, ttl_secs: u64) -> Result<(), String> {
        let mut conn = self.conn.lock().await;
        let _: () = redis::cmd("SET")
            .arg(presence_key(session_id))
            .arg("active")
            .arg("EX")
            .arg(ttl_secs)
            .query_async(&mut *conn)
            .await
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    async fn clear(&self, session_id: &str) -> Result<(), String> {
        let mut conn = self.conn.lock().await;
        let _: () = redis::cmd("DEL")
            .arg(presence_key(session_id))
            .query_async(&mut *conn)
            .await
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    async fn ping(&self) -> Result<(), String> {
        let mut conn = self.conn.lock().await;
        let pong: String = redis::cmd("PING")
            .query_async(&mut *conn)
            .await
            .map_err(|e| e.to_string())?;
        if pong == "PONG" {
            Ok(())
        } else {
            Err(format!("unexpected PING reply: {pong}"))
        }
    }
}

/// In-memory `Presence` for unit tests, with real expiry semantics.
#[cfg(test)]
pub struct MemoryPresence {
    keys: StdMutex<HashMap<String, Instant>>,
}

#[cfg(test)]
impl MemoryPresence {
    pub fn new() -> Self {
        Self {
            keys: StdMutex::new(HashMap::new()),
        }
    }

    /// Remaining TTL for a key, for tests. `None` = absent or expired.
    pub fn ttl(&self, session_id: &str, ttl_secs: u64) -> Option<Duration> {
        let keys = self.keys.lock().unwrap();
        keys.get(session_id).and_then(|set_at| {
            let expiry = *set_at + Duration::from_secs(ttl_secs);
            expiry.checked_duration_since(Instant::now())
        })
    }
}

#[cfg(test)]
#[async_trait]
impl Presence for MemoryPresence {
    async fn set(&self, session_id: &str, _ttl_secs: u64) -> Result<(), String> {
        self.keys
            .lock()
            .unwrap()
            .insert(session_id.to_string(), Instant::now());
        Ok(())
    }

    async fn clear(&self, session_id: &str) -> Result<(), String> {
        self.keys.lock().unwrap().remove(session_id);
        Ok(())
    }

    async fn ping(&self) -> Result<(), String> {
        Ok(())
    }
}
