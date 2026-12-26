//! Audit SQL over "AuditLog". Platform id/FK columns are TEXT
//! (gate-a DDL): tenantId compares ::text = $n::text, output
//! ::text. actorType enum emitted ::text.
//! List omits before/after jsonb (detail/export keep them).

use serde_json::Value;
use sqlx::PgConnection;

use super::dto::AuditQuery;
use crate::error::ApiError;
use crate::rowjson::fetch_json;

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

fn some(s: &str) -> Option<String> {
    Some(s.to_string())
}

struct Filters {
    where_sql: String,
    binds: Vec<Option<String>>,
}

fn filters(q: &AuditQuery) -> Result<Filters, ApiError> {
    let mut clauses: Vec<String> = Vec::new();
    let mut binds: Vec<Option<String>> = Vec::new();
    let mut add = |clause: String, bind: Option<String>| {
        binds.push(bind);
        clauses.push(clause.replace("{n}", &binds.len().to_string()));
    };
    if let Some(v) = q.action.as_deref().filter(|s| !s.is_empty()) {
        add("a.action = ${n}".into(), some(v));
    }
    if let Some(v) = q.entity.as_deref().filter(|s| !s.is_empty()) {
        add("a.entity = ${n}".into(), some(v));
    }
    if let Some(v) = q.entity_id.as_deref().filter(|s| !s.is_empty()) {
        add("a.\"entityId\" = ${n}".into(), some(v));
    }
    if let Some(v) = q.actor_id.as_deref().filter(|s| !s.is_empty()) {
        add("a.\"actorId\" = ${n}".into(), some(v));
    }
    if let Some(v) = q.actor_type.as_deref().filter(|s| !s.is_empty()) {
        add("a.\"actorType\" = ${n}::\"AuditActorType\"".into(), some(v));
    }
    if let Some(v) = q.tenant_uuid()? {
        add("a.\"tenantId\"::text = ${n}::text".into(), Some(v));
    }
    let (from, to) = q.range()?;
    if let Some(v) = from {
        add("a.\"createdAt\" >= ${n}::timestamp".into(), Some(v));
    }
    if let Some(v) = to {
        add("a.\"createdAt\" <= ${n}::timestamp".into(), Some(v));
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
        r#"SELECT ({AUDIT_JSON_LIST} || jsonb_build_object(
               '_total', count(*) OVER ())) AS j
           FROM "AuditLog" a {} ORDER BY a."createdAt" DESC, a.id DESC
           LIMIT {limit} OFFSET {offset}"#,
        f.where_sql
    );
    let mut rows = fetch_json(conn, &sql, &f.binds).await?;
    let total = rows.first().and_then(|r| r["_total"].as_i64()).unwrap_or(0);
    for row in &mut rows {
        if let Some(obj) = row.as_object_mut() {
            obj.remove("_total");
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
        r#"SELECT {AUDIT_JSON} AS j FROM "AuditLog" a {}
           ORDER BY a."createdAt" DESC, a.id DESC LIMIT {cap}"#,
        f.where_sql
    );
    fetch_json(conn, &sql, &f.binds).await
}

pub async fn audit_by_id(conn: &mut PgConnection, id: &str) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {AUDIT_JSON} AS j FROM "AuditLog" a
           WHERE a.id::text = $1::text LIMIT 1"#
    );
    crate::rowjson::fetch_json_one(conn, &sql, &[some(id)]).await
}
