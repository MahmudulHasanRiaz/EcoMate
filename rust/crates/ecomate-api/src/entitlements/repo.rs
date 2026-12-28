//! Entitlements usage SQL (Node entitlements-drizzle.repository.ts
//! and tenant-limits.service.ts shaping). Counts verbatim;
//! tenant_id bound as Uuid. SWU weights/version live in
//! shared-types, outside lane evidence: counters summed for real,
//! weighted `used` null rather than invented (COVERAGE.md).
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error=%e, "entitlements query failed");
    ApiError(HttpError::internal())
}

/// Media row shape (media module MEDIA_JSON, operator legs).
pub(super) const MEDIA_JSON: &str = r#"jsonb_build_object(
 'tenantId',m.tenant_id,'id',m.id,'filename',m.filename,'url',m.url,
 'mimeType',m."mimeType",'size',m.size,'hash',m.hash,'alt',m.alt,
 'width',m.width,'height',m.height,'sourceUrl',m."sourceUrl",
 'uploadedBy',m."uploadedBy",'processingStatus',m."processingStatus",
 'processingError',m."processingError",'derivativeManifest',m."derivativeManifest",
 'blurUrl',m."blurUrl",'folder',m.folder,'createdAt',m."createdAt",'updatedAt',m."updatedAt")"#;

pub(super) const LIMIT_KEYS: [&str; 18] = [
    "products",
    "staff_users",
    "orders_per_month",
    "storage_mb",
    "woocommerce_stores",
    "shopify_stores",
    "custom_stores",
    "warehouses",
    "courier_accounts_per_courier",
    "courier_accounts_steadfast",
    "courier_accounts_pathao",
    "courier_accounts_redx",
    "courier_accounts_carrybee",
    "landing_pages",
    "tracking_groups_meta",
    "tracking_groups_tiktok",
    "tracking_groups_ga4",
    "tracking_groups_clarity",
];
pub(super) fn limit_label(key: &str) -> &str {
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

const DHAKA_OFFSET_SEC: i64 = 6 * 3600;
pub(super) fn now_sec() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp()
}
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let yy = if m <= 2 { y - 1 } else { y };
    let era = yy.div_euclid(400);
    let yoe = yy.rem_euclid(400);
    let mp = if m > 2 { m - 3 } else { m + 9 } as i64;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}
pub(super) fn start_of_dhaka_day_sec(epoch: i64) -> i64 {
    ((epoch + DHAKA_OFFSET_SEC).div_euclid(86_400)) * 86_400 - DHAKA_OFFSET_SEC
}
pub(super) fn start_of_dhaka_month_sec(now: i64) -> i64 {
    let days = (now + DHAKA_OFFSET_SEC).div_euclid(86_400);
    let (y, m, _) = civil_from_days(days);
    days_from_civil(y, m, 1) * 86_400 - DHAKA_OFFSET_SEC
}
pub(super) fn dhaka_date_string(epoch: i64) -> String {
    let (y, m, d) = civil_from_days((epoch + DHAKA_OFFSET_SEC).div_euclid(86_400));
    format!("{y:04}-{m:02}-{d:02}")
}
pub(super) fn rfc3339(epoch: i64) -> String {
    time::OffsetDateTime::from_unix_timestamp(epoch)
        .ok()
        .and_then(|t| {
            t.format(&time::format_description::well_known::Rfc3339)
                .ok()
        })
        .unwrap_or_default()
}
/// JS new Date(s) for ISO / YYYY-MM-DD (UTC midnight), epoch sec.
pub(super) fn parse_instant(s: &str) -> Option<i64> {
    if let Ok(t) = time::OffsetDateTime::parse(s, &time::format_description::well_known::Rfc3339) {
        return Some(t.unix_timestamp());
    }
    let mut it = s.split('-');
    let y: i64 = it.next()?.parse().ok()?;
    let m: u32 = it.next()?.parse().ok()?;
    let d: u32 = it.next()?.parse().ok()?;
    if it.next().is_some() || !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    Some(days_from_civil(y, m, d) * 86_400)
}

