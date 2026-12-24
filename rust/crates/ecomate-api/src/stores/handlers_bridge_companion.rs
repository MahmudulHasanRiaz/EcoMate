//! Bridge companion legs: normalizeWordpressCompanion +
//! restriction-check + incomplete-orders (Node
//! store-bridge-companion.service.ts). Auth in handlers_bridge.

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Query, State};
use ecomate_db::with_tenant;
use ecomate_domain::orders::{normalize_phone, phone_variants};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use super::dto::{ApiError, HandlerResult};
use super::handlers::{StoresState, ro, rw};
use super::handlers_bridge::{
    BridgeQuery, Ctx, block_reasons, feature_entitled, now_ms, unauthorized, verify,
};
use super::repo;

pub(super) fn rec(v: Option<&Value>) -> Map<String, Value> {
    v.and_then(Value::as_object).cloned().unwrap_or_default()
}
pub(super) fn s_of(v: Option<&Value>, max: usize) -> String {
    v.and_then(Value::as_str)
        .map(|x| x.trim().chars().take(max).collect())
        .unwrap_or_default()
}
fn b_of(v: Option<&Value>, dflt: bool) -> bool {
    v.and_then(Value::as_bool).unwrap_or(dflt)
}
fn pos_int(v: Option<&Value>, dflt: i64, max: i64) -> i64 {
    match v.and_then(Value::as_f64) {
        Some(n) if n.is_finite() && n.floor() >= 1.0 => (n.floor() as i64).min(max),
        _ => dflt,
    }
}
fn merged(root: &Map<String, Value>, key: &str) -> Map<String, Value> {
    let containers: Vec<Map<String, Value>> =
        ["wordpressCompanion", "companion", "shopifyCompanion"]
            .iter()
            .map(|c| rec(root.get(*c)))
            .collect();
    if containers.iter().all(|c| c.is_empty()) {
        return rec(root.get(key));
    }
    let mut out = Map::new();
    for c in &containers {
        out.extend(rec(c.get(key)));
    }
    out
}
fn safe_url(v: Option<&Value>) -> String {
    let s = s_of(v, 1000);
    if s.starts_with('/') && !s.starts_with("//") {
        return s;
    }
    if s.to_lowercase().starts_with("https://") && !s.contains(char::is_whitespace) {
        s
    } else {
        String::new()
    }
}

