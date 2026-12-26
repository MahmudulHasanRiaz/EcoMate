//! Tenants delete/restore/purge/export/public-host/unbind SQL
//! (Node tenants.provisioning.drizzle.ts, tenants.lifecycle
//! purgeTenantRows, tenants.drizzle.ts export/public rows,
//! external-stores forceUnbind rows).

use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::pure::{DAY_MS, wall_ms};
use super::repo::{db_err, tenant_json, uuid_from_text};
use super::repo_lifecycle::{bad, fetch_one_json, tenant_not_found};
use crate::error::ApiError;
use ecomate_core::error::HttpError;

/// Lifecycle state (id, slug, status, deletedAt ms).
pub async fn lifecycle_state(
    conn: &mut PgConnection,
    id: Uuid,
) -> Result<Option<(String, String, Option<i64>)>, ApiError> {
    sqlx::query_as(
        r#"SELECT slug, status::text,
             (extract(epoch from ("deletedAt" AT TIME ZONE 'UTC')) * 1000)::bigint
           FROM "Tenant" WHERE id = $1 LIMIT 1"#,
    )
    .bind(id.to_string())
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)
}

/// Soft delete (Node softDeleteTenant; idempotent when already
/// DELETED with deletedAt). Returns (slug, deletedAt ms).
pub async fn soft_delete(
    conn: &mut PgConnection,
    id: Uuid,
    now_ms: i64,
) -> Result<(String, i64), ApiError> {
    let state = lifecycle_state(conn, id)
        .await?
        .ok_or_else(tenant_not_found)?;
    if state.1 == "DELETED"
        && let Some(deleted_at) = state.2
    {
        return Ok((state.0, deleted_at));
    }
    let row: Option<(String, i64)> = sqlx::query_as(
        r#"UPDATE "Tenant" SET status = 'DELETED'::"TenantStatus",
             "deletedAt" = $2::timestamp, "suspendedAt" = NULL,
             "updatedAt" = $2::timestamp
           WHERE id = $1
             AND NOT (status = 'DELETED' AND "deletedAt" IS NOT NULL)
           RETURNING slug,
             (extract(epoch from ("deletedAt" AT TIME ZONE 'UTC')) * 1000)::bigint"#,
    )
    .bind(id.to_string())
    .bind(wall_ms(now_ms))
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    match row {
        Some(r) => Ok(r),
        None => {
            // Concurrent delete won: winner's deletedAt (Node parity).
            let winner = lifecycle_state(conn, id)
                .await?
                .ok_or_else(tenant_not_found)?;
            Ok((winner.0, winner.2.unwrap_or(now_ms)))
        }
    }
}

