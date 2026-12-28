//! Bridge config leg (Node store-bridge-tracking.service config):
//! DB projection, tokens never returned (see handlers_bridge doc).

use std::collections::{HashMap, HashSet};

use axum::Json;
use axum::extract::{Query, State};
use ecomate_db::with_tenant;
use ecomate_domain::orders::normalize_phone;
use ecomate_integrations::webhook::sha256_hex;
use serde_json::{Map, Value, json};

use super::dto::{ApiError, HandlerResult};
use super::handlers::{StoresState, ro};
use super::handlers_bridge::{BridgeQuery, Ctx, feature_entitled, now_ms, verify};
use super::handlers_bridge_companion::{chrono_like_rfc3339, normalize_companion, rec};
use super::repo;

pub(super) fn canonical_bd(raw: &str) -> Option<String> {
    let mut s: String = raw
        .chars()
        .filter(|c| !matches!(c, ' ' | '-' | '(' | ')'))
        .collect();
    if let Some(rest) = s.strip_prefix('+') {
        s = rest.to_string();
    }
    s = s.chars().filter(|c| c.is_ascii_digit()).collect();
    if let Some(rest) = s.strip_prefix("00880") {
        s = format!("0{rest}");
    } else if let Some(rest) = s.strip_prefix("880") {
        s = format!("0{rest}");
    }
    let ok = s.len() == 11
        && s.starts_with("01")
        && s[2..3].chars().all(|c| ('3'..='9').contains(&c))
        && s.chars().all(|c| c.is_ascii_digit());
    ok.then(|| format!("+88{s}"))
}

/// Platform gate for the bridge config: a platform is only
/// `enabled` (and only emits its ids/codes) when the tenant holds
/// its integration micro; `entitled` reports the micro itself,
/// never a hardcoded true.
pub(super) fn platform_enabled(entitled: bool, configured_on: bool) -> bool {
    entitled && configured_on
}

