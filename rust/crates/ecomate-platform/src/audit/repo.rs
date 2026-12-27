//! Audit SQL over "AuditLog". Platform id/FK columns are TEXT
//! (gate-a DDL): tenantId compares ::text = $n::text, output
//! ::text. actorType enum emitted ::text.
//! List omits before/after jsonb (detail/export keep them).

use serde_json::Value;
use sqlx::PgConnection;

use super::dto::AuditQuery;
use super::record::action_label;
use crate::error::ApiError;
use crate::rowjson::fetch_json;

/// Actor display: PlatformUser join first, else the name/email
/// stamped into `after` at record time (central users without a
/// mirrored PlatformUser row rendered as System/hash).
const ACTOR_JSON: &str = r#"CASE
    WHEN pu.id IS NOT NULL THEN
      jsonb_build_object('id', pu.id::text, 'name', pu.name, 'email', pu.email)
    WHEN a.after->>'actorName' IS NOT NULL OR a.after->>'actorEmail' IS NOT NULL THEN
      jsonb_build_object('id', a."actorId", 'name', a.after->>'actorName',
                         'email', a.after->>'actorEmail')
    ELSE NULL END"#;
const TENANT_JSON: &str = r#"CASE WHEN t.id IS NULL THEN NULL ELSE
    jsonb_build_object('id', t.id::text, 'name', t.name, 'slug', t.slug) END"#;
/// Joins for actor/tenant display objects + search filter.
/// actorId/tenantId are TEXT; compare ::text on both sides.
const AUDIT_JOINS: &str = r#"LEFT JOIN "PlatformUser" pu
      ON pu.id::text = a."actorId"::text
    LEFT JOIN "Tenant" t ON t.id::text = COALESCE(
      a."tenantId"::text,
      a.after->>'tenantId',
      CASE WHEN a.entity = 'Tenant' OR a.action LIKE 'tenant.%'
           THEN a."entityId" END)"#;

const AUDIT_JSON: &str = r#"jsonb_build_object(
    'id', a.id, 'actorType', a."actorType"::text,
    'actorId', a."actorId", 'tenantId', a."tenantId"::text,
    'action', a.action, 'entity', a.entity, 'entityId', a."entityId",
    'before', a.before, 'after', a.after, 'ip', a.ip,
    'userAgent', a."userAgent",
    'createdAt', to_char(a."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

/// List shape: no before/after (heavy jsonb; detail has them).
const AUDIT_JSON_LIST: &str = r#"jsonb_build_object(
    'id', a.id, 'actorType', a."actorType"::text,
    'actorId', a."actorId", 'tenantId', a."tenantId"::text,
    'action', a.action, 'entity', a.entity, 'entityId', a."entityId",
    'ip', a.ip, 'userAgent', a."userAgent",
    'createdAt', to_char(a."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

fn actor_tenant_json() -> String {
    format!("jsonb_build_object('actor', {ACTOR_JSON}, 'tenant', {TENANT_JSON})")
}

fn some(s: &str) -> Option<String> {
    Some(s.to_string())
}

/// ILIKE pattern: word separators (space/dot/dash) become `%` so
/// "tenant created" matches stored `tenants.create`; LIKE
/// metacharacters in the term stay literal.
/// Search synonyms: operators type "addon" for stored
/// "add-on"/"AddOn" actions — normalise both sides by removing
/// separators in SQL (see filters) and here for the pattern.
fn compact_pattern(term: &str) -> String {
    let compact: String = term
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect::<String>()
        .to_lowercase();
    if compact.is_empty() {
        "%\u{1}%".to_string()
    } else {
        format!("%{compact}%")
    }
}

fn like_pattern(term: &str) -> String {
    let mut pattern = String::with_capacity(term.len() + 2);
    pattern.push('%');
    for c in term.chars() {
        match c {
            '%' | '_' | '\\' => {
                pattern.push('\\');
                pattern.push(c);
            }
            ' ' | '.' | '-' => pattern.push('%'),
            _ => pattern.push(c),
        }
    }
    pattern.push('%');
    pattern
}

struct Filters {
    where_sql: String,
    binds: Vec<Option<String>>,
}

fn filters(q: &AuditQuery) -> Result<Filters, ApiError> {
    let mut clauses: Vec<String> = Vec::new();
    let mut binds: Vec<Option<String>> = Vec::new();
    macro_rules! add {
        ($clause:expr, $bind:expr $(,)?) => {{
            binds.push($bind);
            let n = binds.len().to_string();
            let clause: String = $clause;
            clauses.push(clause.replace("{n}", &n));
        }};
    }
    // Action/entity filter inputs are free text in the console
    // ("tenant created", "tenant"): exact equality silently
    // matched nothing. ILIKE with word separators as wildcards.
    if let Some(v) = q.action.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        add!(
            "a.action ILIKE ${n} ESCAPE '\\'".into(),
            Some(like_pattern(v)),
        );
    }
    if let Some(v) = q.entity.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        add!(
            "a.entity ILIKE ${n} ESCAPE '\\'".into(),
            Some(like_pattern(v)),
        );
    }
    if let Some(v) = q.entity_id.as_deref().filter(|s| !s.is_empty()) {
        add!("a.\"entityId\" = ${n}".into(), some(v));
    }
    if let Some(v) = q.actor_id.as_deref().filter(|s| !s.is_empty()) {
        add!("a.\"actorId\" = ${n}".into(), some(v));
    }
    if let Some(v) = q.actor_type.as_deref().filter(|s| !s.is_empty()) {
        add!("a.\"actorType\" = ${n}::\"AuditActorType\"".into(), some(v));
    }
    if let Some(v) = q.tenant_uuid()? {
        // Activity (tenantId filter) must also see rows recorded
        // before tenantId was stamped: after.tenantId, and legacy
        // Tenant-entity rows carrying the id in entityId.
        add!(
            "(a.\"tenantId\"::text = ${n}::text \
              OR a.after->>'tenantId' = ${n}::text \
              OR ((a.entity = 'Tenant' OR a.action LIKE 'tenant.%') \
                  AND a.\"entityId\" = ${n}::text))"
                .into(),
            Some(v),
        );
    }
    if let Some(v) = q.search_term() {
        // Search covers action, entity, actor (join + stamped
        // after + raw id) and tenant (joined name/slug).
        // Compact leg: separators removed both sides so "addon"
        // matches "pricing.tenant.add-on.confirm" / entity
        // "AddOn" (cycle-14: audit search "addon" filtered
        // nothing). Two binds: pattern, then compact pattern.
        let pattern = like_pattern(v);
        binds.push(Some(pattern));
        let n = binds.len();
        binds.push(Some(compact_pattern(v)));
        let c = binds.len();
        clauses.push(format!(
            "(a.action ILIKE ${n} ESCAPE '\\' OR a.entity ILIKE ${n} ESCAPE '\\' \
              OR a.\"actorId\" ILIKE ${n} ESCAPE '\\' \
              OR a.\"entityId\" ILIKE ${n} ESCAPE '\\' \
              OR pu.email ILIKE ${n} ESCAPE '\\' \
              OR pu.name ILIKE ${n} ESCAPE '\\' \
              OR a.after->>'actorName' ILIKE ${n} ESCAPE '\\' \
              OR a.after->>'actorEmail' ILIKE ${n} ESCAPE '\\' \
              OR a.after->>'purpose' ILIKE ${n} ESCAPE '\\' \
              OR t.name ILIKE ${n} ESCAPE '\\' \
              OR t.slug ILIKE ${n} ESCAPE '\\' \
              OR regexp_replace(lower(a.action), '[^a-z0-9]', '', 'g') LIKE ${c} \
              OR regexp_replace(lower(a.entity), '[^a-z0-9]', '', 'g') LIKE ${c})"
        ));
    }
    let (from, to) = q.range()?;
    if let Some(v) = from {
        add!("a.\"createdAt\" >= ${n}::timestamp".into(), Some(v));
    }
    if let Some(v) = to {
        add!("a.\"createdAt\" <= ${n}::timestamp".into(), Some(v));
    }
    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", clauses.join(" AND "))
    };
    Ok(Filters { where_sql, binds })
}

