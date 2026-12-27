//! Central AuditLog write path (console cycle 2/3 root fix):
//! operator mutations previously ran through `state.write` with a
//! purpose string that only reached the external audit sink — no
//! "AuditLog" row was ever inserted, so /api/audit and tenant
//! Activity froze at the last Node-written row. `PlatformState`
//! now records one row inside the same tx as every successful
//! operator write; tenant-scoped call sites pass tenant/entity
//! via `write_audited` so Activity (tenantId filter) sees them.

use serde_json::{Value, json};
use sqlx::PgConnection;

use crate::error::ApiError;
use crate::rowjson::{db_err, new_id};

/// One audit event beyond the purpose string.
#[derive(Debug, Clone, Default)]
pub struct AuditEvent {
    pub tenant_id: Option<String>,
    pub entity: Option<String>,
    pub entity_id: Option<String>,
    pub after: Option<Value>,
    /// Session display identity, stamped by PlatformState so the
    /// Actor column never degrades to System/hash when the central
    /// user has no mirrored PlatformUser row to join.
    pub actor_name: Option<String>,
    pub actor_email: Option<String>,
}

impl AuditEvent {
    pub fn tenant(
        tenant_id: impl Into<String>,
        entity: &str,
        entity_id: impl Into<String>,
    ) -> Self {
        Self {
            tenant_id: Some(tenant_id.into()),
            entity: Some(entity.to_string()),
            entity_id: Some(entity_id.into()),
            after: None,
            actor_name: None,
            actor_email: None,
        }
    }
    pub fn entity(entity: &str, entity_id: impl Into<String>) -> Self {
        Self {
            entity: Some(entity.to_string()),
            entity_id: Some(entity_id.into()),
            ..Self::default()
        }
    }
    pub fn with_after(mut self, after: Value) -> Self {
        self.after = Some(after);
        self
    }
}

/// Entity label from the purpose prefix (console grouping).
pub fn entity_for_purpose(purpose: &str) -> &'static str {
    let head = purpose.split(['.', '-']).next().unwrap_or("");
    match head {
        "tenants" | "tenant" => "Tenant",
        "billing" => "Invoice",
        "pricing" => "Pricing",
        "plans" | "plan" => "Plan",
        "features" | "feature" => "Feature",
        "settings" => "PlatformSetting",
        "users" | "user" => "PlatformUser",
        "blog" => "BlogPost",
        "case" => "CaseStudy",
        "client" => "ClientReview",
        "landing" => "LandingContent",
        "media" => "MediaAsset",
        "leads" | "lead" => "Lead",
        "jobs" | "job" => "Job",
        "usage" => "Usage",
        "domains" | "domain" => "TenantDomain",
        "auth" => "PlatformUser",
        "balances" => "Balance",
        "ad" => "AdDispatch",
        _ => "Platform",
    }
}

