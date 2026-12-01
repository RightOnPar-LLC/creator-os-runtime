//! JetStream KV-backed `RoomStore` (bucket `MESH_ROOMS`).
//!
//! One KV key per room, value = the room JSON. Ended rooms stay readable
//! (tombstones, not deletes); raw KV deletes are a separate operational
//! probe, never a service operation.

use crate::room::{Room, RoomStore, ServiceError};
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

impl RoomStore for JetStreamKvStore {
    async fn put(&self, id: &str, room: &Room) -> Result<(), ServiceError> {
        let bytes =
            serde_json::to_vec(room).map_err(|e| ServiceError::Store(e.to_string()))?;
        self.kv
            .put(id, Bytes::from(bytes))
            .await
            .map_err(|e| ServiceError::Store(e.to_string()))?;
        Ok(())
    }

    async fn get(&self, id: &str) -> Result<Option<Room>, ServiceError> {
        match self.kv.get(id).await {
            Ok(Some(bytes)) => {
                let room: Room = serde_json::from_slice(&bytes)
                    .map_err(|e| ServiceError::Store(e.to_string()))?;
                Ok(Some(room))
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
