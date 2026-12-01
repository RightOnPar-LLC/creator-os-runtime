//! Storage for the Identity Service: tenants + key hashes in Postgres.
//!
//! Only the SHA-256 hash of a key is ever persisted. The key value itself
//! never reaches this layer.

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use std::collections::HashMap;
use std::sync::Mutex as StdMutex;
use tokio::sync::Mutex as AsyncMutex;

use crate::service::Tenant;

#[derive(Debug, Clone)]
pub struct StoredKey {
    pub key_id: String,
    pub tenant_id: String,
    pub key_hash: String,
    pub fingerprint: String,
    pub label: String,
    pub created_at: DateTime<Utc>,
    pub revoked_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StoreError {
    Exists,
    Db(String),
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StoreError::Exists => write!(f, "already exists"),
            StoreError::Db(d) => write!(f, "db error: {d}"),
        }
    }
}

impl std::error::Error for StoreError {}

impl From<tokio_postgres::Error> for StoreError {
    fn from(e: tokio_postgres::Error) -> Self {
        // Postgres unique-violation (23505) means the tenant/key exists.
        if let Some(code) = e.code() {
            if code == &tokio_postgres::error::SqlState::UNIQUE_VIOLATION {
                return StoreError::Exists;
            }
        }
        StoreError::Db(e.to_string())
    }
}

#[async_trait]
pub trait IdentityStore: Send + Sync {
    async fn create_tenant(&self, tenant: &Tenant) -> Result<(), StoreError>;
    async fn get_tenant(&self, tenant_id: &str) -> Result<Option<Tenant>, StoreError>;
    async fn insert_key(&self, key: &StoredKey) -> Result<(), StoreError>;
    async fn get_key_by_hash(&self, hash: &str) -> Result<Option<StoredKey>, StoreError>;
    /// Revoke a live key. Returns the revocation time, or None when the
    /// key does not exist or is already revoked.
    async fn revoke_key(&self, key_id: &str) -> Result<Option<DateTime<Utc>>, StoreError>;
    async fn health(&self) -> Result<(), StoreError>;
}

/// Postgres backend: one `tokio-postgres` client behind a mutex. The
/// identity service is a low-rate registry, not a hot path.
pub struct PostgresStore {
    client: AsyncMutex<tokio_postgres::Client>,
}

impl PostgresStore {
    pub async fn connect(dsn: &str) -> Result<Self, StoreError> {
        let (client, connection) = tokio_postgres::connect(dsn, tokio_postgres::NoTls)
            .await
            .map_err(StoreError::from)?;
        tokio::spawn(async move {
            if let Err(e) = connection.await {
                eprintln!("[identity-service] postgres connection error: {e}");
            }
        });
        Ok(Self {
            client: AsyncMutex::new(client),
        })
    }

    /// Create the tenants + tenant_keys tables if they do not exist.
    pub async fn ensure_schema(&self) -> Result<(), StoreError> {
        let client = self.client.lock().await;
        client
            .batch_execute(include_str!("../schema.sql"))
            .await
            .map_err(StoreError::from)
    }
}

#[async_trait]
impl IdentityStore for PostgresStore {
    async fn create_tenant(&self, tenant: &Tenant) -> Result<(), StoreError> {
        let client = self.client.lock().await;
        client
            .execute(
                "INSERT INTO tenants (tenant_id, name, created_at) VALUES ($1, $2, $3)",
                &[&tenant.tenant_id, &tenant.name, &tenant.created_at],
            )
            .await?;
        Ok(())
    }

    async fn get_tenant(&self, tenant_id: &str) -> Result<Option<Tenant>, StoreError> {
        let client = self.client.lock().await;
        let row = client
            .query_opt(
                "SELECT tenant_id, name, created_at FROM tenants WHERE tenant_id = $1",
                &[&tenant_id],
            )
            .await?;
        Ok(row.map(|r| Tenant {
            tenant_id: r.get(0),
            name: r.get(1),
            created_at: r.get(2),
        }))
    }

