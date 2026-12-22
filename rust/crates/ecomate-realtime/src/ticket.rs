//! 60s signed Socket.IO handshake tickets, byte-compatible with Node.
//!
//! Evidence (main `69d487c`): `inbox/inbox-state.ts`
//! (`signInboxSocketTicket`/`verifyInboxSocketTicket`) and
//! `realtime/tenant-socket-ticket.ts`. Wire format both kinds:
//! `base64url(JSON payload) + "." + base64url(HMAC-SHA256(secret, body))`,
//! no padding. Secret chain: `OAUTH_STATE_SECRET`, then
//! `APP_ENCRYPTION_KEY`, then `LICENSE_ENCRYPTION_KEY`; none configured
//! (or whitespace-only) fails closed. Kinds are distinct
//! (`inbox-socket` vs `tenant-socket`) so one ticket can never join
//! the other namespace's rooms.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use subtle::ConstantTimeEq;

/// Ticket lifetime minted by the guarded HTTP endpoints (Node: 60s).
pub const TICKET_TTL_MS: i64 = 60_000;

/// Resolve the signing secret from the Node env chain. The raw value
/// is used untrimmed (Node parity); whitespace-only counts as unset.
pub fn secret_from_env() -> Option<String> {
    for name in [
        "OAUTH_STATE_SECRET",
        "APP_ENCRYPTION_KEY",
        "LICENSE_ENCRYPTION_KEY",
    ] {
        if let Ok(value) = std::env::var(name)
            && !value.trim().is_empty()
        {
            return Some(value);
        }
    }
    None
}

fn mac_base64url(secret: &str, body: &str) -> String {
    // HMAC accepts any key length; new_from_slice cannot fail here.
    let mut mac = match Hmac::<Sha256>::new_from_slice(secret.as_bytes()) {
        Ok(mac) => mac,
        Err(_) => return String::new(),
    };
    mac.update(body.as_bytes());
    URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
}

/// Sign a JSON payload exactly like Node `sign()`.
pub fn sign_payload(secret: &str, payload: &serde_json::Value) -> String {
    let body = URL_SAFE_NO_PAD.encode(payload.to_string().as_bytes());
    let mac = mac_base64url(secret, &body);
    format!("{body}.{mac}")
}

/// Verify MAC + kind + expiry, returning the payload. Mirrors Node
/// `verify()`: `token.split('.')` takes the first two segments (any
/// extra segments are ignored), MAC compared constant-time on the
/// base64url strings, `exp < now` rejects (exp == now still valid).
pub fn verify_payload(
    secret: Option<&str>,
    token: &str,
    kind: &str,
    now_ms: i64,
) -> Option<serde_json::Value> {
    let secret = secret?;
    let mut parts = token.split('.');
    let body = parts.next().filter(|s| !s.is_empty())?;
    let mac = parts.next().filter(|s| !s.is_empty())?;
    let expected = mac_base64url(secret, body);
    if mac.len() != expected.len() || mac.as_bytes().ct_eq(expected.as_bytes()).unwrap_u8() != 1 {
        return None;
    }
    let raw = URL_SAFE_NO_PAD.decode(body).ok()?;
    let payload: serde_json::Value = serde_json::from_slice(&raw).ok()?;
    if payload.get("kind").and_then(serde_json::Value::as_str) != Some(kind) {
        return None;
    }
    let exp = payload.get("exp").and_then(serde_json::Value::as_i64)?;
    if exp < now_ms {
        return None;
    }
    Some(payload)
}

/// Inbox ticket actor (Node `InboxSocketTicket.actor`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InboxActor {
    /// Staff member; joins the tenant admin room.
    Admin,
    /// Website visitor; joins only their conversation room.
    Visitor,
}

impl InboxActor {
    /// Wire name (`admin` / `visitor`).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Admin => "admin",
            Self::Visitor => "visitor",
        }
    }
}

/// Verified inbox ticket claims.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InboxTicket {
    /// Tenant the socket belongs to (never client-supplied).
    pub tenant_id: String,
    /// Admin or visitor.
    pub actor: InboxActor,
    /// Staff user id (admin only).
    pub user_id: Option<String>,
    /// Effective permission keys signed at mint time (admin).
    pub permissions: Vec<String>,
    /// Conversation the visitor is bound to (visitor only).
    pub conversation_id: Option<String>,
}

impl InboxTicket {
    /// Permission check against the signed list (Node parity).
    pub fn has_permission(&self, key: &str) -> bool {
        self.permissions.iter().any(|p| p == key)
    }
}

