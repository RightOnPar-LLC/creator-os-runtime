//! MCP Capability Gateway: tool router + policy + audit in front of the
//! existing MCP servers.
//!
//! One gateway subject namespace: `mesh.mcp.call` request/reply.
//! Policy = allow-list per tenant per server. Every call is audited
//! (receipt per call, same shape as the platform receipts): the audit
//! record lands in the `MESH_AUDIT` KV bucket and on the
//! `mesh.mcp.audit` event subject, retrievable via `mesh.mcp.audit.get`.
//!
//! Upstream protocol: MCP Streamable HTTP — POST `initialize`, then
//! POST `tools/call` as JSON-RPC 2.0. The market server answers
//! statelessly (no session header needed, proved live). The memory and
//! DevDesk servers require a Bearer credential the agent does not hold:
//! memory needs `MEMORY_MCP_TOKEN` (lives in the model-router's
//! Cloudflare env, not on this VM) and DevDesk needs a mesh key minted
//! via the estate's approve-and-mint flow (Dw's tap). The gateway
//! reports that honestly as `upstream_auth_required` and never calls
//! upstream without the credential — it does not fake the call with a
//! local stub.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::error::Error;

pub const SUBJECT_CALL: &str = "mesh.mcp.call";
pub const SUBJECT_AUDIT_GET: &str = "mesh.mcp.audit.get";
pub const EVENT_AUDIT: &str = "mesh.mcp.audit";
pub const QUEUE_GROUP: &str = "comms-agent-media";
pub const AUDIT_BUCKET: &str = "MESH_AUDIT";

/// One audited gateway call.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditRecord {
    pub audit_id: String,
    pub ts: DateTime<Utc>,
    pub tenant_id: String,
    pub server: String,
    pub tool: String,
    /// Short, safe summary of the arguments (keys only, no values that
    /// could carry a secret).
    pub argument_keys: Vec<String>,
    pub allowed: bool,
    pub decision: String,
    pub upstream_status: Option<String>,
    pub result_summary: Option<String>,
    pub error: Option<String>,
    pub ms: u64,
}

/// What the gateway may call, per tenant. The default tenant may only
/// discover public capabilities on the market server. Nothing is
/// allow-listed on memory or DevDesk until a credential exists for
/// them (see the module docs) — and even then the allow-list, not the
/// credential, decides.
pub fn default_policy() -> HashMap<String, HashMap<String, Vec<String>>> {
    let mut tenants = HashMap::new();
    let mut default = HashMap::new();
    default.insert("market".to_string(), vec!["mesh_discover".to_string()]);
    default.insert("memory".to_string(), vec![]);
    default.insert("devdesk".to_string(), vec![]);
    tenants.insert("default".to_string(), default.clone());
    tenants.insert("receipt".to_string(), default);
    tenants
}

/// A configured upstream MCP server.
#[derive(Debug, Clone)]
pub struct UpstreamServer {
    pub name: &'static str,
    pub url: String,
    /// Env var holding the Bearer token, if the server needs one.
    pub token_env: Option<&'static str>,
    /// Human-readable note on where the credential comes from.
    pub credential_note: Option<&'static str>,
}

pub fn upstream_servers() -> Vec<UpstreamServer> {
    vec![
        UpstreamServer {
            name: "market",
            url: "https://market.meshtool.ai/mcp".to_string(),
            token_env: None,
            credential_note: None,
        },
        UpstreamServer {
            name: "memory",
            url: "https://memory.meshtool.ai/mcp".to_string(),
            token_env: Some("MESH_MEMORY_MCP_TOKEN"),
            credential_note: Some(
                "MEMORY_MCP_TOKEN lives in the model-router Cloudflare env, not on this VM",
            ),
        },
        UpstreamServer {
            name: "devdesk",
            url: "https://devdesk.meshtool.ai/mcp".to_string(),
            token_env: Some("MESH_DEVDESK_KEY"),
            credential_note: Some(
                "DevDesk mesh key, minted via approve-and-mint (Dw's tap)",
            ),
        },
    ]
}