/// Page + total (count via window, one round trip).
pub async fn list_audit(
    conn: &mut PgConnection,
    q: &AuditQuery,
) -> Result<(Vec<Value>, i64), ApiError> {
    let f = filters(q)?;
    let limit = q.limit();
    let offset = (q.page() - 1) * limit;
    let sql = format!(
        r#"SELECT ({AUDIT_JSON_LIST} || {} || jsonb_build_object(
               '_total', count(*) OVER ())) AS j
           FROM "AuditLog" a {AUDIT_JOINS} {} ORDER BY a."createdAt" DESC, a.id DESC
           LIMIT {limit} OFFSET {offset}"#,
        actor_tenant_json(),
        f.where_sql
    );
    let mut rows = fetch_json(conn, &sql, &f.binds).await?;
    let total = rows.first().and_then(|r| r["_total"].as_i64()).unwrap_or(0);
    for row in &mut rows {
        if let Some(obj) = row.as_object_mut() {
            obj.remove("_total");
            if let Some(action) = obj.get("action").and_then(Value::as_str) {
                let label = action_label(action);
                obj.insert("actionLabel".into(), Value::String(label));
            }
        }
    }
    Ok((rows, total))
}

/// Export rows (same filters, capped).
pub async fn export_audit(
    conn: &mut PgConnection,
    q: &AuditQuery,
    cap: i64,
) -> Result<Vec<Value>, ApiError> {
    let f = filters(q)?;
    let sql = format!(
        r#"SELECT ({AUDIT_JSON} || {}) AS j FROM "AuditLog" a {AUDIT_JOINS} {}
           ORDER BY a."createdAt" DESC, a.id DESC LIMIT {cap}"#,
        actor_tenant_json(),
        f.where_sql
    );
    fetch_json(conn, &sql, &f.binds).await
}

pub async fn audit_by_id(conn: &mut PgConnection, id: &str) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT ({AUDIT_JSON} || {}) AS j FROM "AuditLog" a {AUDIT_JOINS}
           WHERE a.id::text = $1::text LIMIT 1"#,
        actor_tenant_json()
    );
    crate::rowjson::fetch_json_one(conn, &sql, &[some(id)]).await
}

#[cfg(test)]
mod tests {
    use super::like_pattern;

    #[test]
    fn search_pattern_compact_addon() {
        assert_eq!(super::compact_pattern("addon"), "%addon%");
        assert_eq!(super::compact_pattern("add-on confirm"), "%addonconfirm%");
    }

    #[test]
    fn search_pattern_word_separators() {
        assert_eq!(like_pattern("tenant created"), "%tenant%created%");
        assert_eq!(like_pattern("tenants.create"), "%tenants%create%");
        assert_eq!(like_pattern("100%_x"), "%100\\%\\_x%");
    }
}
