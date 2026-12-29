//! Customer-history refresh (Node courier-customer-history.service):
//! force-fetch per courier, CourierReportCache upsert, Node shapes.
//! Provider seam absent = conditional 501. Secrets never logged
//! (phone only, as Node); raw provider bodies never logged.

use axum::Json;
use axum::extract::{Extension, Query, State};
use ecomate_db::with_tenant;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, HandlerResult, ListQuery};
use super::handlers::{CourierState, ro, rw, tenant};
use super::handlers_history_fetch::fetch_from;
use super::repo;
use crate::tenant_middleware::TenantContext;

const TTL_SECS: i64 = 5 * 24 * 60 * 60;
const SCHEMA: i64 = 3;
type Ctx = Option<Extension<TenantContext>>;

pub(super) fn normalize_phone(raw: &str) -> String {
    let digits: String = ecomate_core::phone::fold_bangla_digits(raw)
        .chars()
        .filter(char::is_ascii_digit)
        .collect();
    if digits.len() <= 11 {
        if digits.len() == 10 {
            format!("0{digits}")
        } else {
            digits
        }
    } else {
        digits[digits.len() - 11..].to_string()
    }
}
pub(super) fn to_bd_phone(raw: &str) -> String {
    let digits: String = ecomate_core::phone::fold_bangla_digits(raw)
        .chars()
        .filter(char::is_ascii_digit)
        .collect();
    let local = if digits.len() > 11 {
        &digits[digits.len() - 11..]
    } else {
        &digits[..]
    };
    format!("880{}", local.strip_prefix('0').unwrap_or(local))
}
pub(super) fn num(v: Option<&Value>) -> Option<f64> {
    match v {
        Some(Value::Number(n)) => n.as_f64().filter(|x| x.is_finite()),
        Some(Value::String(s)) if !s.is_empty() => s.parse::<f64>().ok().filter(|x| x.is_finite()),
        _ => None,
    }
}
pub(super) fn ratio2(success: f64, total: f64) -> f64 {
    (success / total * 10000.0).round() / 100.0
}
pub(super) fn stamp(mut r: Value) -> Value {
    if let Some(o) = r.as_object_mut() {
        o.insert("schemaVersion".into(), json!(SCHEMA));
    }
    r
}

/// Node parseSteadfastScoreResponse + buildSteadfastReport.
pub(super) fn steadfast_report(data: &Value) -> Value {
    let floor_or_null = |k: &str| num(data.get(k)).map(|n| json!(n.floor()));
    let band = data
        .get("volume_band")
        .and_then(Value::as_str)
        .filter(|b| ["none", "low", "medium", "high", "very_high"].contains(b));
    let mut cats = serde_json::Map::new();
    if let Some(obj) = data.get("fraud_categories").and_then(Value::as_object) {
        for (k, v) in obj {
            if let Some(n) = num(Some(v)) {
                cats.insert(k.clone(), json!(n.floor().max(0.0)));
            }
        }
    }
    let delivered = num(data.get("delivered_count"));
    let cancelled = num(data.get("cancelled_count"));
    let total_reports = num(data.get("total_reports"))
        .map(|n| n.floor().max(0.0))
        .unwrap_or(0.0);
    let detail = json!({
        "deliveryRatio": floor_or_null("delivery_ratio"),
        "cancellationRatio": floor_or_null("cancellation_ratio"),
        "volumeBand": band,
        "volumeRange": match data.get("volume_range") {
            Some(Value::String(s)) => json!(s),
            Some(Value::Null) | None => Value::Null,
            Some(v) => json!(v.to_string().trim_matches('"')),
        },
        "deliveredCount": delivered, "cancelledCount": cancelled,
        "totalReports": total_reports, "fraudCategories": cats,
    });
    let success = delivered.unwrap_or(0.0);
    let cancel = cancelled.unwrap_or(0.0);
    let has_signal = detail["deliveryRatio"].is_number()
        || delivered.is_some()
        || total_reports > 0.0
        || !cats.is_empty();
    stamp(json!({
        "success": success, "cancel": cancel, "total": success + cancel,
        "successRatio": detail["deliveryRatio"].clone(),
        "source": if has_signal { "actual" } else { "none" },
        "steadfastFraud": detail,
    }))
}

