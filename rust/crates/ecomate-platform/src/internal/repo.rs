//! Internal SQL: registry build (exact Node listRegistryTenants
//! batches + registryBillingState + domains/billing settings) and
//! resolve-host lookups. verificationToken never selected.

use std::collections::HashMap;

use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::domains::domain_config_from_process_env;
use super::dto::effective_features;
use super::registry::{
    GrantRow, billing_state, effective_pricing, merge_addon_limits, merge_plan_limits,
    parse_pricing_slice, quota_state, resolve_blocked_areas, resolve_blocking_config,
    settings_pos_grace,
};
use crate::error::ApiError;
use ecomate_core::error::HttpError;

fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "internal query failed");
    ApiError(HttpError::internal())
}

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn iso_ms(expr: &str) -> String {
    format!("to_char({expr} AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')")
}

/// Epoch millis from an ISO ms-Z string (registry timestamps).
fn iso_to_ms(iso: &str) -> Option<i64> {
    time::OffsetDateTime::parse(iso, &time::format_description::well_known::Rfc3339)
        .ok()
        .map(|t| (t.unix_timestamp_nanos() / 1_000_000) as i64)
}

/// Stored PlatformSetting value (string rows JSON-parsed, Node
/// domainConfigSettingValue shape); absent = Null.
async fn setting_value(conn: &mut PgConnection, key: &str) -> Result<Value, ApiError> {
    let row: Option<(Value,)> =
        sqlx::query_as(r#"SELECT value FROM "PlatformSetting" WHERE key = $1 LIMIT 1"#)
            .bind(key)
            .fetch_optional(conn)
            .await
            .map_err(db_err)?;
    Ok(match row.map(|r| r.0) {
        Some(Value::String(s)) => serde_json::from_str(&s).unwrap_or(Value::String(s)),
        Some(v) => v,
        None => Value::Null,
    })
}

/// Registry payload: {domains, tenants} computation-complete
/// (blockedAreas/quotaState/trustedPostpaid/effectivePricing/
/// merged limits). `now_ms`/`now_wall` from the handler clock.
pub async fn registry_payload(
    conn: &mut PgConnection,
    now_wall: &str,
    now_ms: i64,
) -> Result<(Value, Vec<Value>), ApiError> {
    let stored_domains = setting_value(conn, "domains").await?;
    let domains = domain_config_from_process_env(Some(&stored_domains));
    let billing_settings = setting_value(conn, "billing_settings").await?;
    let settings_grace = settings_pos_grace(&billing_settings);

    let base_sql = format!(
        r#"SELECT jsonb_build_object(
             'id', t.id, 'slug', t.slug, 'isSystem', t."isSystem",
             'name', t.name, 'status', t.status,
             'trialEndsAt', {trial},
             'graceEndsAt', {grace},
             'planName', pl.name, 'planFeatures', pv.features,
             'planLimits', pv.limits, 'planPricing', pv.pricing,
             'planPrice', pv.price::text, 'planCurrency', pv.currency,
             'hasPlanVersion', pv.id IS NOT NULL,
             'blockingMode', bo.mode, 'blockingAreas', bo."blockedAreas",
             'subscription', CASE WHEN s.id IS NULL THEN NULL ELSE
               jsonb_build_object('status', s.status,
                 'trialEndsAt', {sub_trial},
                 'currentPeriodStart', {sub_start},
                 'currentPeriodEnd', {sub_end})
               END) AS j
           FROM "Tenant" t
           LEFT JOIN "Subscription" s ON s."tenantId" = t.id::uuid
           LEFT JOIN "PlanVersion" pv ON pv.id = t."planVersionId"
           LEFT JOIN "Plan" pl ON pl.id = pv."planId"
           LEFT JOIN "TenantBlockingOverride" bo ON bo."tenantId" = t.id::uuid
           WHERE t.status <> 'DELETED'
           ORDER BY t."createdAt" ASC, t.id ASC"#,
        trial = iso_ms(r#"t."trialEndsAt""#),
        grace = iso_ms(r#"t."graceEndsAt""#),
        sub_trial = iso_ms(r#"s."trialEndsAt""#),
        sub_start = iso_ms(r#"s."currentPeriodStart""#),
        sub_end = iso_ms(r#"s."currentPeriodEnd""#),
    );
    // Dynamic SQL: fixed fragments only, no user input interpolated.
    let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(base_sql))
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    let bases: Vec<Value> = rows.into_iter().map(|r| r.0).collect();
    if bases.is_empty() {
        return Ok((domains, Vec::new()));
    }
    let ids: Vec<Uuid> = bases
        .iter()
        .filter_map(|b| b["id"].as_str().and_then(|s| s.parse().ok()))
        .collect();

    let domain_rows: Vec<(Uuid, String, String, bool, String)> = sqlx::query_as(
        r#"SELECT "tenantId", host, status, "isPrimary", role
           FROM "TenantDomain" WHERE "tenantId" = ANY($1::uuid[]) ORDER BY id ASC"#,
    )
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;

    // Active add-ons only: startedAt <= now AND (endedAt IS NULL OR
    // endedAt > now), Node activeAddOnWhere parity.
    let addons: Vec<(Uuid, i64, Value, Value)> = sqlx::query_as(
        r#"SELECT s."tenantId", sa.quantity, a.features, a.limits
           FROM "SubscriptionAddOn" sa
           JOIN "Subscription" s ON s.id = sa."subscriptionId"
           JOIN "AddOn" a ON a.id = sa."addOnId"
           WHERE s."tenantId" = ANY($1::uuid[])
             AND sa."startedAt" <= $2::timestamp
             AND (sa."endedAt" IS NULL OR sa."endedAt" > $2::timestamp)
           ORDER BY sa.id ASC"#,
    )
    .bind(&ids)
    .bind(now_wall)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;

    let limit_overrides: Vec<(Uuid, String, Value)> = sqlx::query_as(
        r#"SELECT "tenantId", key, to_jsonb(value) FROM "TenantLimitOverride"
           WHERE "tenantId" = ANY($1::uuid[]) ORDER BY key ASC, id ASC"#,
    )
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;

    let pricing_overrides: Vec<(Uuid, String, String)> = sqlx::query_as(
        r#"SELECT "tenantId", key, value::text FROM "TenantPricingOverride"
           WHERE "tenantId" = ANY($1::uuid[]) ORDER BY key ASC, id ASC"#,
    )
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;

    let purchases: Vec<(Uuid, String, String, Value)> = sqlx::query_as(
        r#"SELECT "tenantId", type, "feeKey", effect FROM "TenantPurchase"
           WHERE "tenantId" = ANY($1::uuid[]) AND status = 'APPLIED'
             AND type IN ('RATE_TIER', 'FEATURE_UNLOCK')
           ORDER BY "appliedAt" ASC NULLS LAST, id ASC"#,
    )
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;

    // registryBillingState: grants for meter + '*', then OPEN
    // trusted-deposit invoices for '*' holders only.
    let grant_sql = format!(
        r#"SELECT "tenantId", metric, "revokedAt" IS NOT NULL,
                  "depositHeldAmount"::text, "peakMonthlyAmount"::text,
                  reason, {created}
           FROM "PostpaidGrant"
           WHERE "tenantId" = ANY($1::uuid[]) AND metric IN ('orders_per_month', '*')"#,
        created = iso_ms(r#""createdAt""#),
    );
    type GrantTuple = (
        Uuid,
        String,
        bool,
        String,
        String,
        Option<String>,
        Option<String>,
    );
    let grant_rows: Vec<GrantTuple> = sqlx::query_as(sqlx::AssertSqlSafe(grant_sql))
        .bind(&ids)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    let star_ids: Vec<Uuid> = {
        let mut seen: Vec<Uuid> = Vec::new();
        for (tid, metric, ..) in &grant_rows {
            if metric == "*" && !seen.contains(tid) {
                seen.push(*tid);
            }
        }
        seen
    };
    let open_invoices: Vec<(Uuid, Value)> = if star_ids.is_empty() {
        Vec::new()
    } else {
        sqlx::query_as(
            r#"SELECT "tenantId", metadata FROM "Invoice"
               WHERE "tenantId" = ANY($1::uuid[]) AND status = 'OPEN'
                 AND metadata->>'trustedDepositKind' IN ('initial', 'topup')"#,
        )
        .bind(&star_ids)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?
    };

    let mut hosts: HashMap<Uuid, Vec<String>> = HashMap::new();
    let mut main_host: HashMap<Uuid, String> = HashMap::new();
    let mut redirects: HashMap<Uuid, Vec<String>> = HashMap::new();
    for (tid, host, status, primary, role) in domain_rows {
        if primary {
            main_host.insert(tid, host.clone());
        }
        if status == "VERIFIED" || status == "ACTIVE" {
            hosts.entry(tid).or_default().push(host.clone());
            if role == "REDIRECT" {
                redirects.entry(tid).or_default().push(host);
            }
        }
    }
    let mut addon_features: HashMap<Uuid, Vec<String>> = HashMap::new();
    let mut addon_limits: HashMap<Uuid, Vec<(Value, Option<f64>)>> = HashMap::new();
    for (tid, quantity, features, limits) in addons {
        addon_features
            .entry(tid)
            .or_default()
            .extend(strings(&features));
        addon_limits
            .entry(tid)
            .or_default()
            .push((limits, Some(quantity as f64)));
    }
    let mut limit_map: HashMap<Uuid, Vec<(String, Value)>> = HashMap::new();
    for (tid, key, value) in limit_overrides {
        limit_map.entry(tid).or_default().push((key, value));
    }
    let mut pricing_map: HashMap<Uuid, Vec<(String, String)>> = HashMap::new();
    for (tid, key, value) in pricing_overrides {
        pricing_map.entry(tid).or_default().push((key, value));
    }
    let mut unlocks: HashMap<Uuid, Vec<String>> = HashMap::new();
    let mut rate_tiers: HashMap<Uuid, Vec<f64>> = HashMap::new();
    for (tid, kind, _fee_key, effect) in purchases {
        match kind.as_str() {
            "FEATURE_UNLOCK" => unlocks
                .entry(tid)
                .or_default()
                .extend(strings(&effect["features"])),
            "RATE_TIER" => {
                if let Some(rate) = effect["perOrderRate"].as_f64() {
                    rate_tiers.entry(tid).or_default().push(rate);
                }
            }
            _ => {}
        }
    }
    let mut grants: HashMap<Uuid, Vec<GrantRow>> = HashMap::new();
    for (tid, metric, revoked, held, peak, reason, granted_at) in grant_rows {
        grants.entry(tid).or_default().push(GrantRow {
            metric,
            revoked,
            deposit_held: held,
            peak_monthly: peak,
            reason,
            granted_at,
        });
    }
    let mut invoice_meta: HashMap<Uuid, Vec<Value>> = HashMap::new();
    for (tid, metadata) in open_invoices {
        invoice_meta.entry(tid).or_default().push(metadata);
    }

    let tenants = bases
        .iter()
        .map(|base| {
            let tid = base["id"]
                .as_str()
                .and_then(|s| s.parse::<Uuid>().ok())
                .unwrap_or(Uuid::nil());
            let is_system = base["isSystem"].as_bool().unwrap_or(false);
            let has_plan = base["hasPlanVersion"].as_bool().unwrap_or(false);
            let payment_pending = base["status"] == "PAYMENT_PENDING"
                || base["subscription"]["status"] == "PAYMENT_PENDING";
            let features = effective_features(
                &strings(&base["planFeatures"]),
                addon_features.get(&tid).map(Vec::as_slice).unwrap_or(&[]),
                unlocks.get(&tid).map(Vec::as_slice).unwrap_or(&[]),
                payment_pending,
                is_system,
            );
            let pricing = parse_pricing_slice(&base["planPricing"]);
            let override_areas = strings(&base["blockingAreas"]);
            let blocking_config = resolve_blocking_config(
                pricing.blocking.as_ref(),
                base["blockingMode"]
                    .as_str()
                    .map(|mode| (mode, override_areas.as_slice())),
            );
            let blocked_areas = if is_system {
                Vec::new()
            } else {
                resolve_blocked_areas(
                    base["subscription"]["status"].as_str(),
                    base["status"].as_str(),
                    base["graceEndsAt"].as_str().and_then(iso_to_ms),
                    &blocking_config,
                    now_ms,
                )
            };
            let limits = merge_addon_limits(
                merge_plan_limits(
                    &base["planLimits"],
                    limit_map.get(&tid).map(Vec::as_slice).unwrap_or(&[]),
                ),
                addon_limits.get(&tid).map(Vec::as_slice).unwrap_or(&[]),
            );
            let (postpaid, trusted) = billing_state(
                grants.get(&tid).map(Vec::as_slice).unwrap_or(&[]),
                invoice_meta.get(&tid).map(Vec::as_slice).unwrap_or(&[]),
            );
            let plan = if has_plan {
                json!({ "name": base["planName"], "features": features, "limits": limits })
            } else if is_system {
                json!({ "name": "EcoMate Support", "features": features, "limits": limits })
            } else {
                Value::Null
            };
            // Node registry subscription slice (no currentPeriodStart).
            let subscription = if base["subscription"].is_null() {
                Value::Null
            } else {
                json!({
                    "status": base["subscription"]["status"],
                    "trialEndsAt": base["subscription"]["trialEndsAt"],
                    "currentPeriodEnd": base["subscription"]["currentPeriodEnd"],
                })
            };
            json!({
                "id": base["id"], "slug": base["slug"], "name": base["name"],
                "status": base["status"], "isSystem": is_system,
                "trialEndsAt": base["trialEndsAt"],
                "graceEndsAt": base["graceEndsAt"],
                "hosts": hosts.get(&tid).cloned().unwrap_or_default(),
                "mainHost": main_host.get(&tid),
                "redirectHosts": redirects.get(&tid).cloned().unwrap_or_default(),
                "subscription": subscription,
                "plan": plan,
                "blockedAreas": blocked_areas,
                "quotaState": quota_state(
                    is_system,
                    pricing.metering.as_ref(),
                    base["subscription"]["currentPeriodStart"].as_str(),
                    base["subscription"]["currentPeriodEnd"].as_str(),
                    pricing.blocking.as_ref().and_then(|b| b.pos_grace_orders),
                    settings_grace,
                    postpaid,
                ),
                "trustedPostpaid": if is_system { Value::Null } else { trusted },
                "effectivePricing": effective_pricing(
                    has_plan.then(|| (
                        base["planPrice"].as_str().unwrap_or("0"),
                        base["planCurrency"].as_str(),
                        &base["planPricing"],
                    )),
                    pricing_map.get(&tid).map(Vec::as_slice).unwrap_or(&[]),
                    rate_tiers.get(&tid).map(Vec::as_slice).unwrap_or(&[]),
                ),
            })
        })
        .collect();
    Ok((domains, tenants))
}

/// Resolve by slug: {tenantId, slug, status} or None.
pub async fn tenant_by_slug(
    conn: &mut PgConnection,
    slug: &str,
) -> Result<Option<Value>, ApiError> {
    let row: Option<(Uuid, String, String)> =
        sqlx::query_as(r#"SELECT id, slug, status::text FROM "Tenant" WHERE slug = $1 LIMIT 1"#)
            .bind(slug)
            .fetch_optional(conn)
            .await
            .map_err(db_err)?;
    Ok(row.map(|(id, slug, status)| json!({"tenantId": id, "slug": slug, "status": status})))
}

/// Resolve by custom domain host (usable rule applied by caller SQL).
pub async fn tenant_by_domain(
    conn: &mut PgConnection,
    host: &str,
) -> Result<Option<Value>, ApiError> {
    let row: Option<(Uuid, String, String)> = sqlx::query_as(
        r#"SELECT t.id, t.slug, t.status::text
           FROM "TenantDomain" d JOIN "Tenant" t ON t.id = d."tenantId"
           WHERE d.host = $1
             AND (d.type = 'SUBDOMAIN' OR d.status IN ('VERIFIED', 'ACTIVE'))
           LIMIT 1"#,
    )
    .bind(host)
    .fetch_optional(conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|(id, slug, status)| json!({"tenantId": id, "slug": slug, "status": status})))
}
