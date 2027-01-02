//! Phase 5 lifecycle SQL. Every mutation runs in the caller's
//! platform tx (system_write) and records an AuditLog row in the
//! same tx: system writes do not get the operator audit hook,
//! so lifecycle/domain changes audit explicitly here (Boss:
//! audit log on every lifecycle + domain change).
//!
//! Delete is soft: the Website row stays DELETED, its domains
//! are quarantined 30 days then released, and tenant-DB order
//! history / invoice snapshots are never touched (they carry
//! website_id + name snapshot from Phase 4/7).

use serde_json::{Value, json};
use sqlx::PgConnection;

use super::config::{
    CONFIG_KEY, CreateDecision, EntitlementFacts, LifecycleConfig, QUARANTINE_DAYS,
    actor_may_manage, allowed_active, billing_quantity, create_decision, quarantine_blocks,
    reserved_slug, valid_slug,
};
use crate::audit::record::{AuditEvent, record};
use crate::error::ApiError;
use crate::rowjson::{db_err, new_id, wall_now};
use ecomate_core::error::HttpError;

fn bad(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(m))
}
fn forbidden(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::forbidden(m))
}
fn conflict(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::conflict(m))
}
fn not_found(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::not_found(m))
}

/// Tenant actor forwarded by tenant-api after its own Owner/
/// Admin gate; re-checked here (defense in depth).
#[derive(Debug, Clone)]
pub struct Actor {
    /// Central (Better Auth) user id forwarded by tenant-api.
    /// A tenant owner/admin usually has NO PlatformUser row, so
    /// audit recording must not FK-depend on one (record.rs).
    pub user_id: String,
    pub role: String,
    pub name: String,
    pub email: String,
}

impl Actor {
    pub fn require_manager(&self) -> Result<(), ApiError> {
        if actor_may_manage(Some(&self.role)) {
            Ok(())
        } else {
            Err(forbidden(
                "Only the owner or an admin may manage EcoMate Websites",
            ))
        }
    }
}

async fn audit(
    conn: &mut PgConnection,
    actor: &Actor,
    tenant_id: &str,
    action: &str,
    website_id: &str,
    after: Value,
) -> Result<(), ApiError> {
    let mut event = AuditEvent::tenant(tenant_id, "Website", website_id).with_after(after);
    event.tenant_actor = true;
    if !actor.name.is_empty() {
        event.actor_name = Some(actor.name.clone());
    }
    if !actor.email.is_empty() {
        event.actor_email = Some(actor.email.clone());
    }
    record(conn, &actor.user_id, action, &event).await
}

pub async fn load_config(conn: &mut PgConnection) -> Result<LifecycleConfig, ApiError> {
    let row: Option<(Value,)> =
        sqlx::query_as(r#"SELECT value FROM "PlatformSetting" WHERE key = $1 LIMIT 1"#)
            .bind(CONFIG_KEY)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    let stored = row.map(|(v,)| match v {
        Value::String(s) => serde_json::from_str(&s).unwrap_or(Value::String(s)),
        other => other,
    });
    Ok(LifecycleConfig::from_stored(stored.as_ref()))
}

pub async fn save_config(conn: &mut PgConnection, cfg: &LifecycleConfig) -> Result<(), ApiError> {
    sqlx::query(
        r#"INSERT INTO "PlatformSetting" (key, value, "updatedAt")
           VALUES ($1, $2::jsonb, $3::timestamp)
           ON CONFLICT (key) DO UPDATE
           SET value = EXCLUDED.value, "updatedAt" = EXCLUDED."updatedAt""#,
    )
    .bind(CONFIG_KEY)
    .bind(cfg.to_json())
    .bind(wall_now())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// Extra-website add-on as configured in console pricing. Price
/// is Boss input: absent/inactive/zero = not configured.
pub async fn extra_addon(conn: &mut PgConnection, slug: &str) -> Result<Option<Value>, ApiError> {
    let row: Option<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object(
             'id', id::text, 'slug', slug, 'name', name,
             'price', price::text, 'currency', currency,
             'interval', interval::text, 'isActive', "isActive")
           FROM "AddOn" WHERE slug = $1 LIMIT 1"#,
    )
    .bind(slug)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|(mut v,)| {
        let price: f64 = v["price"]
            .as_str()
            .and_then(|p| p.parse().ok())
            .unwrap_or(0.0);
        let configured = v["isActive"].as_bool() == Some(true) && price > 0.0;
        if let Some(obj) = v.as_object_mut() {
            obj.insert("priceConfigured".into(), json!(configured));
        }
        v
    }))
}

fn price_configured(addon: &Option<Value>) -> bool {
    addon
        .as_ref()
        .and_then(|a| a["priceConfigured"].as_bool())
        .unwrap_or(false)
}

struct TenantFacts {
    facts: EntitlementFacts,
    subscription_id: Option<String>,
}