#[derive(Debug, Deserialize)]
pub struct McpCallRequest {
    pub server: String,
    pub tool: String,
    #[serde(default)]
    pub arguments: serde_json::Value,
    #[serde(default = "default_tenant")]
    pub tenant_id: String,
}

fn default_tenant() -> String {
    "default".to_string()
}

/// Pure policy decision: (allowed, decision code, detail).
/// No network happens here, so this is unit-testable.
pub fn decide(
    policy: &HashMap<String, HashMap<String, Vec<String>>>,
    servers: &[UpstreamServer],
    tenant_id: &str,
    server: &str,
    tool: &str,
    token_present: impl Fn(&str) -> bool,
) -> (bool, String, Option<String>) {
    let known = servers.iter().find(|s| s.name == server);
    let known = match known {
        Some(s) => s,
        None => {
            return (
                false,
                "unknown_server".to_string(),
                Some(format!("no upstream server named '{server}' is configured")),
            )
        }
    };
    if let Some(env) = known.token_env {
        if !token_present(env) {
            return (
                false,
                "upstream_auth_required".to_string(),
                Some(format!(
                    "server '{server}' needs a Bearer token ({}) and none is configured{}",
                    env,
                    known
                        .credential_note
                        .map(|n| format!(": {n}"))
                        .unwrap_or_default()
                )),
            );
        }
    }
    let allowed_tools = policy
        .get(tenant_id)
        .and_then(|t| t.get(server))
        .cloned()
        .unwrap_or_default();
    if !allowed_tools.iter().any(|t| t == tool) {
        return (
            false,
            "policy_denied".to_string(),
            Some(format!(
                "tool '{tool}' on server '{server}' is not on tenant '{tenant_id}' allow-list"
            )),
        );
    }
    (true, "allowed".to_string(), None)
}

/// Minimal MCP Streamable-HTTP client: initialize, then tools/call.
/// Returns the tool result's text content (joined).
pub async fn mcp_tools_call(
    http: &reqwest::Client,
    url: &str,
    token: Option<&str>,
    tool: &str,
    arguments: &serde_json::Value,
) -> Result<String, Box<dyn Error + Send + Sync>> {
    let mut init = http
        .post(url)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json, text/event-stream")
        .json(&serde_json::json!({
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26", "capabilities": {},
                "clientInfo": { "name": "comms-agent-media", "version": "0.1" }
            }
        }));
    if let Some(t) = token {
        init = init.bearer_auth(t);
    }
    let resp = init.send().await?;
    let status = resp.status();
    let body = resp.text().await?;
    if !status.is_success() {
        return Err(format!("MCP initialize failed: HTTP {status}: {}", truncate(&body, 300)).into());
    }
    let init_v: serde_json::Value = serde_json::from_str(&body)
        .map_err(|_| format!("MCP initialize reply was not JSON: {}", truncate(&body, 200)))?;
    if init_v.get("error").is_some() {
        return Err(format!(
            "MCP initialize error: {}",
            truncate(&init_v["error"].to_string(), 300)
        )
        .into());
    }

    let mut call = http
        .post(url)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json, text/event-stream")
        .json(&serde_json::json!({
            "jsonrpc": "2.0", "id": 2, "method": "tools/call",
            "params": { "name": tool, "arguments": arguments }
        }));
    if let Some(t) = token {
        call = call.bearer_auth(t);
    }
    let resp = call.send().await?;
    let status = resp.status();
    let body = resp.text().await?;
    if !status.is_success() {
        return Err(format!("MCP tools/call failed: HTTP {status}: {}", truncate(&body, 300)).into());
    }
    let v: serde_json::Value = serde_json::from_str(&body)
        .map_err(|_| format!("MCP tools/call reply was not JSON: {}", truncate(&body, 200)))?;
    if let Some(err) = v.get("error") {
        return Err(format!("MCP tools/call error: {}", truncate(&err.to_string(), 300)).into());
    }
    let result = v.get("result").cloned().unwrap_or(serde_json::Value::Null);
    if result
        .get("isError")
        .and_then(|b| b.as_bool())
        .unwrap_or(false)
    {
        let text = result_text(&result);
        return Err(format!("MCP tool returned isError: {}", truncate(&text, 300)).into());
    }
    Ok(result_text(&result))
}