/// Full companion projection (defaults Node-exact). Used by config
/// (companion + wordpressCompanion) and restriction/incomplete.
pub(super) fn normalize_companion(block: &Value) -> Value {
    let root = rec(Some(block));
    let r = merged(&root, "orderRestriction");
    let ceiling = merged(&root, "codCeiling");
    let support = s_of(r.get("supportPhone"), 32);
    // cod: container sections win over top-level; codPopup fallback.
    let mut cod_raw = rec(root.get("cod"));
    cod_raw.extend(merged(&root, "cod"));
    if cod_raw.is_empty() {
        cod_raw = merged(&root, "codPopup");
    }
    let mode_raw = s_of(
        cod_raw.get("mode").or_else(|| cod_raw.get("checkoutMode")),
        64,
    )
    .to_lowercase()
    .replace([' ', '-'], "_");
    let mode = match mode_raw.as_str() {
        "popup" | "cod" | "cod_popup" => "cod_popup",
        "native" | "shopify" | "native_checkout" => "native",
        "both" => "both",
        _ if cod_raw.get("enabled") == Some(&Value::Bool(false)) => "native",
        _ => "both",
    };
    let field = |v: Option<&Value>| -> &'static str {
        match v {
            Some(Value::Bool(true)) => "required",
            Some(Value::Bool(false)) => "disabled",
            _ => match s_of(v, 16).to_lowercase().as_str() {
                "required" => "required",
                "disabled" => "disabled",
                _ => "optional",
            },
        }
    };
    let upsell = rec(cod_raw.get("upsell"));
    let variant = match upsell.get("variantId") {
        Some(Value::String(x)) => x.trim().chars().take(64).collect::<String>(),
        Some(Value::Number(n)) => n.to_string().chars().take(64).collect(),
        _ => String::new(),
    };
    // thankYou
    let mut ty = rec(root.get("thankYou"));
    ty.extend(merged(&root, "thankYou"));
    let upsells_in = ty
        .get("upsells")
        .or_else(|| ty.get("upsellProducts"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let upsells: Vec<Value> = upsells_in
        .iter()
        .filter_map(|u| {
            let u = rec(Some(u));
            let title = s_of(u.get("title"), 160);
            let url = safe_url(u.get("url"));
            if title.is_empty() || url.is_empty() {
                return None;
            }
            let price = |k: &str| match u.get(k).and_then(Value::as_f64) {
                Some(n) if n.is_finite() && n > 0.0 => json!(n),
                _ => Value::Null,
            };
            Some(json!({"title": title, "url": url, "price": price("price"),
                "compareAtPrice": price("compareAtPrice"),
                "imageUrl": null_if_empty(safe_url(u.get("imageUrl"))),
                "variantId": null_if_empty(s_of(u.get("variantId"), 64))}))
        })
        .take(4)
        .collect();
    let template = s_of(
        ty.get("trackingUrlTemplate")
            .or_else(|| ty.get("trackingUrl")),
        1000,
    );
    let template_ok = {
        let probe = template
            .replace("{order}", "x")
            .replace("{confirmation}", "x")
            .replace("{shop}", "x");
        probe.to_lowercase().starts_with("https://")
            && probe.len() > 8
            && !probe.contains(char::is_whitespace)
    };
    let email = s_of(ty.get("supportEmail"), 160);
    let email_ok = email.split('@').collect::<Vec<_>>().len() == 2
        && email.contains('.')
        && !email.contains(char::is_whitespace);
    let max_amount = ceiling
        .get("maxAmount")
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite())
        .map(|n| n.max(0.0))
        .unwrap_or(0.0);
    json!({
      "orderRestriction": {
        "enabled": b_of(r.get("enabled"), false),
        "mode": if r.get("mode").and_then(Value::as_str) == Some("site_only") { "site_only" } else { "global" },
        "maxOrders": pos_int(r.get("maxOrders"), 1, 1000),
        "timeWindowMinutes": pos_int(r.get("timeWindowMinutes"), 1440, 60 * 24 * 365),
        "message": s_of(r.get("message"), 500), "supportPhone": support},
      "incompleteCapture": {"enabled": b_of(merged(&root, "incompleteCapture").get("enabled"), true)},
      "phoneValidation": {"enabled": b_of(merged(&root, "phoneValidation").get("enabled"), true)},
      "codCeiling": {"enabled": b_of(ceiling.get("enabled"), false), "maxAmount": max_amount},
      "cod": {"mode": mode, "popupEnabled": mode != "native",
        "nativeEnabled": mode != "cod_popup",
        "failClosed": cod_raw.get("failClosed") == Some(&Value::Bool(true)),
        "districtField": field(cod_raw.get("districtField").or_else(|| cod_raw.get("district"))),
        "thanaField": field(cod_raw.get("thanaField").or_else(|| cod_raw.get("thana"))),
        "upsell": {"enabled": upsell.get("enabled") == Some(&Value::Bool(true)),
          "variantId": null_if_empty(variant), "label": s_of(upsell.get("label"), 120)}},
      "thankYou": {"enabled": ty.get("enabled") != Some(&Value::Bool(false)),
        "heading": s_of(ty.get("heading"), 120),
        "showCodAmount": ty.get("showCodAmount") != Some(&Value::Bool(false)),
        "codMessage": or_default(s_of(ty.get("codMessage"), 500),
          "Please keep {amount} {currency} ready — pay in cash when your order is delivered."),
        "codReminder": or_default(s_of(ty.get("codReminder"), 500),
          "Cash on delivery: please keep the order amount ready for the delivery agent."),
        "manualPaymentIsCod": ty.get("manualPaymentIsCod") != Some(&Value::Bool(false)),
        "deliveryGuidance": s_of(ty.get("deliveryGuidance").or_else(|| ty.get("deliveryMessage")), 500),
        "supportPhone": or_default(s_of(ty.get("supportPhone"), 32), &support),
        "supportWhatsapp": s_of(ty.get("supportWhatsapp").or_else(|| ty.get("whatsapp")), 32),
        "supportEmail": if email_ok { email } else { String::new() },
        "supportHours": s_of(ty.get("supportHours"), 120),
        "trackingUrlTemplate": if template_ok { template } else { String::new() },
        "trackingLabel": or_default(s_of(ty.get("trackingLabel"), 80), "Track your order"),
        "upsellHeading": or_default(s_of(ty.get("upsellHeading"), 120), "You may also like"),
        "upsells": upsells}
    })
}
pub(super) fn null_if_empty(s: String) -> Value {
    if s.is_empty() { Value::Null } else { json!(s) }
}
pub(super) fn or_default(s: String, dflt: &str) -> String {
    if s.is_empty() { dflt.to_string() } else { s }
}