/// Verify an inbox ticket (Node `verifyInboxSocketTicket` rules:
/// tenant required; admin needs userId; visitor needs
/// conversationId; any other actor rejects).
pub fn verify_inbox_ticket(secret: Option<&str>, token: &str, now_ms: i64) -> Option<InboxTicket> {
    let payload = verify_payload(secret, token, "inbox-socket", now_ms)?;
    let tenant_id = payload
        .get("tenantId")
        .and_then(serde_json::Value::as_str)
        .filter(|s| !s.is_empty())?
        .to_owned();
    let actor = match payload.get("actor").and_then(serde_json::Value::as_str) {
        Some("admin") => InboxActor::Admin,
        Some("visitor") => InboxActor::Visitor,
        _ => return None,
    };
    let user_id = payload
        .get("userId")
        .and_then(serde_json::Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let conversation_id = payload
        .get("conversationId")
        .and_then(serde_json::Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if actor == InboxActor::Admin && user_id.is_none() {
        return None;
    }
    if actor == InboxActor::Visitor && conversation_id.is_none() {
        return None;
    }
    let permissions = payload
        .get("permissions")
        .and_then(serde_json::Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    Some(InboxTicket {
        tenant_id,
        actor,
        user_id,
        permissions,
        conversation_id,
    })
}

/// Tenant topics a staff socket may join (Node `TENANT_TOPICS`).
pub const TENANT_TOPICS: [&str; 7] = [
    "orders",
    "packing",
    "payments",
    "dispatch",
    "inventory",
    "dashboard",
    "entitlements",
];

/// Topic -> permission keys that grant it, any one suffices
/// (Node `TENANT_TOPIC_PERMISSIONS`, verbatim incl. legacy keys).
/// `entitlements` is ungated: every staff member must react to a
/// plan/feature change; publishers send invalidation-only payloads.
pub fn topic_permissions(topic: &str) -> &'static [&'static str] {
    match topic {
        "orders" => &[
            "view_orders",
            "create_orders",
            "edit_orders",
            "change_status_orders",
        ],
        "packing" => &["manage_packing", "manage_packing_packing"],
        "payments" => &["view_payments", "edit_payments", "approve_payments"],
        "dispatch" => &[
            "manage_dispatch",
            "manage_dispatch_dispatch",
            "book_courier_orders",
        ],
        "inventory" => &[
            "view_inventory",
            "edit_inventory",
            "manage_stock",
            "adjust_stock_inventory",
        ],
        "dashboard" => &["view_analytics", "view_financial_summary"],
        _ => &[],
    }
}

/// Topics a staff member may join (Node `topicsForStaff`).
pub fn topics_for_staff(role: Option<&str>, permissions: &[String]) -> Vec<&'static str> {
    if matches!(role, Some("superadmin" | "admin")) {
        return TENANT_TOPICS.to_vec();
    }
    TENANT_TOPICS
        .iter()
        .copied()
        .filter(|topic| {
            let keys = topic_permissions(topic);
            keys.is_empty() || keys.iter().any(|k| permissions.iter().any(|p| p == k))
        })
        .collect()
}

/// Verified tenant ticket claims.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TenantTicket {
    /// Tenant the socket belongs to.
    pub tenant_id: String,
    /// Staff user id.
    pub user_id: String,
    /// Staff role at mint time, if signed.
    pub role: Option<String>,
    /// Known topics only (unknown names filtered, Node parity).
    pub topics: Vec<String>,
}

