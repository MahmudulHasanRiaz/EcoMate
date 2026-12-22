//! Shared stock SQL helpers. Every query: tenant_id=$n::uuid.
//! Money columns are read `::text` and parsed as exact Decimal;
//! never through f64 (Node Number() display conversion is the one
//! pinned divergence, per task instruction).
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::PgConnection;
use std::collections::HashMap;
use std::str::FromStr;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    let db_code = match &e {
        sqlx::Error::Database(db) => db.code().map(|c| c.into_owned()),
        _ => None,
    };
    tracing::error!(error = %e, "stock query failed");
    ApiError {
        http: HttpError::internal(),
        code: None,
        db_code,
    }
}
pub(super) fn escape_like(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}
pub(super) fn meta(total: i64, page: i64, per: i64) -> Value {
    json!({"total":total,"page":page,"perPage":per,
           "totalPages":(total + per - 1) / per})
}
pub(super) fn dec(text: Option<&str>) -> Decimal {
    text.and_then(|s| Decimal::from_str(s).ok())
        .unwrap_or_default()
}
/// Exact Decimal as a JSON number (no float round-trip).
pub(super) fn dec_num(d: Decimal) -> Value {
    serde_json::Number::from_str(&d.normalize().to_string())
        .map(Value::Number)
        .unwrap_or_else(|_| json!(0))
}
/// roundMoney: HALF_UP 2dp, once (Node money.ts).
pub(super) fn round_money(d: Decimal) -> Decimal {
    d.round_dp_with_strategy(2, rust_decimal::RoundingStrategy::MidpointAwayFromZero)
}
pub(super) fn exact_unit_cost(text: &str) -> String {
    format!("{:.2}", round_money(dec(Some(text))))
}
pub(super) fn exact_total_cost(text: &str, qty: i64) -> String {
    format!("{:.2}", round_money(dec(Some(text)) * Decimal::from(qty)))
}
/// Node lookupImage/parseImages: first string of a JSON array, or a
/// JSON-or-raw single string.
pub(super) fn first_image(images: &Value) -> Option<String> {
    match images {
        Value::Array(a) => a
            .iter()
            .find_map(|i| i.as_str().filter(|s| !s.is_empty()).map(str::to_string)),
        Value::String(s) if !s.is_empty() => {
            if let Ok(Value::Array(a)) = serde_json::from_str::<Value>(s) {
                a.iter()
                    .find_map(|i| i.as_str().filter(|x| !x.is_empty()).map(str::to_string))
            } else {
                Some(s.clone())
            }
        }
        _ => None,
    }
}
/// InventoryEnabledGuard / StockRouterService: SystemSetting
/// `inventory_enabled` === 'true'.
pub(super) async fn inventory_enabled(conn: &mut PgConnection, t: Uuid) -> Result<bool, ApiError> {
    let r: Option<(Option<String>,)> = sqlx::query_as(
        r#"SELECT value FROM "SystemSetting" WHERE tenant_id=$1::uuid AND key='inventory_enabled' LIMIT 1"#,
    )
    .bind(t)
    .fetch_optional(conn)
    .await
    .map_err(db_err)?;
    Ok(r.and_then(|x| x.0).as_deref() == Some("true"))
}
pub(super) async fn require_inventory_enabled(
    conn: &mut PgConnection,
    t: Uuid,
) -> Result<(), ApiError> {
    if inventory_enabled(conn, t).await? {
        Ok(())
    } else {
        Err(ApiError::forbidden("Inventory management is disabled"))
    }
}
/// variantId -> attributeValues [{attributeValue:{value,attribute:{name}}}]
/// (order: pvav.id, the drizzle-repo stabilisation).
pub(super) async fn variant_attrs(
    conn: &mut PgConnection,
    t: Uuid,
    variant_ids: &[String],
) -> Result<HashMap<String, Vec<Value>>, ApiError> {
    let mut map: HashMap<String, Vec<Value>> = HashMap::new();
    if variant_ids.is_empty() {
        return Ok(map);
    }
    let rows: Vec<(String, String, Option<String>)> = sqlx::query_as(
        r#"SELECT pvav."variantId", av.value, a.name
           FROM "ProductVariantAttributeValue" pvav
           JOIN "AttributeValue" av ON av.id=pvav."attributeValueId" AND av.tenant_id=$1::uuid
           LEFT JOIN "Attribute" a ON a.id=av."attributeId" AND a.tenant_id=$1::uuid
           WHERE pvav.tenant_id=$1::uuid AND pvav."variantId"=ANY($2::text[])
           ORDER BY pvav.id ASC"#,
    )
    .bind(t)
    .bind(variant_ids)
    .fetch_all(conn)
    .await
    .map_err(db_err)?;
    for (vid, value, name) in rows {
        map.entry(vid).or_default().push(json!({
            "attributeValue": {"value": value, "attribute": {"name": name}}
        }));
    }
    Ok(map)
}
pub(super) fn variant_label(attrs: Option<&Vec<Value>>) -> Option<String> {
    let label = attrs?
        .iter()
        .filter_map(|a| a["attributeValue"]["value"].as_str())
        .collect::<Vec<_>>()
        .join(" / ");
    if label.is_empty() { None } else { Some(label) }
}
/// Epoch millis for a `to_char(...,TS)` string, for date arithmetic
/// (dead-stock / aging day counts, reservations sort).
pub(super) fn ts_millis(s: &str) -> Option<i64> {
    let fmt = time::macros::format_description!(
        "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z"
    );
    time::PrimitiveDateTime::parse(s, &fmt)
        .ok()
        .map(|dt| dt.assume_utc().unix_timestamp_nanos() as i64 / 1_000_000)
}
pub(super) fn now_millis() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp_nanos() as i64 / 1_000_000
}
#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    #[test]
    fn money_exact() {
        assert_eq!(exact_unit_cost("1.005"), "1.01");
        assert_eq!(exact_total_cost("0.1", 3), "0.30");
        assert_eq!(dec_num(dec(Some("960.00"))), json!(960));
    }
    #[test]
    fn images() {
        assert_eq!(first_image(&json!(["a", "b"])).as_deref(), Some("a"));
        assert_eq!(first_image(&json!("[\"x\"]")).as_deref(), Some("x"));
        assert_eq!(first_image(&json!("raw")).as_deref(), Some("raw"));
        assert_eq!(first_image(&json!([])), None);
    }
}
