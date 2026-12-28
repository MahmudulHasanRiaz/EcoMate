//! Subscription + plan-limit guards (wave 4 lane A).
//!
//! Node order (global guards, main `69d487c`): TenantGuard →
//! TenantSubscriptionGuard → TenantLimitGuard →
//! CentralSessionAuthGuard → Roles → Feature → Permissions.
//! This middleware is the middle two; it runs BEFORE session
//! resolution, exactly as Node (a suspended tenant's writes 403
//! even with an expired session; payment-pending gates public
//! storefront reads too).
//!
//! Decision logic is the pure domain port
//! (`ecomate_domain::tenancy::subscription_gate`); this layer adds
//! the IO Node awaits: quota order count (30 s per-tenant cache,
//! registry-refresh invalidation is approximated by TTL only) and
//! `@RequiresLimit` usage counts (SQL 1:1 from
//! `entitlements-drizzle.repository.ts`, tenant predicate + RLS).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::{Request, State};
use axum::middleware::Next;
use axum::response::Response;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use ecomate_domain::tenancy::{GateDecision, GateInput, QuotaSnapshot, subscription_gate};
use sqlx::Row;
use uuid::Uuid;

use super::errors::GuardError;
use super::metadata::lookup_route_meta;
use crate::tenant_middleware::TenantContext;

/// Node QUOTA_CACHE_TTL_MS.
const QUOTA_CACHE_TTL: Duration = Duration::from_secs(30);
const BYTES_PER_MB: i64 = 1024 * 1024;

/// Shared subscription/limit guard state (one per process).
#[derive(Clone)]
pub struct SubscriptionState {
    /// Tenant DB pool (quota + limit counts).
    pub db: Arc<DbPool>,
    /// Node devWildcard: `NODE_ENV !== 'production'`.
    pub dev_wildcard: bool,
    quota_cache: Arc<Mutex<HashMap<String, (Instant, QuotaSnapshot)>>>,
}

