//! JetStream KV-backed `SessionStore` (bucket `MESH_SESSIONS`).
//!
//! One KV key per session, value = the session JSON. Ended sessions stay
//! readable (tombstones, not deletes); raw KV deletes are a separate
//! operational probe, never a service operation.

use crate::session::{ServiceError, Session, SessionStore};
use async_nats::jetstream::kv::Store;
use bytes::Bytes;

pub struct JetStreamKvStore {
    kv: Store,
}

impl JetStreamKvStore {
    pub fn new(kv: Store) -> Self {
        Self { kv }
    }
}

impl SessionStore for JetStreamKvStore {
    async fn put(&self, id: &str, session: &Session) -> Result<(), ServiceError> {
        let bytes = serde_json::to_vec(session)
            .map_err(|e| ServiceError::Store(e.to_string()))?;
        self.kv
            .put(id, Bytes::from(bytes))
            .await
            .map_err(|e| ServiceError::Store(e.to_string()))?;
        Ok(())
    }

    async fn get(&self, id: &str) -> Result<Option<Session>, ServiceError> {
        match self.kv.get(id).await {
            Ok(Some(bytes)) => {
                let session: Session = serde_json::from_slice(&bytes)
                    .map_err(|e| ServiceError::Store(e.to_string()))?;
                Ok(Some(session))
            }
            Ok(None) => Ok(None),
            Err(e) => Err(ServiceError::Store(e.to_string())),
        }
    }

    async fn delete(&self, id: &str) -> Result<(), ServiceError> {
        self.kv
            .delete(id)
            .await
            .map_err(|e| ServiceError::Store(e.to_string()))?;
        Ok(())
    }
}