    async fn insert_key(&self, key: &StoredKey) -> Result<(), StoreError> {
        let client = self.client.lock().await;
        client
            .execute(
                "INSERT INTO tenant_keys (key_id, tenant_id, key_hash, fingerprint, label, created_at) \
                 VALUES ($1, $2, $3, $4, $5, $6)",
                &[
                    &key.key_id,
                    &key.tenant_id,
                    &key.key_hash,
                    &key.fingerprint,
                    &key.label,
                    &key.created_at,
                ],
            )
            .await?;
        Ok(())
    }

    async fn get_key_by_hash(&self, hash: &str) -> Result<Option<StoredKey>, StoreError> {
        let client = self.client.lock().await;
        let row = client
            .query_opt(
                "SELECT key_id, tenant_id, key_hash, fingerprint, label, created_at, revoked_at \
                 FROM tenant_keys WHERE key_hash = $1",
                &[&hash],
            )
            .await?;
        Ok(row.map(|r| StoredKey {
            key_id: r.get(0),
            tenant_id: r.get(1),
            key_hash: r.get(2),
            fingerprint: r.get(3),
            label: r.get(4),
            created_at: r.get(5),
            revoked_at: r.get(6),
        }))
    }

    async fn revoke_key(&self, key_id: &str) -> Result<Option<DateTime<Utc>>, StoreError> {
        let client = self.client.lock().await;
        let now = Utc::now();
        let row = client
            .query_opt(
                "UPDATE tenant_keys SET revoked_at = $2 WHERE key_id = $1 AND revoked_at IS NULL \
                 RETURNING revoked_at",
                &[&key_id, &now],
            )
            .await?;
        Ok(row.map(|r| r.get(0)))
    }

    async fn health(&self) -> Result<(), StoreError> {
        let client = self.client.lock().await;
        client
            .query_one("SELECT 1", &[])
            .await
            .map_err(StoreError::from)?;
        Ok(())
    }
}

/// In-memory store for unit tests (no Postgres, no NATS).
#[cfg(test)]
pub struct MemoryStore {
    tenants: StdMutex<HashMap<String, Tenant>>,
    keys: StdMutex<HashMap<String, StoredKey>>,
}

#[cfg(test)]
impl MemoryStore {
    pub fn new() -> Self {
        Self {
            tenants: StdMutex::new(HashMap::new()),
            keys: StdMutex::new(HashMap::new()),
        }
    }
}

#[cfg(test)]
impl Default for MemoryStore {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
#[async_trait]
impl IdentityStore for MemoryStore {
    async fn create_tenant(&self, tenant: &Tenant) -> Result<(), StoreError> {
        let mut map = self.tenants.lock().unwrap();
        if map.contains_key(&tenant.tenant_id) {
            return Err(StoreError::Exists);
        }
        map.insert(tenant.tenant_id.clone(), tenant.clone());
        Ok(())
    }

    async fn get_tenant(&self, tenant_id: &str) -> Result<Option<Tenant>, StoreError> {
        Ok(self.tenants.lock().unwrap().get(tenant_id).cloned())
    }

    async fn insert_key(&self, key: &StoredKey) -> Result<(), StoreError> {
        let mut map = self.keys.lock().unwrap();
        if map.values().any(|k| k.key_hash == key.key_hash) {
            return Err(StoreError::Exists);
        }
        map.insert(key.key_id.clone(), key.clone());
        Ok(())
    }

    async fn get_key_by_hash(&self, hash: &str) -> Result<Option<StoredKey>, StoreError> {
        Ok(self
            .keys
            .lock()
            .unwrap()
            .values()
            .find(|k| k.key_hash == hash)
            .cloned())
    }

    async fn revoke_key(&self, key_id: &str) -> Result<Option<DateTime<Utc>>, StoreError> {
        let mut map = self.keys.lock().unwrap();
        let now = Utc::now();
        match map.get_mut(key_id) {
            Some(k) if k.revoked_at.is_none() => {
                k.revoked_at = Some(now);
                Ok(Some(now))
            }
            _ => Ok(None),
        }
    }

    async fn health(&self) -> Result<(), StoreError> {
        Ok(())
    }
}