pub(super) async fn block_data(s: &StoresState, t: Uuid) -> Result<Value, ApiError> {
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let row: Option<(Value,)> = sqlx::query_as(
                r#"SELECT b.data FROM "BlockSettings" b
                   WHERE b.tenant_id=$1::uuid AND b.id='singleton' LIMIT 1"#,
            )
            .bind(t)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.map(|r| r.0).unwrap_or_else(|| json!({})))
        })
    })
    .await
}

/// GET restriction-check: HMAC `restriction.{storeId}.{phone}.{ip}.{ts}`.
pub async fn restriction_check(
    State(s): State<StoresState>,
    ctx: Ctx,
    Query(q): Query<BridgeQuery>,
) -> HandlerResult {
    let phone = q.phone.clone().unwrap_or_default();
    let ip = q.ip.clone().unwrap_or_default();
    let msg = format!(
        "restriction.{}.{}.{}.{}",
        q.store_id.as_deref().unwrap_or(""),
        phone,
        ip,
        q.timestamp.as_deref().unwrap_or("")
    );
    let (t, _) = verify(&s, &ctx, &q, msg.as_bytes()).await?;
    let companion = normalize_companion(&block_data(&s, t).await?);
    let r = &companion["orderRestriction"];
    let (enabled, mode) = (
        r["enabled"].as_bool().unwrap_or(false),
        r["mode"].as_str().unwrap_or("global").to_string(),
    );
    let (max_orders, window) = (
        r["maxOrders"].as_i64().unwrap_or(1),
        r["timeWindowMinutes"].as_i64().unwrap_or(1440),
    );
    let mut base = json!({"allowed": true, "enabled": enabled, "mode": mode,
        "maxOrders": max_orders, "timeWindowMinutes": window});
    let refuse = |base: &Value, reason: &str| -> Value {
        let mut v = base.clone();
        v["allowed"] = json!(false);
        v["reason"] = json!(reason);
        if let Some(m) = r["message"].as_str().filter(|x| !x.is_empty()) {
            v["message"] = json!(m);
        }
        if let Some(p) = r["supportPhone"].as_str().filter(|x| !x.is_empty()) {
            v["supportPhone"] = json!(p);
        }
        v
    };
    // Manual blocks global in both modes; Node checks ip first.
    let reasons = block_reasons(&s, t, &phone, &ip).await?;
    if let Some(first) = reasons.first() {
        return Ok(Json(refuse(&base, first)));
    }
    if !enabled {
        return Ok(Json(base));
    }
    if mode == "site_only" {
        base["deferToSite"] = json!(true);
        return Ok(Json(base));
    }
    let since = chrono_like_rfc3339(now_ms() - window * 60_000);
    let normalized = if phone.is_empty() {
        None
    } else {
        normalize_phone(&phone)
    };
    let (phone_c, ip_c, since_c) = (normalized.clone(), ip.clone(), since.clone());
    let (phone_count, ip_count) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let mut counts = (0i64, 0i64);
            if let Some(p) = &phone_c {
                counts.0 = sqlx::query_scalar(
                    r#"SELECT COUNT(*)::bigint FROM "Order" o
                       LEFT JOIN "CustomerProfile" cp
                         ON cp.tenant_id=$1::uuid AND cp.id=o."customerId"
                       WHERE o.tenant_id=$1::uuid
                         AND o."createdAt" >= ($2::timestamptz AT TIME ZONE 'UTC')
                         AND o.kind='SALE'
                         AND (cp.phone = ANY($3::text[])
                              OR o."guestPhone" = ANY($3::text[])
                              OR o."customerPhone" = ANY($3::text[]))"#,
                )
                .bind(t)
                .bind(&since_c)
                .bind(phone_variants(p))
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            }
            if !ip_c.is_empty() {
                counts.1 = sqlx::query_scalar(
                    r#"SELECT COUNT(*)::bigint FROM "Order" o
                       WHERE o.tenant_id=$1::uuid
                         AND o."createdAt" >= ($2::timestamptz AT TIME ZONE 'UTC')
                         AND o.kind='SALE' AND o."ipAddress"=$3"#,
                )
                .bind(t)
                .bind(&since_c)
                .bind(&ip_c)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            }
            Ok::<_, ApiError>(counts)
        })
    })
    .await?;
    if normalized.is_some() && phone_count >= max_orders {
        return Ok(Json(refuse(&base, "order_restriction")));
    }
    if !ip.is_empty() && ip_count >= max_orders {
        return Ok(Json(refuse(&base, "ip_order_restriction")));
    }
    Ok(Json(base))
}