async fn count(conn: &mut PgConnection, sql: &str, binds: &[Bind]) -> Result<i64, ApiError> {
    let mut q = sqlx::query_as::<_, (i64,)>(sqlx::AssertSqlSafe(sql));
    for b in binds {
        q = match b {
            Bind::Uuid(v) => q.bind(*v),
            Bind::Text(v) => q.bind(v.clone()),
            Bind::OptText(v) => q.bind(v.clone()),
            Bind::TextArr(v) => q.bind(v.clone()),
        };
    }
    let r = q.fetch_one(&mut *conn).await.map_err(db_err)?;
    Ok(r.0)
}
enum Bind {
    Uuid(Uuid),
    Text(String),
    OptText(Option<String>),
    TextArr(Vec<String>),
}

/// Node TenantLimitsService.getUsageSnapshot. `limits` = coerced
/// plan limits from the registry record (absent = unlimited);
/// plan_name/access_state supplied by caller (record gaps noted).
pub(super) async fn usage_snapshot(
    conn: &mut PgConnection,
    t: Uuid,
    window: Option<(i64, i64)>,
    limits: &[(String, i64)],
    plan_name: Option<String>,
    access_state: &str,
) -> Result<Value, ApiError> {
    let from_sec = window
        .map(|w| w.0)
        .unwrap_or_else(|| start_of_dhaka_month_sec(now_sec()));
    let from = rfc3339(from_sec);
    let to = window.map(|w| rfc3339(w.1));
    let u = || Bind::Uuid(t);
    // Per-key used counts (Node getUsage; staff_users = Node's
    // no-central-client fallback, central bulk members not in state).
    let products = count(
        conn,
        r#"SELECT count(*)::bigint FROM "Product" WHERE tenant_id=$1 AND status <> 'draft'"#,
        &[u()],
    )
    .await?;
    let staff = count(
        conn,
        r#"SELECT count(*)::bigint FROM "User" WHERE tenant_id=$1 AND status::text='active' AND "betterAuthUserId" IS NOT NULL"#,
        &[u()],
    )
    .await?;
    let orders = count(
        conn,
        r#"SELECT count(*)::bigint FROM "Order" WHERE tenant_id=$1 AND "trashedAt" IS NULL
           AND "createdAt" >= ($2::timestamptz AT TIME ZONE 'UTC')
           AND ($3::text IS NULL OR "createdAt" < ($3::timestamptz AT TIME ZONE 'UTC'))"#,
        &[u(), Bind::Text(from.clone()), Bind::OptText(to.clone())],
    )
    .await?;
    let media_bytes = count(
        conn,
        r#"SELECT COALESCE(SUM(size),0)::bigint FROM "Media" WHERE tenant_id=$1"#,
        &[u()],
    )
    .await?;
    let storage_mb = (media_bytes + 1024 * 1024 - 1) / (1024 * 1024);
    let mut store_counts = Vec::new();
    for kind in ["WOOCOMMERCE", "SHOPIFY", "CUSTOM"] {
        store_counts.push(
            count(
                conn,
                r#"SELECT count(*)::bigint FROM "Store" WHERE tenant_id=$1 AND kind::text=$2 AND status::text <> 'DISCONNECTED'"#,
                &[u(), Bind::Text(kind.into())],
            )
            .await?,
        );
    }
    let warehouses = count(
        conn,
        r#"SELECT count(*)::bigint FROM "Warehouse" WHERE tenant_id=$1"#,
        &[u()],
    )
    .await?;
    let courier_groups: Vec<(String, i64)> = sqlx::query_as(
        r#"SELECT courier, count(*)::bigint FROM "CourierCredentialSet" WHERE tenant_id=$1 GROUP BY courier ORDER BY courier ASC"#,
    )
    .bind(t)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let courier_total: i64 = courier_groups.iter().map(|g| g.1).sum();
    let courier_max: i64 = courier_groups.iter().map(|g| g.1).max().unwrap_or(0);
    let landing = count(
        conn,
        r#"SELECT count(*)::bigint FROM "LandingPage" WHERE tenant_id=$1"#,
        &[u()],
    )
    .await?;
    // Live tracking groups per platform (console limit usage).
    let group_counts: std::collections::HashMap<String, i64> = {
        let raw: Option<String> = sqlx::query_scalar(
            r#"SELECT value FROM "SystemSetting"
               WHERE tenant_id=$1 AND key='tracking_groups'"#,
        )
        .bind(t)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        let mut map = std::collections::HashMap::new();
        if let Some(doc) = raw.and_then(|v| serde_json::from_str::<Value>(&v).ok()) {
            for platform in ecomate_domain::tracking::groups::PLATFORMS {
                let live = ecomate_domain::tracking::groups::platform_groups(&doc, platform)
                    .iter()
                    .filter(|g| !ecomate_domain::tracking::groups::is_removed(g))
                    .count() as i64;
                map.insert(platform.to_string(), live);
            }
        }
        map
    };
    let used_for = |key: &str| -> i64 {
        match key {
            "products" => products,
            "staff_users" => staff,
            "orders_per_month" => orders,
            "storage_mb" => storage_mb,
            "woocommerce_stores" => store_counts[0],
            "shopify_stores" => store_counts[1],
            "custom_stores" => store_counts[2],
            "warehouses" => warehouses,
            "courier_accounts_per_courier" => courier_total,
            "courier_accounts_steadfast" => courier_groups
                .iter()
                .find(|g| g.0 == "steadfast")
                .map(|g| g.1)
                .unwrap_or(0),
            "courier_accounts_pathao" => courier_groups
                .iter()
                .find(|g| g.0 == "pathao")
                .map(|g| g.1)
                .unwrap_or(0),
            "courier_accounts_redx" => courier_groups
                .iter()
                .find(|g| g.0 == "redx")
                .map(|g| g.1)
                .unwrap_or(0),
            "courier_accounts_carrybee" => courier_groups
                .iter()
                .find(|g| g.0 == "carrybee")
                .map(|g| g.1)
                .unwrap_or(0),
            "landing_pages" => landing,
            "tracking_groups_meta" => group_counts.get("meta").copied().unwrap_or(0),
            "tracking_groups_tiktok" => group_counts.get("tiktok").copied().unwrap_or(0),
            "tracking_groups_ga4" => group_counts.get("ga4").copied().unwrap_or(0),
            "tracking_groups_clarity" => group_counts.get("clarity").copied().unwrap_or(0),
            _ => 0,
        }
    };
    let limit_rows: Vec<Value> = LIMIT_KEYS
        .iter()
        .map(|key| {
            let limit = limits.iter().find(|(k, _)| k == key).map(|(_, v)| *v);
            let used = used_for(key);
            let percent_base = if *key == "courier_accounts_per_courier" && limit.is_some() {
                courier_max
            } else {
                used
            };
            let percent: Option<i64> = limit.map(|l| {
                if l == 0 {
                    if percent_base > 0 { 100 } else { 0 }
                } else {
                    ((percent_base as f64 / l as f64) * 100.0)
                        .round()
                        .min(100.0) as i64
                }
            });
            json!({
                "key": key, "label": limit_label(key), "limit": limit,
                "used": used, "percent": percent,
                "warning": percent.is_some_and(|p| p >= 80),
            })
        })
        .collect();

    // Orders breakdown (D3).
    let breakdown: (i64, i64, i64) = sqlx::query_as(
        r#"SELECT count(*)::bigint,
                  count(*) FILTER (WHERE "storeId" IS NULL AND source::text='ECOMMERCE')::bigint,
                  count(*) FILTER (WHERE "storeId" IS NOT NULL)::bigint
           FROM "Order" WHERE tenant_id=$1 AND "trashedAt" IS NULL
           AND "createdAt" >= ($2::timestamptz AT TIME ZONE 'UTC')
           AND ($3::text IS NULL OR "createdAt" < ($3::timestamptz AT TIME ZONE 'UTC'))"#,
    )
    .bind(t)
    .bind(&from)
    .bind(&to)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;

    // Sync operations (D4).
    let sync_ops = count(
        conn,
        r#"SELECT count(*)::bigint FROM (
             SELECT DISTINCT i."runId", i."objectType", i."externalObjectId", i."productId"
             FROM "SyncRunItem" i
             JOIN "SyncRun" r ON r.id=i."runId" AND r.tenant_id=$1
             WHERE i.tenant_id=$1 AND i.status::text='SUCCESS'
             AND r.scope::text = ANY($2::text[])
             AND r."startedAt" >= ($3::timestamptz AT TIME ZONE 'UTC')
             AND ($4::text IS NULL OR r."startedAt" < ($4::timestamptz AT TIME ZONE 'UTC'))
             AND (i.reason IS NULL OR NOT starts_with(i.reason, $5))
             AND (i.reason IS NULL OR NOT starts_with(i.reason, $6))
           ) d"#,
        &[
            u(),
            Bind::TextArr(
                [
                    "PRODUCT",
                    "STOCK",
                    "ORDER_PUSH",
                    "PUBLISH",
                    "PRODUCT_IMPORT",
                ]
                .iter()
                .map(|s| s.to_string())
                .collect(),
            ),
            Bind::Text(from.clone()),
            Bind::OptText(to.clone()),
            Bind::Text("IN_SYNC".into()),
            Bind::Text("COOLDOWN_SUPPRESSED".into()),
        ],
    )
    .await?;

    // Tracked events: one unit per event x group dispatched.
    // Source is TrackingDispatchEvent SENT rows (the Rust worker
    // writes these; legacy TrackingDispatch rows nothing writes
    // any more, so the old source counted ~0). DISTINCT snapshot
    // x provider x group so retries never double-count. Falls
    // back to provider-level distinct pre-migration (no groupId
    // column yet).
    let has_group_col: bool = sqlx::query_scalar(
        r#"SELECT EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name = 'TrackingDispatchEvent'
               AND column_name = 'groupId')"#,
    )
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let dispatches = count(
        conn,
        if has_group_col {
            r#"SELECT count(*)::bigint FROM (
                 SELECT DISTINCT "snapshotId", provider, "groupId"
                 FROM "TrackingDispatchEvent"
                 WHERE tenant_id=$1 AND "toStatus"='SENT'
                   AND "createdAt" >= ($2::timestamptz AT TIME ZONE 'UTC')
                   AND ($3::text IS NULL OR "createdAt" < ($3::timestamptz AT TIME ZONE 'UTC'))
               ) d"#
        } else {
            r#"SELECT count(*)::bigint FROM (
                 SELECT DISTINCT "snapshotId", provider
                 FROM "TrackingDispatchEvent"
                 WHERE tenant_id=$1 AND "toStatus"='SENT'
                   AND "createdAt" >= ($2::timestamptz AT TIME ZONE 'UTC')
                   AND ($3::text IS NULL OR "createdAt" < ($3::timestamptz AT TIME ZONE 'UTC'))
               ) d"#
        },
        &[u(), Bind::Text(from.clone()), Bind::OptText(to.clone())],
    )
    .await?;
    // Per-group proof numbers for the same window.
    let dispatched_by_group: Vec<Value> = if has_group_col {
        sqlx::query_scalar(
            r#"SELECT jsonb_build_object(
                 'platform', provider, 'groupId', "groupId",
                 'sent', count(DISTINCT "snapshotId"))
               FROM "TrackingDispatchEvent"
               WHERE tenant_id=$1 AND "toStatus"='SENT' AND "groupId" IS NOT NULL
                 AND "createdAt" >= ($2::timestamptz AT TIME ZONE 'UTC')
                 AND ($3::text IS NULL OR "createdAt" < ($3::timestamptz AT TIME ZONE 'UTC'))
               GROUP BY provider, "groupId" ORDER BY provider, "groupId""#,
        )
        .bind(t)
        .bind(&from)
        .bind(&to)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?
    } else {
        Vec::new()
    };
    let attribution = count(
        conn,
        r#"SELECT count(*)::bigint FROM "TrackingSnapshot" WHERE tenant_id=$1 AND "eventType"='AttributionIntake'
           AND "createdAt" >= ($2::timestamptz AT TIME ZONE 'UTC')
           AND ($3::text IS NULL OR "createdAt" < ($3::timestamptz AT TIME ZONE 'UTC'))"#,
        &[u(), Bind::Text(from.clone()), Bind::OptText(to.clone())],
    )
    .await?;

    // SWU counters over whole overlapping Dhaka days (dhakaDayRange).
    let swu_from = start_of_dhaka_day_sec(from_sec);
    let swu_to = window.map(|w| start_of_dhaka_day_sec(w.1 - 1) + 86_400);
    let swu: (i64, i64, i64, i64, i64, i64) = sqlx::query_as(
        r#"SELECT COALESCE(SUM(renders),0)::bigint, COALESCE(SUM("missHeavy"),0)::bigint,
                  COALESCE(SUM("missMedium"),0)::bigint, COALESCE(SUM("missLight"),0)::bigint,
                  COALESCE(SUM("apiCalls"),0)::bigint, COALESCE(SUM("enumUnits"),0)::bigint
           FROM "SwuDailyCounter" WHERE tenant_id=$1
           AND date >= ($2::timestamptz AT TIME ZONE 'UTC')
           AND ($3::text IS NULL OR date < ($3::timestamptz AT TIME ZONE 'UTC'))"#,
    )
    .bind(t)
    .bind(rfc3339(swu_from))
    .bind(swu_to.map(rfc3339))
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;

    // Storage GB-months (storageWindowRange + gauge aggregate).
    let gauge_from = if window.is_some() {
        start_of_dhaka_day_sec(from_sec)
    } else {
        start_of_dhaka_month_sec(now_sec())
    };
    let gauge_to = match window {
        Some(w) => start_of_dhaka_day_sec(w.1 - 1) + 86_400,
        None => start_of_dhaka_day_sec(now_sec() + 86_400),
    };
    let gauge: (i64, String) = sqlx::query_as(
        r#"SELECT count(*)::bigint, COALESCE(SUM(bytes),0)::text FROM "StorageDailyGauge"
           WHERE tenant_id=$1 AND date >= ($2::timestamptz AT TIME ZONE 'UTC')
           AND date < ($3::timestamptz AT TIME ZONE 'UTC')"#,
    )
    .bind(t)
    .bind(rfc3339(gauge_from))
    .bind(rfc3339(gauge_to))
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let window_days = (((gauge_to - gauge_from) as f64 / 86_400.0).round() as i64).max(1);
    let (gb_months, fallback) = if gauge.0 == 0 {
        (media_bytes as f64 / 1_073_741_824.0, true)
    } else {
        let total: f64 = gauge.1.parse().unwrap_or(0.0);
        ((total / gauge.0 as f64) / 1_073_741_824.0, false)
    };

    Ok(json!({
        "planName": plan_name,
        "accessState": access_state,
        "limits": limit_rows,
        "ordersBreakdown": {
            "total": breakdown.0, "storefront": breakdown.1,
            "imported": breakdown.2,
            "other": breakdown.0 - breakdown.1 - breakdown.2,
        },
        "meters": [
            {"key": "sync_operations", "label": "Sync operations", "used": sync_ops,
             "note": "Defined and counted — not yet priced. No rate or allowance applies."},
            // Weighted SWU cannot be computed: SWU_WEIGHTS /
            // SWU_WEIGHTS_VERSION live in @ecomate/shared-types,
            // outside lane evidence. Raw counters are real.
            {"key": "swu", "label": "EcoMate Website workload (SWU)", "used": Value::Null,
             "note": "Defined and counted — not yet priced. No rate or allowance applies. Weighted total not ported (SWU weights outside lane evidence); raw counters in breakdown.",
             "breakdown": {"renders": swu.0, "missHeavy": swu.1, "missMedium": swu.2,
                           "missLight": swu.3, "apiCalls": swu.4, "enumUnits": swu.5}},
            {"key": "tracked_events", "label": "Tracked events",
             "used": dispatches + attribution,
             "note": "Defined and counted — not yet priced. No rate or allowance applies. One unit = one event × one tracking group dispatched (distinct snapshot × platform × group, retries never double-count). Includes attribution intake (one unit per external order carrying checkout attribution).",
             "breakdown": {"attribution_intake": attribution,
                           "dispatched_by_group": dispatched_by_group}},
            {"key": "storage_gb_months", "label": "Storage (GB-months)", "used": gb_months,
             "note": if fallback {
                 "Defined and counted — not yet priced. No rate or allowance applies. No daily gauge yet — live point-in-time count (fallback), not a measured period average.".to_string()
             } else {
                 format!("Defined and counted — not yet priced. No rate or allowance applies. Average of {} daily gauge(s) over {} day(s) in period.", gauge.0, window_days)
             }},
        ],
    }))
}

