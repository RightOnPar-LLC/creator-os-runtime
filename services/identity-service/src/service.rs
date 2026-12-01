//! Identity logic: tenants, per-tenant keys, approve-and-mint.
//!
//! A key is minted by generating 32 random bytes, base64url-encoding them
//! behind the `mesh_` prefix, and storing ONLY the SHA-256 hash in
//! Postgres. The value is returned exactly once, at mint time, over NATS.
//! It is never written to a file, a log, or a repo. Receipts carry only
//! the fingerprint (first 16 hex chars of the hash).

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::store::{IdentityStore, StoredKey};

pub const SUBJECT_TENANT_CREATE: &str = "mesh.identity.tenant.create";
pub const SUBJECT_TENANT_GET: &str = "mesh.identity.tenant.get";
pub const SUBJECT_KEY_MINT: &str = "mesh.identity.key.mint";
pub const SUBJECT_KEY_REVOKE: &str = "mesh.identity.key.revoke";
pub const SUBJECT_KEY_VERIFY: &str = "mesh.identity.key.verify";
pub const SUBJECT_HEALTH: &str = "mesh.identity.health";
pub const QUEUE_GROUP: &str = "comms-identity-service";

pub const KEY_PREFIX: &str = "mesh_";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Tenant {
    pub tenant_id: String,
    pub name: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TenantCreateRequest {
    pub tenant_id: Option<String>,
    pub name: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TenantGetRequest {
    pub tenant_id: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct KeyMintRequest {
    pub tenant_id: String,
    pub label: Option<String>,
}

/// What a mint returns: the value is present here exactly once. The
/// caller is responsible for holding it in memory and discarding it.
#[derive(Debug, Clone, Serialize)]
pub struct MintedKey {
    pub key_id: String,
    pub tenant_id: String,
    pub fingerprint: String,
    pub label: String,
    pub key: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct KeyRevokeRequest {
    pub key_id: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct KeyVerifyRequest {
    pub key: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct VerifiedKey {
    pub tenant_id: String,
    pub key_id: String,
    pub fingerprint: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServiceError {
    BadRequest(String),
    NotFound,
    Exists,
    Unauthorized,
    Store(String),
}

impl ServiceError {
    pub fn code(&self) -> &'static str {
        match self {
            ServiceError::BadRequest(_) => "bad_request",
            ServiceError::NotFound => "not_found",
            ServiceError::Exists => "exists",
            ServiceError::Unauthorized => "unauthorized",
            ServiceError::Store(_) => "internal",
        }
    }
}

impl std::fmt::Display for ServiceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ServiceError::BadRequest(d) => write!(f, "bad request: {d}"),
            ServiceError::NotFound => write!(f, "not found"),
            ServiceError::Exists => write!(f, "already exists"),
            ServiceError::Unauthorized => write!(f, "unauthorized"),
            ServiceError::Store(d) => write!(f, "store error: {d}"),
        }
    }
}

impl std::error::Error for ServiceError {}

/// Tenant ids are `[A-Za-z0-9_-]`, 1..64 chars — the same rule the Data
/// Service enforces, so a tenant id is valid everywhere it is used.
pub fn validate_tenant_id(tenant_id: &str) -> Result<(), ServiceError> {
    if tenant_id.is_empty() || tenant_id.len() > 64 {
        return Err(ServiceError::BadRequest(
            "tenant_id must be 1..64 chars".to_string(),
        ));
    }
    if !tenant_id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(ServiceError::BadRequest(
            "tenant_id must be [A-Za-z0-9_-]".to_string(),
        ));
    }
    Ok(())
}

fn validate_short_text(field: &str, value: &str, max: usize) -> Result<(), ServiceError> {
    if value.len() > max {
        return Err(ServiceError::BadRequest(format!(
            "{field} must be at most {max} chars"
        )));
    }
    Ok(())
}

/// Generate a fresh key value: `mesh_` + base64url (no padding) of 32
/// random bytes. 256 bits of entropy; the value is never persisted.
pub fn generate_key_value() -> String {
    use base64::Engine;
    use rand::RngCore;
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    format!(
        "{KEY_PREFIX}{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
    )
}

/// SHA-256 hex of the key value — the only form ever stored.
pub fn key_hash(key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(key.as_bytes());
    let digest = hasher.finalize();
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// Fingerprint: first 16 hex chars of the hash. This is the only
/// key-derived value that may appear in a receipt or a log.
pub fn fingerprint_of(hash: &str) -> String {
    hash.chars().take(16).collect()
}

pub struct IdentityService<S: IdentityStore> {
    store: S,
}

impl<S: IdentityStore> IdentityService<S> {
    pub fn new(store: S) -> Self {
        Self { store }
    }

    pub async fn create_tenant(
        &self,
        req: TenantCreateRequest,
    ) -> Result<Tenant, ServiceError> {
        let tenant_id = match req.tenant_id {
            Some(id) => {
                validate_tenant_id(&id)?;
                id
            }
            None => format!("tenant-{}", Uuid::new_v4().simple().to_string()[..8].to_string()),
        };
        let name = req.name.unwrap_or_default();
        validate_short_text("name", &name, 128)?;
        let tenant = Tenant {
            tenant_id,
            name,
            created_at: Utc::now(),
        };
        self.store
            .create_tenant(&tenant)
            .await
            .map_err(|e| match e {
                crate::store::StoreError::Exists => ServiceError::Exists,
                other => ServiceError::Store(other.to_string()),
            })?;
        Ok(tenant)
    }

    pub async fn get_tenant(&self, tenant_id: &str) -> Result<Tenant, ServiceError> {
        validate_tenant_id(tenant_id)?;
        self.store
            .get_tenant(tenant_id)
            .await
            .map_err(|e| ServiceError::Store(e.to_string()))?
            .ok_or(ServiceError::NotFound)
    }

    /// Mint a key for an existing tenant. The returned value is the only
    /// copy in existence; the store holds just the hash.
    pub async fn mint_key(&self, req: KeyMintRequest) -> Result<MintedKey, ServiceError> {
        validate_tenant_id(&req.tenant_id)?;
        let label = req.label.unwrap_or_default();
        validate_short_text("label", &label, 128)?;
        // The tenant must exist — a key for a phantom tenant is a hole.
        self.store
            .get_tenant(&req.tenant_id)
            .await
            .map_err(|e| ServiceError::Store(e.to_string()))?
            .ok_or(ServiceError::NotFound)?;
        let value = generate_key_value();
        let hash = key_hash(&value);
        let stored = StoredKey {
            key_id: Uuid::new_v4().to_string(),
            tenant_id: req.tenant_id.clone(),
            key_hash: hash.clone(),
            fingerprint: fingerprint_of(&hash),
            label: label.clone(),
            created_at: Utc::now(),
            revoked_at: None,
        };
        self.store
            .insert_key(&stored)
            .await
            .map_err(|e| ServiceError::Store(e.to_string()))?;
        Ok(MintedKey {
            key_id: stored.key_id,
            tenant_id: stored.tenant_id,
            fingerprint: stored.fingerprint,
            label,
            key: value,
            created_at: stored.created_at,
        })
    }

    pub async fn revoke_key(&self, key_id: &str) -> Result<DateTime<Utc>, ServiceError> {
        let revoked_at = self
            .store
            .revoke_key(key_id)
            .await
            .map_err(|e| ServiceError::Store(e.to_string()))?
            .ok_or(ServiceError::NotFound)?;
        Ok(revoked_at)
    }

    /// Verify a presented key value. Returns the tenant it belongs to,
    /// or Unauthorized when the hash is unknown or the key is revoked.
    /// The presented value is hashed in memory and never stored or
    /// logged.
    pub async fn verify_key(&self, key: &str) -> Result<VerifiedKey, ServiceError> {
        if key.is_empty() || key.len() > 128 {
            return Err(ServiceError::Unauthorized);
        }
        let hash = key_hash(key);
        let stored = self
            .store
            .get_key_by_hash(&hash)
            .await
            .map_err(|e| ServiceError::Store(e.to_string()))?
            .ok_or(ServiceError::Unauthorized)?;
        if stored.revoked_at.is_some() {
            return Err(ServiceError::Unauthorized);
        }
        Ok(VerifiedKey {
            tenant_id: stored.tenant_id,
            key_id: stored.key_id,
            fingerprint: stored.fingerprint,
        })
    }

    pub async fn health(&self) -> Result<(), ServiceError> {
        self.store
            .health()
            .await
            .map_err(|e| ServiceError::Store(e.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::MemoryStore;

    fn svc() -> IdentityService<MemoryStore> {
        IdentityService::new(MemoryStore::new())
    }

    #[test]
    fn tenant_id_validation() {
        assert!(validate_tenant_id("tenant-a").is_ok());
        assert!(validate_tenant_id("a_b-1").is_ok());
        assert!(validate_tenant_id("").is_err());
        assert!(validate_tenant_id("has space").is_err());
        assert!(validate_tenant_id("has/slash").is_err());
        assert!(validate_tenant_id(&"x".repeat(65)).is_err());
    }

    #[test]
    fn key_value_shape_and_hash() {
        let v = generate_key_value();
        assert!(v.starts_with(KEY_PREFIX));
        assert_eq!(v.len(), KEY_PREFIX.len() + 43);
        let h = key_hash(&v);
        assert_eq!(h.len(), 64);
        assert!(h.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(fingerprint_of(&h), h[..16].to_string());
        // Same value, same hash; different value, different hash.
        assert_eq!(key_hash(&v), h);
        assert_ne!(key_hash(&generate_key_value()), h);
    }

    #[tokio::test]
    async fn mint_verify_revoke_round_trip() {
        let s = svc();
        s.create_tenant(TenantCreateRequest {
            tenant_id: Some("alpha".to_string()),
            name: Some("Alpha".to_string()),
        })
        .await
        .unwrap();
        let minted = s
            .mint_key(KeyMintRequest {
                tenant_id: "alpha".to_string(),
                label: Some("test".to_string()),
            })
            .await
            .unwrap();
        // Fingerprint in the receipt is the hash prefix, never the value.
        assert_eq!(minted.fingerprint, key_hash(&minted.key)[..16]);
        let verified = s.verify_key(&minted.key).await.unwrap();
        assert_eq!(verified.tenant_id, "alpha");
        assert_eq!(verified.key_id, minted.key_id);
        assert_eq!(verified.fingerprint, minted.fingerprint);
        // Wrong value does not verify.
        assert!(matches!(
            s.verify_key("mesh_bogus").await,
            Err(ServiceError::Unauthorized)
        ));
        // Revoke, then the same value stops verifying.
        s.revoke_key(&minted.key_id).await.unwrap();
        assert!(matches!(
            s.verify_key(&minted.key).await,
            Err(ServiceError::Unauthorized)
        ));
        // Revoking twice is a not-found (already revoked).
        assert!(matches!(
            s.revoke_key(&minted.key_id).await,
            Err(ServiceError::NotFound)
        ));
    }

    #[tokio::test]
    async fn mint_for_missing_tenant_is_not_found() {
        let s = svc();
        assert!(matches!(
            s.mint_key(KeyMintRequest {
                tenant_id: "ghost".to_string(),
                label: None,
            })
            .await,
            Err(ServiceError::NotFound)
        ));
    }

    #[tokio::test]
    async fn duplicate_tenant_is_exists() {
        let s = svc();
        let req = TenantCreateRequest {
            tenant_id: Some("dup".to_string()),
            name: None,
        };
        s.create_tenant(req.clone()).await.unwrap();
        assert!(matches!(
            s.create_tenant(req).await,
            Err(ServiceError::Exists)
        ));
        assert!(matches!(
            s.get_tenant("nope").await,
            Err(ServiceError::NotFound)
        ));
    }

    #[tokio::test]
    async fn auto_tenant_id_is_generated() {
        let s = svc();
        let t = s
            .create_tenant(TenantCreateRequest {
                tenant_id: None,
                name: None,
            })
            .await
            .unwrap();
        assert!(t.tenant_id.starts_with("tenant-"));
        assert!(validate_tenant_id(&t.tenant_id).is_ok());
    }
}