pub(super) fn rating_level(raw: &str) -> &'static str {
    let norm: String = raw
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    match norm.as_str() {
        "new customer" | "new" => "new",
        "risky" | "risky customer" | "bad customer" => "risky",
        "moderate" | "moderate customer" | "average customer" => "moderate",
        "good" | "good customer" => "good",
        "excellent" | "excellent customer" => "excellent",
        _ => "unknown",
    }
}

/// Node extractPathaoActual: show_count=false hides counts.
pub(super) fn pathao_actual(d: &Value) -> Option<(f64, f64)> {
    if d.get("show_count") == Some(&json!(false)) {
        return None;
    }
    let c = d.get("customer");
    let pick = |keys: &[&str]| {
        keys.iter()
            .find_map(|k| c.and_then(|c| num(c.get(k))).or_else(|| num(d.get(k))))
    };
    let total = pick(&["total_delivery", "total_orders", "total"])?;
    let success = pick(&[
        "successful_delivery",
        "success_delivery",
        "successful_orders",
        "delivered",
    ])?;
    if total <= 0.0 || success < 0.0 || success > total {
        return None;
    }
    Some((total, success))
}

/// Node coerceCached (steadfast fraud nulls preserved).
pub(super) fn coerce_cached(courier: &str, raw: &Value) -> Option<Value> {
    if !raw.is_object() {
        return None;
    }
    if courier == "pathao" && raw.get("schemaVersion").and_then(Value::as_i64) != Some(SCHEMA) {
        return None;
    }
    let mut out = json!({
        "success": num(raw.get("success")).unwrap_or(0.0),
        "cancel": num(raw.get("cancel")).unwrap_or(0.0),
        "total": num(raw.get("total")).unwrap_or(0.0),
        "successRatio": num(raw.get("successRatio")),
        "source": raw.get("source").and_then(Value::as_str).unwrap_or("actual"),
        "schemaVersion": SCHEMA,
    });
    if courier == "steadfast" {
        if let Some(f) = raw.get("steadfastFraud").filter(|f| f.is_object()) {
            let band = f
                .get("volumeBand")
                .and_then(Value::as_str)
                .filter(|b| ["none", "low", "medium", "high", "very_high"].contains(b));
            out["steadfastFraud"] = json!({
                "deliveryRatio": num(f.get("deliveryRatio")),
                "cancellationRatio": num(f.get("cancellationRatio")),
                "volumeBand": band,
                "volumeRange": match f.get("volumeRange") {
                    Some(Value::String(s)) => json!(s),
                    Some(Value::Null) | None => Value::Null,
                    Some(v) => json!(v.to_string().trim_matches('"')),
                },
                "deliveredCount": num(f.get("deliveredCount")),
                "cancelledCount": num(f.get("cancelledCount")),
                "totalReports": num(f.get("totalReports"))
                    .map(|n| n.floor().max(0.0)).unwrap_or(0.0),
                "fraudCategories": f.get("fraudCategories")
                    .filter(|c| c.is_object()).cloned().unwrap_or_else(|| json!({})),
            });
        }
    } else if let Some(r) = raw.get("rating") {
        out["rating"] = r.clone();
    }
    Some(out)
}