/// GET config: HMAC `config.{storeId}.{ts}`. DB projection of
/// SystemSetting + BlockSettings; every platform leg is gated on
/// its integration micro (meta/tiktok/ga4/clarity/googleAds).
/// Centralized groups assigned to this store (override else
/// default groups) drive every platform; server secrets are
/// returned ONLY here, on the HMAC-authenticated bridge, in
/// `serverCredentials` (never on public/storefront config).
pub async fn config(
    State(s): State<StoresState>,
    ctx: Ctx,
    Query(q): Query<BridgeQuery>,
) -> HandlerResult {
    let msg = format!(
        "config.{}.{}",
        q.store_id.as_deref().unwrap_or(""),
        q.timestamp.as_deref().unwrap_or("")
    );
    let (t, store_id) = verify(&s, &ctx, &q, msg.as_bytes()).await?;
    const KEYS: &[&str] = &[
        "tracking_meta_enabled",
        "tracking_tiktok_enabled",
        "tracking_tiktok_pixel_code",
        "tracking_ga4_enabled",
        "tracking_ga4_measurement_id",
        "tracking_ga4_server_events_enabled",
        "tracking_ga4_api_secret",
        "tracking_clarity_enabled",
        "tracking_clarity_project_id",
        "tracking_send_external_store_orders",
        "tracking_consent_required",
        "currency",
        "tracking_meta_pixel_id",
        "tracking_meta_purchase_mode",
        "tracking_tiktok_purchase_mode",
        "tracking_google_ads_conversion_id",
        "tracking_google_ads_conversion_label",
        "tracking_google_ads_label_page_view",
        "tracking_google_ads_label_view_content",
        "tracking_google_ads_label_add_to_cart",
        "tracking_google_ads_label_initiate_checkout",
        "tracking_google_ads_label_add_payment_info",
        "tracking_google_ads_label_search",
        // Centralized groups source (legacy derivation included).
        "tracking_groups",
        "tracking_meta_destinations",
        "tracking_meta_access_token",
        "tracking_meta_capi_token",
        "tracking_meta_test_event_code",
        "tracking_tiktok_pixel_id",
        "tracking_tiktok_access_token",
        "tracking_tiktok_test_code",
        "tracking_tiktok_test_mode",
    ];
    let keys: Vec<String> = KEYS.iter().map(|k| k.to_string()).collect();
    let store_id_q = store_id.clone();
    let (settings, block, phones, store_kind, assignments) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(String, String)> = sqlx::query_as(
                r#"SELECT key, value FROM "SystemSetting"
                   WHERE tenant_id=$1::uuid AND key=ANY($2::text[])"#,
            )
            .bind(t)
            .bind(&keys)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let settings: HashMap<String, String> = rows.into_iter().collect();
            let block: Option<(Value,)> = sqlx::query_as(
                r#"SELECT b.data FROM "BlockSettings" b
                   WHERE b.tenant_id=$1::uuid AND b.id='singleton' LIMIT 1"#,
            )
            .bind(t)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            // Manual blocked phones, paged to 2001 distinct canonical
            // (Node listBlockedPhones); snapshot hashes only.
            let mut phones: HashSet<String> = HashSet::new();
            let mut skip: i64 = 0;
            while phones.len() < 2001 {
                let take = (2001 - phones.len()) as i64;
                let rows: Vec<(String,)> = sqlx::query_as(
                    r#"SELECT b.phone FROM "BlockedPhone" b
                       WHERE b.tenant_id=$1::uuid AND b."isActive"=true
                         AND b.whitelisted=false AND b."autoBlocked"=false
                         AND (b."expiresAt" IS NULL
                              OR b."expiresAt" > (now() AT TIME ZONE 'UTC'))
                       ORDER BY b.phone LIMIT $2 OFFSET $3"#,
                )
                .bind(t)
                .bind(take)
                .bind(skip)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                if rows.is_empty() {
                    break;
                }
                skip += rows.len() as i64;
                let short = (rows.len() as i64) < take;
                for (p,) in rows {
                    if let Some(c) = normalize_phone(&p).and_then(|n| canonical_bd(&n)) {
                        phones.insert(c);
                        if phones.len() >= 2001 {
                            break;
                        }
                    }
                }
                if short {
                    break;
                }
            }
            let store_kind: Option<String> = sqlx::query_scalar(
                r#"SELECT kind::text FROM "Store"
                   WHERE tenant_id=$1::uuid AND id::text=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&store_id_q)
            .fetch_optional(&mut *conn)
            .await
            .ok()
            .flatten();
            // Assignment overrides for this store (best-effort
            // pre-migration: empty = default groups).
            let assignment_rows: Vec<(String, String, Value)> = sqlx::query_as(
                r#"SELECT target_kind, platform, group_ids
                   FROM "TrackingGroupAssignment"
                   WHERE tenant_id=$1::uuid AND target_id=$2"#,
            )
            .bind(t)
            .bind(&store_id_q)
            .fetch_all(&mut *conn)
            .await
            .unwrap_or_default();
            Ok::<_, ApiError>((
                settings,
                block.map(|r| r.0).unwrap_or_else(|| json!({})),
                phones,
                store_kind.unwrap_or_else(|| "CUSTOM".into()),
                assignment_rows,
            ))
        })
    })
    .await?;
    let get = |k: &str, env: Option<&str>| -> Option<String> {
        settings
            .get(k)
            .filter(|v| !v.is_empty())
            .cloned()
            .or_else(|| {
                env.and_then(|e| std::env::var(e).ok())
                    .filter(|v| !v.is_empty())
            })
    };
    let on = |k: &str| get(k, None).as_deref() == Some("true");
    let meta_entitled = feature_entitled(&ctx, "integration_meta");
    let tiktok_entitled = feature_entitled(&ctx, "integration_tiktok");
    let ga4_entitled = feature_entitled(&ctx, "integration_ga4");
    let ads_entitled = feature_entitled(&ctx, "integration_google_ads");
    let clarity_entitled = feature_entitled(&ctx, "integration_clarity");
    let meta_on = platform_enabled(meta_entitled, on("tracking_meta_enabled"));
    let tiktok_on = platform_enabled(tiktok_entitled, on("tracking_tiktok_enabled"));
    let ga4_on = platform_enabled(ga4_entitled, on("tracking_ga4_enabled"));
    let clarity_on = platform_enabled(clarity_entitled, on("tracking_clarity_enabled"));
    // Centralized groups assigned to this store: specific-kind
    // override wins over generic 'store', else default groups.
    use ecomate_domain::tracking::groups as tgroups;
    let all_groups = tgroups::groups_from_settings_env(&settings, &tgroups::env_fallbacks());
    let target_kind = tgroups::store_target_kind(&store_kind);
    let mut override_map: HashMap<String, Vec<String>> = HashMap::new();
    for pass in ["store", target_kind] {
        for (kind, platform, ids) in &assignments {
            if kind == pass {
                override_map.insert(
                    platform.clone(),
                    ids.as_array()
                        .map(|a| {
                            a.iter()
                                .filter_map(|v| v.as_str().map(str::to_string))
                                .collect()
                        })
                        .unwrap_or_default(),
                );
            }
        }
    }
    let resolved = |platform: &str, on: bool| -> Vec<Value> {
        if !on {
            return Vec::new();
        }
        tgroups::resolve(
            &all_groups,
            platform,
            override_map.get(platform).map(|v| v.as_slice()),
        )
        .into_iter()
        .filter(|g| !tgroups::browser_id(platform, g).is_empty())
        .collect()
    };
    let meta_groups = resolved("meta", meta_on);
    let tiktok_groups = resolved("tiktok", tiktok_on);
    let ga4_groups: Vec<Value> = resolved("ga4", ga4_on)
        .into_iter()
        .filter(|g| {
            let mid = tgroups::browser_id("ga4", g);
            mid.strip_prefix("G-").is_some_and(|x| {
                (4..=20).contains(&x.len()) && x.chars().all(|c| c.is_ascii_alphanumeric())
            })
        })
        .collect();
    let clarity_groups: Vec<Value> = resolved("clarity", clarity_on)
        .into_iter()
        .filter(|g| {
            let pid = tgroups::browser_id("clarity", g);
            (6..=20).contains(&pid.len()) && pid.chars().all(|c| c.is_ascii_alphanumeric())
        })
        .collect();
    let destinations: Vec<Value> = meta_groups
        .iter()
        .map(|g| {
            json!({"groupId": g["id"], "pixelId": tgroups::browser_id("meta", g),
                   "browserPixelEnabled": g["browserEnabled"].as_bool().unwrap_or(true),
                   "testEventCode": if g["testMode"].as_bool() == Some(true) {
                       g["testEventCode"].clone()
                   } else { json!("") }})
        })
        .collect();
    let ga4_browser = ga4_groups
        .first()
        .map(|g| tgroups::browser_id("ga4", g))
        .or_else(|| {
            // Env fallback only when no group is configured at all.
            if ga4_on && tgroups::platform_groups(&all_groups, "ga4").is_empty() {
                std::env::var("GA_MEASUREMENT_ID")
                    .ok()
                    .filter(|v| v.starts_with("G-"))
            } else {
                None
            }
        });
    let ga4_server = ga4_groups.iter().any(|g| {
        g["serverEventsEnabled"].as_bool() == Some(true) && !tgroups::secret("ga4", g).is_empty()
    });
    let clarity_id = clarity_groups
        .first()
        .map(|g| tgroups::browser_id("clarity", g));
    let group_rows = |platform: &str, groups: &[Value]| -> Vec<Value> {
        groups
            .iter()
            .map(|g| {
                json!({"groupId": g["id"], "name": g["name"],
                       "browserId": tgroups::browser_id(platform, g),
                       "browserEnabled": g["browserEnabled"].as_bool().unwrap_or(true),
                       "testMode": g["testMode"].as_bool().unwrap_or(false),
                       "serverEventsEnabled":
                           g["serverEventsEnabled"].as_bool().unwrap_or(false)})
            })
            .collect()
    };
    let ads_id = get(
        "tracking_google_ads_conversion_id",
        Some("GA_ADS_CONVERSION_ID"),
    );
    let ads_on = platform_enabled(ads_entitled, ads_id.is_some());
    let purchase_label = get(
        "tracking_google_ads_conversion_label",
        Some("GA_ADS_CONVERSION_LABEL"),
    );
    let mut labels = Map::new();
    if ads_on {
        for ev in [
            "page_view",
            "view_content",
            "add_to_cart",
            "initiate_checkout",
            "add_payment_info",
            "search",
        ] {
            if let Some(v) = get(&format!("tracking_google_ads_label_{ev}"), None) {
                let v = v.trim().to_string();
                // Node label regex unknown here: non-empty, no space,
                // never a copy of the purchase label.
                if !v.is_empty()
                    && !v.contains(char::is_whitespace)
                    && purchase_label.as_deref().map(str::trim) != Some(v.as_str())
                {
                    labels.insert(ev.into(), json!(v));
                }
            }
        }
    }
    let block_rec = rec(Some(&block));
    let messages = rec(block_rec.get("blockMessages"));
    let mut companion = normalize_companion(&block);
    if !feature_entitled(&ctx, "admin_incomplete_orders") {
        companion["incompleteCapture"]["enabled"] = json!(false);
    }
    let mut canonical: Vec<String> = phones.into_iter().collect();
    canonical.sort();
    let truncated = canonical.len() > 2000;
    let mut hashes: Vec<String> = canonical
        .iter()
        .take(2000)
        .map(|p| sha256_hex(&[p.as_bytes()]))
        .collect();
    hashes.sort();
    let now = now_ms();
    Ok(Json(json!({
      "version": 1, "storeId": store_id,
      "currency": get("currency", None).unwrap_or_else(|| "BDT".into()),
      "platforms": {
        "meta": {"entitled": meta_entitled, "enabled": meta_on && !meta_groups.is_empty(),
          "pixelIds": destinations.iter().filter_map(|d| d["pixelId"].as_str()).collect::<Vec<_>>(),
          "destinations": destinations,
          "groups": group_rows("meta", &meta_groups)},
        "tiktok": {"entitled": tiktok_entitled, "enabled": tiktok_on && !tiktok_groups.is_empty(),
          "pixelCode": tiktok_groups.first().map(|g| json!(tgroups::browser_id("tiktok", g))).unwrap_or(Value::Null),
          "pixelCodes": tiktok_groups.iter().map(|g| tgroups::browser_id("tiktok", g)).collect::<Vec<_>>(),
          "groups": group_rows("tiktok", &tiktok_groups),
          "accessToken": Value::Null},
        "ga4": {"entitled": ga4_entitled, "enabled": ga4_browser.is_some(),
          "measurementId": ga4_browser,
          "measurementIds": ga4_groups.iter().map(|g| tgroups::browser_id("ga4", g)).collect::<Vec<_>>(),
          "groups": group_rows("ga4", &ga4_groups),
          "serverEvents": ga4_server,
          "apiSecret": Value::Null},
        "clarity": {"entitled": clarity_entitled, "enabled": clarity_id.is_some(),
          "projectId": clarity_id,
          "projectIds": clarity_groups.iter().map(|g| tgroups::browser_id("clarity", g)).collect::<Vec<_>>(),
          "groups": group_rows("clarity", &clarity_groups)},
        "googleAds": {"entitled": ads_entitled, "enabled": ads_on,
          "conversionId": if ads_on { ads_id.map(Value::String).unwrap_or(Value::Null) } else { Value::Null },
          "conversionLabel": if ads_on { purchase_label.map(Value::String).unwrap_or(Value::Null) } else { Value::Null },
          "labels": labels}},
      "serverEvents": {"externalStoreOrders":
        get("tracking_send_external_store_orders", None).as_deref() == Some("true")},
      "externalTracking": {"model": "direct_pre_purchase_ecomate_purchase",
        "purchaseSender": "ecomate", "suppressPurchaseOnSite": true,
        "contentId": "sku", "configTtlSeconds": 3600,
        "purchaseTiming": {
          "meta": get("tracking_meta_purchase_mode", None).unwrap_or_else(|| "validated".into()),
          "tiktok": get("tracking_tiktok_purchase_mode", None).unwrap_or_else(|| "validated".into())}},
      // HMAC-authenticated bridge only: per-group server secrets
      // for direct sending from the connected store. Singular
      // tiktok/ga4 = first group (shipped plugin shape); *Groups
      // arrays carry every assigned group.
      "serverCredentials": {
        "meta": meta_groups.iter().map(|g| json!({
            "groupId": g["id"], "pixelId": tgroups::browser_id("meta", g),
            "accessToken": tgroups::secret("meta", g),
            "testEventCode": if g["testMode"].as_bool() == Some(true) {
                g["testEventCode"].clone()
            } else { json!("") }})).collect::<Vec<_>>(),
        "tiktok": tiktok_groups.first().map(|g| json!({
            "groupId": g["id"], "pixelCode": tgroups::browser_id("tiktok", g),
            "accessToken": tgroups::secret("tiktok", g),
            "testEventCode": if g["testMode"].as_bool() == Some(true) {
                g["testCode"].clone()
            } else { json!("") }})),
        "tiktokGroups": tiktok_groups.iter().map(|g| json!({
            "groupId": g["id"], "pixelCode": tgroups::browser_id("tiktok", g),
            "accessToken": tgroups::secret("tiktok", g),
            "testEventCode": if g["testMode"].as_bool() == Some(true) {
                g["testCode"].clone()
            } else { json!("") }})).collect::<Vec<_>>(),
        "ga4": ga4_groups.iter()
            .find(|g| g["serverEventsEnabled"].as_bool() == Some(true))
            .map(|g| json!({
                "groupId": g["id"], "measurementId": tgroups::browser_id("ga4", g),
                "apiSecret": tgroups::secret("ga4", g)})),
        "ga4Groups": ga4_groups.iter()
            .filter(|g| g["serverEventsEnabled"].as_bool() == Some(true))
            .map(|g| json!({
                "groupId": g["id"], "measurementId": tgroups::browser_id("ga4", g),
                "apiSecret": tgroups::secret("ga4", g)})).collect::<Vec<_>>(),
        "googleAds": Value::Null},
      "consent": {"required": match get("tracking_consent_required", Some("TRACKING_CONSENT_REQUIRED")) {
          Some(v) => v == "true", None => false }},
      "blocking": {"messages": {
          "orderBlockPhone": rec(messages.get("orderBlockPhone")).get("message").cloned().unwrap_or(Value::Null),
          "orderBlockIp": rec(messages.get("orderBlockIp")).get("message").cloned().unwrap_or(Value::Null)},
        "phoneOrderRestriction": block_rec.get("phoneOrderRestriction").cloned().unwrap_or(Value::Null),
        "ipOrderRestriction": block_rec.get("ipOrderRestriction").cloned().unwrap_or(Value::Null),
        "phoneBlocklist": {"version": 1, "algorithm": "sha256",
          "generatedAt": chrono_like_rfc3339(now),
          "expiresAt": chrono_like_rfc3339(now + 72 * 3600 * 1000),
          "phoneHashes": hashes, "truncated": truncated}},
      "companion": companion.clone(), "wordpressCompanion": companion
    })))
}
