//! Wave 24: footer state load + footer-config handler
//! (Node loadFooterState/getFooterConfig). Pure footer
//! logic in handlers_footer.
use super::dto::*;
use super::handlers::{SettingsState, ro, rw, tenant};
use super::handlers_footer::{
    broken_items, build_starter, migrate_legacy, ref_ids, resolve_groups, validate_footer,
};
use super::repo;
use crate::tenant_middleware::TenantContext;
use crate::website_commerce;
use axum::Json;
use axum::extract::{Extension, Query, State};
use ecomate_db::with_tenant;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

const PAGE_JSON: &str = r#"jsonb_build_object('id',id,'slug',slug,'title',title,'type',type,
    'isActive',"isActive",'showInFooter',"showInFooter",'sortOrder',"sortOrder",
    'content',content,'config',config)"#;
async fn footer_pages(s: &SettingsState, t: Uuid, ids: Option<Vec<String>>) -> Vec<Value> {
    // Node safe(): footer entity loads never take the config down.
    let sql = if ids.is_some() {
        format!(
            r#"SELECT {PAGE_JSON} FROM "CmsPage" WHERE tenant_id = $1::uuid AND id = ANY($2::text[]) ORDER BY id ASC"#
        )
    } else {
        format!(r#"SELECT {PAGE_JSON} FROM "CmsPage" WHERE tenant_id = $1::uuid ORDER BY id ASC"#)
    };
    let r: Result<Vec<(Value,)>, ApiError> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let mut q = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str())).bind(t);
            if let Some(ids) = &ids {
                q = q.bind(ids);
            }
            q.fetch_all(&mut *conn).await.map_err(repo::db_err)
        })
    })
    .await;
    r.map(|rows| rows.into_iter().map(|x| x.0).collect())
        .unwrap_or_default()
}
async fn entities(s: &SettingsState, t: Uuid, table: &str, ids: Vec<String>) -> Vec<Value> {
    if ids.is_empty() {
        return Vec::new();
    }
    let sql = format!(
        r#"SELECT jsonb_build_object('id',id,'name',name,'slug',slug,'isActive',"isActive")
           FROM "{table}" WHERE tenant_id = $1::uuid AND id = ANY($2::text[]) ORDER BY id ASC"#
    );
    let r: Result<Vec<(Value,)>, ApiError> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&ids)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)
        })
    })
    .await;
    r.map(|rows| rows.into_iter().map(|x| x.0).collect())
        .unwrap_or_default()
}
/// Node loadFooterState. Returns (config, groups, brokenItemIds).
pub(super) async fn load_footer_state(
    s: &SettingsState,
    t: Uuid,
    menu_raw: Option<&str>,
) -> (Value, Value, Vec<String>) {
    let mut menu: Value = menu_raw
        .and_then(|r| serde_json::from_str(r).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    let stored = menu.get("footer").cloned().unwrap_or(Value::Null);
    let mut config: Option<Value> = None;
    if stored.get("version").and_then(Value::as_i64) == Some(1) {
        config = validate_footer(&stored);
    }
    let mut all_pages: Option<Vec<Value>> = None;
    if config.is_none() {
        let pages = footer_pages(s, t, None).await;
        let migrated = migrate_legacy(stored.get("columns").unwrap_or(&Value::Null), &pages);
        if let Some(m) = migrated {
            // Persist once, best-effort (Node).
            menu["footer"] = m.clone();
            let value = menu.to_string();
            let _ = with_tenant(&s.db, t, rw(), |conn| {
                Box::pin(async move { repo::upsert_setting(conn, t, "menu_config", &value).await })
            })
            .await;
            config = Some(m);
        } else {
            config = Some(build_starter(&pages));
        }
        all_pages = Some(pages);
    }
    let config = config.unwrap_or_else(|| json!({"version": 1, "configured": false, "groups": []}));
    let (page_ids, cat_ids, brand_ids) = ref_ids(&config);
    let pages = match &all_pages {
        Some(all) => all
            .iter()
            .filter(|p| {
                p["id"]
                    .as_str()
                    .is_some_and(|id| page_ids.iter().any(|x| x == id))
            })
            .cloned()
            .collect::<Vec<_>>(),
        None if page_ids.is_empty() => Vec::new(),
        None => footer_pages(s, t, Some(page_ids)).await,
    };
    let cats = entities(s, t, "Category", cat_ids).await;
    let brands = entities(s, t, "Brand", brand_ids).await;
    let by_id = |rows: &[Value]| -> HashMap<String, Value> {
        rows.iter()
            .filter_map(|r| r["id"].as_str().map(|id| (id.to_string(), r.clone())))
            .collect()
    };
    let groups = resolve_groups(&config, &by_id(&pages), &by_id(&cats), &by_id(&brands));
    let id_set = |rows: &[Value]| -> HashSet<String> {
        rows.iter()
            .filter_map(|r| r["id"].as_str().map(str::to_string))
            .collect()
    };
    let broken = broken_items(&config, &id_set(&pages), &id_set(&cats), &id_set(&brands));
    (config, groups, broken)
}

#[derive(Debug, Default, Deserialize)]
pub struct FooterQuery {
    pub defaults: Option<String>,
}
pub async fn footer_config(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<FooterQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    if q.defaults.as_deref() == Some("1") {
        let pages = footer_pages(&s, t, None).await;
        return Ok(Json(
            json!({"config": build_starter(&pages), "brokenItemIds": []}),
        ));
    }
    let mut map = super::handlers_public::settings_map(&s, t, &["menu_config"]).await?;
    // Phase 4: footer menu is per-website (menu_config B blob).
    if let Some(site) = website_commerce::resolve_context(ctx.as_ref().map(|Extension(c)| c)) {
        let website_rows = with_tenant(&s.db, t, ro(), |conn| {
            Box::pin(async move {
                website_commerce::load_website_settings(conn, t, site.website_id)
                    .await
                    .map_err(repo::db_err)
            })
        })
        .await?;
        website_commerce::overlay_website_settings(&mut map, &website_rows);
    }
    let (config, _groups, broken) =
        load_footer_state(&s, t, map.get("menu_config").map(String::as_str)).await;
    Ok(Json(json!({"config": config, "brokenItemIds": broken})))
}