/// Human label for an action string. Never singularises by
/// chopping a trailing "s" off words like "status" (the console
/// "Tenant Statu" typo came from exactly that in the FE).
pub fn action_label(action: &str) -> String {
    let mut words: Vec<String> = Vec::new();
    for raw in action.split(['.', '_', '-', ' ']).filter(|w| !w.is_empty()) {
        // camelCase split.
        let mut cur = String::new();
        for ch in raw.chars() {
            if ch.is_ascii_uppercase() && !cur.is_empty() {
                words.push(cur.clone());
                cur.clear();
            }
            cur.push(ch);
        }
        if !cur.is_empty() {
            words.push(cur);
        }
    }
    words
        .iter()
        .map(|w| {
            let lower = w.to_lowercase();
            match lower.as_str() {
                "tenants" => "Tenant".to_string(),
                "sms" => "SMS".to_string(),
                "api" => "API".to_string(),
                "tls" => "TLS".to_string(),
                "mfa" => "MFA".to_string(),
                _ => {
                    let mut chars = lower.chars();
                    match chars.next() {
                        Some(first) => first.to_ascii_uppercase().to_string() + chars.as_str(),
                        None => String::new(),
                    }
                }
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Purposes that are reads/guards inside a write tx, or dry runs:
/// not mutations, no audit row.
pub fn is_auditable(purpose: &str) -> bool {
    !purpose.ends_with(".read")
        && !purpose.ends_with(".guard")
        && !purpose.ends_with(".prepare")
        && !purpose.contains("dry-run")
        && !purpose.contains("heartbeat")
        // Machine chatter, not operator mutations: external-store
        // sync reports and pricing basket fetch-records flooded
        // the log and buried real actions (cycle-console-14).
        && !purpose.contains("sync-report")
        && !purpose.contains("basket.fetch")
}

/// Insert one AuditLog row in the caller's tx. actorType label is
/// resolved from pg_enum (PLATFORM_USER / OPERATOR / USER / ADMIN
/// preferred, SYSTEM fallback) so an enum-label guess can never
/// fail every write. createdAt uses the column default (existing
/// inserts omit it too).
pub async fn record(
    conn: &mut PgConnection,
    actor_id: &str,
    action: &str,
    event: &AuditEvent,
) -> Result<(), ApiError> {
    let labels: Vec<String> = sqlx::query_scalar(
        "SELECT e.enumlabel FROM pg_enum e \
         JOIN pg_type t ON t.oid = e.enumtypid \
         WHERE t.typname = 'AuditActorType' ORDER BY e.enumsortorder",
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let actor_type = [
        "PLATFORM_USER",
        "OPERATOR",
        "PLATFORM",
        "USER",
        "ADMIN",
        "SYSTEM",
    ]
    .iter()
    .find(|want| labels.iter().any(|l| l == *want))
    .map(|s| s.to_string())
    .or_else(|| labels.first().cloned())
    .unwrap_or_else(|| "SYSTEM".to_string());
    let entity = event
        .entity
        .clone()
        .unwrap_or_else(|| entity_for_purpose(action).to_string());
    let mut after = event
        .after
        .clone()
        .unwrap_or_else(|| json!({ "purpose": action }));
    if let Some(obj) = after.as_object_mut() {
        obj.entry("purpose").or_insert_with(|| json!(action));
        if let Some(name) = event.actor_name.as_deref().filter(|s| !s.is_empty()) {
            obj.insert("actorName".into(), json!(name));
        }
        if let Some(email) = event.actor_email.as_deref().filter(|s| !s.is_empty()) {
            obj.insert("actorEmail".into(), json!(email));
        }
        if let Some(tid) = event.tenant_id.as_deref() {
            obj.insert("tenantId".into(), json!(tid));
        }
    }
    sqlx::query(
        "INSERT INTO \"AuditLog\" (\"id\", \"actorType\", \"actorId\", \"tenantId\", \
         \"action\", \"entity\", \"entityId\", \"before\", \"after\", \"ip\", \"userAgent\") \
         VALUES ($1, $2::\"AuditActorType\", $3, \
         (SELECT t.id::text FROM \"Tenant\" t WHERE t.id::text = $4::text), \
         $5, $6, $7, NULL, $8::jsonb, NULL, NULL)",
    )
    .bind(new_id())
    .bind(&actor_type)
    .bind(actor_id)
    .bind(event.tenant_id.as_deref())
    .bind(action)
    .bind(&entity)
    .bind(event.entity_id.as_deref())
    .bind(after.to_string())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn label_never_chops_status() {
        assert_eq!(
            action_label("tenants.status.update"),
            "Tenant Status Update"
        );
        assert_eq!(action_label("tenant.status"), "Tenant Status");
        assert_eq!(
            action_label("billing.credit_note.create"),
            "Billing Credit Note Create"
        );
        assert!(!action_label("tenants.status.update").contains("Statu "));
    }

    #[test]
    fn auditable_filter() {
        assert!(is_auditable("tenants.status.update"));
        assert!(!is_auditable("tenants.impersonate.guard"));
        assert!(!is_auditable("features.convert-to-addon.dry-run"));
        assert_eq!(entity_for_purpose("billing.coupon.create"), "Invoice");
    }
}
