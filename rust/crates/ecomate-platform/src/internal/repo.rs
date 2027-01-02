//! Internal SQL: registry build (exact Node listRegistryTenants
//! batches + registryBillingState + domains/billing settings) and
//! resolve-host lookups. verificationToken never selected.

use std::collections::HashMap;

use serde_json::{Value, json};
use sqlx::PgConnection;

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
        sqlx::query_as(r#"SELECT to_jsonb(value) FROM "PlatformSetting" WHERE key = $1 LIMIT 1"#)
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
           LEFT JOIN "Subscription" s ON s."tenantId"::text = t.id::text
           LEFT JOIN "PlanVersion" pv ON pv.id::text = t."planVersionId"::text
           LEFT JOIN "Plan" pl ON pl.id::text = pv."planId"::text
           LEFT JOIN "TenantBlockingOverride" bo ON bo."tenantId"::text = t.id::text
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
    let ids: Vec<String> = bases
        .iter()
        .filter_map(|b| b["id"].as_str().map(str::to_string))
        .collect();

    // websiteId/websiteRole via to_jsonb so this query also runs
    // before the Phase 1 DDL (production not yet approved):
    // absent columns read as NULL, legacy shape preserved.
    type DomainRow = (
        String,
        String,
        String,
        bool,
        String,
        String,
        Option<String>,
        Option<String>,
    );
    let domain_rows: Vec<DomainRow> = sqlx::query_as(
        r#"SELECT "tenantId"::text, host::text, status::text, "isPrimary"::boolean,
                  role::text, type::text,
                  to_jsonb("TenantDomain")->>'websiteId',
                  to_jsonb("TenantDomain")->>'websiteRole'
           FROM "TenantDomain" WHERE "tenantId"::text = ANY($1::text[]) ORDER BY id ASC"#,
    )
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;

    // Websites (Phase 1 table; absent pre-DDL => empty, guarded
    // by to_regclass so production keeps the legacy payload).
    let mut website_rows: Vec<Value> = sqlx::query_as::<_, (Value,)>(
        r#"SELECT CASE WHEN to_regclass('"Website"') IS NULL THEN '[]'::jsonb
             ELSE COALESCE((
               SELECT jsonb_agg(jsonb_build_object(
                        'id', w.id::text, 'tenantId', w."tenantId"::text,
                        'slug', w.slug, 'name', w.name, 'status', w.status,
                        'isDefault', w."isDefault", 'templateId', w."templateId",
                        'templateVersion', w."templateVersion",
                        'sortOrder', w."sortOrder")
                      ORDER BY w."sortOrder" ASC, w."createdAt" ASC)
               FROM "Website" w WHERE w."tenantId"::text = ANY($1::text[])
             ), '[]'::jsonb) END"#,
    )
    .bind(&ids)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?
    .0
    .as_array()
    .cloned()
    .unwrap_or_default();

    // Backfill-in-payload: a tenant with no live Website row
    // (created before the Phase 1 DDL, sole default deleted,
    // provisioning gap) must still publish a REAL default
    // website identity — deterministic id, Classic template —
    // or tenant-api resolves website_id=None, is_default faked,
    // and the storefront cache falls back to a tenant-only key
    // shared with the tenant's other websites. The heal
    // migration writes this same row to the DB; until it runs
    // (or on a DB it has not reached) the payload carries it.
    // Guarded by to_regclass like the query above (pre-DDL
    // production keeps the legacy payload).
    let synthetic_rows: Vec<Value> = sqlx::query_as::<_, (Value,)>(
        r#"SELECT CASE WHEN to_regclass('"Website"') IS NULL THEN '[]'::jsonb
             ELSE COALESCE((
               SELECT jsonb_agg(jsonb_build_object(
                        'id', md5(t.id::text || ':default-website')::uuid::text,
                        'tenantId', t.id::text,
                        'slug', COALESCE(NULLIF(t.slug, ''), t.id::text),
                        'name', COALESCE(NULLIF(t.slug, ''), t.id::text),
                        'status', 'ACTIVE', 'isDefault', true,
                        'templateId', 'classic', 'templateVersion', NULL,
                        'sortOrder', 0))
               FROM "Tenant" t
               WHERE t.id::text = ANY($1::text[])
                 AND NOT EXISTS (
                   SELECT 1 FROM "Website" w
                   WHERE w."tenantId"::text = t.id::text
                     AND w.status <> 'DELETED')
             ), '[]'::jsonb) END"#,
    )
    .bind(&ids)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?
    .0
    .as_array()
    .cloned()
    .unwrap_or_default();
    website_rows.extend(synthetic_rows);

    // Active add-ons only: startedAt <= now AND (endedAt IS NULL OR
    // endedAt > now), Node activeAddOnWhere parity.
    let addons: Vec<(String, i64, Value, Value, String)> = sqlx::query_as(
        r#"SELECT s."tenantId"::text, sa.quantity::bigint, to_jsonb(a.features), to_jsonb(a.limits), a.slug::text
           FROM "SubscriptionAddOn" sa
           JOIN "Subscription" s ON s.id::text = sa."subscriptionId"::text
           JOIN "AddOn" a ON a.id::text = sa."addOnId"::text
           WHERE s."tenantId"::text = ANY($1::text[])
             AND sa."startedAt" <= $2::timestamp
             AND (sa."endedAt" IS NULL OR sa."endedAt" > $2::timestamp)
           ORDER BY sa.id ASC"#,
    )
    .bind(&ids)
    .bind(now_wall)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;

    let limit_overrides: Vec<(String, String, Value)> = sqlx::query_as(
        r#"SELECT "tenantId"::text, key::text, to_jsonb(value) FROM "TenantLimitOverride"
           WHERE "tenantId"::text = ANY($1::text[]) ORDER BY key ASC, id ASC"#,
    )
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;

    let pricing_overrides: Vec<(String, String, String)> = sqlx::query_as(
        r#"SELECT "tenantId"::text, key::text, value::text FROM "TenantPricingOverride"
           WHERE "tenantId"::text = ANY($1::text[]) ORDER BY key ASC, id ASC"#,
    )
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;

    let purchases: Vec<(String, String, String, Value)> = sqlx::query_as(
        r#"SELECT "tenantId"::text, type::text, "feeKey"::text, to_jsonb(effect) FROM "TenantPurchase"
           WHERE "tenantId"::text = ANY($1::text[]) AND status = 'APPLIED'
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
        r#"SELECT "tenantId"::text, metric::text, ("revokedAt" IS NOT NULL)::boolean,
                  "depositHeldAmount"::text, "peakMonthlyAmount"::text,
                  reason::text, {created}
           FROM "PostpaidGrant"
           WHERE "tenantId"::text = ANY($1::text[]) AND metric IN ('orders_per_month', '*')"#,
        created = iso_ms(r#""createdAt""#),
    );
    type GrantTuple = (
        String,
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
    let star_ids: Vec<String> = {
        let mut seen: Vec<String> = Vec::new();
        for (tid, metric, ..) in &grant_rows {
            if metric == "*" && !seen.contains(tid) {
                seen.push(tid.clone());
            }
        }
        seen
    };
    let open_invoices: Vec<(String, Value)> = if star_ids.is_empty() {
        Vec::new()
    } else {
        sqlx::query_as(
            r#"SELECT "tenantId"::text, to_jsonb(metadata) FROM "Invoice"
               WHERE "tenantId"::text = ANY($1::text[]) AND status = 'OPEN'
                 AND metadata->>'trustedDepositKind' IN ('initial', 'topup')"#,
        )
        .bind(&star_ids)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?
    };

    let mut hosts: HashMap<String, Vec<String>> = HashMap::new();
    let mut main_host: HashMap<String, String> = HashMap::new();
    let mut redirects: HashMap<String, Vec<String>> = HashMap::new();
    // website_id -> host entries; tenant -> website payloads
    let mut website_hosts: HashMap<String, Vec<Value>> = HashMap::new();
    let mut website_main: HashMap<String, String> = HashMap::new();
    for (tid, host, status, primary, role, kind, website_id, website_role) in domain_rows {
        // Platform-owned subdomain rows publish even when a
        // legacy row is still PENDING (provisioning seeded
        // PENDING while the registry only published
        // VERIFIED|ACTIVE, so new tenants never resolved by
        // host). Custom domains still require verification.
        let publishable = status == "VERIFIED" || status == "ACTIVE" || kind == "SUBDOMAIN";
        if primary && publishable {
            main_host.insert(tid.clone(), host.clone());
        }
        if publishable {
            hosts.entry(tid.clone()).or_default().push(host.clone());
            if role == "REDIRECT" {
                redirects.entry(tid.clone()).or_default().push(host.clone());
            }
            if let Some(wid) = &website_id {
                website_hosts.entry(wid.clone()).or_default().push(json!({
                    "host": host,
                    "role": website_role,
                    "isRedirect": role == "REDIRECT" || website_role.as_deref() == Some("ALIAS"),
                }));
                // Website main: verified custom PRIMARY wins, then
                // the subdomain fallback. A legacy subdomain row
                // can still carry role PRIMARY (created before the
                // SUBDOMAIN_FALLBACK fix) — it must never outrank
                // the custom main merely by being created first.
                // The claimed tenant-prefixed fallback outranks a
                // legacy bare-slug subdomain row of the same
                // website, so routing canonicalises to it.
                let rank = match website_role.as_deref() {
                    Some("PRIMARY") if kind != "SUBDOMAIN" => 3,
                    Some("SUBDOMAIN_FALLBACK") => 2,
                    _ if kind == "SUBDOMAIN" => 1,
                    _ if primary => 1,
                    _ => 0,
                };
                if rank > 0 {
                    let key = format!("{wid}#{rank}");
                    website_main.entry(key).or_insert_with(|| host.clone());
                }
            }
        }
    }
    let mut websites_by_tenant: HashMap<String, Vec<Value>> = HashMap::new();
    for w in &website_rows {
        let wid = w["id"].as_str().unwrap_or_default().to_string();
        let main = website_main
            .get(&format!("{wid}#3"))
            .or_else(|| website_main.get(&format!("{wid}#2")))
            .or_else(|| website_main.get(&format!("{wid}#1")))
            .cloned();
        let mut payload = w.clone();
        if let Some(obj) = payload.as_object_mut() {
            obj.remove("tenantId");
            obj.remove("sortOrder");
            obj.insert(
                "mainHost".into(),
                main.map(Value::String).unwrap_or(Value::Null),
            );
            obj.insert(
                "hosts".into(),
                json!(website_hosts.get(&wid).cloned().unwrap_or_default()),
            );
        }
        websites_by_tenant
            .entry(w["tenantId"].as_str().unwrap_or_default().to_string())
            .or_default()
            .push(payload);
    }
    let mut addon_features: HashMap<String, Vec<String>> = HashMap::new();
    let mut addon_limits: HashMap<String, Vec<(Value, Option<f64>)>> = HashMap::new();
    for (tid, quantity, features, limits, slug) in addons {
        addon_features
            .entry(tid.clone())
            .or_default()
            .extend(strings(&features).into_iter().chain([slug]));
        addon_limits
            .entry(tid)
            .or_default()
            .push((limits, Some(quantity as f64)));
    }
    let mut limit_map: HashMap<String, Vec<(String, Value)>> = HashMap::new();
    for (tid, key, value) in limit_overrides {
        limit_map.entry(tid).or_default().push((key, value));
    }
    let mut pricing_map: HashMap<String, Vec<(String, String)>> = HashMap::new();
    for (tid, key, value) in pricing_overrides {
        pricing_map.entry(tid).or_default().push((key, value));
    }
    let mut unlocks: HashMap<String, Vec<String>> = HashMap::new();
    let mut rate_tiers: HashMap<String, Vec<f64>> = HashMap::new();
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
    // Per-tenant feature overrides (console toggles), applied
    // last in effective_features.
    let feature_overrides = crate::tenant_features::repo::load_many(conn, &ids).await?;
    let mut grants: HashMap<String, Vec<GrantRow>> = HashMap::new();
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
    let mut invoice_meta: HashMap<String, Vec<Value>> = HashMap::new();
    for (tid, metadata) in open_invoices {
        invoice_meta.entry(tid).or_default().push(metadata);
    }

    let tenants = bases
        .iter()
        .map(|base| {
            let tid = base["id"].as_str().unwrap_or_default();
            let is_system = base["isSystem"].as_bool().unwrap_or(false);
            let has_plan = base["hasPlanVersion"].as_bool().unwrap_or(false);
            let payment_pending = base["status"] == "PAYMENT_PENDING"
                || base["subscription"]["status"] == "PAYMENT_PENDING";
            let overrides = feature_overrides.get(tid).cloned().unwrap_or_default();
            let features = effective_features(
                &strings(&base["planFeatures"]),
                addon_features.get(tid).map(Vec::as_slice).unwrap_or(&[]),
                unlocks.get(tid).map(Vec::as_slice).unwrap_or(&[]),
                payment_pending,
                is_system,
                &overrides,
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
                    limit_map.get(tid).map(Vec::as_slice).unwrap_or(&[]),
                ),
                addon_limits.get(tid).map(Vec::as_slice).unwrap_or(&[]),
            );
            let (postpaid, trusted) = billing_state(
                grants.get(tid).map(Vec::as_slice).unwrap_or(&[]),
                invoice_meta.get(tid).map(Vec::as_slice).unwrap_or(&[]),
            );
            // A tenant with no plan version but enabled feature
            // overrides still needs a plan object, or the
            // tenant-api snapshot would drop the granted
            // features entirely.
            let plan = if has_plan {
                json!({ "name": base["planName"], "features": features, "limits": limits })
            } else if is_system {
                json!({ "name": "EcoMate Support", "features": features, "limits": limits })
            } else if !features.is_empty() {
                json!({ "name": Value::Null, "features": features, "limits": limits })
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
                "hosts": hosts.get(tid).cloned().unwrap_or_default(),
                "mainHost": websites_by_tenant.get(tid)
                    .and_then(|ws| ws.iter().find(|w| w["isDefault"] == json!(true)))
                    .and_then(|w| w["mainHost"].as_str().map(str::to_string))
                    .or_else(|| main_host.get(tid).cloned()),
                "websites": websites_by_tenant.get(tid).cloned().unwrap_or_default(),
                "redirectHosts": redirects.get(tid).cloned().unwrap_or_default(),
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
                    pricing_map.get(tid).map(Vec::as_slice).unwrap_or(&[]),
                    rate_tiers.get(tid).map(Vec::as_slice).unwrap_or(&[]),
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
    let row: Option<(String, String, String)> = sqlx::query_as(
        r#"SELECT id::text, slug::text, status::text FROM "Tenant" WHERE slug = $1 LIMIT 1"#,
    )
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
    let row: Option<(String, String, String)> = sqlx::query_as(
        r#"SELECT t.id::text, t.slug::text, t.status::text
           FROM "TenantDomain" d JOIN "Tenant" t ON t.id::text = d."tenantId"::text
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
