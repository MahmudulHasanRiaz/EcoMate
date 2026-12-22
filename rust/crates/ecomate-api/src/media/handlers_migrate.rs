//! Wave 24: POST /api/media/migrate-orphans. Node
//! media.service migrateOrphans + resolveUrlsToMedia +
//! syncAttachments + ingest resolveKnown SQL. External http(s)
//! ingest needs the remote-fetch/upload seam (upload-from-url
//! is still validate-then-501): those URLs count `failed` and
//! stay unchanged — Node's ingest-failure path, never fake
//! migrated. Known/local URLs resolve and sync exactly.
use super::dto::*;
use super::handlers::{MediaState, tenant};
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, State};
use ecomate_db::{AccessMode, TxOptions, with_tenant};
use serde_json::{Value, json};
use uuid::Uuid;

fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
fn rw() -> TxOptions {
    TxOptions::default()
}
async fn resolve_one(s: &MediaState, t: Uuid, raw: &str) -> (String, Option<String>) {
    let trimmed = raw.trim();
    let fname = trimmed
        .rsplit('/')
        .next()
        .unwrap_or("")
        .split('?')
        .next()
        .unwrap_or("")
        .to_string();
    let trimmed_owned = trimmed.to_string();
    let known: Option<(String, String)> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r = if fname.is_empty() {
                sqlx::query_as(
                    r#"SELECT id, url FROM "Media" WHERE tenant_id = $1::uuid
                         AND (url = $2 OR "sourceUrl" = $2)
                       ORDER BY "createdAt" DESC, id DESC LIMIT 1"#,
                )
                .bind(t)
                .bind(&trimmed_owned)
                .fetch_optional(&mut *conn)
                .await
            } else {
                sqlx::query_as(
                    r#"SELECT id, url FROM "Media" WHERE tenant_id = $1::uuid
                         AND (url = $2 OR "sourceUrl" = $2 OR filename = $3)
                       ORDER BY "createdAt" DESC, id DESC LIMIT 1"#,
                )
                .bind(t)
                .bind(&trimmed_owned)
                .bind(&fname)
                .fetch_optional(&mut *conn)
                .await
            }
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await
    .ok()
    .flatten();
    match known {
        Some((id, url)) => (url, Some(id)),
        // local / external-without-ingest-seam / other: unchanged.
        None => (trimmed.to_string(), None),
    }
}
async fn resolve_urls(s: &MediaState, t: Uuid, urls: &[String]) -> Vec<(String, Option<String>)> {
    // Node drops empty entries from the resolved list.
    let mut out = Vec::new();
    for raw in urls {
        if raw.trim().is_empty() {
            continue;
        }
        out.push(resolve_one(s, t, raw).await);
    }
    out
}
async fn sync_attachments(
    s: &MediaState,
    t: Uuid,
    entity_type: &str,
    entity_id: &str,
    media_ids: &[String],
) -> Result<(), ApiError> {
    let mut unique: Vec<String> = Vec::new();
    for id in media_ids.iter().filter(|x| !x.is_empty()) {
        if !unique.contains(id) {
            unique.push(id.clone());
        }
    }
    let (et, ei) = (entity_type.to_string(), entity_id.to_string());
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"DELETE FROM "MediaAttachment" WHERE tenant_id = $1::uuid
                     AND "entityType" = $2 AND "entityId" = $3
                     AND NOT ("mediaId" = ANY($4::text[]))"#,
            )
            .bind(t)
            .bind(&et)
            .bind(&ei)
            .bind(&unique)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            for mid in &unique {
                sqlx::query(
                    r#"INSERT INTO "MediaAttachment"
                         (tenant_id, id, "mediaId", "entityType", "entityId", "createdAt")
                       VALUES ($1::uuid, $2, $3, $4, $5, now())
                       ON CONFLICT ("mediaId", "entityType", "entityId") DO NOTHING"#,
                )
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(mid)
                .bind(&et)
                .bind(&ei)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            }
            Ok::<_, ApiError>(())
        })
    })
    .await
}
struct Counts {
    scanned: usize,
    migrated: usize,
    failed: usize,
}
async fn scan_entities(
    s: &MediaState,
    t: Uuid,
    counts: &mut Counts,
    label: &str,
    items: Vec<(String, Vec<String>)>,
    persist_sql: &str,
    persist_kind: &str,
) -> Result<(), ApiError> {
    for (id, urls) in items {
        counts.scanned += urls.len();
        let resolved = resolve_urls(s, t, &urls).await;
        let new_urls: Vec<String> = resolved.iter().map(|r| r.0.clone()).collect();
        for (i, old) in urls.iter().enumerate() {
            if resolved.get(i).map(|r| &r.0) != Some(old) {
                counts.migrated += 1;
            }
            if resolved.get(i).and_then(|r| r.1.as_ref()).is_none()
                && (old.to_lowercase().starts_with("http://")
                    || old.to_lowercase().starts_with("https://"))
            {
                counts.failed += 1;
            }
        }
        if new_urls != urls {
            let sql = persist_sql.to_string();
            let (id2, urls2, kind) = (id.clone(), new_urls.clone(), persist_kind.to_string());
            with_tenant(&s.db, t, rw(), |conn| {
                Box::pin(async move {
                    let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                        .bind(t)
                        .bind(&id2);
                    q = match kind.as_str() {
                        "images" => q.bind(json!(urls2)),
                        "combo" => q
                            .bind(urls2.first().cloned())
                            .bind(json!(urls2.iter().skip(1).cloned().collect::<Vec<_>>())),
                        _ => q.bind(urls2.first().cloned()),
                    };
                    q.execute(&mut *conn).await.map_err(repo::db_err)?;
                    Ok::<_, ApiError>(())
                })
            })
            .await?;
        }
        let media_ids: Vec<String> = resolved.into_iter().filter_map(|r| r.1).collect();
        sync_attachments(s, t, label, &id, &media_ids).await?;
    }
    Ok(())
}
fn str_list(v: &Value) -> Vec<String> {
    v.as_array()
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}
pub async fn migrate_orphans(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let mut counts = Counts {
        scanned: 0,
        migrated: 0,
        failed: 0,
    };
    // products
    let products: Vec<(String, Value)> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r = sqlx::query_as(
                r#"SELECT id, COALESCE(images, '[]'::jsonb) FROM "Product"
                   WHERE tenant_id = $1::uuid ORDER BY id ASC"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    scan_entities(
        &s,
        t,
        &mut counts,
        "product",
        products
            .into_iter()
            .map(|(id, images)| (id, str_list(&images)))
            .collect(),
        r#"UPDATE "Product" SET images = $3 WHERE tenant_id = $1::uuid AND id = $2"#,
        "images",
    )
    .await?;
    // combos
    let combos: Vec<(String, Option<String>, Value)> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r = sqlx::query_as(
                r#"SELECT id, image, COALESCE(images, '[]'::jsonb) FROM "Combo"
                   WHERE tenant_id = $1::uuid ORDER BY id ASC"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    scan_entities(
        &s,
        t,
        &mut counts,
        "combo",
        combos
            .into_iter()
            .map(|(id, image, images)| {
                let mut urls: Vec<String> = image.into_iter().collect();
                urls.extend(str_list(&images));
                (id, urls)
            })
            .collect(),
        r#"UPDATE "Combo" SET image = $3, images = $4 WHERE tenant_id = $1::uuid AND id = $2"#,
        "combo",
    )
    .await?;
    // categories + variants (single image)
    for (label, table) in [("category", "Category"), ("variant", "ProductVariant")] {
        let sql = format!(
            r#"SELECT id, image FROM "{table}"
               WHERE tenant_id = $1::uuid AND image IS NOT NULL ORDER BY id ASC"#
        );
        let rows: Vec<(String, String)> = with_tenant(&s.db, t, ro(), |conn| {
            Box::pin(async move {
                let r = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                Ok::<_, ApiError>(r)
            })
        })
        .await?;
        let persist =
            format!(r#"UPDATE "{table}" SET image = $3 WHERE tenant_id = $1::uuid AND id = $2"#);
        scan_entities(
            &s,
            t,
            &mut counts,
            label,
            rows.into_iter()
                .map(|(id, image)| (id, vec![image]))
                .collect(),
            &persist,
            "single",
        )
        .await?;
    }
    // settings: hero_slides / hero_secondary_banner / store_systems
    // / single-value image keys (Node order).
    let settings: Vec<(String, String)> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r = sqlx::query_as(
                r#"SELECT key, value FROM "SystemSetting" WHERE tenant_id = $1::uuid
                     AND key = ANY($2::text[])"#,
            )
            .bind(t)
            .bind(
                [
                    "hero_slides",
                    "hero_secondary_banner",
                    "store_systems",
                    "storefront_og_image",
                    "storefront_favicon",
                    "admin_favicon",
                ]
                .iter()
                .map(|k| k.to_string())
                .collect::<Vec<_>>(),
            )
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    let get = |k: &str| {
        settings
            .iter()
            .find(|(key, _)| key == k)
            .map(|(_, v)| v.clone())
    };
    let set_setting = |s: &MediaState, key: &'static str, value: String| {
        let db = s.db.clone();
        async move {
            with_tenant(&db, t, rw(), |conn| {
                Box::pin(async move {
                    sqlx::query(
                        r#"UPDATE "SystemSetting" SET value = $3, "updatedAt" = now()
                           WHERE tenant_id = $1::uuid AND key = $2"#,
                    )
                    .bind(t)
                    .bind(key)
                    .bind(&value)
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    Ok::<_, ApiError>(())
                })
            })
            .await
        }
    };
    if let Some(raw) = get("hero_slides").filter(|v| !v.is_empty())
        && let Ok(mut slides) = serde_json::from_str::<Value>(&raw)
        && slides.is_array()
    {
        let urls: Vec<String> = slides
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default()
            .iter()
            .filter_map(|x| {
                x["image"]
                    .as_str()
                    .filter(|i| !i.is_empty())
                    .map(str::to_string)
            })
            .collect();
        counts.scanned += urls.len();
        let resolved = resolve_urls(&s, t, &urls).await;
        let mut changed = false;
        let mut idx = 0;
        for slide in slides
            .as_array_mut()
            .map(Vec::as_mut_slice)
            .unwrap_or_default()
        {
            if slide["image"].as_str().is_some_and(|i| !i.is_empty()) {
                if let Some((url, _)) = resolved.get(idx)
                    && slide["image"].as_str() != Some(url.as_str())
                {
                    changed = true;
                    counts.migrated += 1;
                    slide["image"] = json!(url);
                }
                idx += 1;
            }
        }
        if changed {
            set_setting(&s, "hero_slides", slides.to_string()).await?;
        }
        let ids: Vec<String> = resolved.into_iter().filter_map(|r| r.1).collect();
        sync_attachments(&s, t, "storefront", "hero_slides", &ids).await?;
    }
    for key in [
        "hero_secondary_banner",
        "storefront_og_image",
        "storefront_favicon",
        "admin_favicon",
    ] {
        // Node order: secondary banner, then store_systems, then
        // the three single keys — store_systems handled below
        // between banner and singles via this loop's first pass.
        if key != "hero_secondary_banner" {
            continue;
        }
        if let Some(value) = get(key).filter(|v| !v.is_empty()) {
            counts.scanned += 1;
            let (url, media_id) = resolve_one(&s, t, &value).await;
            if url != value {
                counts.migrated += 1;
                set_setting(&s, key, url).await?;
            }
            sync_attachments(
                &s,
                t,
                "storefront",
                key,
                &media_id.into_iter().collect::<Vec<_>>(),
            )
            .await?;
        }
    }
    if let Some(raw) = get("store_systems").filter(|v| !v.is_empty())
        && let Ok(mut systems) = serde_json::from_str::<Value>(&raw)
        && systems.is_array()
    {
        let urls: Vec<String> = systems
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default()
            .iter()
            .filter_map(|x| {
                x["logo"]
                    .as_str()
                    .filter(|i| !i.is_empty())
                    .map(str::to_string)
            })
            .collect();
        counts.scanned += urls.len();
        let resolved = resolve_urls(&s, t, &urls).await;
        let mut changed = false;
        let mut idx = 0;
        for system in systems
            .as_array_mut()
            .map(Vec::as_mut_slice)
            .unwrap_or_default()
        {
            if system["logo"].as_str().is_some_and(|i| !i.is_empty()) {
                if let Some((url, _)) = resolved.get(idx)
                    && system["logo"].as_str() != Some(url.as_str())
                {
                    changed = true;
                    counts.migrated += 1;
                    system["logo"] = json!(url);
                }
                idx += 1;
            }
        }
        if changed {
            set_setting(&s, "store_systems", systems.to_string()).await?;
        }
        let ids: Vec<String> = resolved.into_iter().filter_map(|r| r.1).collect();
        sync_attachments(&s, t, "storefront", "store_systems", &ids).await?;
    }
    for key in ["storefront_og_image", "storefront_favicon", "admin_favicon"] {
        if let Some(value) = get(key).filter(|v| !v.is_empty()) {
            counts.scanned += 1;
            let (url, media_id) = resolve_one(&s, t, &value).await;
            if url != value {
                counts.migrated += 1;
                set_setting(&s, key, url).await?;
            }
            sync_attachments(
                &s,
                t,
                "storefront",
                key,
                &media_id.into_iter().collect::<Vec<_>>(),
            )
            .await?;
        }
    }
    Ok(Json(json!({
        "scanned": counts.scanned, "migrated": counts.migrated, "failed": counts.failed,
    })))
}