impl SubscriptionState {
    /// New state over the tenant pool.
    pub fn new(db: Arc<DbPool>, dev_wildcard: bool) -> Self {
        Self {
            db,
            dev_wildcard,
            quota_cache: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

/// The subscription+limit guard middleware. Attach inside
/// tenant resolution + TenantGuard, outside the session guard:
/// `axum::middleware::from_fn_with_state(state, subscription_guard)`.
pub async fn subscription_guard(
    State(state): State<SubscriptionState>,
    request: Request,
    next: Next,
) -> Response {
    let path = request.uri().path().to_string();
    let method = request.method().as_str().to_string();
    let ctx = request.extensions().get::<TenantContext>().cloned();
    match run(&state, &method, &path, ctx.as_ref()).await {
        Ok(()) => next.run(request).await,
        Err(e) => e.into_response_with_path(&path),
    }
}

async fn run(
    state: &SubscriptionState,
    method: &str,
    path: &str,
    ctx: Option<&TenantContext>,
) -> Result<(), GuardError> {
    // Unknown route: Nest global guards do not run on unmatched
    // routes (404). Assembled module routes are all in the table.
    let Some(entry) = lookup_route_meta(method, path) else {
        return Ok(());
    };
    let meta = &entry.meta;
    let Some(ctx) = ctx else {
        // @SkipTenant routes run tenant-less; TenantGuard (bin layer)
        // already denied the rest before this layer.
        return Ok(());
    };
    let record = &ctx.record;
    let read = matches!(method, "GET" | "HEAD" | "OPTIONS");

    // Quota IO only when the gate can consult it (Node awaits
    // getQuotaState only on the revenue-POS and full/grace paths;
    // payment-pending/skip/read never reach it).
    let quota = if !read && !meta.skip_subscription {
        quota_snapshot(state, ctx).await?
    } else {
        None
    };

    let now_ms = time::OffsetDateTime::now_utc().unix_timestamp() * 1000;
    let decision = subscription_gate(
        Some(record),
        ctx.is_system,
        state.dev_wildcard,
        now_ms,
        &GateInput {
            method,
            path,
            is_public: meta.public,
            skip_subscription: meta.skip_subscription,
            billing_areas: meta.billing_areas,
            is_revenue_write: meta.revenue_write,
            quota,
        },
    );
    if let GateDecision::Deny { code, message } = decision {
        return Err(GuardError::coded(code, message));
    }

    // TenantLimitGuard: reads never consume quota; no decorator =
    // untouched. Runs after subscription, before session (Node).
    if !read
        && let Some((key, amount)) = meta.requires_limit
        && let Some(limit) = record.limit(key)
    {
        let used = limit_usage(state, ctx, key).await?;
        let would_exceed = if amount <= 0 {
            used >= limit
        } else {
            used + amount > limit
        };
        if would_exceed {
            return Err(GuardError::plain(
                403,
                format!(
                    "Plan limit reached for {} ({used}/{limit}). Upgrade your plan to continue.",
                    limit_label(key)
                ),
            ));
        }
    }
    Ok(())
}

/// Node LIMIT_LABELS (shared-types limits.ts).
fn limit_label(key: &str) -> &str {
    match key {
        "products" => "Products",
        "staff_users" => "Staff users",
        "orders_per_month" => "Orders per month",
        "storage_mb" => "Media storage (MB)",
        "woocommerce_stores" => "WooCommerce stores",
        "shopify_stores" => "Shopify stores",
        "custom_stores" => "Custom stores",
        "warehouses" => "Warehouses",
        "courier_accounts_per_courier" => "Courier accounts per courier",
        "courier_accounts_steadfast" => "Steadfast accounts",
        "courier_accounts_pathao" => "Pathao accounts",
        "courier_accounts_redx" => "RedX accounts",
        "courier_accounts_carrybee" => "CarryBee accounts",
        "landing_pages" => "Landing pages",
        "tracking_groups_meta" => "Meta tracking groups",
        "tracking_groups_tiktok" => "TikTok tracking groups",
        "tracking_groups_ga4" => "GA4 tracking groups",
        "tracking_groups_clarity" => "Clarity tracking groups",
        other => other,
    }
}

/// C2b quota snapshot: live non-trashed order count in the registry
/// period vs included credits (Node getQuotaState). `None` = no
/// registry quota data (no pause). Included-null/postpaid never
/// exhaust. DB failure fails closed (Node throws -> 500).
async fn quota_snapshot(
    state: &SubscriptionState,
    ctx: &TenantContext,
) -> Result<Option<QuotaSnapshot>, GuardError> {
    let Some(platform) = ctx.record.quota else {
        return Ok(None);
    };
    let Some(included) = platform.included.filter(|_| !platform.postpaid) else {
        return Ok(Some(QuotaSnapshot {
            exhausted: false,
            grace_remaining: platform.pos_grace_orders,
        }));
    };
    if let Ok(cache) = state.quota_cache.lock()
        && let Some((at, snap)) = cache.get(&ctx.tenant_id)
        && at.elapsed() < QUOTA_CACHE_TTL
    {
        return Ok(Some(*snap));
    }
    let tenant_id = parse_tenant(ctx)?;
    let from = platform.period_start_ms.map(ms_to_rfc3339);
    let to = platform.period_end_ms.map(ms_to_rfc3339);
    let used: i64 = count_query(
        state,
        tenant_id,
        "SELECT count(*)::bigint AS count FROM \"Order\" \
         WHERE tenant_id = $1::uuid AND \"trashedAt\" IS NULL \
         AND ($2::text IS NULL OR \"createdAt\" >= ($2::timestamptz AT TIME ZONE 'UTC')) \
         AND ($3::text IS NULL OR \"createdAt\" < ($3::timestamptz AT TIME ZONE 'UTC'))",
        vec![CountParam::Text(from), CountParam::Text(to)],
    )
    .await?;
    let over = (used - included).max(0);
    let snap = QuotaSnapshot {
        exhausted: used >= included,
        grace_remaining: (platform.pos_grace_orders - over).max(0),
    };
    if let Ok(mut cache) = state.quota_cache.lock() {
        cache.insert(ctx.tenant_id.clone(), (Instant::now(), snap));
    }
    Ok(Some(snap))
}

/// `@RequiresLimit` usage count per key (Node getUsage; courier cap
/// enforces the largest per-courier count, not the total).
async fn limit_usage(
    state: &SubscriptionState,
    ctx: &TenantContext,
    key: &str,
) -> Result<i64, GuardError> {
    let tenant_id = parse_tenant(ctx)?;
    let (sql, params): (&str, Vec<CountParam>) = match key {
        // Drafts do not consume the published-product quota.
        "products" => (
            "SELECT count(*)::bigint AS count FROM \"Product\" \
             WHERE tenant_id = $1::uuid AND status <> 'draft'",
            vec![],
        ),
        // Node counts org members via central auth; the bulk-members
        // client is not ported yet, so this is Node's own fallback
        // (linked active profiles) — labelled divergence, see
        // ROUTE-META-COVERAGE.md.
        "staff_users" => (
            "SELECT count(*)::bigint AS count FROM \"User\" \
             WHERE tenant_id = $1::uuid AND status::text = 'active' \
             AND \"betterAuthUserId\" IS NOT NULL",
            vec![],
        ),
        "orders_per_month" => (
            "SELECT count(*)::bigint AS count FROM \"Order\" \
             WHERE tenant_id = $1::uuid AND \"trashedAt\" IS NULL \
             AND \"createdAt\" >= ($2::timestamptz AT TIME ZONE 'UTC')",
            vec![CountParam::Text(Some(ms_to_rfc3339(
                start_of_dhaka_month_ms(time::OffsetDateTime::now_utc().unix_timestamp() * 1000),
            )))],
        ),
        "storage_mb" => (
            "SELECT COALESCE(SUM(size), 0)::bigint AS count \
             FROM \"Media\" WHERE tenant_id = $1::uuid",
            vec![],
        ),
        "woocommerce_stores" | "shopify_stores" | "custom_stores" => {
            let kind = match key {
                "woocommerce_stores" => "WOOCOMMERCE",
                "shopify_stores" => "SHOPIFY",
                _ => "CUSTOM",
            };
            (
                "SELECT count(*)::bigint AS count FROM \"Store\" \
                 WHERE tenant_id = $1::uuid AND kind::text = $2 \
                 AND status::text <> 'DISCONNECTED'",
                vec![CountParam::Text(Some(kind.to_string()))],
            )
        }
        "warehouses" => (
            "SELECT count(*)::bigint AS count FROM \"Warehouse\" \
             WHERE tenant_id = $1::uuid",
            vec![],
        ),
        "courier_accounts_per_courier" => (
            "SELECT COALESCE(MAX(c), 0)::bigint AS count FROM (\
               SELECT count(*) AS c FROM \"CourierCredentialSet\" \
               WHERE tenant_id = $1::uuid GROUP BY courier) groups",
            vec![],
        ),
        "courier_accounts_steadfast"
        | "courier_accounts_pathao"
        | "courier_accounts_redx"
        | "courier_accounts_carrybee" => {
            let courier = key.trim_start_matches("courier_accounts_");
            (
                "SELECT count(*)::bigint AS count FROM \"CourierCredentialSet\" \
                 WHERE tenant_id = $1::uuid AND courier = $2",
                vec![CountParam::Text(Some(courier.to_string()))],
            )
        }
        "landing_pages" => (
            "SELECT count(*)::bigint AS count FROM \"LandingPage\" \
             WHERE tenant_id = $1::uuid",
            vec![],
        ),
        // Live groups in the tracking_groups document.
        "tracking_groups_meta"
        | "tracking_groups_tiktok"
        | "tracking_groups_ga4"
        | "tracking_groups_clarity" => {
            let platform = key.trim_start_matches("tracking_groups_");
            (
                "SELECT COALESCE((SELECT count(*)::bigint \
                   FROM \"SystemSetting\" s, LATERAL jsonb_array_elements( \
                     CASE WHEN pg_input_is_valid(s.value, 'jsonb') \
                           AND jsonb_typeof(s.value::jsonb -> $2) = 'array' \
                          THEN s.value::jsonb -> $2 ELSE '[]'::jsonb END) e \
                   WHERE s.tenant_id = $1::uuid AND s.key = 'tracking_groups' \
                     AND COALESCE(e->>'removedAt', '') = ''), 0) AS count",
                vec![CountParam::Text(Some(platform.to_string()))],
            )
        }
        // Node getUsage default: unknown key counts 0.
        _ => return Ok(0),
    };
    let raw = count_query(state, tenant_id, sql, params).await?;
    if key == "storage_mb" {
        // Node: Math.ceil(bytes / BYTES_PER_MB).
        Ok((raw + BYTES_PER_MB - 1) / BYTES_PER_MB)
    } else {
        Ok(raw)
    }
}

enum CountParam {
    Text(Option<String>),
}

fn parse_tenant(ctx: &TenantContext) -> Result<Uuid, GuardError> {
    Uuid::parse_str(&ctx.tenant_id).map_err(|_| GuardError::internal())
}

/// One read-only tenant count; DB failure = 500 (Node throws).
async fn count_query(
    state: &SubscriptionState,
    tenant_id: Uuid,
    sql: &'static str,
    params: Vec<CountParam>,
) -> Result<i64, GuardError> {
    let opts = TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    };
    let result: Result<i64, GuardError> = with_tenant(&state.db, tenant_id, opts, |conn| {
        Box::pin(async move {
            let mut query = sqlx::query(sql).bind(tenant_id);
            for param in &params {
                let CountParam::Text(value) = param;
                query = query.bind(value.clone());
            }
            let row = query
                .fetch_one(&mut *conn)
                .await
                .map_err(|_| GuardError::internal())?;
            row.try_get::<i64, _>("count")
                .map_err(|_| GuardError::internal())
        })
    })
    .await;
    result
}

/// Epoch ms -> RFC3339 UTC (bound as timestamptz text, Node bound()).
fn ms_to_rfc3339(ms: i64) -> String {
    time::OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000)
        .map(|t| {
            t.format(&time::format_description::well_known::Rfc3339)
                .unwrap_or_default()
        })
        .unwrap_or_default()
}

/// Node startOfDhakaMonth: Dhaka is fixed UTC+6 (no DST).
fn start_of_dhaka_month_ms(now_ms: i64) -> i64 {
    const DHAKA_OFFSET_MS: i64 = 6 * 60 * 60 * 1000;
    let shifted = now_ms + DHAKA_OFFSET_MS;
    let days = shifted.div_euclid(86_400_000);
    // Civil-from-days (Howard Hinnant) to find year/month, then
    // days-from-civil for the 1st.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    let yy = if m <= 2 { y - 1 } else { y };
    let era2 = yy.div_euclid(400);
    let yoe2 = yy.rem_euclid(400);
    let mp2 = if m > 2 { m - 3 } else { m + 9 };
    let doy2 = (153 * mp2 + 2) / 5;
    let doe2 = yoe2 * 365 + yoe2 / 4 - yoe2 / 100 + doy2;
    let first_days = era2 * 146_097 + doe2 - 719_468;
    first_days * 86_400_000 - DHAKA_OFFSET_MS
}

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn dhaka_month_start() {
        // 2026-12-22T00:31:30+06 -> month start 2026-11-30T18:00:00Z.
        let now = 1_797_877_890_000; // 2026-12-22T00:31:30+06
        assert_eq!(start_of_dhaka_month_ms(now), 1_796_061_600_000);
        // Exactly Dhaka midnight on the 1st stays.
        assert_eq!(
            start_of_dhaka_month_ms(1_796_061_600_000),
            1_796_061_600_000
        );
        // One ms before Dhaka Jan 1 is still December.
        assert_eq!(
            start_of_dhaka_month_ms(1_798_739_999_999),
            1_796_061_600_000
        );
    }

    #[test]
    fn middleware_future_is_send() {
        // Regression: &Request held across await made the future
        // !Send and the bin layer failed to compile.
        fn is_send<T: Send>(_: T) {}
        fn check(state: SubscriptionState, req: Request, next: Next) {
            is_send(subscription_guard(State(state), req, next));
        }
        let _ = check;
    }

    #[test]
    fn limit_labels_exact() {
        assert_eq!(limit_label("products"), "Products");
        assert_eq!(limit_label("storage_mb"), "Media storage (MB)");
        assert_eq!(limit_label("unknown_key"), "unknown_key");
    }
}
