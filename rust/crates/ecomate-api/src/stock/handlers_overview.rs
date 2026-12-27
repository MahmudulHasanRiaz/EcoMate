//! stock-overview + product-lookup (Node inventory.service.ts).
use super::dto::*;
use super::handlers::{StockState, clamp_page, clamp_per, tenant};
use super::handlers_lookup::{lookup_page_seen, push_product};
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Query, State};
use ecomate_db::with_tenant;
use serde_json::{Value, json};
use std::collections::HashSet;
use uuid::Uuid;

const OVERVIEW_ROW: &str = r#"jsonb_build_object(
 'id',p.id,'name',p.name,'slug',p.slug,'sku',p.sku,'type',p.type,
 'availabilityMode',p."availabilityMode"::text,'managedStockQuantity',p.stock,
 'manageStock',p."manageStock",'reservedStock',p."reservedStock",
 'lowStockQty',p."lowStockQty",'basePrice',p."basePrice"::text,
 'salePrice',p."salePrice"::text,'images',p.images,'categoryId',p."categoryId",
 'category',CASE WHEN c.id IS NULL THEN NULL
   ELSE jsonb_build_object('id',c.id,'name',c.name) END,
 '_count',jsonb_build_object('orderItems',
   (SELECT count(*) FROM "OrderItem" oi WHERE oi.tenant_id=$1::uuid AND oi."productId"=p.id)),
 '_physQty',COALESCE((SELECT SUM(pi.quantity) FROM "PhysicalInventory" pi
   WHERE pi.tenant_id=$1::uuid AND pi."productId"=p.id),0),
 '_physRes',COALESCE((SELECT SUM(pi."reservedQuantity") FROM "PhysicalInventory" pi
   WHERE pi.tenant_id=$1::uuid AND pi."productId"=p.id),0),
 'variants',COALESCE((SELECT jsonb_agg(jsonb_build_object(
     'id',v.id,'sku',v.sku,'managedStockQuantity',v.stock,
     'reservedStock',v."reservedStock",'price',v.price::text,
     '_vPhys',COALESCE((SELECT SUM(pi.quantity) FROM "PhysicalInventory" pi
        WHERE pi.tenant_id=$1::uuid AND pi."variantId"=v.id),0),
     '_vRes',COALESCE((SELECT SUM(pi."reservedQuantity") FROM "PhysicalInventory" pi
        WHERE pi.tenant_id=$1::uuid AND pi."variantId"=v.id),0))
     ORDER BY v.id)
   FROM "ProductVariant" v WHERE v.tenant_id=$1::uuid AND v."productId"=p.id),'[]'::jsonb))"#;