/// Quota order count in registry period (Node getQuotaState IO leg,
/// same SQL as guard/subscription.rs).
pub(super) async fn quota_used(
    conn: &mut PgConnection,
    t: Uuid,
    from_ms: Option<i64>,
    to_ms: Option<i64>,
) -> Result<i64, ApiError> {
    count(
        conn,
        r#"SELECT count(*)::bigint FROM "Order" WHERE tenant_id=$1 AND "trashedAt" IS NULL
           AND ($2::text IS NULL OR "createdAt" >= ($2::timestamptz AT TIME ZONE 'UTC'))
           AND ($3::text IS NULL OR "createdAt" < ($3::timestamptz AT TIME ZONE 'UTC'))"#,
        &[
            Bind::Uuid(t),
            Bind::OptText(from_ms.map(|ms| rfc3339(ms / 1000))),
            Bind::OptText(to_ms.map(|ms| rfc3339(ms / 1000))),
        ],
    )
    .await
}

/// SWU flush increment-upsert (Node flushSwuWrite), applied
/// directly at ingest instead of via in-memory buckets.
pub(super) async fn swu_upsert(
    conn: &mut PgConnection,
    t: Uuid,
    date: &str,
    c: [i64; 6],
) -> Result<(), ApiError> {
    sqlx::query(
        r#"INSERT INTO "SwuDailyCounter" (tenant_id,id,date,renders,"missHeavy","missMedium","missLight","apiCalls","enumUnits","createdAt","updatedAt")
           VALUES ($1,$2,$3::date,$4,$5,$6,$7,$8,$9,(now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))
           ON CONFLICT (tenant_id,date) DO UPDATE SET
             renders="SwuDailyCounter".renders+EXCLUDED.renders,
             "missHeavy"="SwuDailyCounter"."missHeavy"+EXCLUDED."missHeavy",
             "missMedium"="SwuDailyCounter"."missMedium"+EXCLUDED."missMedium",
             "missLight"="SwuDailyCounter"."missLight"+EXCLUDED."missLight",
             "apiCalls"="SwuDailyCounter"."apiCalls"+EXCLUDED."apiCalls",
             "enumUnits"="SwuDailyCounter"."enumUnits"+EXCLUDED."enumUnits",
             "updatedAt"=(now() AT TIME ZONE 'UTC')"#,
    )
    .bind(t)
    .bind(Uuid::new_v4().to_string())
    .bind(date)
    .bind(c[0])
    .bind(c[1])
    .bind(c[2])
    .bind(c[3])
    .bind(c[4])
    .bind(c[5])
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    #[test]
    fn dhaka_helpers() {
        let now = 1_797_877_890; // 2026-12-22T00:31:30+06
        assert_eq!(dhaka_date_string(now), "2026-12-22");
        assert_eq!(
            dhaka_date_string(start_of_dhaka_month_sec(now)),
            "2026-12-01"
        );
        assert_eq!(parse_instant("2026-12-01"), Some(1_796_083_200));
        assert_eq!(limit_label("storage_mb"), "Media storage (MB)");
    }
}