/// Concatenate the `content[].text` parts of a tools/call result.
pub fn result_text(result: &serde_json::Value) -> String {
    let mut out = String::new();
    if let Some(content) = result.get("content").and_then(|c| c.as_array()) {
        for part in content {
            if let Some(t) = part.get("text").and_then(|t| t.as_str()) {
                if !out.is_empty() {
                    out.push('\n');
                }
                out.push_str(t);
            }
        }
    }
    out
}

fn truncate(s: &str, n: usize) -> String {
    if s.len() <= n {
        s.to_string()
    } else {
        format!("{}…", &s[..n])
    }
}

/// Summarize MCP result text for the audit record: the capability count
/// when the result parses as the mesh_discover shape, else byte length.
pub fn summarize_result(tool: &str, text: &str) -> String {
    if tool == "mesh_discover" {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(text) {
            if let Some(n) = v.get("count").and_then(|c| c.as_u64()) {
                return format!("mesh_discover count={n}");
            }
        }
    }
    format!("{} bytes of result text", text.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy() -> HashMap<String, HashMap<String, Vec<String>>> {
        default_policy()
    }

    #[test]
    fn market_discover_allowed_for_default_tenant() {
        let (ok, code, _) = decide(&policy(), &upstream_servers(), "default", "market", "mesh_discover", |_| false);
        assert!(ok);
        assert_eq!(code, "allowed");
    }

    #[test]
    fn non_allowlisted_tool_denied_without_upstream() {
        let (ok, code, detail) = decide(&policy(), &upstream_servers(), "default", "market", "mesh_signup", |_| false);
        assert!(!ok);
        assert_eq!(code, "policy_denied");
        assert!(detail.unwrap().contains("not on tenant"));
    }

    #[test]
    fn unknown_server_rejected() {
        let (ok, code, _) = decide(&policy(), &upstream_servers(), "default", "nope", "mesh_discover", |_| false);
        assert!(!ok);
        assert_eq!(code, "unknown_server");
    }

    #[test]
    fn memory_blocked_without_credential() {
        let (ok, code, detail) = decide(&policy(), &upstream_servers(), "default", "memory", "agent-memory", |_| false);
        assert!(!ok);
        assert_eq!(code, "upstream_auth_required");
        assert!(detail.unwrap().contains("MEMORY_MCP_TOKEN"));
    }

    #[test]
    fn memory_allowed_when_credential_present_but_tool_not_listed() {
        // Credential present -> the allow-list decides, and agent-memory
        // is not on it.
        let (ok, code, _) = decide(&policy(), &upstream_servers(), "default", "memory", "agent-memory", |_| true);
        assert!(!ok);
        assert_eq!(code, "policy_denied");
    }

    #[test]
    fn unknown_tenant_has_empty_allow_list() {
        let (ok, code, _) = decide(&policy(), &upstream_servers(), "tenant-b", "market", "mesh_discover", |_| false);
        assert!(!ok);
        assert_eq!(code, "policy_denied");
    }

    #[test]
    fn result_text_joins_content_parts() {
        let v = serde_json::json!({"content": [
            {"type": "text", "text": "hello"},
            {"type": "text", "text": "world"}
        ]});
        assert_eq!(result_text(&v), "hello\nworld");
    }

    #[test]
    fn summarize_discover_counts_capabilities() {
        let s = summarize_result("mesh_discover", r#"{"count": 40, "capabilities": []}"#);
        assert_eq!(s, "mesh_discover count=40");
    }
}
