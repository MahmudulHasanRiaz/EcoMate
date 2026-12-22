//! product-lookup page/push helpers (Node inventory.service).
use super::dto::*;
use super::handlers_overview::LOOKUP_ROW;
use super::repo;
use serde_json::{Value, json};
use std::collections::HashSet;
use uuid::Uuid;

#[allow(clippy::too_many_arguments)]
pub(super) async fn lookup_page_seen(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
    extra: &str,
    binds: &[String],
    seen: &[String],
    mode: &Option<String>,
    cursor: Option<&(String, String)>,
    take: i64,
) -> Result<Vec<Value>, ApiError> {
    let mut n = 2 + binds.len(); // tenant + binds + seen array
    let mut conds = format!("p.tenant_id=$1::uuid AND p.\"isActive\"=true AND {extra}");
    if mode.is_some() {
        n += 1;
        conds += &format!(" AND p.\"availabilityMode\"::text=${n}");
    }
    if cursor.is_some() {
        conds += &format!(
            " AND (p.name>${} OR (p.name=${} AND p.id>${}))",
            n + 1,
            n + 1,
            n + 2
        );
        n += 2;
    }
    let sql = format!(
        "SELECT {LOOKUP_ROW} AS j FROM \"Product\" p WHERE {conds} \
         ORDER BY p.name ASC, p.id ASC LIMIT ${}",
        n + 1
    );
    let mut query = sqlx::query_as::<_, (Value,)>(sqlx::AssertSqlSafe(sql.as_str())).bind(t);
    for b in binds {
        query = query.bind(b);
    }
    query = query.bind(seen);
    if let Some(m) = mode {
        query = query.bind(m);
    }
    if let Some((name, id)) = cursor {
        query = query.bind(name).bind(id);
    }
    let rows = query
        .bind(take)
        .fetch_all(conn)
        .await
        .map_err(repo::db_err)?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

pub(super) async fn push_product(
    p: &Value,
    lowered: &str,
    per: i64,
    seen: &mut HashSet<String>,
    matches: &mut Vec<Value>,
    conn: &mut sqlx::PgConnection,
    t: Uuid,
) -> Result<(), ApiError> {
    let pid = p["id"].as_str().unwrap_or_default().to_string();
    if !seen.insert(pid.clone()) {
        return Ok(());
    }
    let is_ic = p["availabilityMode"].as_str() == Some("INVENTORY_CONTROLLED");
    let image = repo::first_image(&p["images"]);
    let parent_exact = p["sku"]
        .as_str()
        .map(|x| x.to_lowercase() == lowered)
        .unwrap_or(false);
    if p["type"].as_str() == Some("variable") {
        let variants = p["variants"].as_array().cloned().unwrap_or_default();
        let vids: Vec<String> = variants
            .iter()
            .filter_map(|v| v["id"].as_str().map(str::to_string))
            .collect();
        let attrs = repo::variant_attrs(conn, t, &vids).await?;
        for v in &variants {
            if matches.len() as i64 >= per {
                break;
            }
            let (on, res) = if is_ic {
                (0, 0)
            } else {
                (
                    v["managedStockQuantity"].as_i64().unwrap_or(0),
                    v["reservedStock"].as_i64().unwrap_or(0),
                )
            };
            let label = v["id"]
                .as_str()
                .and_then(|id| repo::variant_label(attrs.get(id)))
                .or_else(|| v["sku"].as_str().map(str::to_string));
            matches.push(json!({
                "_key": format!("{pid}:{}", v["id"].as_str().unwrap_or_default()),
                "productId": pid, "productName": p["name"],
                "variantId": v["id"], "variantName": label, "sku": v["sku"],
                "type": "variant", "available": (on - res).max(0),
                "onHand": on, "reserved": res, "image": image,
                "_exact": parent_exact
                    || v["sku"].as_str().map(|x| x.to_lowercase() == lowered).unwrap_or(false),
            }));
        }
        return Ok(());
    }
    let (on, res) = if is_ic {
        (0, 0)
    } else {
        (
            p["managedStockQuantity"].as_i64().unwrap_or(0),
            p["reservedStock"].as_i64().unwrap_or(0),
        )
    };
    matches.push(json!({
        "_key": format!("{pid}:"),
        "productId": pid, "productName": p["name"],
        "variantId": Value::Null, "variantName": Value::Null, "sku": p["sku"],
        "type": "product", "available": (on - res).max(0),
        "onHand": on, "reserved": res, "image": image, "_exact": parent_exact,
    }));
    Ok(())
}