async fn save_cache(
    s: &CourierState,
    t: Uuid,
    courier: &str,
    phone: &str,
    report: Option<&Value>,
    status: &str,
) {
    let payload = report.cloned().unwrap_or_else(|| {
        json!({"success": 0, "cancel": 0, "total": 0,
               "successRatio": null, "source": "none",
               "schemaVersion": SCHEMA})
    });
    let (courier, phone, status) = (courier.to_string(), phone.to_string(), status.to_string());
    let _ = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "CourierReportCache"
                     (tenant_id, id, courier, phone, report,
                      "courierStatus", "fetchedAt", "expiresAt",
                      "createdAt", "updatedAt")
                   VALUES ($1::uuid, gen_random_uuid(), $2, $3, $4::jsonb,
                     $5, now(), now() + ($6::bigint * interval '1 second'),
                     now(), now())
                   ON CONFLICT (tenant_id, courier, phone) DO UPDATE SET
                     report=EXCLUDED.report,
                     "courierStatus"=EXCLUDED."courierStatus",
                     "fetchedAt"=EXCLUDED."fetchedAt",
                     "expiresAt"=EXCLUDED."expiresAt",
                     "updatedAt"=now()"#,
            )
            .bind(t)
            .bind(&courier)
            .bind(&phone)
            .bind(payload.to_string())
            .bind(&status)
            .bind(TTL_SECS)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await;
}

fn now_iso() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".into())
}

/// Node getCustomerHistory: cache TTL 5d, force bypasses; fetch
/// failure keeps stale data, else caches no_data.
pub(super) async fn get_history(
    s: &CourierState,
    t: Uuid,
    courier: &str,
    raw_phone: &str,
    force: bool,
) -> Value {
    let phone = normalize_phone(raw_phone);
    let c2 = courier.to_string();
    let p2 = phone.clone();
    let cached_row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let row: Option<(Value, Option<String>, String, i64)> = sqlx::query_as(
                r#"SELECT report, "courierStatus",
                     to_char("fetchedAt" AT TIME ZONE 'UTC',
                       'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                     extract(epoch FROM (now() - "fetchedAt"))::bigint
                   FROM "CourierReportCache"
                   WHERE tenant_id=$1::uuid AND courier=$2 AND phone=$3
                   LIMIT 1"#,
            )
            .bind(t)
            .bind(&c2)
            .bind(&p2)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row)
        })
    })
    .await
    .ok()
    .flatten();
    let cached = cached_row
        .as_ref()
        .and_then(|r| coerce_cached(courier, &r.0));
    let has_data = cached.is_some()
        && cached_row
            .as_ref()
            .is_some_and(|r| r.1.as_deref() != Some("no_data") && r.1.as_deref() != Some("empty"));
    let schema_stale = cached_row.as_ref().is_some_and(|r| r.0.is_object()) && cached.is_none();
    let expired = force || schema_stale || cached_row.as_ref().is_none_or(|r| r.3 >= TTL_SECS);
    if !expired {
        let fetched = cached_row.as_ref().map(|r| r.2.clone());
        return json!({
            "report": if has_data { cached } else { None },
            "cached": true, "fresh": true, "fetchedAt": fetched,
        });
    }
    if let Some(report) = fetch_from(s, t, courier, &phone).await {
        save_cache(s, t, courier, &phone, Some(&report), "fresh").await;
        return json!({"report": report, "cached": false,
                      "fresh": true, "fetchedAt": now_iso()});
    }
    if has_data {
        save_cache(s, t, courier, &phone, cached.as_ref(), "stale").await;
        return json!({
            "report": cached, "cached": true, "fresh": false,
            "fetchedAt": cached_row.as_ref().map(|r| r.2.clone()),
        });
    }
    save_cache(s, t, courier, &phone, None, "no_data").await;
    json!({
        "report": null, "cached": false, "fresh": false,
        "fetchedAt": cached_row.map(|r| r.2).unwrap_or_else(now_iso),
    })
}

