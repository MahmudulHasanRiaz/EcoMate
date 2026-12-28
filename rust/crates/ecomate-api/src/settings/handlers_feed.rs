//! Wave 24: feed catalog/preview/taxonomy. Node feed.service
//! generateFeed/previewFeed/getTaxonomy + feed-drizzle repo
//! productChunk/inStock/physicalSums/log/touch. Catalog token
//! lookup is tenant-scoped to the resolved tenant context
//! (central-host token->tenant resolution needs a system-lookup
//! purpose outside this lane's edit scope — named gap).
//! Prices: decimal text exact in XML (Node Decimal string);
//! preview Number(price) f64 parity. XML gzip via flate2.
use super::dto::*;
use super::handlers::{SettingsState, held, ro, rw, tenant};
use super::handlers_feed_xml::*;
use super::repo;
use crate::guard::can_use;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::body::Body;
use axum::extract::{Extension, Path, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use ecomate_db::with_tenant;
use flate2::Compression;
use flate2::write::GzEncoder;
use serde_json::{Value, json};
use std::io::Write;
use uuid::Uuid;

type CfgRow = (String, String, bool, Option<String>, Option<String>);
fn platform_feature(platform: &str) -> Option<&'static str> {
    match platform {
        "meta" => Some("feed_meta"),
        "google" => Some("feed_google"),
        "tiktok" => Some("feed_tiktok"),
        _ => None,
    }
}
fn assert_feed_feature(
    ctx: &Option<Extension<TenantContext>>,
    platform: &str,
) -> Result<(), ApiError> {
    let feature = platform_feature(platform);
    match feature {
        Some(f) if can_use(&held(ctx), f) => Ok(()),
        _ => Err(ApiError::forbidden(format!(
            "Feature is not included in the current plan ({})",
            feature.unwrap_or(platform)
        ))),
    }
}
async fn load_cfg_by_token(
    s: &SettingsState,
    t: Uuid,
    token: &str,
    platform: &str,
) -> Result<Option<Config>, ApiError> {
    let (token, platform) = (token.to_string(), platform.to_string());
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Option<CfgRow> = sqlx::query_as(
                r#"SELECT id, platform, "excludeOutOfStock", "minPriceFilter"::text,
                              "googleProductCategory" FROM "ProductFeedConfig"
                       WHERE tenant_id = $1::uuid AND "secureToken" = $2
                         AND platform = $3 AND "isActive" = true LIMIT 1"#,
            )
            .bind(t)
            .bind(&token)
            .bind(&platform)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.map(
                |(id, platform, exclude_oos, min_price, google_cat)| Config {
                    id,
                    platform,
                    exclude_oos,
                    min_price,
                    google_cat,
                },
            ))
        })
    })
    .await
}
async fn store_name(s: &SettingsState, t: Uuid) -> String {
    super::handlers_public::settings_map(s, t, &["store_name"])
        .await
        .map(|m| m.get("store_name").cloned().unwrap_or_default())
        .unwrap_or_default()
}

pub async fn feed_catalog(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path((token, platform)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let started = std::time::Instant::now();
    let Ok(t) = tenant(&ctx) else {
        return Err(ApiError::not_found("Feed not found"));
    };
    let cfg = load_cfg_by_token(&s, t, &token, &platform)
        .await?
        .ok_or_else(|| ApiError::not_found("Feed not found"))?;
    if !can_use(&held(&ctx), "admin_product_feeds") {
        return Err(ApiError::forbidden(
            "Feature is not included in the current plan",
        ));
    }
    assert_feed_feature(&ctx, &platform)?;
    // Phase 4/8 gap: the same feed token fetched on an EcoMate
    // Website host serves that website's feed (hidden products
    // excluded, override prices, links on its canonical host,
    // its name as brand fallback). Dark / central host = the
    // legacy tenant feed, byte-identical.
    let website = crate::website_commerce::resolve_context(ctx.as_ref().map(|Extension(c)| c));
    let website_id = website.as_ref().map(|w| w.website_id);
    let base_url = website.as_ref().and_then(|_| {
        ctx.as_ref()
            .and_then(|Extension(c)| c.website_canonical_host.clone())
            .filter(|h| !h.is_empty())
            .map(|h| format!("https://{h}"))
    });
    let name = match website.as_ref().and_then(|w| w.website_name.clone()) {
        Some(n) if !n.is_empty() => n,
        _ => store_name(&s, t).await,
    };
    let ids = if cfg.exclude_oos {
        Some(in_stock_ids(&s, t).await?)
    } else {
        None
    };
    let mut xml = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<rss xmlns:g=\"http://base.google.com/ns/1.0\" version=\"2.0\">\n  <channel>\n    <title>Product Catalog — {}</title>\n    <link>{}</link>\n    <description>Auto-generated product catalog feed for {}</description>\n",
        escape_xml(&platform),
        base_url
            .clone()
            .unwrap_or_else(|| std::env::var("STOREFRONT_URL")
                .unwrap_or_else(|_| "https://yourstore.com".into())),
        escape_xml(&platform),
    );
    let mut after: Option<String> = None;
    loop {
        let mut products =
            product_chunk(&s, t, &cfg, &ids, 250, after.as_deref(), website_id).await?;
        if products.is_empty() {
            break;
        }
        enrich(&s, t, &mut products).await?;
        for item in build_items(&products, &cfg, &name, base_url.as_deref()) {
            xml += &item_xml(&item, &cfg);
        }
        after = products
            .last()
            .and_then(|p| p["id"].as_str().map(str::to_string));
        if products.len() < 250 {
            break;
        }
    }
    xml += "  </channel>\n</rss>";
    // logAccess + lastFetched touch (Node, best-effort log).
    let duration = started.elapsed().as_millis() as i64;
    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("unknown")
        .to_string();
    let ip = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .unwrap_or("")
        .trim()
        .to_string();
    let (cfg_id, plat) = (cfg.id.clone(), platform.clone());
    let _ = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "ProductFeedLog"
                   (tenant_id, id, platform, "ipAddress", "userAgent", "statusCode", "durationMs", "fetchedAt")
                   VALUES ($1::uuid, $2, $3, $4, $5, 200, $6, (now() AT TIME ZONE 'UTC'))"#,
            )
            .bind(t).bind(Uuid::new_v4().to_string()).bind(&plat).bind(&ip).bind(&ua).bind(duration)
            .execute(&mut *conn).await.map_err(repo::db_err)?;
            sqlx::query(
                r#"UPDATE "ProductFeedConfig" SET "lastFetchedAt" = (now() AT TIME ZONE 'UTC'),
                     "updatedAt" = (now() AT TIME ZONE 'UTC')
                   WHERE tenant_id = $1::uuid AND id = $2"#,
            )
            .bind(t).bind(&cfg_id)
            .execute(&mut *conn).await.map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await;
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(xml.as_bytes())
        .map_err(|_| ApiError(ecomate_core::error::HttpError::internal()))?;
    let body = encoder
        .finish()
        .map_err(|_| ApiError(ecomate_core::error::HttpError::internal()))?;
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "application/xml; charset=utf-8"),
            (header::CONTENT_ENCODING, "gzip"),
            (header::CACHE_CONTROL, "public, max-age=3600"),
        ],
        Body::from(body),
    )
        .into_response())
}

