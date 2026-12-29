//! Internal SQL legs (wave 22): impersonation dedupe, inbox
//! bindings, payment methods, entitlements, media retention,
//! tenant invoices. Node: internal.writes.drizzle.ts +
//! internal.drizzle.ts + retention.drizzle.ts (main). Platform
//! id/FK columns are TEXT: ids bind/compare as text, never uuid.

use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection, Row};

use super::paid::{fetch_json_row, fetch_row, num_poisha, parse_poisha, s};
use super::registry::merge_plan_limits;
use crate::error::ApiError;
use crate::rowjson::{Col, Kind, db_err, new_id, obj_json, wall_now};
use ecomate_core::error::HttpError;

use Kind::{D, M, V};

fn not_found(m: &str) -> ApiError {
    ApiError(HttpError::not_found(m.to_string()))
}

/// Stored PlatformSetting row value (string rows JSON-parsed,
/// Node readStored/toJson shape); None = no row. Secret-bearing
/// keys: callers shape/redact; value is never logged.
pub async fn setting_row(conn: &mut PgConnection, key: &str) -> Result<Option<Value>, ApiError> {
    let row: Option<(Value,)> =
        sqlx::query_as(r#"SELECT to_jsonb(value) FROM "PlatformSetting" WHERE key = $1 LIMIT 1"#)
            .bind(key)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    Ok(row.map(|(v,)| match v {
        Value::String(text) => serde_json::from_str(&text).unwrap_or(Value::String(text)),
        other => other,
    }))
}

/// Setting existence only (kill-switch checks; value not read).
pub async fn setting_exists(conn: &mut PgConnection, key: &str) -> Result<bool, ApiError> {
    let row: Option<(String,)> =
        sqlx::query_as(r#"SELECT key FROM "PlatformSetting" WHERE key = $1 LIMIT 1"#)
            .bind(key)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    Ok(row.is_some())
}

/// impersonations/consumed whole-op: advisory lock on handoffId,
/// tenant existence, dedupe on the AuditLog record, then insert
/// that record (Node facade audit descriptor). Returns recorded?
pub async fn record_impersonation(
    conn: &mut PgConnection,
    organization_id: &str,
    handoff_id: &str,
    target_user_id: &str,
    admin_user_id: &str,
    consumed_at: &str,
) -> Result<bool, ApiError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
        .bind(format!("ecomate:impersonation-consumed:{handoff_id}"))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    let tenant = fetch_row(
        conn,
        "SELECT id::text FROM \"Tenant\" WHERE id::text = $1 LIMIT 1",
        &vec![s(organization_id)],
    )
    .await?;
    if tenant.is_none() {
        return Err(not_found("Tenant not found"));
    }
    let existing = fetch_row(
        conn,
        "SELECT id FROM \"AuditLog\" WHERE action = $1 AND \"entityId\" = $2 \
         AND after ->> 'handoffId' = $3 LIMIT 1",
        &vec![
            s("tenant.impersonate.consumed"),
            s(organization_id),
            s(handoff_id),
        ],
    )
    .await?;
    if existing.is_some() {
        return Ok(false);
    }
    let after = json!({
        "handoffId": handoff_id,
        "targetUserId": target_user_id,
        "adminUserId": admin_user_id,
        "consumedAt": consumed_at,
    });
    sqlx::query(
        "INSERT INTO \"AuditLog\" (\"id\", \"actorType\", \"actorId\", \"tenantId\", \
         \"action\", \"entity\", \"entityId\", \"before\", \"after\", \"ip\", \"userAgent\") \
         VALUES ($1, 'SYSTEM'::\"AuditActorType\", NULL, $2, $3, 'Tenant', $2, \
         NULL, $4::jsonb, NULL, NULL)",
    )
    .bind(new_id())
    .bind(organization_id)
    .bind("tenant.impersonate.consumed")
    .bind(after.to_string())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(true)
}

const BINDING: &[Col] = &[
    ("channel", V),
    ("externalAccountId", V),
    ("tenantId", V),
    ("connectionId", V),
    ("status", V),
];

/// Claim: insert-on-conflict, owner re-claim refreshes +
/// reactivates, other tenant generic 409 (no owner data).
pub async fn claim_binding(
    conn: &mut PgConnection,
    channel: &str,
    external_id: &str,
    tenant_id: &str,
    connection_id: &str,
) -> Result<Value, ApiError> {
    for _ in 0..3 {
        let now = wall_now();
        let sql = format!(
            "INSERT INTO \"InboxAccountBinding\" (id, channel, \"externalAccountId\", \
             \"tenantId\", \"connectionId\", status, \"createdAt\", \"updatedAt\") \
             VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6::timestamp, $6::timestamp) \
             ON CONFLICT (channel, \"externalAccountId\") DO NOTHING \
             RETURNING {} AS j",
            obj_json("", BINDING)
        );
        let inserted = fetch_json_row(
            conn,
            &sql,
            &vec![
                s(&new_id()),
                s(channel),
                s(external_id),
                s(tenant_id),
                s(connection_id),
                s(&now),
            ],
        )
        .await?;
        if let Some(binding) = inserted {
            return Ok(binding);
        }
        let existing = fetch_row(
            conn,
            "SELECT id, \"tenantId\"::text AS \"tenantId\" FROM \"InboxAccountBinding\" \
             WHERE channel = $1 AND \"externalAccountId\" = $2 FOR UPDATE",
            &vec![s(channel), s(external_id)],
        )
        .await?;
        let Some(existing) = existing else { continue };
        if existing.get::<String, _>("tenantId") != tenant_id {
            return Err(ApiError(HttpError::conflict(
                "This account is already connected to another store",
            )));
        }
        let sql = format!(
            "UPDATE \"InboxAccountBinding\" SET \"connectionId\" = $2, \
             status = 'ACTIVE', \"updatedAt\" = $3::timestamp WHERE id = $1 \
             RETURNING {} AS j",
            obj_json("", BINDING)
        );
        let updated = fetch_json_row(
            conn,
            &sql,
            &vec![
                s(&existing.get::<String, _>("id")),
                s(connection_id),
                s(&wall_now()),
            ],
        )
        .await?;
        if let Some(binding) = updated {
            return Ok(binding);
        }
    }
    Err(ApiError(HttpError::conflict(
        "This account is already connected to another store",
    )))
}

/// Resolve: {tenantId, connectionId, status} or None.
pub async fn resolve_binding(
    conn: &mut PgConnection,
    channel: &str,
    external_id: &str,
) -> Result<Option<Value>, ApiError> {
    let cols: &[Col] = &[("tenantId", V), ("connectionId", V), ("status", V)];
    let sql = format!(
        "SELECT {} AS j FROM \"InboxAccountBinding\" \
         WHERE channel = $1 AND \"externalAccountId\" = $2 LIMIT 1",
        obj_json("", cols)
    );
    fetch_json_row(conn, &sql, &vec![s(channel), s(external_id)]).await
}

/// Release: owner-scoped delete; unbound/other tenant 404.
pub async fn release_binding(
    conn: &mut PgConnection,
    channel: &str,
    external_id: &str,
    tenant_id: &str,
) -> Result<(), ApiError> {
    let deleted = fetch_row(
        conn,
        "DELETE FROM \"InboxAccountBinding\" WHERE channel = $1 \
         AND \"externalAccountId\" = $2 AND \"tenantId\"::text = $3::text RETURNING id",
        &vec![s(channel), s(external_id), s(tenant_id)],
    )
    .await?;
    if deleted.is_none() {
        return Err(not_found("Inbox binding not found"));
    }
    Ok(())
}

/// ACTIVE + PUBLIC payment methods (Node select + order parity).
pub async fn payment_methods(conn: &mut PgConnection) -> Result<Value, ApiError> {
    let cols: &[Col] = &[
        ("id", V),
        ("type", V),
        ("name", V),
        ("accountNumber", V),
        ("accountName", V),
        ("instructions", V),
        ("qrMediaUrl", V),
        ("sortOrder", V),
    ];
    let sql = format!(
        "SELECT {} AS j FROM \"PaymentMethod\" \
         WHERE \"isActive\" = true AND visibility = 'PUBLIC' \
         ORDER BY \"sortOrder\" ASC, name ASC, id ASC",
        obj_json("", cols)
    );
    let rows: Vec<Value> = sqlx::query_scalar(AssertSqlSafe(sql))
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(Value::Array(rows))
}

/// Entitlements (Node tenantEntitlements + controller shaping;
/// limits merged with overrides, registry merge parity).
pub async fn entitlements(conn: &mut PgConnection, tenant_id: &str) -> Result<Value, ApiError> {
    let sql = "SELECT t.id, t.slug, t.status::text AS status, \
        to_char(t.\"trialEndsAt\" AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS trial, \
        to_char(t.\"graceEndsAt\" AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS grace, \
        s.id AS sub_id, s.status::text AS sub_status, \
        to_char(s.\"trialEndsAt\" AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS sub_trial, \
        to_char(s.\"currentPeriodStart\" AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS sub_start, \
        to_char(s.\"currentPeriodEnd\" AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS sub_end, \
        spv.id AS spv_id, spv.version::bigint AS spv_version, to_jsonb(spv.features) AS spv_features, \
        spv.limits AS spv_limits, spv.\"trialDays\"::bigint AS spv_trial, spv.\"graceDays\"::bigint AS spv_grace, \
        spl.name AS spv_name, \
        pv.id AS pv_id, pv.version::bigint AS pv_version, to_jsonb(pv.features) AS pv_features, \
        pv.limits AS pv_limits, pv.\"trialDays\"::bigint AS pv_trial, pv.\"graceDays\"::bigint AS pv_grace, \
        pl.name AS pv_name \
        FROM \"Tenant\" t \
        LEFT JOIN \"Subscription\" s ON s.\"tenantId\"::text = t.id::text \
        LEFT JOIN \"PlanVersion\" spv ON spv.id::text = s.\"planVersionId\"::text \
        LEFT JOIN \"Plan\" spl ON spl.id::text = spv.\"planId\"::text \
        LEFT JOIN \"PlanVersion\" pv ON pv.id::text = t.\"planVersionId\"::text \
        LEFT JOIN \"Plan\" pl ON pl.id::text = pv.\"planId\"::text \
        WHERE t.id::text = $1 LIMIT 1";
    let row = fetch_row(conn, sql, &vec![s(tenant_id)])
        .await?
        .ok_or_else(|| not_found("Tenant not found"))?;
    let overrides: Vec<(String, i64, Option<String>)> = sqlx::query_as(
        "SELECT key, value::bigint, note FROM \"TenantLimitOverride\" \
         WHERE \"tenantId\"::text = $1 ORDER BY key ASC, id ASC",
    )
    .bind(tenant_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let cols = if row.get::<Option<String>, _>("spv_id").is_some() {
        (
            "spv_id",
            "spv_version",
            "spv_name",
            "spv_features",
            "spv_limits",
            "spv_trial",
            "spv_grace",
        )
    } else {
        (
            "pv_id",
            "pv_version",
            "pv_name",
            "pv_features",
            "pv_limits",
            "pv_trial",
            "pv_grace",
        )
    };
    // Per-tenant feature overrides apply to the plan feature
    // list here too, so this internal view never disagrees
    // with the registry snapshot the guard enforces.
    let feature_overrides = crate::tenant_features::repo::load(conn, tenant_id).await?;
    let plan = row.get::<Option<String>, _>(cols.0).map(|id| {
        let limits = row.get::<Option<Value>, _>(cols.4).unwrap_or(Value::Null);
        let pairs: Vec<(String, Value)> = overrides
            .iter()
            .map(|(k, v, _)| (k.clone(), json!(v)))
            .collect();
        json!({
            "id": id,
            "version": row.get::<i64, _>(cols.1),
            "name": row.get::<Option<String>, _>(cols.2),
            "features": crate::tenant_features::dto::apply_overrides(
                row.get::<Option<Value>, _>(cols.3)
                    .unwrap_or(json!([]))
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default(),
                &feature_overrides,
            ),
            "limits": merge_plan_limits(&limits, &pairs),
            "trialDays": row.get::<i64, _>(cols.5),
            "graceDays": row.get::<i64, _>(cols.6),
        })
    });
    let subscription = row.get::<Option<String>, _>("sub_id").map(|_| {
        json!({
            "status": row.get::<Option<String>, _>("sub_status"),
            "trialEndsAt": row.get::<Option<String>, _>("sub_trial"),
            "currentPeriodStart": row.get::<Option<String>, _>("sub_start"),
            "currentPeriodEnd": row.get::<Option<String>, _>("sub_end"),
        })
    });
    let valid_until = row
        .get::<Option<String>, _>("sub_end")
        .or_else(|| row.get::<Option<String>, _>("trial"));
    Ok(json!({
        "tenantId": row.get::<String, _>("id"),
        "slug": row.get::<String, _>("slug"),
        "status": row.get::<String, _>("status"),
        "subscription": subscription,
        "plan": plan,
        "overrides": overrides.iter().map(|(k, v, n)| json!({
            "key": k, "value": v, "note": n,
        })).collect::<Vec<_>>(),
        "featureOverrides": feature_overrides.to_value(),
        "trialEndsAt": row.get::<Option<String>, _>("trial"),
        "graceEndsAt": row.get::<Option<String>, _>("grace"),
        "validUntil": valid_until,
    }))
}

fn retention_days(v: Option<i64>) -> Option<i64> {
    v.filter(|d| (30..=3650).contains(d))
}

/// Media retention: tenant override > plan limits > 30 default
/// (retention.ts resolveMediaRetentionDays exact).
pub async fn media_retention(conn: &mut PgConnection, tenant_id: &str) -> Result<Value, ApiError> {
    let row = fetch_row(
        conn,
        "SELECT t.id, t.\"mediaRetentionDays\"::bigint AS override_days, \
         spv.id AS spv_id, spv.limits AS spv_limits, \
         pv.id AS pv_id, pv.limits AS pv_limits \
         FROM \"Tenant\" t \
         LEFT JOIN \"Subscription\" s ON s.\"tenantId\"::text = t.id::text \
         LEFT JOIN \"PlanVersion\" spv ON spv.id::text = s.\"planVersionId\"::text \
         LEFT JOIN \"PlanVersion\" pv ON pv.id::text = t.\"planVersionId\"::text \
         WHERE t.id::text = $1 LIMIT 1",
        &vec![s(tenant_id)],
    )
    .await?
    .ok_or_else(|| not_found("Tenant not found"))?;
    let limits = if row.get::<Option<String>, _>("spv_id").is_some() {
        row.get::<Option<Value>, _>("spv_limits")
    } else if row.get::<Option<String>, _>("pv_id").is_some() {
        row.get::<Option<Value>, _>("pv_limits")
    } else {
        None
    };
    let plan_days = retention_days(
        limits
            .as_ref()
            .and_then(|l| l.get("mediaRetentionDays"))
            .and_then(Value::as_i64),
    );
    let override_days = retention_days(row.get::<Option<i64>, _>("override_days"));
    let (days, source) = if let Some(d) = override_days {
        (d, "tenant-override")
    } else if let Some(d) = plan_days {
        (d, "plan")
    } else {
        (30, "default")
    };
    Ok(json!({
        "tenantId": row.get::<String, _>("id"),
        "days": days,
        "source": source,
        "tenantOverrideDays": override_days,
        "planDays": plan_days,
    }))
}

const INVOICE: &[Col] = &[
    ("id", V),
    ("tenantId", V),
    ("subscriptionId", V),
    ("number", V),
    ("status", V),
    ("subtotal", M),
    ("discount", M),
    ("tax", M),
    ("total", M),
    ("currency", V),
    ("dueAt", D),
    ("paidAt", D),
    ("periodStart", D),
    ("periodEnd", D),
    ("notes", V),
    ("kind", V),
    ("metadata", V),
    ("createdAt", D),
    ("updatedAt", D),
];

/// Tenant invoices with lines/proofs + balance (Node
/// listTenantInvoices + balanceOf; money BigNumber strings,
/// balance fields Number). Caller caps limit+1 probe.
pub async fn tenant_invoices(
    conn: &mut PgConnection,
    tenant_id: &str,
    invoice_id: Option<&str>,
    status: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<Vec<Value>, ApiError> {
    let tenant = fetch_row(
        conn,
        "SELECT id::text FROM \"Tenant\" WHERE id::text = $1 LIMIT 1",
        &vec![s(tenant_id)],
    )
    .await?;
    if tenant.is_none() {
        return Err(not_found("Tenant not found"));
    }
    let mut binds: Vec<Option<String>> = vec![s(tenant_id)];
    let mut wheres = vec!["\"tenantId\"::text = $1".to_string()];
    if let Some(id) = invoice_id {
        binds.push(s(id));
        wheres.push(format!("id = ${}", binds.len()));
    }
    if let Some(status) = status {
        binds.push(s(status));
        wheres.push(format!("status = ${}::\"InvoiceStatus\"", binds.len()));
    }
    binds.push(s(&limit.to_string()));
    binds.push(s(&offset.to_string()));
    let sql = format!(
        "SELECT {} AS j FROM \"Invoice\" WHERE {} \
         ORDER BY \"createdAt\" DESC, id DESC LIMIT ${}::int OFFSET ${}::int",
        obj_json("", INVOICE),
        wheres.join(" AND "),
        binds.len() - 1,
        binds.len()
    );
    let mut q = sqlx::query_scalar::<_, Value>(AssertSqlSafe(sql));
    for b in &binds {
        q = q.bind(b.as_deref());
    }
    let mut invoices: Vec<Value> = q.fetch_all(&mut *conn).await.map_err(db_err)?;
    if invoices.is_empty() {
        return Ok(invoices);
    }
    // TEXT id columns: ANY($1) binds text[], not uuid[].
    let ids: Vec<String> = invoices
        .iter()
        .filter_map(|i| i["id"].as_str().map(str::to_string))
        .collect();
    let line_cols: &[Col] = &[
        ("id", V),
        ("invoiceId", V),
        ("description", V),
        ("quantity", V),
        ("unitPrice", M),
        ("amount", M),
    ];
    let lines: Vec<Value> = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT {} AS j FROM \"InvoiceLine\" WHERE \"invoiceId\" = ANY($1) ORDER BY id ASC",
        obj_json("", line_cols)
    )))
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let proof_cols: &[Col] = &[
        ("id", V),
        ("invoiceId", V),
        ("status", V),
        ("amount", M),
        ("transactionId", V),
        ("createdAt", D),
        ("rejectionReason", V),
    ];
    let proofs: Vec<Value> = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT {} AS j FROM \"PaymentProof\" WHERE \"invoiceId\" = ANY($1) \
         ORDER BY \"createdAt\" DESC, id DESC",
        obj_json("", proof_cols)
    )))
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let sums: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT i.id, \
         COALESCE((SELECT sum(amount) FROM \"Payment\" WHERE \"invoiceId\" = i.id), 0)::text, \
         COALESCE((SELECT sum(amount) FROM \"CreditNote\" \
           WHERE \"appliedInvoiceId\" = i.id), 0)::text \
         FROM \"Invoice\" i WHERE i.id = ANY($1)",
    )
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    for invoice in &mut invoices {
        let id = invoice["id"].as_str().unwrap_or_default().to_string();
        let total = parse_poisha(invoice["total"].as_str().unwrap_or("0"));
        let (paid, credit) = sums
            .iter()
            .find(|(uid, _, _)| *uid == id)
            .map(|(_, p, c)| (parse_poisha(p), parse_poisha(c)))
            .unwrap_or((0, 0));
        if let Some(obj) = invoice.as_object_mut() {
            obj.insert(
                "lines".into(),
                Value::Array(
                    lines
                        .iter()
                        .filter(|l| l["invoiceId"].as_str() == Some(&id))
                        .cloned()
                        .collect(),
                ),
            );
            // Node strips invoiceId from proof rows? No: proofs
            // keep id/status/amount/transactionId/createdAt/
            // rejectionReason (no invoiceId in TenantInvoiceRow).
            obj.insert(
                "proofs".into(),
                Value::Array(
                    proofs
                        .iter()
                        .filter(|p| p["invoiceId"].as_str() == Some(&id))
                        .map(|p| {
                            let mut p = p.clone();
                            if let Some(o) = p.as_object_mut() {
                                o.remove("invoiceId");
                            }
                            p
                        })
                        .collect(),
                ),
            );
            obj.insert("paidAmount".into(), num_poisha(paid));
            obj.insert("creditAmount".into(), num_poisha(credit));
            obj.insert(
                "remaining".into(),
                num_poisha((total - paid - credit).max(0)),
            );
        }
    }
    Ok(invoices)
}
