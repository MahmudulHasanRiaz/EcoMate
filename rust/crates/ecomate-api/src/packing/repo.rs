//! Packing SQL (Node packing-drizzle.repository.ts +
//! packing-pinned-drizzle.repository.ts + service mapping).
//! Locks are `PackingLock` DB rows (30-min lease), never Redis.
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::{Map, Value, json};
use sqlx::PgConnection;
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error=%e, "packing query failed");
    ApiError(HttpError::internal())
}
pub(super) fn escape_like(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

/// Node packing-scan.ts isOrderReference.
pub(super) fn is_order_reference(raw: &str) -> bool {
    let v = raw.trim();
    if v.is_empty() {
        return false;
    }
    if is_order_ref(v) {
        return true;
    }
    let lower = v.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return false;
    }
    let (path, query) = match v.split_once('?') {
        Some((p, q)) => (p, q.split('#').next().unwrap_or("")),
        None => (v.split('#').next().unwrap_or(v), ""),
    };
    let mut cands: Vec<String> = Vec::new();
    for pair in query.split('&') {
        if let Some((k, val)) = pair.split_once('=')
            && matches!(k, "id" | "displayId" | "orderId" | "order")
        {
            cands.push(percent_decode(val));
        }
    }
    let after_scheme = path.split("://").nth(1).unwrap_or(path);
    let path_only = after_scheme
        .find('/')
        .map(|i| &after_scheme[i..])
        .unwrap_or("");
    for seg in path_only.split('/').filter(|s| !s.is_empty()) {
        cands.push(percent_decode(seg));
    }
    cands.iter().any(|c| is_order_ref(c.trim()))
}
fn is_order_ref(v: &str) -> bool {
    let b = v.as_bytes();
    if b.len() != 15 {
        return false;
    }
    let pre = v[..3].to_ascii_uppercase();
    (pre == "ORD" || pre == "RTN")
        && b[3] == b'-'
        && b[4..10].iter().all(u8::is_ascii_digit)
        && b[10] == b'-'
        && b[11..15].iter().all(u8::is_ascii_digit)
}
fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or("");
            if let Ok(n) = u8::from_str_radix(hex, 16) {
                out.push(n);
                i += 3;
                continue;
            }
        }
        out.push(if b[i] == b'+' { b' ' } else { b[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub(super) async fn statuses(
    conn: &mut PgConnection,
    t: Uuid,
    names: &[&str],
) -> Result<HashMap<String, String>, ApiError> {
    let names: Vec<String> = names.iter().map(|s| s.to_string()).collect();
    let rows: Vec<(String, String)> = sqlx::query_as(
        r#"SELECT id, name FROM "OrderStatus" WHERE tenant_id=$1 AND name=ANY($2::text[])"#,
    )
    .bind(t)
    .bind(names)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(rows.into_iter().map(|(id, n)| (n, id)).collect())
}

const ORDER_RAW: &str = r#"jsonb_build_object(
 'id',o.id,'displayId',o."displayId",'customerId',o."customerId",
 'customerFirstName',o."customerFirstName",'customerLastName',o."customerLastName",
 'customerPhone',o."customerPhone",'guestName',o."guestName",'guestPhone',o."guestPhone",
 'createdAt',(o."createdAt" AT TIME ZONE 'UTC'),
 'status',jsonb_build_object('id',os.id,'name',os.name,'color',os.color),
 'packingLock',CASE WHEN pl.id IS NULL THEN NULL ELSE jsonb_build_object(
   'packerId',pl."packerId",'startedAt',(pl."startedAt" AT TIME ZONE 'UTC'),
   'expiresAt',(pl."expiresAt" AT TIME ZONE 'UTC'),
   'packer',jsonb_build_object('id',u.id,'firstName',u."firstName",'lastName',u."lastName")) END)"#;
const ORDER_JOINS: &str = r#"JOIN "OrderStatus" os ON os.id=o."statusId" AND os.tenant_id=$1
 LEFT JOIN "PackingLock" pl ON pl."orderId"=o.id AND pl.tenant_id=$1
 LEFT JOIN "User" u ON u.id=pl."packerId" AND u.tenant_id=$1"#;

fn s(v: &Value) -> Option<&str> {
    v.as_str().filter(|x| !x.is_empty())
}
fn resolve_image(img: &Value) -> Option<String> {
    if let Some(x) = img.as_str() {
        let x = x.trim();
        return if x.is_empty() { None } else { Some(x.into()) };
    }
    if img.is_object() {
        for k in ["url", "path"] {
            if let Some(x) = img.get(k).and_then(Value::as_str) {
                let x = x.trim();
                if !x.is_empty() {
                    return Some(x.into());
                }
            }
        }
    }
    None
}
fn first_of(list: &Value) -> Option<String> {
    list.as_array()?.iter().find_map(resolve_image)
}
fn slim_variant(v: &Value) -> Value {
    json!({
        "id": v.get("id").cloned().unwrap_or(Value::Null),
        "image": v.get("image").and_then(Value::as_str),
        "images": v.get("images").cloned().unwrap_or(Value::Null),
        "attributeValues": v.get("attributeValues").cloned().unwrap_or_else(|| json!([])),
    })
}

async fn fetch_products(
    conn: &mut PgConnection,
    t: Uuid,
    ids: &[String],
    products: &mut HashMap<String, Value>,
) -> Result<(), ApiError> {
    if ids.is_empty() {
        return Ok(());
    }
    let rows: Vec<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object('id',id,'name',name,'images',images) AS j
           FROM "Product" WHERE tenant_id=$1 AND id=ANY($2::text[])"#,
    )
    .bind(t)
    .bind(ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    for (r,) in rows {
        if let Some(id) = r["id"].as_str() {
            products.insert(id.into(), r);
        }
    }
    Ok(())
}

/// Assemble QUEUE_ORDER_INCLUDE + service mapQueueOrder/buildQueueResult.
pub(super) async fn assemble(
    conn: &mut PgConnection,
    t: Uuid,
    mut orders: Vec<Value>,
) -> Result<(Vec<Value>, Value), ApiError> {
    if orders.is_empty() {
        return Ok((vec![], json!({})));
    }
    let order_ids: Vec<String> = orders
        .iter()
        .filter_map(|o| o["id"].as_str().map(str::to_string))
        .collect();
    let items: Vec<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object('id',id,'orderId',"orderId",'productId',"productId",
           'variantId',"variantId",'quantity',quantity,'isManual',"isManual",
           'manualName',"manualName") AS j FROM "OrderItem"
           WHERE tenant_id=$1 AND "orderId"=ANY($2::text[])
           ORDER BY "createdAt" ASC, id ASC"#,
    )
    .bind(t)
    .bind(&order_ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let items: Vec<Value> = items.into_iter().map(|r| r.0).collect();
    let mut product_ids: Vec<String> = Vec::new();
    let mut variant_ids: Vec<String> = Vec::new();
    for i in &items {
        if let Some(p) = i["productId"].as_str()
            && !product_ids.contains(&p.to_string())
        {
            product_ids.push(p.into());
        }
        if let Some(v) = i["variantId"].as_str()
            && !variant_ids.contains(&v.to_string())
        {
            variant_ids.push(v.into());
        }
    }
    let mut products: HashMap<String, Value> = HashMap::new();
    fetch_products(conn, t, &product_ids, &mut products).await?;
    let mut variants: Vec<Value> = Vec::new();
    if !product_ids.is_empty() || !variant_ids.is_empty() {
        let rows: Vec<(Value,)> = sqlx::query_as(
            r#"SELECT jsonb_build_object('id',id,'productId',"productId",'sku',sku,
               'image',image,'images',images) AS j FROM "ProductVariant"
               WHERE tenant_id=$1 AND ("productId"=ANY($2::text[]) OR id=ANY($3::text[]))
               ORDER BY id ASC"#,
        )
        .bind(t)
        .bind(&product_ids)
        .bind(&variant_ids)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        variants = rows.into_iter().map(|r| r.0).collect();
    }
    let missing: Vec<String> = variants
        .iter()
        .filter_map(|v| v["productId"].as_str().map(str::to_string))
        .filter(|id| !products.contains_key(id))
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    fetch_products(conn, t, &missing, &mut products).await?;
    let all_variant_ids: Vec<String> = variants
        .iter()
        .filter_map(|v| v["id"].as_str().map(str::to_string))
        .collect();
    let mut attrs: HashMap<String, Vec<Value>> = HashMap::new();
    if !all_variant_ids.is_empty() {
        let rows: Vec<(String, Value)> = sqlx::query_as(
            r#"SELECT pvav."variantId",
               jsonb_build_object('attributeValue',jsonb_build_object(
                 'value',av.value,'hexCode',av."hexCode",
                 'attribute',jsonb_build_object('name',a.name))) AS j
               FROM "ProductVariantAttributeValue" pvav
               JOIN "AttributeValue" av ON av.id=pvav."attributeValueId" AND av.tenant_id=$1
               JOIN "Attribute" a ON a.id=av."attributeId" AND a.tenant_id=$1
               WHERE pvav.tenant_id=$1 AND pvav."variantId"=ANY($2::text[])
               ORDER BY pvav.id ASC"#,
        )
        .bind(t)
        .bind(&all_variant_ids)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        for (vid, j) in rows {
            attrs.entry(vid).or_default().push(j);
        }
    }
    for v in &mut variants {
        let av = v["id"]
            .as_str()
            .and_then(|id| attrs.get(id))
            .cloned()
            .unwrap_or_default();
        if let Some(o) = v.as_object_mut() {
            o.insert("attributeValues".into(), Value::Array(av));
        }
    }
    let variant_by_id: HashMap<String, Value> = variants
        .iter()
        .filter_map(|v| v["id"].as_str().map(|id| (id.to_string(), v.clone())))
        .collect();
    let mut variants_by_product: HashMap<String, Vec<Value>> = HashMap::new();
    for v in &variants {
        if let Some(pid) = v["productId"].as_str()
            && product_ids.iter().any(|p| p == pid)
        {
            variants_by_product
                .entry(pid.into())
                .or_default()
                .push(v.clone());
        }
    }
    let mut items_by_order: HashMap<String, Vec<Value>> = HashMap::new();
    for i in items {
        let product = i["productId"]
            .as_str()
            .and_then(|id| products.get(id))
            .map(|p| {
                let mut p = p.clone();
                let vs = p["id"]
                    .as_str()
                    .and_then(|id| variants_by_product.get(id))
                    .cloned()
                    .unwrap_or_default();
                if let Some(o) = p.as_object_mut() {
                    o.insert("variants".into(), Value::Array(vs));
                }
                p
            });
        let variant = i["variantId"]
            .as_str()
            .and_then(|id| variant_by_id.get(id))
            .map(|v| {
                let mut v = v.clone();
                let vp = v["productId"]
                    .as_str()
                    .and_then(|id| products.get(id))
                    .cloned()
                    .unwrap_or(Value::Null);
                if let Some(o) = v.as_object_mut() {
                    o.insert("product".into(), vp);
                }
                v
            });
        let mut i = i;
        if let Some(o) = i.as_object_mut() {
            o.insert("product".into(), product.unwrap_or(Value::Null));
            o.insert("variant".into(), variant.unwrap_or(Value::Null));
        }
        if let Some(oid) = i["orderId"].as_str() {
            items_by_order.entry(oid.into()).or_default().push(i);
        }
    }
    for o in &mut orders {
        let its = o["id"]
            .as_str()
            .and_then(|id| items_by_order.get(id))
            .cloned()
            .unwrap_or_default();
        if let Some(m) = o.as_object_mut() {
            m.insert("items".into(), Value::Array(its));
        }
    }
    let mut catalog = Map::new();
    let mut mapped = Vec::new();
    for o in &orders {
        let its = o["items"].as_array().cloned().unwrap_or_default();
        for i in &its {
            let product = if i["product"].is_null() {
                &i["variant"]["product"]
            } else {
                &i["product"]
            };
            if let Some(pid) = product["id"].as_str()
                && !catalog.contains_key(pid)
            {
                let mut vs: Vec<Value> = product["variants"]
                    .as_array()
                    .map(|a| a.iter().map(slim_variant).collect())
                    .unwrap_or_default();
                if vs.is_empty() && !i["variant"]["id"].is_null() {
                    vs.push(slim_variant(&i["variant"]));
                }
                catalog.insert(
                    pid.into(),
                    json!({"images": product["images"].clone(), "variants": vs}),
                );
            }
        }
        mapped.push(map_queue_order(o));
    }
    Ok((mapped, Value::Object(catalog)))
}

fn map_queue_order(o: &Value) -> Value {
    let name_parts: Vec<&str> = [s(&o["customerFirstName"]), s(&o["customerLastName"])]
        .into_iter()
        .flatten()
        .collect();
    let joined = name_parts.join(" ");
    let queue_name = if !joined.trim().is_empty() {
        Some(joined.trim().to_string())
    } else {
        s(&o["guestName"]).map(str::to_string)
    };
    // orderRecipientPhone(o) not in evidence; customerPhone ?? guestPhone
    // (both selected by Node repo) — flagged in COVERAGE.
    let queue_phone = s(&o["customerPhone"])
        .or_else(|| s(&o["guestPhone"]))
        .map(str::to_string);
    let customer = if queue_name.is_none() && queue_phone.is_none() {
        Value::Null
    } else {
        let mut c = Map::new();
        if let Some(id) = s(&o["customerId"]) {
            c.insert("id".into(), json!(id));
        }
        if let Some(n) = &queue_name {
            c.insert("name".into(), json!(n));
        }
        if let Some(p) = &queue_phone {
            c.insert("phone".into(), json!(p));
        }
        Value::Object(c)
    };
    let its = o["items"].as_array().cloned().unwrap_or_default();
    let mut total_items: i64 = 0;
    let items: Vec<Value> = its
        .iter()
        .map(|i| {
            let product = if i["product"].is_null() {
                &i["variant"]["product"]
            } else {
                &i["product"]
            };
            let variant = &i["variant"];
            let variant_name = variant["attributeValues"]
                .as_array()
                .map(|avs| {
                    avs.iter()
                        .filter_map(|av| av["attributeValue"]["value"].as_str())
                        .filter(|x| !x.is_empty())
                        .collect::<Vec<_>>()
                        .join(" / ")
                })
                .unwrap_or_default();
            let variant_image =
                resolve_image(&variant["image"]).or_else(|| first_of(&variant["images"]));
            let product_image = first_of(&product["images"]);
            let qty = i["quantity"].as_i64().unwrap_or(0);
            total_items += qty;
            let is_manual = i["isManual"].as_bool().unwrap_or(false);
            json!({
                "id": i["id"].clone(),
                "productId": if i["productId"].is_null() { product["id"].clone() } else { i["productId"].clone() },
                "variantId": i["variantId"].clone(),
                "productName": product["name"].as_str()
                    .or_else(|| if is_manual { i["manualName"].as_str() } else { None })
                    .unwrap_or("Unknown"),
                "isManual": is_manual,
                "manualName": i["manualName"].clone(),
                "variantName": variant_name,
                "sku": variant["sku"].as_str().unwrap_or(""),
                "quantity": qty,
                "image": variant_image.clone().or_else(|| product_image.clone()),
                "fallbackImage": product_image,
            })
        })
        .collect();
    let lock = if o["packingLock"].is_null() {
        Value::Null
    } else {
        let l = &o["packingLock"];
        json!({
            "packerId": l["packerId"].clone(),
            "packerName": format!("{} {}",
                l["packer"]["firstName"].as_str().unwrap_or(""),
                l["packer"]["lastName"].as_str().unwrap_or("")),
            "startedAt": l["startedAt"].clone(),
            "expiresAt": l["expiresAt"].clone(),
        })
    };
    json!({
        "id": o["id"].clone(),
        "displayId": o["displayId"].clone(),
        "customer": customer,
        "items": items,
        "totalItems": total_items,
        "packingLock": lock,
        "statusName": o["status"]["name"].clone(),
        "statusColor": o["status"]["color"].clone(),
        "createdAt": o["createdAt"].clone(),
    })
}

pub(super) async fn queue_orders(
    conn: &mut PgConnection,
    t: Uuid,
    status_ids: &[String],
    search: Option<&str>,
    limit: i64,
) -> Result<(Vec<Value>, i64), ApiError> {
    let pat = search
        .filter(|x| !x.is_empty())
        .map(|x| format!("%{}%", escape_like(x)));
    let sql = format!(
        r#"SELECT {ORDER_RAW} AS j, count(*) OVER() AS total FROM "Order" o {ORDER_JOINS}
           WHERE o.tenant_id=$1 AND o."trashedAt" IS NULL AND o."statusId"=ANY($2::text[])
           AND ($3::text IS NULL OR o."displayId" ILIKE $3 ESCAPE '\'
                OR o."guestName" ILIKE $3 ESCAPE '\' OR o."guestPhone" ILIKE $3 ESCAPE '\')
           ORDER BY o."createdAt" ASC, o.id ASC LIMIT $4"#
    );
    let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(status_ids)
        .bind(pat)
        .bind(limit)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    // Window count runs before LIMIT: full filtered total (0 rows => 0).
    let total = rows.first().map(|r| r.1).unwrap_or(0);
    Ok((rows.into_iter().map(|r| r.0).collect(), total))
}

pub(super) async fn detail_order(
    conn: &mut PgConnection,
    t: Uuid,
    status_ids: &[String],
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {ORDER_RAW} AS j FROM "Order" o {ORDER_JOINS}
           WHERE o.tenant_id=$1 AND o.id=$2 AND o."trashedAt" IS NULL
           AND o."statusId"=ANY($3::text[]) LIMIT 1"#
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .bind(status_ids)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    #[test]
    fn order_refs() {
        assert!(is_order_reference("ORD-261021-0023"));
        assert!(is_order_reference("rtn-261021-0023"));
        assert!(is_order_reference(
            "https://www.avelto.bd/orders/ORD-261021-0023"
        ));
        assert!(is_order_reference("https://x.bd/o?id=ORD-261021-0023"));
        assert!(!is_order_reference("SKU-123"));
        assert!(!is_order_reference(""));
        assert!(!is_order_reference("ORD-261021-002"));
    }
    #[test]
    fn escape() {
        assert_eq!(escape_like("a%b_c\\d"), "a\\%b\\_c\\\\d");
    }
}