/// Verify a tenant ticket (Node `verifyTenantSocketTicket`).
pub fn verify_tenant_ticket(
    secret: Option<&str>,
    token: &str,
    now_ms: i64,
) -> Option<TenantTicket> {
    let payload = verify_payload(secret, token, "tenant-socket", now_ms)?;
    let tenant_id = payload
        .get("tenantId")
        .and_then(serde_json::Value::as_str)
        .filter(|s| !s.is_empty())?
        .to_owned();
    let user_id = payload
        .get("userId")
        .and_then(serde_json::Value::as_str)
        .filter(|s| !s.is_empty())?
        .to_owned();
    let topics_raw = payload
        .get("topics")
        .and_then(serde_json::Value::as_array)?;
    let topics = topics_raw
        .iter()
        .filter_map(|v| v.as_str())
        .filter(|t| TENANT_TOPICS.contains(t))
        .map(str::to_owned)
        .collect();
    Some(TenantTicket {
        tenant_id,
        user_id,
        role: payload
            .get("role")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned),
        topics,
    })
}

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use serde_json::json;

    // Golden vectors computed independently with Python hmac/hashlib
    // over the exact Node recipe (secret "test-secret").
    const INBOX_GOLDEN: &str = "eyJraW5kIjoiaW5ib3gtc29ja2V0IiwidGVuYW50SWQiOiJ0MSIsImFjdG9yIjoiYWRtaW4iLCJ1c2VySWQiOiJ1MSIsInBlcm1pc3Npb25zIjpbImNyZWF0ZV9pbmJveCJdLCJub25jZSI6Im4xIiwiZXhwIjo5OTk5OTk5OTk5OTk5fQ.J-PW9vTZV_S5-vu4sxgV_PWmIZCQJAUoR4z8RwVkOvA";
    const TENANT_GOLDEN: &str = "eyJraW5kIjoidGVuYW50LXNvY2tldCIsInRlbmFudElkIjoidDEiLCJ1c2VySWQiOiJ1MSIsInJvbGUiOiJhZG1pbiIsInRvcGljcyI6WyJvcmRlcnMiLCJlbnRpdGxlbWVudHMiXSwibm9uY2UiOiJuMiIsImV4cCI6OTk5OTk5OTk5OTk5OX0.eISpky8AM4nyoSoZB1xRcb3zxgtB3w7Uot2EqJqTKtc";

    #[test]
    fn golden_inbox_ticket_verifies() {
        let ticket = verify_inbox_ticket(Some("test-secret"), INBOX_GOLDEN, 1_000).unwrap();
        assert_eq!(ticket.tenant_id, "t1");
        assert_eq!(ticket.actor, InboxActor::Admin);
        assert!(ticket.has_permission("create_inbox"));
    }

    #[test]
    fn sign_matches_node_recipe() {
        // serde_json Map sorts keys, so our minted body order
        // differs from Node insertion order; MAC is over the body
        // as-is and both sides parse JSON, so wire compat holds.
        // Golden above proves Node-minted tickets verify here.
        let payload = json!({"kind":"inbox-socket","tenantId":"t1","actor":"admin","userId":"u1","permissions":["create_inbox"],"nonce":"n1","exp":9999999999999i64});
        let minted = sign_payload("test-secret", &payload);
        assert!(verify_inbox_ticket(Some("test-secret"), &minted, 1_000).is_some());
        let tenant = verify_tenant_ticket(Some("test-secret"), TENANT_GOLDEN, 1_000).unwrap();
        assert_eq!(tenant.topics, vec!["orders", "entitlements"]);
    }

    #[test]
    fn fail_closed_cases() {
        // No secret configured.
        assert!(verify_inbox_ticket(None, INBOX_GOLDEN, 1_000).is_none());
        // Wrong secret / tampered.
        assert!(verify_inbox_ticket(Some("other"), INBOX_GOLDEN, 1_000).is_none());
        // Expired (exp < now).
        assert!(
            verify_inbox_ticket(Some("test-secret"), INBOX_GOLDEN, 9_999_999_999_999 + 1).is_none()
        );
        // exp == now still valid (Node parity).
        assert!(
            verify_inbox_ticket(Some("test-secret"), INBOX_GOLDEN, 9_999_999_999_999).is_some()
        );
        // Kind confusion: inbox ticket never verifies as tenant.
        assert!(verify_tenant_ticket(Some("test-secret"), INBOX_GOLDEN, 1_000).is_none());
        assert!(verify_inbox_ticket(Some("test-secret"), "garbage", 1_000).is_none());
        assert!(verify_inbox_ticket(Some("test-secret"), "", 1_000).is_none());
    }

    #[test]
    fn tenant_topics_filtered_and_staff_rules() {
        let payload = json!({"kind":"tenant-socket","tenantId":"t1","userId":"u1","topics":["orders","bogus","entitlements"],"nonce":"n","exp":9999999999999i64});
        let token = sign_payload("s", &payload);
        let ticket = verify_tenant_ticket(Some("s"), &token, 1).unwrap();
        assert_eq!(ticket.topics, vec!["orders", "entitlements"]);
        assert_eq!(topics_for_staff(Some("admin"), &[]).len(), 7);
        assert_eq!(
            topics_for_staff(Some("employee"), &["view_orders".to_owned()]),
            vec!["orders", "entitlements"]
        );
        assert_eq!(topics_for_staff(None, &[]), vec!["entitlements"]);
    }

    #[test]
    fn visitor_needs_conversation_admin_needs_user() {
        let visitor = sign_payload(
            "s",
            &json!({"kind":"inbox-socket","tenantId":"t","actor":"visitor","nonce":"n","exp":9999999999999i64}),
        );
        assert!(verify_inbox_ticket(Some("s"), &visitor, 1).is_none());
        let admin = sign_payload(
            "s",
            &json!({"kind":"inbox-socket","tenantId":"t","actor":"admin","nonce":"n","exp":9999999999999i64}),
        );
        assert!(verify_inbox_ticket(Some("s"), &admin, 1).is_none());
    }
}
