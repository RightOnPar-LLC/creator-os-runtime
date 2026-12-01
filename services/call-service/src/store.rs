//! JetStream KV-backed `CallStore` (bucket `MESH_CALLS`).
//!
//! One KV key per call, value = the call JSON. Ended calls stay readable
//! (tombstones, not deletes); raw KV deletes are a separate operational
//! probe, never a service operation.

use crate::call::{Call, CallStore, ServiceError};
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

impl CallStore for JetStreamKvStore {
    async fn put(&self, id: &str, call: &Call) -> Result<(), ServiceError> {
        let bytes =
            serde_json::to_vec(call).map_err(|e| ServiceError::Store(e.to_string()))?;
        self.kv
            .put(id, Bytes::from(bytes))
            .await
            .map_err(|e| ServiceError::Store(e.to_string()))?;
        Ok(())
    }

    async fn get(&self, id: &str) -> Result<Option<Call>, ServiceError> {
        match self.kv.get(id).await {
            Ok(Some(bytes)) => {
                let call: Call = serde_json::from_slice(&bytes)
                    .map_err(|e| ServiceError::Store(e.to_string()))?;
                Ok(Some(call))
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