/// Restore (Node restoreTenant): DELETED only, inside retention
/// window, lands TRIAL when trialEndsAt > now else ACTIVE.
pub async fn restore(
    conn: &mut PgConnection,
    id: Uuid,
    now_ms: i64,
    retention_days: i64,
) -> Result<Value, ApiError> {
    let state = lifecycle_state(conn, id)
        .await?
        .ok_or_else(tenant_not_found)?;
    let Some(deleted_at) = state.2.filter(|_| state.1 == "DELETED") else {
        return Err(bad("Tenant is not deleted"));
    };
    if deleted_at < now_ms - retention_days * DAY_MS {
        return Err(ApiError(HttpError::new(
            410,
            "The restore window for this tenant has passed",
        )));
    }
    let sql = format!(
        r#"UPDATE "Tenant" AS t SET
             status = (CASE WHEN t."trialEndsAt" > $3::timestamp
                            THEN 'TRIAL' ELSE 'ACTIVE' END)::"TenantStatus",
             "deletedAt" = NULL, "suspendedAt" = NULL,
             "updatedAt" = $3::timestamp
           WHERE t.id = $1 AND t.status = 'DELETED'
             AND t."deletedAt" = $2::timestamp
           RETURNING {} AS j"#,
        tenant_json()
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(id.to_string())
        .bind(wall_ms(deleted_at))
        .bind(wall_ms(now_ms))
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    match row {
        Some(r) => Ok(r.0),
        None => {
            if lifecycle_state(conn, id).await?.is_none() {
                Err(tenant_not_found())
            } else {
                Err(bad("Tenant is not deleted"))
            }
        }
    }
}

/// Latest provisioning job (Node latestProvisioningJob shape).
pub async fn latest_provisioning_job(
    conn: &mut PgConnection,
    id: Uuid,
) -> Result<Option<Value>, ApiError> {
    let sql = r#"SELECT jsonb_build_object(
             'id', j.id, 'tenantId', j."tenantId", 'signupId', j."signupId",
             'status', j.status, 'step', j.step, 'error', j.error,
             'attempts', j.attempts,
             'createdAt', to_char(j."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'updatedAt', to_char(j."updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS j
           FROM "ProvisioningJob" j WHERE j."tenantId"::text = $1::text
           ORDER BY j."createdAt" DESC, j.id DESC LIMIT 1"#;
    let row: Option<(Value,)> = sqlx::query_as(sql)
        .bind(id.to_string())
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}

/// Public host lookup (Node publicTenantHostRow).
pub async fn public_host(
    conn: &mut PgConnection,
    id: Uuid,
) -> Result<Option<(String, String, Option<String>)>, ApiError> {
    let tenant: Option<(String, String)> =
        sqlx::query_as(r#"SELECT slug, name FROM "Tenant" WHERE id = $1 LIMIT 1"#)
            .bind(id.to_string())
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    let Some((slug, name)) = tenant else {
        return Ok(None);
    };
    let host: Option<(String,)> = sqlx::query_as(
        r#"SELECT host FROM "TenantDomain" WHERE "tenantId"::text = $1::text
             AND status IN ('VERIFIED', 'ACTIVE')
           ORDER BY "isPrimary" DESC, "createdAt" ASC, id ASC LIMIT 1"#,
    )
    .bind(id.to_string())
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(Some((slug, name, host.map(|h| h.0))))
}

/// External-store binding pre-read (Node forceUnbindPreReadRow):
/// (binding tenantId/provider/domain/status, tenant slug).
pub async fn binding_pre_read(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    store_id: Uuid,
) -> Result<
    (
        Option<(Uuid, String, Option<String>, String)>,
        Option<String>,
    ),
    ApiError,
> {
    let binding: Option<(String, String, Option<String>, String)> = sqlx::query_as(
        r#"SELECT "tenantId", provider, "domainNormalised", status::text
           FROM "TenantExternalStoreBinding" WHERE "storeId" = $1 LIMIT 1"#,
    )
    .bind(store_id.to_string())
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let slug: Option<(String,)> =
        sqlx::query_as(r#"SELECT slug FROM "Tenant" WHERE id = $1 LIMIT 1"#)
            .bind(tenant_id.to_string())
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    let binding = match binding {
        Some((tenant_id, provider, domain, status)) => {
            Some((uuid_from_text(&tenant_id)?, provider, domain, status))
        }
        None => None,
    };
    Ok((binding, slug.map(|s| s.0)))
}

/// Delete binding row (Node deleteBindingRow); false = already gone.
pub async fn delete_binding(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    store_id: Uuid,
) -> Result<bool, ApiError> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"DELETE FROM "TenantExternalStoreBinding"
           WHERE "tenantId"::text = $1::text AND "storeId" = $2 RETURNING "storeId""#,
    )
    .bind(tenant_id.to_string())
    .bind(store_id.to_string())
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.is_some())
}

/// Purge final deletes (Node purgeTenantRows): re-guard under lock,
/// signup rows by slug, bindings, tenant row. Returns counts.
pub async fn purge_rows(
    conn: &mut PgConnection,
    id: Uuid,
    cutoff_ms: i64,
) -> Result<(String, i64, i64), ApiError> {
    let locked: Option<(String, String, Option<i64>)> = sqlx::query_as(
        r#"SELECT slug, status::text,
             (extract(epoch from ("deletedAt" AT TIME ZONE 'UTC')) * 1000)::bigint
           FROM "Tenant" WHERE id = $1 FOR UPDATE"#,
    )
    .bind(id.to_string())
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let (slug, status, deleted_at) = locked.ok_or_else(tenant_not_found)?;
    if status != "DELETED" || deleted_at.is_none_or(|d| d > cutoff_ms) {
        return Err(bad("Retention window is still open"));
    }
    let signups: Vec<(String,)> =
        sqlx::query_as(r#"DELETE FROM "SignupRequest" WHERE slug = $1 RETURNING id"#)
            .bind(&slug)
            .fetch_all(&mut *conn)
            .await
            .map_err(db_err)?;
    let bindings: Vec<(String,)> = sqlx::query_as(
        r#"DELETE FROM "TenantExternalStoreBinding" WHERE "tenantId"::text = $1::text
           RETURNING "storeId""#,
    )
    .bind(id.to_string())
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    sqlx::query(r#"DELETE FROM "Tenant" WHERE id = $1"#)
        .bind(id.to_string())
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok((slug, signups.len() as i64, bindings.len() as i64))
}

/// Platform export blob (Node tenantExportRows, to_jsonb rows).
/// Includes domain verificationToken exactly as Node SELECT * —
/// this value goes to the export file only, never a response/log.
pub async fn export_rows(conn: &mut PgConnection, id: Uuid) -> Result<Option<Value>, ApiError> {
    let tenant: Option<(Value,)> =
        sqlx::query_as(r#"SELECT to_jsonb(t) FROM "Tenant" t WHERE t.id = $1 LIMIT 1"#)
            .bind(id.to_string())
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    let Some((mut tenant,)) = tenant else {
        return Ok(None);
    };
    async fn fetch_agg(
        conn: &mut PgConnection,
        id: Uuid,
        table: &'static str,
    ) -> Result<Value, ApiError> {
        let sql = format!(
            r#"SELECT COALESCE(jsonb_agg(to_jsonb(x)), '[]'::jsonb)
               FROM "{table}" x WHERE x."tenantId"::text = $1::text"#
        );
        let row: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(id.to_string())
            .fetch_one(&mut *conn)
            .await
            .map_err(db_err)?;
        Ok(row.0)
    }
    let domains = fetch_agg(conn, id, "TenantDomain").await?;
    let plan_version_id = tenant
        .get("planVersionId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let plan_version = match &plan_version_id {
        Some(pv) => fetch_one_json(
            conn,
            r#"SELECT to_jsonb(pv) FROM "PlanVersion" pv WHERE pv.id::text = $1::text LIMIT 1"#,
            &[Some(pv.clone())],
        )
        .await?
        .unwrap_or(Value::Null),
        None => Value::Null,
    };
    let subscriptions = fetch_agg(conn, id, "Subscription").await?;
    let mut subscription = subscriptions
        .as_array()
        .and_then(|a| a.first().cloned())
        .unwrap_or(Value::Null);
    if let Some(obj) = subscription.as_object_mut() {
        let sub_pv_id = obj
            .get("planVersionId")
            .and_then(Value::as_str)
            .map(str::to_string);
        let sub_pv = match &sub_pv_id {
            Some(pv) => fetch_one_json(
                conn,
                r#"SELECT to_jsonb(pv) FROM "PlanVersion" pv WHERE pv.id::text = $1::text LIMIT 1"#,
                &[Some(pv.clone())],
            )
            .await?
            .unwrap_or(Value::Null),
            None => Value::Null,
        };
        let sub_id = obj.get("id").and_then(Value::as_str).map(str::to_string);
        let add_ons = match &sub_id {
            Some(sid) => {
                let row: (Value,) = sqlx::query_as(
                    r#"SELECT COALESCE(jsonb_agg(to_jsonb(x)), '[]'::jsonb)
                       FROM "SubscriptionAddOn" x WHERE x."subscriptionId"::text = $1::text"#,
                )
                .bind(sid)
                .fetch_one(&mut *conn)
                .await
                .map_err(db_err)?;
                row.0
            }
            None => json!([]),
        };
        obj.insert("planVersion".into(), sub_pv);
        obj.insert("addOns".into(), add_ons);
    }
    let invoices = fetch_agg(conn, id, "Invoice").await?;
    let mut invoices_out: Vec<Value> = Vec::new();
    if let Some(list) = invoices.as_array() {
        for invoice in list {
            let mut invoice = invoice.clone();
            let invoice_id = invoice
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            for (key, table) in [
                ("lines", "InvoiceLine"),
                ("proofs", "PaymentProof"),
                ("payments", "Payment"),
                ("creditNotes", "CreditNote"),
                ("couponRedemptions", "CouponRedemption"),
            ] {
                let sql = format!(
                    r#"SELECT COALESCE(jsonb_agg(to_jsonb(x)), '[]'::jsonb)
                       FROM "{table}" x WHERE x."invoiceId"::text = $1::text"#
                );
                let row: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(&invoice_id)
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(db_err)?;
                if let Some(obj) = invoice.as_object_mut() {
                    obj.insert(key.into(), row.0);
                }
            }
            invoices_out.push(invoice);
        }
    }
    let payment_proofs = fetch_agg(conn, id, "PaymentProof").await?;
    let payments = fetch_agg(conn, id, "Payment").await?;
    let credit_notes = fetch_agg(conn, id, "CreditNote").await?;
    let coupon_redemptions = fetch_agg(conn, id, "CouponRedemption").await?;
    let usage = fetch_agg(conn, id, "UsageDaily").await?;
    let impersonations = fetch_agg(conn, id, "ImpersonationSession").await?;
    let provisioning_jobs = fetch_agg(conn, id, "ProvisioningJob").await?;
    let audit_logs = fetch_agg(conn, id, "AuditLog").await?;
    if let Some(obj) = tenant.as_object_mut() {
        obj.insert("domains".into(), domains);
        obj.insert("planVersion".into(), plan_version);
        obj.insert("subscription".into(), subscription);
        obj.insert("invoices".into(), Value::Array(invoices_out));
        obj.insert("paymentProofs".into(), payment_proofs);
        obj.insert("payments".into(), payments);
        obj.insert("creditNotes".into(), credit_notes);
        obj.insert("couponRedemptions".into(), coupon_redemptions);
        obj.insert("usage".into(), usage);
        obj.insert("impersonations".into(), impersonations);
        obj.insert("provisioningJobs".into(), provisioning_jobs);
        obj.insert("auditLogs".into(), audit_logs);
    }
    Ok(Some(tenant))
}