/// Entitlement from plan features + active add-on features
/// (module slug expansion) + feature unlocks, with the
/// per-tenant override winning — same sources as the registry.
async fn tenant_facts(
    conn: &mut PgConnection,
    tenant_id: &str,
) -> Result<Option<TenantFacts>, ApiError> {
    type Row = (
        String,
        Option<String>,
        Option<String>,
        Option<Value>,
        Option<Value>,
    );
    let row: Option<Row> = sqlx::query_as(
        r#"SELECT t.status::text, s.id::text, s.status::text,
                  to_jsonb(pv.features), to_jsonb(spv.features)
           FROM "Tenant" t
           LEFT JOIN LATERAL (
             SELECT * FROM "Subscription" s0
             WHERE s0."tenantId"::text = t.id::text
             ORDER BY s0."createdAt" DESC, s0.id::text DESC LIMIT 1
           ) s ON true
           LEFT JOIN "PlanVersion" pv ON pv.id::text = t."planVersionId"::text
           LEFT JOIN "PlanVersion" spv ON spv.id::text = s."planVersionId"::text
           WHERE t.id::text = $1::text LIMIT 1"#,
    )
    .bind(tenant_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some((tenant_status, subscription_id, sub_status, pv_features, spv_features)) = row else {
        return Ok(None);
    };
    let plan_features = if subscription_id.is_some() {
        spv_features.or(pv_features)
    } else {
        pv_features
    };
    let mut features: Vec<String> = plan_features
        .as_ref()
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|f| f.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    if let Some(sub_id) = &subscription_id {
        let rows: Vec<(String, Value)> = sqlx::query_as(
            r#"SELECT a.slug, to_jsonb(a.features) FROM "SubscriptionAddOn" sa
               JOIN "AddOn" a ON a.id::text = sa."addOnId"::text
               WHERE sa."subscriptionId"::text = $1::text
                 AND sa."startedAt" <= $2::timestamp
                 AND (sa."endedAt" IS NULL OR sa."endedAt" > $2::timestamp)"#,
        )
        .bind(sub_id)
        .bind(wall_now())
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        for (slug, addon_features) in rows {
            // Module add-on slug expansion (registry parity).
            if slug.eq_ignore_ascii_case("storefront") {
                features.push("storefront".to_string());
            }
            if let Some(list) = addon_features.as_array() {
                features.extend(list.iter().filter_map(|f| f.as_str().map(str::to_string)));
            }
        }
    }
    let purchases: Vec<(Value,)> = sqlx::query_as(
        r#"SELECT to_jsonb(effect) FROM "TenantPurchase"
           WHERE "tenantId"::text = $1::text AND status = 'APPLIED'::"PurchaseStatus"
             AND type = 'FEATURE_UNLOCK'::"PurchaseType""#,
    )
    .bind(tenant_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    for (effect,) in purchases {
        if let Some(list) = effect.get("features").and_then(Value::as_array) {
            features.extend(list.iter().filter_map(|f| f.as_str().map(str::to_string)));
        }
    }
    let override_state = crate::tenant_features::repo::load(conn, tenant_id)
        .await?
        .state_of("storefront");
    let has_website = match override_state {
        Some(granted) => granted,
        None => features.iter().any(|f| f == "storefront" || f == "*"),
    };
    let payment_pending =
        tenant_status == "PAYMENT_PENDING" || sub_status.as_deref() == Some("PAYMENT_PENDING");
    let trial = sub_status.as_deref() == Some("TRIAL")
        || (tenant_status == "TRIAL" && sub_status.as_deref() != Some("ACTIVE"));
    Ok(Some(TenantFacts {
        facts: EntitlementFacts {
            has_website,
            trial,
            payment_pending,
        },
        subscription_id,
    }))
}

#[derive(Debug, Clone)]
struct WebsiteRow {
    id: String,
    slug: String,
    status: String,
    is_default: bool,
    disabled_reason: Option<String>,
}

async fn websites(conn: &mut PgConnection, tenant_id: &str) -> Result<Vec<WebsiteRow>, ApiError> {
    let rows: Vec<(String, String, String, bool, Option<String>)> = sqlx::query_as(
        r#"SELECT id, slug, status, "isDefault",
                  to_jsonb("Website")->>'disabledReason'
           FROM "Website"
           WHERE "tenantId"::text = $1::text AND status <> 'DELETED'
           ORDER BY "isDefault" DESC, "sortOrder" ASC, "createdAt" ASC, id ASC"#,
    )
    .bind(tenant_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(rows
        .into_iter()
        .map(
            |(id, slug, status, is_default, disabled_reason)| WebsiteRow {
                id,
                slug,
                status,
                is_default,
                disabled_reason,
            },
        )
        .collect())
}

fn count_status(rows: &[WebsiteRow], status: &str) -> i64 {
    rows.iter().filter(|w| w.status == status).count() as i64
}

async fn set_status(
    conn: &mut PgConnection,
    website_id: &str,
    status: &str,
    disabled_reason: Option<&str>,
) -> Result<(), ApiError> {
    sqlx::query(
        r#"UPDATE "Website"
           SET status = $2, "disabledReason" = $3, "updatedAt" = now()
           WHERE id = $1"#,
    )
    .bind(website_id)
    .bind(status)
    .bind(disabled_reason)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// Sync SubscriptionAddOn.quantity for the extra-website add-on.
/// Charge off / price unconfigured / no subscription: quantity
/// is reported, nothing is attached or charged (reconcile on
/// the next lifecycle event once Boss enables charging).
async fn sync_billing(
    conn: &mut PgConnection,
    cfg: &LifecycleConfig,
    addon: &Option<Value>,
    subscription_id: Option<&str>,
    active_count: i64,
) -> Result<Value, ApiError> {
    let quantity = billing_quantity(active_count);
    let configured = price_configured(addon);
    let mut synced = false;
    if cfg.charge_enabled
        && configured
        && let (Some(addon), Some(sub_id)) = (addon, subscription_id)
    {
        let addon_id = addon["id"].as_str().unwrap_or_default();
        if quantity == 0 {
            sqlx::query(
                r#"UPDATE "SubscriptionAddOn" SET "endedAt" = $3::timestamp
                   WHERE "subscriptionId"::text = $1::text
                     AND "addOnId"::text = $2::text AND "endedAt" IS NULL"#,
            )
            .bind(sub_id)
            .bind(addon_id)
            .bind(wall_now())
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        } else {
            sqlx::query(
                r#"INSERT INTO "SubscriptionAddOn" (id, "subscriptionId",
                     "addOnId", "startedAt", "endedAt", "trialGranted",
                     quantity, "confirmedAt")
                   VALUES ($1::uuid, $2::uuid, $3::uuid, $4::timestamp,
                     NULL, false, $5::int, $4::timestamp)
                   ON CONFLICT ("subscriptionId", "addOnId") DO UPDATE SET
                     quantity = EXCLUDED.quantity,
                     "endedAt" = NULL,
                     "startedAt" = CASE
                       WHEN "SubscriptionAddOn"."endedAt" IS NOT NULL
                       THEN EXCLUDED."startedAt"
                       ELSE "SubscriptionAddOn"."startedAt" END"#,
            )
            .bind(new_id())
            .bind(sub_id)
            .bind(addon_id)
            .bind(wall_now())
            .bind(quantity.to_string())
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        }
        synced = true;
    }
    Ok(json!({
        "quantity": quantity,
        "chargeEnabled": cfg.charge_enabled,
        "priceConfigured": configured,
        "synced": synced,
        "addOnSlug": cfg.extra_addon_slug,
        "price": addon.as_ref().map(|a| a["price"].clone()).unwrap_or(Value::Null),
        "currency": addon.as_ref().map(|a| a["currency"].clone()).unwrap_or(Value::Null),
    }))
}

/// Reconcile entitlement state and return the entitlement view:
/// pending-payment activation on approval, downgrade choice
/// window + grace enforcement (default survives, rest public
/// off, never deleted), re-upgrade restore, billing quantity.
/// Lazy by design: runs on entitlement read + every mutation.
pub async fn reconcile(
    conn: &mut PgConnection,
    tenant_id: &str,
    actor: &Actor,
) -> Result<Value, ApiError> {
    let cfg = load_config(conn).await?;
    let tenant = tenant_facts(conn, tenant_id)
        .await?
        .ok_or_else(|| not_found("Tenant not found"))?;
    let allowed = allowed_active(&tenant.facts, &cfg);
    let mut changed: Vec<String> = Vec::new();

    // Payment approved: PENDING_PAYMENT websites activate
    // instantly (whole-tenant gate rule unchanged), up to the
    // allowed count; extras stay pending until a slot frees.
    if !tenant.facts.payment_pending && tenant.facts.has_website {
        let rows = websites(conn, tenant_id).await?;
        let active = count_status(&rows, "ACTIVE");
        for (active, w) in (active..).zip(rows.iter().filter(|w| w.status == "PENDING_PAYMENT")) {
            if active >= allowed {
                break;
            }
            set_status(conn, &w.id, "ACTIVE", None).await?;
            changed.push(format!("activated:{}", w.id));
        }
    }

    let rows = websites(conn, tenant_id).await?;
    let active = count_status(&rows, "ACTIVE");

    // Downgrade state row (choice window + restore marker).
    let state: Option<(i32, Option<String>, bool)> = sqlx::query_as(
        r#"SELECT "allowedActive",
                  to_char("graceEndsAt" AT TIME ZONE 'UTC',
                          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  "graceEndsAt" IS NOT NULL AND "graceEndsAt" <= now()
           FROM "WebsiteEntitlementState" WHERE "tenantId" = $1"#,
    )
    .bind(tenant_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;

    let mut choice_required = false;
    let mut grace_ends_at: Option<String> = None;
    if active > allowed {
        // Start (or keep) the choice window.
        let row: (String, bool) = sqlx::query_as(
            r#"INSERT INTO "WebsiteEntitlementState"
                 ("tenantId", "allowedActive", "choiceRequiredSince",
                  "graceEndsAt", "updatedAt")
               VALUES ($1, $2, now(), now() + ($3::int * interval '1 day'), now())
               ON CONFLICT ("tenantId") DO UPDATE SET
                 "allowedActive" = EXCLUDED."allowedActive",
                 "choiceRequiredSince" = COALESCE(
                   "WebsiteEntitlementState"."choiceRequiredSince", now()),
                 "graceEndsAt" = COALESCE(
                   "WebsiteEntitlementState"."graceEndsAt",
                   now() + ($3::int * interval '1 day')),
                 "updatedAt" = now()
               RETURNING to_char("graceEndsAt" AT TIME ZONE 'UTC',
                                 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                         "graceEndsAt" <= now()"#,
        )
        .bind(tenant_id)
        .bind(allowed as i32)
        .bind(cfg.grace_days as i32)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
        grace_ends_at = Some(row.0);
        if row.1 {
            // Grace over, no choice made: default (then earliest)
            // survives, the rest go public-off. Data kept, never
            // auto-deleted; re-upgrade restores them.
            let mut kept = 0i64;
            for w in rows.iter().filter(|w| w.status == "ACTIVE") {
                kept += 1;
                if kept > allowed {
                    set_status(conn, &w.id, "DISABLED", Some("DOWNGRADE")).await?;
                    changed.push(format!("downgrade-disabled:{}", w.id));
                }
            }
            sqlx::query(
                r#"UPDATE "WebsiteEntitlementState"
                   SET "choiceRequiredSince" = NULL, "graceEndsAt" = NULL,
                       "updatedAt" = now()
                   WHERE "tenantId" = $1"#,
            )
            .bind(tenant_id)
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
            grace_ends_at = None;
        } else {
            choice_required = true;
        }
    } else if let Some((stored_allowed, _, _)) = state {
        if allowed > i64::from(stored_allowed) {
            // Re-upgrade: restore downgrade-disabled websites up
            // to the new allowance (manual disables stay off).
            for (active_now, w) in (active..).zip(rows.iter().filter(|w| {
                w.status == "DISABLED" && w.disabled_reason.as_deref() == Some("DOWNGRADE")
            })) {
                if active_now >= allowed {
                    break;
                }
                set_status(conn, &w.id, "ACTIVE", None).await?;
                changed.push(format!("restored:{}", w.id));
            }
            sqlx::query(r#"DELETE FROM "WebsiteEntitlementState" WHERE "tenantId" = $1"#)
                .bind(tenant_id)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
        } else if active <= allowed {
            // Choice made / count fixed by hand: close the window
            // but keep the row as the restore marker when
            // downgrade-disabled websites remain.
            let has_downgrade_disabled = rows.iter().any(|w| {
                w.status == "DISABLED" && w.disabled_reason.as_deref() == Some("DOWNGRADE")
            });
            if has_downgrade_disabled {
                sqlx::query(
                    r#"UPDATE "WebsiteEntitlementState"
                       SET "choiceRequiredSince" = NULL, "graceEndsAt" = NULL,
                           "updatedAt" = now()
                       WHERE "tenantId" = $1"#,
                )
                .bind(tenant_id)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
            } else {
                sqlx::query(r#"DELETE FROM "WebsiteEntitlementState" WHERE "tenantId" = $1"#)
                    .bind(tenant_id)
                    .execute(&mut *conn)
                    .await
                    .map_err(db_err)?;
            }
        }
    }

    let rows = websites(conn, tenant_id).await?;
    let active = count_status(&rows, "ACTIVE");
    let addon = extra_addon(conn, &cfg.extra_addon_slug).await?;
    let billing = sync_billing(
        conn,
        &cfg,
        &addon,
        tenant.subscription_id.as_deref(),
        active,
    )
    .await?;

    if !changed.is_empty() {
        audit(
            conn,
            actor,
            tenant_id,
            "websites.lifecycle.reconcile",
            tenant_id,
            json!({ "changed": changed, "allowedActive": allowed }),
        )
        .await?;
    }

    let tenant_slug: Option<(String,)> =
        sqlx::query_as(r#"SELECT slug::text FROM "Tenant" WHERE id::text = $1::text LIMIT 1"#)
            .bind(tenant_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    Ok(json!({
        "enabled": true,
        // Configured-primary base + tenant slug for the create
        // dialog's subdomain preview: a secondary website is
        // {tenantSlug}-{slug}.<primaryDomain>, never a literal.
        "primaryDomain": primary_domain(conn).await,
        "tenantSlug": tenant_slug.map(|r| r.0),
        "hasWebsite": tenant.facts.has_website,
        "trial": tenant.facts.trial,
        "paymentPending": tenant.facts.payment_pending,
        "allowedActive": allowed,
        "activeCount": active,
        "liveCount": rows.len(),
        "sanityCap": cfg.sanity_cap,
        "choiceRequired": choice_required,
        "graceEndsAt": grace_ends_at,
        "billing": billing,
    }))
}

/// Configured primary domain (PlatformSetting `domains`), the
/// base every website subdomain fallback is created under. Empty
/// config = None (website created without a subdomain host).
pub async fn primary_domain(conn: &mut PgConnection) -> Option<String> {
    let stored: Option<(Value,)> =
        sqlx::query_as(r#"SELECT value FROM "PlatformSetting" WHERE key = 'domains' LIMIT 1"#)
            .fetch_optional(&mut *conn)
            .await
            .ok()
            .flatten();
    let stored = stored.map(|(v,)| match v {
        Value::String(s) => serde_json::from_str(&s).unwrap_or(Value::String(s)),
        other => other,
    });
    crate::domains::config::load(stored.as_ref())
        .get("primaryDomain")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .map(str::to_string)
}

/// Dark view when the flag is off: counts only, no reconcile,
/// no mutation, UI hides every lifecycle control.
pub async fn entitlement_dark(conn: &mut PgConnection, tenant_id: &str) -> Result<Value, ApiError> {
    let exists: Option<(String,)> =
        sqlx::query_as(r#"SELECT id::text FROM "Tenant" WHERE id::text = $1::text LIMIT 1"#)
            .bind(tenant_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    if exists.is_none() {
        return Err(not_found("Tenant not found"));
    }
    Ok(json!({ "enabled": false }))
}

async fn quarantine_check(
    conn: &mut PgConnection,
    tenant_id: &str,
    host: &str,
) -> Result<(), ApiError> {
    let row: Option<(String, i64, i64)> = sqlx::query_as(
        r#"SELECT "tenantId",
                  EXTRACT(EPOCH FROM "quarantinedUntil")::bigint,
                  EXTRACT(EPOCH FROM now())::bigint
           FROM "WebsiteDomainQuarantine" WHERE host = $1"#,
    )
    .bind(host)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if let Some((owner, quarantined_until, now)) = row
        && quarantine_blocks(&owner, tenant_id, quarantined_until, now)
    {
        return Err(conflict(
            "This domain was recently used by another EcoMate Website and is in quarantine",
        ));
    }
    Ok(())
}

/// Create a website (+ configured-primary subdomain fallback).
/// `primary_domain` is the configured primary (never a literal);
/// empty = website created without a subdomain host.
pub async fn create_website(
    conn: &mut PgConnection,
    tenant_id: &str,
    actor: &Actor,
    name: &str,
    slug: &str,
    primary_domain: Option<&str>,
) -> Result<Value, ApiError> {
    actor.require_manager()?;
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 120 {
        return Err(bad("name must be 1-120 characters"));
    }
    if !valid_slug(slug) || reserved_slug(slug) {
        return Err(bad("slug must be a lower-case DNS label and not reserved"));
    }
    let cfg = load_config(conn).await?;
    let tenant = tenant_facts(conn, tenant_id)
        .await?
        .ok_or_else(|| not_found("Tenant not found"))?;
    let rows = websites(conn, tenant_id).await?;
    let active = count_status(&rows, "ACTIVE");
    let addon = extra_addon(conn, &cfg.extra_addon_slug).await?;
    match create_decision(
        &tenant.facts,
        &cfg,
        rows.len() as i64,
        active,
        price_configured(&addon),
    ) {
        CreateDecision::Allow => {}
        CreateDecision::NoEntitlement => {
            return Err(forbidden("EcoMate Website is not included in your plan"));
        }
        CreateDecision::UpgradeRequired => {
            return Err(forbidden(
                "Your trial includes one EcoMate Website. Upgrade to add another.",
            ));
        }
        CreateDecision::CapReached => {
            return Err(conflict(format!(
                "EcoMate Website limit reached ({})",
                cfg.sanity_cap
            )));
        }
        CreateDecision::PriceNotConfigured => {
            return Err(conflict(
                "Extra EcoMate Website pricing is not configured yet",
            ));
        }
    }
    if rows.iter().any(|w| w.slug == slug) {
        return Err(conflict("An EcoMate Website with this slug already exists"));
    }
    // Default = no live default exists (deleted sole default,
    // pre-backfill tenant), not merely "first row ever": a
    // tenant must never be left with websites but no default.
    let is_default = !rows.iter().any(|w| w.is_default);
    // Platform subdomain scheme: default website = its slug
    // label; secondary = tenant-prefixed single label
    // ({tenant}-{website}.<primary>, e.g. demo-food.faah.net).
    // A bare secondary slug label (food.<primary>) collides
    // across tenants and impersonates a tenant slug; a nested
    // label (food.demo.<primary>) never routes.
    let tenant_slug: Option<(String,)> =
        sqlx::query_as(r#"SELECT slug::text FROM "Tenant" WHERE id::text = $1::text LIMIT 1"#)
            .bind(tenant_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    let tenant_slug = tenant_slug.map(|r| r.0).unwrap_or_default();
    let label = crate::domains::config::platform_subdomain_label(&tenant_slug, slug, is_default);
    if primary_domain.is_some_and(|d| !d.trim().is_empty()) && label.is_none() {
        return Err(bad(
            "EcoMate Website subdomain is too long: the tenant and website slugs together must fit one 63-character label",
        ));
    }
    let host = match (primary_domain, label) {
        (Some(domain), Some(label)) if !domain.trim().is_empty() => {
            Some(format!("{label}.{}", domain.trim()))
        }
        _ => None,
    };
    if let Some(host) = &host {
        quarantine_check(conn, tenant_id, host).await?;
        let taken: Option<(String,)> =
            sqlx::query_as(r#"SELECT id::text FROM "TenantDomain" WHERE host = $1 LIMIT 1"#)
                .bind(host)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_err)?;
        if taken.is_some() {
            return Err(conflict("This EcoMate Website address is already taken"));
        }
    }
    let website_id = new_id();
    let status = if tenant.facts.payment_pending {
        "PENDING_PAYMENT"
    } else {
        "ACTIVE"
    };
    let sort_order = rows.len() as i32;
    sqlx::query(
        r#"INSERT INTO "Website" (id, "tenantId", slug, name, status,
             "isDefault", "templateId", "sortOrder", "createdAt", "updatedAt")
           SELECT $1, t.id, $3, $4, $5, $6, 'classic', $7, now(), now()
           FROM "Tenant" t WHERE t.id::text = $2::text"#,
    )
    .bind(&website_id)
    .bind(tenant_id)
    .bind(slug)
    .bind(name)
    .bind(status)
    .bind(is_default)
    .bind(sort_order)
    .execute(&mut *conn)
    .await
    .map_err(|e| {
        if e.as_database_error()
            .and_then(|d| d.code())
            .is_some_and(|c| c == "23505")
        {
            conflict("An EcoMate Website with this slug already exists")
        } else {
            db_err(e)
        }
    })?;
    if let (Some(host), Some(primary)) = (&host, primary_domain) {
        sqlx::query(
            r#"INSERT INTO "TenantDomain" (id, "tenantId", host, type,
                 "baseDomain", "isPrimary", role, "isApex",
                 "makePrimaryOnVerify", "verificationToken", status,
                 "tlsStatus", "verifiedAt", "lastCheckedAt",
                 "createdAt", "updatedAt", "websiteId", "websiteRole")
               SELECT $1::uuid, t.id, $3, 'SUBDOMAIN'::"TenantDomainType",
                 $4, false, 'STANDARD'::"TenantDomainRole", false, false,
                 NULL, 'ACTIVE'::"TenantDomainStatus", NULL, now(), NULL,
                 now(), now(), $5, 'SUBDOMAIN_FALLBACK'
               FROM "Tenant" t WHERE t.id::text = $2::text"#,
        )
        .bind(new_id())
        .bind(tenant_id)
        .bind(host)
        .bind(primary)
        .bind(&website_id)
        .execute(&mut *conn)
        .await
        .map_err(|e| {
            if e.as_database_error()
                .and_then(|d| d.code())
                .is_some_and(|c| c == "23505")
            {
                conflict("This EcoMate Website address is already taken")
            } else {
                db_err(e)
            }
        })?;
    }
    audit(
        conn,
        actor,
        tenant_id,
        "websites.lifecycle.create",
        &website_id,
        json!({ "slug": slug, "name": name, "status": status, "host": host }),
    )
    .await?;
    let entitlement = reconcile(conn, tenant_id, actor).await?;
    Ok(json!({
        "website": {
            "id": website_id, "slug": slug, "name": name,
            "status": status, "isDefault": is_default, "domain": host,
        },
        "entitlement": entitlement,
    }))
}

async fn owned_website(
    conn: &mut PgConnection,
    tenant_id: &str,
    website_id: &str,
) -> Result<WebsiteRow, ApiError> {
    websites(conn, tenant_id)
        .await?
        .into_iter()
        .find(|w| w.id == website_id)
        .ok_or_else(|| not_found("EcoMate Website not found"))
}

/// Disable (public off, data/settings kept, not billed) or
/// enable (entitlement-checked) a website.
/// Sync the registry template column after a theme publish /
/// rollback (tenant DB document is source of truth; this column
/// feeds host resolution + cache identity, so it must not lag
/// at the create-time 'classic'). Catalog-validated by caller.
pub async fn sync_template(
    conn: &mut PgConnection,
    tenant_id: &str,
    website_id: &str,
    template_id: &str,
    template_version: Option<&str>,
) -> Result<Value, ApiError> {
    let updated = sqlx::query(
        r#"UPDATE "Website" SET "templateId" = $3,
             "templateVersion" = $4, "updatedAt" = now()
           WHERE id::text = $1 AND "tenantId"::text = $2"#,
    )
    .bind(website_id)
    .bind(tenant_id)
    .bind(template_id)
    .bind(template_version)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    if updated.rows_affected() == 0 {
        return Err(not_found("EcoMate Website not found"));
    }
    Ok(json!({"ok": true, "templateId": template_id, "templateVersion": template_version}))
}

pub async fn set_enabled(
    conn: &mut PgConnection,
    tenant_id: &str,
    actor: &Actor,
    website_id: &str,
    enabled: bool,
) -> Result<Value, ApiError> {
    actor.require_manager()?;
    let website = owned_website(conn, tenant_id, website_id).await?;
    if enabled {
        if website.status == "ACTIVE" {
            return Err(conflict("This EcoMate Website is already active"));
        }
        if website.status == "PENDING_PAYMENT" {
            return Err(conflict(
                "This EcoMate Website activates after payment approval",
            ));
        }
        let cfg = load_config(conn).await?;
        let tenant = tenant_facts(conn, tenant_id)
            .await?
            .ok_or_else(|| not_found("Tenant not found"))?;
        let rows = websites(conn, tenant_id).await?;
        let active = count_status(&rows, "ACTIVE");
        if active >= allowed_active(&tenant.facts, &cfg) {
            return Err(forbidden(if tenant.facts.trial {
                "Your trial includes one EcoMate Website. Upgrade to enable another."
            } else {
                "EcoMate Website limit reached for your plan"
            }));
        }
        set_status(conn, website_id, "ACTIVE", None).await?;
    } else {
        if website.status == "DISABLED" {
            return Err(conflict("This EcoMate Website is already disabled"));
        }
        set_status(conn, website_id, "DISABLED", Some("MANUAL")).await?;
    }
    audit(
        conn,
        actor,
        tenant_id,
        if enabled {
            "websites.lifecycle.enable"
        } else {
            "websites.lifecycle.disable"
        },
        website_id,
        json!({ "slug": website.slug, "enabled": enabled }),
    )
    .await?;
    let entitlement = reconcile(conn, tenant_id, actor).await?;
    Ok(json!({ "ok": true, "entitlement": entitlement }))
}

pub async fn make_default(
    conn: &mut PgConnection,
    tenant_id: &str,
    actor: &Actor,
    website_id: &str,
) -> Result<Value, ApiError> {
    actor.require_manager()?;
    let website = owned_website(conn, tenant_id, website_id).await?;
    sqlx::query(
        r#"UPDATE "Website" SET "isDefault" = (id = $2), "updatedAt" = now()
           WHERE "tenantId"::text = $1::text AND status <> 'DELETED'"#,
    )
    .bind(tenant_id)
    .bind(website_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    audit(
        conn,
        actor,
        tenant_id,
        "websites.lifecycle.default",
        website_id,
        json!({ "slug": website.slug }),
    )
    .await?;
    Ok(json!({ "ok": true }))
}

/// Delete request = confirmed soft-delete (type the slug).
/// Domains quarantine 30 days; order history is untouched.
pub async fn delete_website(
    conn: &mut PgConnection,
    tenant_id: &str,
    actor: &Actor,
    website_id: &str,
    confirm_slug: &str,
) -> Result<Value, ApiError> {
    actor.require_manager()?;
    let website = owned_website(conn, tenant_id, website_id).await?;
    if confirm_slug != website.slug {
        return Err(bad("Type the EcoMate Website slug to confirm delete"));
    }
    let rows = websites(conn, tenant_id).await?;
    if website.is_default && rows.len() > 1 {
        return Err(conflict(
            "Make another EcoMate Website the default before deleting this one",
        ));
    }
    // Quarantine every host this website served, then release
    // the domain rows so routing stops immediately.
    let hosts: Vec<(String,)> =
        sqlx::query_as(r#"SELECT host FROM "TenantDomain" WHERE "websiteId" = $1"#)
            .bind(website_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(db_err)?;
    for (host,) in &hosts {
        sqlx::query(
            r#"INSERT INTO "WebsiteDomainQuarantine"
                 (host, "tenantId", "websiteId", "quarantinedUntil", "createdAt")
               VALUES ($1, $2, $3, now() + ($4::int * interval '1 day'), now())
               ON CONFLICT (host) DO UPDATE SET
                 "tenantId" = EXCLUDED."tenantId",
                 "websiteId" = EXCLUDED."websiteId",
                 "quarantinedUntil" = EXCLUDED."quarantinedUntil",
                 "createdAt" = now()"#,
        )
        .bind(host)
        .bind(tenant_id)
        .bind(website_id)
        .bind(QUARANTINE_DAYS as i32)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    sqlx::query(r#"DELETE FROM "TenantDomain" WHERE "websiteId" = $1"#)
        .bind(website_id)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    sqlx::query(
        r#"UPDATE "Website"
           SET status = 'DELETED', "isDefault" = false,
               "disabledReason" = NULL, "deletedAt" = now(),
               "deleteRequestedAt" = now(), "deleteRequestedBy" = $2,
               "updatedAt" = now()
           WHERE id = $1"#,
    )
    .bind(website_id)
    .bind(&actor.user_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    audit(
        conn,
        actor,
        tenant_id,
        "websites.lifecycle.delete",
        website_id,
        json!({
            "slug": website.slug,
            "quarantinedHosts": hosts.iter().map(|h| &h.0).collect::<Vec<_>>(),
            "quarantineDays": QUARANTINE_DAYS,
        }),
    )
    .await?;
    let entitlement = reconcile(conn, tenant_id, actor).await?;
    Ok(json!({ "ok": true, "entitlement": entitlement }))
}

/// Downgrade choice: tenant picks which websites stay public.
/// The rest go public-off (DOWNGRADE), data kept, restorable on
/// re-upgrade. Never deletes anything.
pub async fn choose_survivors(
    conn: &mut PgConnection,
    tenant_id: &str,
    actor: &Actor,
    survivor_ids: &[String],
) -> Result<Value, ApiError> {
    actor.require_manager()?;
    let cfg = load_config(conn).await?;
    let tenant = tenant_facts(conn, tenant_id)
        .await?
        .ok_or_else(|| not_found("Tenant not found"))?;
    let allowed = allowed_active(&tenant.facts, &cfg);
    let rows = websites(conn, tenant_id).await?;
    let mut survivors: Vec<String> = Vec::new();
    for id in survivor_ids {
        if !rows.iter().any(|w| &w.id == id) {
            return Err(bad("Survivor must be one of your EcoMate Websites"));
        }
        if !survivors.contains(id) {
            survivors.push(id.clone());
        }
    }
    if survivors.len() as i64 > allowed {
        return Err(bad(format!(
            "Choose at most {allowed} EcoMate Website(s) to keep public"
        )));
    }
    if allowed >= 1 && survivors.is_empty() {
        return Err(bad("Choose at least one EcoMate Website to keep public"));
    }
    for w in &rows {
        if survivors.contains(&w.id) {
            if w.status == "DISABLED" {
                set_status(conn, &w.id, "ACTIVE", None).await?;
            }
        } else if w.status == "ACTIVE" {
            set_status(conn, &w.id, "DISABLED", Some("DOWNGRADE")).await?;
        }
    }
    sqlx::query(
        r#"INSERT INTO "WebsiteEntitlementState"
             ("tenantId", "allowedActive", "choiceRequiredSince",
              "graceEndsAt", "survivorIds", "updatedAt")
           VALUES ($1, $2, NULL, NULL, $3::jsonb, now())
           ON CONFLICT ("tenantId") DO UPDATE SET
             "allowedActive" = EXCLUDED."allowedActive",
             "choiceRequiredSince" = NULL, "graceEndsAt" = NULL,
             "survivorIds" = EXCLUDED."survivorIds", "updatedAt" = now()"#,
    )
    .bind(tenant_id)
    .bind(allowed as i32)
    .bind(json!(survivors))
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    audit(
        conn,
        actor,
        tenant_id,
        "websites.lifecycle.choose-survivors",
        tenant_id,
        json!({ "survivorIds": survivors, "allowedActive": allowed }),
    )
    .await?;
    let entitlement = reconcile(conn, tenant_id, actor).await?;
    Ok(json!({ "ok": true, "entitlement": entitlement }))
}

/// Validate + attach a newly added domain to a website (called
/// from the internal domain-add flow when websiteId is given).
/// Quarantine + ownership enforced; verification flow unchanged
/// (unverified custom domains never serve — registry rule).
pub async fn attach_domain(
    conn: &mut PgConnection,
    tenant_id: &str,
    website_id: &str,
    domain_id: &str,
    host: &str,
    make_primary: bool,
) -> Result<(), ApiError> {
    owned_website(conn, tenant_id, website_id).await?;
    quarantine_check(conn, tenant_id, host).await?;
    let role = if make_primary {
        // Demote the website's current PRIMARY to ALIAS first
        // (one PRIMARY per website partial unique index).
        sqlx::query(
            r#"UPDATE "TenantDomain" SET "websiteRole" = 'ALIAS'
               WHERE "websiteId" = $1 AND "websiteRole" = 'PRIMARY'"#,
        )
        .bind(website_id)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        "PRIMARY"
    } else {
        "ALIAS"
    };
    sqlx::query(
        r#"UPDATE "TenantDomain"
           SET "websiteId" = $2, "websiteRole" = $3, "updatedAt" = now()
           WHERE id::text = $1::text AND "tenantId"::text = $4::text"#,
    )
    .bind(domain_id)
    .bind(website_id)
    .bind(role)
    .bind(tenant_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// Identity for platform-subdomain validation: tenant slug,
/// this website's slug/default flag, and sibling website slugs
/// (a secondary label's chosen part must not claim a sibling).
pub struct WebsiteDomainContext {
    pub tenant_slug: String,
    pub website_slug: String,
    pub is_default: bool,
    pub sibling_slugs: Vec<String>,
}

pub async fn website_domain_context(
    conn: &mut PgConnection,
    tenant_id: &str,
    website_id: &str,
) -> Result<WebsiteDomainContext, ApiError> {
    let website = owned_website(conn, tenant_id, website_id).await?;
    let tenant_slug: Option<(String,)> =
        sqlx::query_as(r#"SELECT slug::text FROM "Tenant" WHERE id::text = $1::text LIMIT 1"#)
            .bind(tenant_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    let sibling_slugs = websites(conn, tenant_id)
        .await?
        .into_iter()
        .map(|w| w.slug)
        .collect();
    Ok(WebsiteDomainContext {
        tenant_slug: tenant_slug.map(|r| r.0).unwrap_or_default(),
        website_slug: website.slug,
        is_default: website.is_default,
        sibling_slugs,
    })
}

/// Pre-check before domain insert (quarantine + website owner),
/// so a blocked host never creates a domain row.
pub async fn assert_domain_attachable(
    conn: &mut PgConnection,
    tenant_id: &str,
    website_id: &str,
    host: &str,
) -> Result<bool, ApiError> {
    let website = owned_website(conn, tenant_id, website_id).await?;
    quarantine_check(conn, tenant_id, host).await?;
    // Caller needs this: a non-default website's MAIN domain is
    // that website's PRIMARY only — it must never become the
    // tenant-wide main (makePrimaryOnVerify) on verification.
    Ok(website.is_default)
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    /// Live root: PlanVersion.features / AddOn.features are
    /// TEXT[] (Prisma String[]); decoding them as JSONB Value
    /// 500s entitlement. to_jsonb() is the only safe shape.
    #[tokio::test]
    #[ignore = "needs throwaway Postgres (rust-ci service)"]
    async fn pg_entitlement_text_array_features() {
        use sqlx::Connection;
        let url = std::env::var("ECOMATE_MIGRATE_TEST_DATABASE_URL")
            .expect("ECOMATE_MIGRATE_TEST_DATABASE_URL must point at a throwaway Postgres");
        let mut conn = sqlx::PgConnection::connect(&url).await.expect("connect");
        for stmt in [
            "CREATE TYPE pg_temp.\"PurchaseStatus\" AS ENUM ('APPLIED')",
            "CREATE TYPE pg_temp.\"PurchaseType\" AS ENUM ('FEATURE_UNLOCK')",
            "CREATE TEMP TABLE \"Tenant\" (id text, status text, \"planVersionId\" text)",
            "CREATE TEMP TABLE \"Subscription\" (id text, \"tenantId\" text, status text, \
             \"planVersionId\" text, \"createdAt\" timestamp)",
            "CREATE TEMP TABLE \"PlanVersion\" (id text, features text[])",
            "CREATE TEMP TABLE \"SubscriptionAddOn\" (\"subscriptionId\" text, \"addOnId\" text, \
             \"startedAt\" timestamp, \"endedAt\" timestamp)",
            "CREATE TEMP TABLE \"AddOn\" (id text, slug text, features text[])",
            "CREATE TEMP TABLE \"TenantPurchase\" (\"tenantId\" text, status \"PurchaseStatus\", \
             type \"PurchaseType\", effect jsonb)",
            "CREATE TEMP TABLE \"PlatformSetting\" (key text, value jsonb)",
            "INSERT INTO \"Tenant\" VALUES ('t1', 'ACTIVE', 'pv1')",
            "INSERT INTO \"PlanVersion\" VALUES ('pv1', ARRAY['storefront','admin_orders'])",
            "INSERT INTO \"Subscription\" VALUES ('s1', 't1', 'ACTIVE', 'pv1', now())",
            "INSERT INTO \"AddOn\" VALUES ('a1', 'storefront', ARRAY['storefront'])",
            "INSERT INTO \"SubscriptionAddOn\" VALUES ('s1', 'a1', now() - interval '1 day', NULL)",
            "INSERT INTO \"TenantPurchase\" VALUES ('t1', 'APPLIED', 'FEATURE_UNLOCK', \
             '{\"features\":[\"custom_domain\"]}'::jsonb)",
        ] {
            sqlx::query(stmt).execute(&mut conn).await.expect("setup");
        }
        let facts = super::tenant_facts(&mut conn, "t1")
            .await
            .expect("tenant_facts must not 500 on TEXT[] features")
            .expect("tenant row");
        assert!(facts.facts.has_website);
        assert!(!facts.facts.payment_pending);
        assert_eq!(facts.subscription_id.as_deref(), Some("s1"));
    }
}