/// RFC3339 UTC from epoch ms (no chrono dep in this crate path).
pub(super) fn chrono_like_rfc3339(ms: i64) -> String {
    time::OffsetDateTime::from_unix_timestamp_nanos((ms as i128) * 1_000_000)
        .ok()
        .and_then(|dt| {
            dt.format(&time::format_description::well_known::Rfc3339)
                .ok()
        })
        .unwrap_or_else(|| "1970-01-01T00:00:00Z".into())
}

/// POST incomplete-orders: HMAC `incomplete.{storeId}.{ts}.`+rawBody.
pub async fn incomplete_orders(
    State(s): State<StoresState>,
    ctx: Ctx,
    Query(q): Query<BridgeQuery>,
    body: Bytes,
) -> HandlerResult {
    if body.is_empty() {
        return Err(unauthorized());
    }
    let prefix = format!(
        "incomplete.{}.{}.",
        q.store_id.as_deref().unwrap_or(""),
        q.timestamp.as_deref().unwrap_or("")
    );
    let mut msg = prefix.into_bytes();
    msg.extend_from_slice(&body);
    let (t, store_id) = verify(&s, &ctx, &q, &msg).await?;
    if !feature_entitled(&ctx, "admin_incomplete_orders") {
        return Ok(Json(json!({
            "accepted": false, "status": "feature_not_included"
        })));
    }
    let parsed: Value =
        serde_json::from_slice(&body).map_err(|_| ApiError::bad("Body must be valid JSON"))?;
    let b = rec(Some(&parsed));
    let action = or_default(s_of(b.get("action"), 16), "capture");
    let normalized = {
        let raw = s_of(b.get("phone"), 32);
        if raw.is_empty() {
            None
        } else {
            normalize_phone(&raw)
        }
    };
    let client_fp: String = s_of(b.get("fingerprint"), 128)
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || "._:-".contains(*c))
        .collect();
    let fingerprint = if client_fp.is_empty() {
        None
    } else {
        Some(format!("wp:{store_id}:{client_fp}"))
    };
    if action == "complete" {
        if fingerprint.is_none() && normalized.is_none() {
            return Ok(Json(json!({"accepted": false, "status": "no_identity"})));
        }
        let count = with_tenant(&s.db, t, rw(), |conn| {
            Box::pin(async move {
                let rows: Vec<(String,)> = sqlx::query_as(
                    r#"UPDATE "CheckoutLead" l SET status=$4,
                         "updatedAt"=(now() AT TIME ZONE 'UTC')
                       WHERE l.tenant_id=$1::uuid AND l.status=$5 AND
                         (($2::text IS NOT NULL AND l.fingerprint=$2) OR
                          ($3::text IS NOT NULL AND l.phone=$3))
                       RETURNING l.id"#,
                )
                .bind(t)
                .bind(&fingerprint)
                .bind(&normalized)
                .bind("SUPERSEDED")
                .bind("PENDING")
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                Ok::<_, ApiError>(rows.len())
            })
        })
        .await?;
        return Ok(Json(
            json!({"accepted": true, "status": format!("superseded:{count}")}),
        ));
    }
    if action != "capture" {
        return Err(ApiError::bad("Unknown action"));
    }
    let companion = normalize_companion(&block_data(&s, t).await?);
    if companion["incompleteCapture"]["enabled"] != json!(true) {
        return Ok(Json(
            json!({"accepted": false, "status": "incomplete_capture_disabled"}),
        ));
    }
    let Some(phone) = normalized else {
        return Ok(Json(json!({"accepted": false, "status": "invalid_phone"})));
    };
    let items: Vec<Value> = b
        .get("items")
        .and_then(Value::as_array)
        .map(|a| a.iter().take(50).collect::<Vec<_>>())
        .unwrap_or_default()
        .iter()
        .map(|it| {
            let o = rec(Some(it));
            let mut item = Map::new();
            for (k, max) in [("id", 128), ("sku", 128), ("name", 256)] {
                let v = s_of(o.get(k), max);
                if !v.is_empty() {
                    item.insert(k.into(), json!(v));
                }
            }
            if let Some(p) = o
                .get("price")
                .and_then(Value::as_f64)
                .filter(|n| n.is_finite())
            {
                item.insert("price".into(), json!(p));
            }
            item.insert(
                "quantity".into(),
                json!(pos_int(o.get("quantity"), 1, 10000)),
            );
            Value::Object(item)
        })
        .collect();
    let addr = rec(b.get("address"));
    let address = json!({"line1": s_of(addr.get("line1"), 512),
        "line2": s_of(addr.get("line2"), 512), "city": s_of(addr.get("city"), 128),
        "district": s_of(addr.get("district"), 128),
        "postcode": s_of(addr.get("postcode"), 32),
        "country": or_default(s_of(addr.get("country"), 64), "BD")});
    let mut payload = Map::new();
    payload.insert("source".into(), json!("wordpress_companion"));
    payload.insert("storeId".into(), json!(store_id));
    for (k, max) in [("url", 2048), ("externalOrderId", 64)] {
        let v = s_of(b.get(k), max);
        if !v.is_empty() {
            payload.insert(k.into(), json!(v));
        }
    }
    let lead = (
        phone,
        null_if_empty(s_of(b.get("name"), 256)),
        null_if_empty(s_of(b.get("email"), 320)),
        address,
        Value::Array(items),
        Value::Object(payload),
        null_if_empty(s_of(b.get("paymentMethod"), 64)),
        null_if_empty(s_of(b.get("ctxId"), 128)),
    );
    let status = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            if let Some(fp) = &fingerprint {
                let existing: Option<(String,)> = sqlx::query_as(
                    r#"SELECT l.id FROM "CheckoutLead" l
                       WHERE l.tenant_id=$1::uuid AND l.fingerprint=$2
                         AND l.status='PENDING' LIMIT 1"#,
                )
                .bind(t)
                .bind(fp)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                if let Some((id,)) = existing {
                    sqlx::query(
                        r#"UPDATE "CheckoutLead" l SET phone=$3, name=$4,
                             email=$5, address=$6::jsonb, items=$7::jsonb,
                             payload=$8::jsonb, "paymentMethod"=$9,
                             "ctxId"=$10,
                             "lastSeenAt"=(now() AT TIME ZONE 'UTC'),
                             occurrences=l.occurrences+1,
                             "updatedAt"=(now() AT TIME ZONE 'UTC')
                           WHERE l.tenant_id=$1::uuid AND l.id=$2"#,
                    )
                    .bind(t)
                    .bind(&id)
                    .bind(&lead.0)
                    .bind(lead.1.as_str())
                    .bind(lead.2.as_str())
                    .bind(&lead.3)
                    .bind(&lead.4)
                    .bind(&lead.5)
                    .bind(lead.6.as_str())
                    .bind(lead.7.as_str())
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    return Ok::<_, ApiError>("updated");
                }
            }
            sqlx::query(
                r#"INSERT INTO "CheckoutLead" (tenant_id, id, phone, name,
                     email, address, items, payload, "paymentMethod",
                     "ctxId", fingerprint, status, occurrences,
                     "firstSeenAt", "lastSeenAt", "createdAt", "updatedAt")
                   VALUES ($1::uuid,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,
                     $9,$10,$11,'PENDING',1,(now() AT TIME ZONE 'UTC'),
                     (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'),
                     (now() AT TIME ZONE 'UTC'))"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(&lead.0)
            .bind(lead.1.as_str())
            .bind(lead.2.as_str())
            .bind(&lead.3)
            .bind(&lead.4)
            .bind(&lead.5)
            .bind(lead.6.as_str())
            .bind(lead.7.as_str())
            .bind(&fingerprint)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>("created")
        })
    })
    .await?;
    Ok(Json(json!({"accepted": true, "status": status})))
}