pub async fn stock_overview(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (page, per) = (clamp_page(&q.page), clamp_per(&q.per_page, 20));
    let scoped = q
        .availability_mode
        .clone()
        .or_else(|| (q.view.as_deref() == Some("managed")).then(|| "MANAGED_STOCK".into()));
    let search = q
        .search
        .as_deref()
        .filter(|x| !x.is_empty())
        .map(|x| format!("%{}%", repo::escape_like(x)));
    let order = match (q.sort_by.as_deref(), q.sort_order.as_deref()) {
        (Some("stock"), Some("asc")) => "STOCK_ASC",
        (Some("stock"), _) => "STOCK_DESC",
        (Some("name"), Some("desc")) => "p.name DESC, p.id ASC",
        (Some("name"), _) => "p.name ASC, p.id ASC",
        (Some("price"), Some("asc")) => "p.\"basePrice\" ASC NULLS LAST, p.id ASC",
        (Some("price"), _) => "p.\"basePrice\" DESC NULLS FIRST, p.id ASC",
        (_, Some("asc")) => "p.\"updatedAt\" ASC, p.id ASC",
        _ => "p.\"updatedAt\" DESC, p.id ASC",
    };
    let order = if order == "STOCK_ASC" || order == "STOCK_DESC" {
        let dir = if order.ends_with("ASC") {
            "ASC"
        } else {
            "DESC"
        };
        format!(
            "(CASE WHEN p.type='variable' THEN COALESCE((SELECT SUM(v.stock) \
             FROM \"ProductVariant\" v WHERE v.\"productId\"=p.id AND v.tenant_id=$1::uuid),0) \
             ELSE p.stock END) {dir}, p.id ASC"
        )
    } else {
        order.to_string()
    };
    let (pid, cat, typ) = (q.product_id.clone(), q.category_id.clone(), q.typ.clone());
    let out = with_tenant(&s.db, t, super::handlers::ro(), |conn| {
        Box::pin(async move {
            let im = repo::inventory_enabled(conn, t).await?;
            let sql = format!(
                r#"SELECT {OVERVIEW_ROW} AS j, count(*) OVER() AS total
                   FROM "Product" p
                   LEFT JOIN "Category" c ON c.id=p."categoryId" AND c.tenant_id=$1::uuid
                   WHERE p.tenant_id=$1::uuid
                     AND ($3::text IS NOT NULL OR p."isActive"=true)
                     AND ($2::text IS NULL OR p."availabilityMode"::text=$2)
                     AND ($3::text IS NULL OR p.id=$3
                          OR EXISTS (SELECT 1 FROM "ProductVariant" vv
                                     WHERE vv.tenant_id=$1::uuid
                                       AND vv.id=$3 AND vv."productId"=p.id))
                     AND ($4::text IS NULL OR p.name ILIKE $4 ESCAPE '\' OR p.sku ILIKE $4 ESCAPE '\')
                     AND ($5::text IS NULL OR p."categoryId"=$5)
                     AND ($6::text IS NULL OR p.type=$6)
                   ORDER BY {order} LIMIT $7 OFFSET $8"#
            );
            let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&scoped)
                .bind(&pid)
                .bind(&search)
                .bind(&cat)
                .bind(&typ)
                .bind(per)
                .bind((page - 1) * per)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let total = rows.first().map(|r| r.1).unwrap_or(0);
            let vids: Vec<String> = rows
                .iter()
                .flat_map(|r| {
                    r.0["variants"]
                        .as_array()
                        .map(|a| {
                            a.iter()
                                .filter_map(|v| v["id"].as_str().map(str::to_string))
                                .collect::<Vec<_>>()
                        })
                        .unwrap_or_default()
                })
                .collect();
            let attrs = repo::variant_attrs(conn, t, &vids).await?;
            let data: Vec<Value> = rows
                .into_iter()
                .map(|(mut p, _)| shape_overview(&mut p, im, &attrs))
                .collect();
            Ok::<_, ApiError>(json!({"data": data, "meta": repo::meta(total, page, per)}))
        })
    })
    .await?;
    Ok(Json(out))
}

fn shape_overview(
    p: &mut Value,
    im: bool,
    attrs: &std::collections::HashMap<String, Vec<Value>>,
) -> Value {
    let mode = p["availabilityMode"].as_str().unwrap_or("").to_string();
    let variable = p["type"].as_str() == Some("variable");
    let phys = if im {
        p["_physQty"].as_i64().unwrap_or(0)
    } else {
        0
    };
    let phys_res = if im {
        p["_physRes"].as_i64().unwrap_or(0)
    } else {
        0
    };
    let variants = p["variants"].as_array().cloned().unwrap_or_default();
    let managed_sum: i64 = if variable {
        variants
            .iter()
            .map(|v| v["managedStockQuantity"].as_i64().unwrap_or(0))
            .sum()
    } else {
        p["managedStockQuantity"].as_i64().unwrap_or(0)
    };
    let managed_res: i64 = if variable {
        variants
            .iter()
            .map(|v| v["reservedStock"].as_i64().unwrap_or(0))
            .sum()
    } else {
        p["reservedStock"].as_i64().unwrap_or(0)
    };
    let available = match mode.as_str() {
        "MANAGED_STOCK" => json!(managed_sum - managed_res),
        "INVENTORY_CONTROLLED" => json!(phys - phys_res),
        "ALWAYS_IN_STOCK" => Value::Null,
        _ => json!(0),
    };
    let variants: Vec<Value> = variants
        .into_iter()
        .map(|mut v| {
            let (vp, vr) = (
                if im {
                    v["_vPhys"].as_i64().unwrap_or(0)
                } else {
                    0
                },
                if im {
                    v["_vRes"].as_i64().unwrap_or(0)
                } else {
                    0
                },
            );
            let va = match mode.as_str() {
                "MANAGED_STOCK" => json!(
                    v["managedStockQuantity"].as_i64().unwrap_or(0)
                        - v["reservedStock"].as_i64().unwrap_or(0)
                ),
                "INVENTORY_CONTROLLED" => json!(vp - vr),
                "ALWAYS_IN_STOCK" => Value::Null,
                _ => json!(0),
            };
            let price = v["price"]
                .as_str()
                .map(|x| repo::dec_num(repo::dec(Some(x))));
            let av: Vec<Value> = v["id"]
                .as_str()
                .and_then(|id| attrs.get(id))
                .map(|a| {
                    a.iter()
                        .map(|x| json!({"attributeValue": {"value": x["attributeValue"]["value"]}}))
                        .collect()
                })
                .unwrap_or_default();
            if let Some(o) = v.as_object_mut() {
                o.remove("_vPhys");
                o.remove("_vRes");
                o.insert("price".into(), price.unwrap_or(Value::Null));
                o.insert("attributeValues".into(), json!(av));
                o.insert("availableStock".into(), va);
            }
            v
        })
        .collect();
    for f in ["basePrice", "salePrice"] {
        let d = p[f].as_str().map(|x| repo::dec_num(repo::dec(Some(x))));
        p[f] = d.unwrap_or(Value::Null);
    }
    if let Some(o) = p.as_object_mut() {
        o.remove("_physQty");
        o.remove("_physRes");
        o.insert("managedStockQuantity".into(), json!(managed_sum));
        if mode == "MANAGED_STOCK" {
            o.insert("reservedStock".into(), json!(managed_res));
        }
        o.insert("_physicalStock".into(), json!(phys));
        o.insert("availableStock".into(), available);
        o.insert("variants".into(), json!(variants));
    }
    p.clone()
}