/// POST customer-history/refresh {phone, courier?} — force leg.
/// Provider seam absent = conditional 501 (named), before any
/// cache write, so a refresh never fakes freshness.
pub async fn refresh_customer_history(
    State(s): State<CourierState>,
    ctx: Ctx,
    Json(dto): Json<Value>,
) -> HandlerResult {
    let phone = dto
        .get("phone")
        .and_then(Value::as_str)
        .filter(|p| !p.is_empty())
        .ok_or_else(|| ApiError::bad("Phone number required"))?
        .to_string();
    if s.provider.is_none() {
        return Err(ApiError::not_implemented(
            "courier provider client not wired",
        ));
    }
    let t = tenant(&ctx)?;
    match dto
        .get("courier")
        .and_then(Value::as_str)
        .filter(|c| !c.is_empty())
    {
        Some(courier) => Ok(Json(get_history(&s, t, courier, &phone, true).await)),
        None => {
            let mut out = serde_json::Map::new();
            for courier in ["steadfast", "pathao", "redx", "carrybee"] {
                out.insert(
                    courier.into(),
                    get_history(&s, t, courier, &phone, true).await,
                );
            }
            Ok(Json(Value::Object(out)))
        }
    }
}

/// GET customer-history?phone=&courier= — Node shape (corrects
/// the earlier cached-rows read: same service, force=false).
pub async fn customer_history(
    State(s): State<CourierState>,
    ctx: Ctx,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let phone = q
        .phone
        .clone()
        .filter(|p| !p.is_empty())
        .ok_or_else(|| ApiError::bad("Phone number required"))?;
    let t = tenant(&ctx)?;
    match q.courier.as_deref().filter(|c| !c.is_empty()) {
        Some(courier) => Ok(Json(get_history(&s, t, courier, &phone, false).await)),
        None => {
            let mut out = serde_json::Map::new();
            for courier in ["steadfast", "pathao", "redx", "carrybee"] {
                out.insert(
                    courier.into(),
                    get_history(&s, t, courier, &phone, false).await,
                );
            }
            Ok(Json(Value::Object(out)))
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn phone_and_steadfast_score() {
        assert_eq!(normalize_phone("+8801712345678"), "01712345678");
        assert_eq!(normalize_phone("1712345678"), "01712345678");
        assert_eq!(to_bd_phone("01712345678"), "8801712345678");
        let r = steadfast_report(&json!({
            "delivery_ratio": 83.9, "cancellation_ratio": 16.1,
            "volume_band": "high", "volume_range": "51-100",
            "delivered_count": 42, "cancelled_count": 8,
            "total_reports": 3, "fraud_categories": {"fake_order": 2.7},
            "score": 99,
        }));
        assert_eq!(r["success"], json!(42.0));
        assert_eq!(r["successRatio"], json!(83.0));
        assert_eq!(
            r["steadfastFraud"]["fraudCategories"]["fake_order"],
            json!(2.0)
        );
        assert!(r.get("score").is_none());
        let empty = steadfast_report(&json!({}));
        assert_eq!(empty["source"], json!("none"));
        assert_eq!(empty["successRatio"], Value::Null);
    }

    #[test]
    fn pathao_actual_and_rating() {
        let d = json!({"show_count": true,
            "customer": {"total_delivery": 25, "successful_delivery": 23}});
        assert_eq!(pathao_actual(&d), Some((25.0, 23.0)));
        let hidden = json!({"show_count": false,
            "customer": {"total_delivery": 25, "successful_delivery": 23}});
        assert_eq!(pathao_actual(&hidden), None);
        assert_eq!(rating_level("Excellent Customer"), "excellent");
        assert_eq!(rating_level("new"), "new");
        assert_eq!(rating_level("???"), "unknown");
    }

    #[test]
    fn coerce_legacy_pathao_is_stale() {
        assert!(coerce_cached("pathao", &json!({"success": 1})).is_none());
        let sf = coerce_cached(
            "steadfast",
            &json!({"success": 1, "steadfastFraud": {"deliveryRatio": null}}),
        )
        .expect("steadfast coerce");
        assert_eq!(sf["steadfastFraud"]["deliveryRatio"], Value::Null);
    }
}
