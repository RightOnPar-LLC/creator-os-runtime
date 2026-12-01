//! Audit store: one audit record per gateway call, keyed by audit id
//! in the JetStream KV bucket `MESH_AUDIT` (same pattern as the
//! session/call/room services). An in-memory store backs the unit
//! tests so no NATS is needed to test the gateway logic.

use crate::gateway::AuditRecord;
use async_nats::jetstream::kv::Store;
use std::collections::HashMap;
use std::error::Error;
use std::sync::{Arc, Mutex};

#[async_trait::async_trait]
pub trait AuditStore: Send + Sync {
    async fn put(&self, record: &AuditRecord) -> Result<(), Box<dyn Error + Send + Sync>>;
    async fn get(&self, audit_id: &str) -> Result<Option<AuditRecord>, Box<dyn Error + Send + Sync>>;
}

pub struct JetStreamAuditStore {
    kv: Store,
}

impl JetStreamAuditStore {
    pub fn new(kv: Store) -> Self {
        Self { kv }
    }
}

#[async_trait::async_trait]
impl AuditStore for JetStreamAuditStore {
    async fn put(&self, record: &AuditRecord) -> Result<(), Box<dyn Error + Send + Sync>> {
        let bytes = serde_json::to_vec(record)?;
        self.kv.put(record.audit_id.clone(), bytes.into()).await?;
        Ok(())
    }

    async fn get(&self, audit_id: &str) -> Result<Option<AuditRecord>, Box<dyn Error + Send + Sync>> {
        match self.kv.get(audit_id).await? {
            Some(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
            None => Ok(None),
        }
    }
}

pub struct MemoryAuditStore {
    map: Arc<Mutex<HashMap<String, AuditRecord>>>,
}

impl MemoryAuditStore {
    pub fn new() -> Self {
        Self {
            map: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

#[async_trait::async_trait]
impl AuditStore for MemoryAuditStore {
    async fn put(&self, record: &AuditRecord) -> Result<(), Box<dyn Error + Send + Sync>> {
        self.map
            .lock()
            .map_err(|e| format!("audit lock poisoned: {e}"))?
            .insert(record.audit_id.clone(), record.clone());
        Ok(())
    }

    async fn get(&self, audit_id: &str) -> Result<Option<AuditRecord>, Box<dyn Error + Send + Sync>> {
        Ok(self
            .map
            .lock()
            .map_err(|e| format!("audit lock poisoned: {e}"))?
            .get(audit_id)
            .cloned())
    }
}