pub(super) const LOOKUP_ROW: &str = r#"jsonb_build_object(
 'id',p.id,'name',p.name,'sku',p.sku,'type',p.type,'images',p.images,
 'availabilityMode',p."availabilityMode"::text,'managedStockQuantity',p.stock,
 'reservedStock',p."reservedStock",
 'variants',COALESCE((SELECT jsonb_agg(jsonb_build_object(
     'id',v.id,'sku',v.sku,'managedStockQuantity',v.stock,'reservedStock',v."reservedStock")
     ORDER BY v."sortOrder" ASC, v.sku ASC)
   FROM "ProductVariant" v WHERE v.tenant_id=$1::uuid AND v."productId"=p.id
     AND v."isActive" IS NOT false),'[]'::jsonb))"#;

async fn lookup_page(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
    extra: &str,
    binds: &[String],
    mode: &Option<String>,
    cursor: Option<&(String, String)>,
    take: i64,
) -> Result<Vec<Value>, ApiError> {
    // $1 tenant, $2.. binds, then mode?, cursor name/id?, take.
    let mut n = 1 + binds.len();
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

pub async fn product_lookup(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let per = clamp_per(&q.per_page, 25).min(50);
    let term = q.q.clone().unwrap_or_default().trim().to_string();
    if term.is_empty() {
        return Ok(Json(
            json!({"data": [], "meta": {"total": 0, "perPage": per}}),
        ));
    }
    let (wh, mode) = (q.warehouse_id.clone(), q.availability_mode.clone());
    let out = with_tenant(&s.db, t, super::handlers::ro(), |conn| {
        Box::pin(async move {
            let lowered = term.to_lowercase();
            let mut matches: Vec<Value> = Vec::new();
            let mut seen: HashSet<String> = HashSet::new();
            let exact = lookup_page(
                conn,
                t,
                "(lower(p.sku)=lower($2) OR EXISTS (SELECT 1 FROM \"ProductVariant\" pv \
                  WHERE pv.tenant_id=$1::uuid AND pv.\"productId\"=p.id \
                  AND lower(pv.sku)=lower($2)))",
                std::slice::from_ref(&term),
                &mode,
                None,
                per,
            )
            .await?;
            let exact_full = exact.len() as i64 >= per;
            for p in &exact {
                if matches.len() as i64 >= per {
                    break;
                }
                push_product(p, &lowered, per, &mut seen, &mut matches, conn, t).await?;
            }
            let mut has_more = exact_full && matches.len() as i64 >= per;
            if (matches.len() as i64) < per {
                let tokens: Vec<String> = term.split_whitespace().map(str::to_string).collect();
                let token_conds: Vec<String> = tokens
                    .iter()
                    .enumerate()
                    .map(|(i, _)| {
                        format!(
                            "(p.name ILIKE ${} ESCAPE '\\' OR p.sku ILIKE ${} ESCAPE '\\' \
                             OR EXISTS (SELECT 1 FROM \"ProductVariant\" pv \
                             WHERE pv.tenant_id=$1::uuid AND pv.\"productId\"=p.id \
                             AND pv.sku ILIKE ${} ESCAPE '\\'))",
                            i + 2,
                            i + 2,
                            i + 2
                        )
                    })
                    .collect();
                let mut binds: Vec<String> = tokens
                    .iter()
                    .map(|x| format!("%{}%", repo::escape_like(x)))
                    .collect();
                let seen_ids: Vec<String> = seen.iter().cloned().collect();
                let mut extra = token_conds.join(" AND ");
                if !seen_ids.is_empty() {
                    extra += &format!(" AND p.id <> ALL(${ }::text[])", binds.len() + 2);
                    // seen ids bound separately below via binds2 marker
                    binds.push("\u{1}SEEN".into());
                }
                let page_size = per.min(25);
                let mut cursor: Option<(String, String)> = None;
                has_more = false;
                for _ in 0..2 {
                    if matches.len() as i64 >= per {
                        break;
                    }
                    // lookup_page binds strings only; seen-array needs its
                    // own path, so inline it when present.
                    let page = if seen_ids.is_empty() {
                        lookup_page(conn, t, &extra, &binds, &mode, cursor.as_ref(), page_size)
                            .await?
                    } else {
                        lookup_page_seen(
                            conn,
                            t,
                            &extra,
                            &binds[..binds.len() - 1],
                            &seen_ids,
                            &mode,
                            cursor.as_ref(),
                            page_size,
                        )
                        .await?
                    };
                    if page.is_empty() {
                        break;
                    }
                    let mut added = 0;
                    for p in &page {
                        if matches.len() as i64 >= per {
                            break;
                        }
                        let before = matches.len();
                        push_product(p, &lowered, per, &mut seen, &mut matches, conn, t).await?;
                        if matches.len() > before {
                            added += 1;
                        }
                    }
                    if matches.len() as i64 >= per {
                        has_more = page.len() as i64 >= page_size;
                        break;
                    }
                    if (page.len() as i64) < page_size || added == 0 {
                        break;
                    }
                    let last = &page[page.len() - 1];
                    cursor = Some((
                        last["name"].as_str().unwrap_or_default().to_string(),
                        last["id"].as_str().unwrap_or_default().to_string(),
                    ));
                    has_more = true;
                }
                if (matches.len() as i64) < per {
                    has_more = false;
                }
            }
            // Physical figures for resolved rows only.
            if !matches.is_empty() {
                let pids: Vec<String> = matches
                    .iter()
                    .filter_map(|m| m["productId"].as_str().map(str::to_string))
                    .collect();
                let phys: Vec<(String, Option<String>, i64, i64)> = sqlx::query_as(
                    r#"SELECT "productId","variantId",SUM(quantity)::bigint,
                              SUM("reservedQuantity")::bigint
                       FROM "PhysicalInventory"
                       WHERE tenant_id=$1::uuid AND "productId"=ANY($2::text[])
                         AND ($3::text IS NULL OR "warehouseId"=$3)
                       GROUP BY "productId","variantId""#,
                )
                .bind(t)
                .bind(&pids)
                .bind(&wh)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                for m in &mut matches {
                    let key = (
                        m["productId"].as_str().unwrap_or_default().to_string(),
                        m["variantId"].as_str().map(str::to_string),
                    );
                    if let Some((_, _, on, res)) =
                        phys.iter().find(|x| x.0 == key.0 && x.1 == key.1)
                    {
                        m["onHand"] = json!(on);
                        m["reserved"] = json!(res);
                        m["available"] = json!(on - res);
                    }
                }
            }
            matches.sort_by(|a, b| {
                let ea = a["_exact"].as_bool().unwrap_or(false);
                let eb = b["_exact"].as_bool().unwrap_or(false);
                eb.cmp(&ea)
                    .then_with(|| {
                        a["productName"]
                            .as_str()
                            .unwrap_or("")
                            .cmp(b["productName"].as_str().unwrap_or(""))
                    })
                    .then_with(|| {
                        a["sku"]
                            .as_str()
                            .unwrap_or("")
                            .cmp(b["sku"].as_str().unwrap_or(""))
                    })
            });
            for m in &mut matches {
                if let Some(o) = m.as_object_mut() {
                    o.remove("_exact");
                    o.remove("_key");
                }
            }
            Ok::<_, ApiError>(json!({
                "data": matches.clone(),
                "meta": {"total": matches.len(), "perPage": per, "hasMore": has_more}
            }))
        })
    })
    .await?;
    Ok(Json(out))
}