pub async fn feed_preview(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let cfg: Option<Config> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Option<CfgRow> = sqlx::query_as(
                r#"SELECT id, platform, "excludeOutOfStock", "minPriceFilter"::text,
                              "googleProductCategory" FROM "ProductFeedConfig"
                       WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.map(
                |(id, platform, exclude_oos, min_price, google_cat)| Config {
                    id,
                    platform,
                    exclude_oos,
                    min_price,
                    google_cat,
                },
            ))
        })
    })
    .await?;
    let cfg = cfg.ok_or_else(|| ApiError::not_found("Feed config not found"))?;
    assert_feed_feature(&ctx, &cfg.platform)?;
    let name = store_name(&s, t).await;
    let ids = if cfg.exclude_oos {
        Some(in_stock_ids(&s, t).await?)
    } else {
        None
    };
    let (ids_q, min_q) = (ids.clone(), cfg.min_price.clone());
    let total: i64 = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: (i64,) = sqlx::query_as(
                r#"SELECT count(*) FROM "Product" p
                   WHERE p.tenant_id = $1::uuid AND p."isActive" = true
                     AND ($2::text[] IS NULL OR p.id = ANY($2::text[]))
                     AND ($3::numeric IS NULL OR p."basePrice" >= $3::numeric)"#,
            )
            .bind(t)
            .bind(&ids_q)
            .bind(&min_q)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.0)
        })
    })
    .await?;
    let mut products = product_chunk(&s, t, &cfg, &ids, 5, None, None).await?;
    enrich(&s, t, &mut products).await?;
    let items = build_items(&products, &cfg, &name, None);
    // Preview price/salePrice are Numbers (Node), attrs spread.
    let mut preview_items = Vec::new();
    for item in &items {
        let mut o = json!({
            "id": item.id, "title": item.title, "description": item.description,
            "link": item.link, "imageLink": item.image,
            "additionalImages": item.additional.len(),
            "availability": item.availability,
            "price": item.price.parse::<f64>().unwrap_or(0.0),
            "salePrice": item.sale_price.as_deref().map(|x| x.parse::<f64>().unwrap_or(0.0)),
            "brand": item.brand, "productType": item.product_type,
        });
        for key in ["color", "size", "gender", "material", "pattern"] {
            o[key] = item.attrs.get(key).map_or(Value::Null, |v| json!(v));
        }
        preview_items.push(o);
    }
    Ok(Json(json!({
        "platform": cfg.platform,
        "googleProductCategory": cfg.google_cat,
        "totalProducts": total,
        "totalItems": preview_items.len(),
        "items": preview_items,
    })))
}

pub async fn feed_taxonomy() -> HandlerResult {
    // Node GOOGLE_PRODUCT_TAXONOMY verbatim (5595 rows), compact
    // one-line JSON data file beside this module.
    let raw = include_str!("taxonomy.json");
    let value: Value = serde_json::from_str(raw).unwrap_or_else(|_| json!([]));
    Ok(Json(value))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    #[test]
    fn taxonomy_shape() {
        let v: Value = serde_json::from_str(include_str!("taxonomy.json")).unwrap();
        assert_eq!(v.as_array().unwrap().len(), 5595);
        assert_eq!(v[0]["path"], "Animals & Pet Supplies");
    }
    #[test]
    fn strip_and_escape() {
        assert_eq!(strip_html("<p>a</p>  b\\nc", 150), "a b c");
        assert_eq!(escape_xml("a<&\"'"), "a&lt;&amp;&quot;&apos;");
    }
}
