//! Thin order-SMS handlers (Node order-sms.service.ts legs for
//! the HTTP surface; enqueue/processor are worker legs).
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Map, Value, json};
use std::sync::Arc;
use std::time::Duration;
use uuid::Uuid;

#[derive(Clone)]
pub struct OrderSmsState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}
fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}

async fn status_views_now(s: &OrderSmsState, t: Uuid) -> Result<Vec<Value>, ApiError> {
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::setting_rows(conn, t).await })
    })
    .await?;
    // Node catches statusNames failure to [] (custom statuses).
    let custom = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::status_names(conn, t).await })
    })
    .await
    .unwrap_or_default();
    Ok(status_views(&rows, &custom))
}

pub async fn get_settings(
    State(s): State<OrderSmsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::setting_rows(conn, t).await })
    })
    .await?;
    Ok(Json(Value::Array(settings_views(&rows))))
}

pub async fn update_setting(
    State(s): State<OrderSmsState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<UpdateSettingBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let event_type = match body.event_type.as_deref() {
        Some(e) if EVENT_TYPES.contains(&e) => e.to_string(),
        _ => {
            return Err(ApiError::bad(
                "eventType must be one of the following values: order_confirmed, order_status",
            ));
        }
    };
    let enabled = body
        .enabled
        .ok_or_else(|| ApiError::bad("enabled must be a boolean value"))?;
    if let Some(tpl) = &body.template {
        if let Some(tpl) = tpl
            && tpl.chars().count() > MAX_TEMPLATE_LENGTH
        {
            return Err(ApiError::bad(format!(
                "template must be shorter than or equal to {MAX_TEMPLATE_LENGTH} characters"
            )));
        }
        if let Some(err) = validate_template(tpl.as_deref()) {
            return Err(ApiError::bad(err));
        }
    }
    let template = body
        .template
        .clone()
        .flatten()
        .map(|tpl| tpl.trim().to_string());
    let mut statuses: Option<Vec<String>> = None;
    if event_type == "order_status"
        && let Some(list) = &body.statuses
    {
        let mut deduped: Vec<String> = Vec::new();
        for item in list {
            let item = item.trim().to_string();
            if !item.is_empty() && !deduped.contains(&item) {
                deduped.push(item);
            }
        }
        if deduped.is_empty() {
            return Err(ApiError::bad(
                "statuses must name at least one order status (or disable the setting)",
            ));
        }
        if deduped.iter().any(|x| x == "Confirmed") {
            return Err(ApiError::bad(
                "'Confirmed' is owned by the order_confirmed template; remove it from order_status statuses to avoid double SMS",
            ));
        }
        statuses = Some(deduped);
    }
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let prev = repo::prev_config(conn, t, &event_type).await?;
            let mut config: Map<String, Value> = prev.as_object().cloned().unwrap_or_default();
            // Legacy-shape save supersedes per-status settings.
            config.remove("perStatus");
            if let Some(tpl) = &template {
                config.insert("template".into(), json!(tpl));
            }
            if let Some(list) = &statuses {
                config.insert("statuses".into(), json!(list));
            }
            repo::upsert_setting(conn, t, &event_type, enabled, Value::Object(config)).await
        })
    })
    .await?;
    let event_type = body.event_type.clone().unwrap_or_default();
    Ok(Json(setting_view(&event_type, Some(&row))))
}

pub async fn get_status_settings(
    State(s): State<OrderSmsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    Ok(Json(Value::Array(status_views_now(&s, t).await?)))
}

pub async fn update_status_settings(
    State(s): State<OrderSmsState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<UpdateStatusesBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let items = match &body.settings {
        None => return Err(ApiError::bad("settings must be an array")),
        Some(list) if list.is_empty() => {
            return Err(ApiError::bad("settings must name at least one status"));
        }
        Some(list) => list,
    };
    let mut per_status = Map::new();
    for item in items {
        let status = item.status.as_deref().unwrap_or("").trim().to_string();
        if status.is_empty() || status.chars().count() > 100 {
            return Err(ApiError::bad("each setting needs a valid status"));
        }
        if per_status.contains_key(&status) {
            return Err(ApiError::bad(format!("duplicate status: {status}")));
        }
        let enabled = item
            .enabled
            .ok_or_else(|| ApiError::bad("enabled must be a boolean value"))?;
        let mut template = default_status_template(&status).to_string();
        if let Some(tpl) = &item.template {
            if let Some(err) = validate_template(tpl.as_deref()) {
                return Err(ApiError::bad(format!("{status}: {err}")));
            }
            template = tpl.clone().unwrap_or_default().trim().to_string();
        }
        per_status.insert(status, json!({"enabled": enabled, "template": template}));
    }
    let enabled_statuses: Vec<String> = per_status
        .iter()
        .filter(|(status, v)| {
            status.as_str() != "Confirmed"
                && v.get("enabled").and_then(Value::as_bool) == Some(true)
        })
        .map(|(status, _)| status.clone())
        .collect();
    let confirmed = per_status.get("Confirmed").cloned();
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let prev = repo::prev_config(conn, t, "order_status").await?;
            let mut config: Map<String, Value> = prev.as_object().cloned().unwrap_or_default();
            config.insert("perStatus".into(), Value::Object(per_status));
            config.insert("statuses".into(), json!(enabled_statuses));
            repo::upsert_setting(
                conn,
                t,
                "order_status",
                !enabled_statuses.is_empty(),
                Value::Object(config),
            )
            .await?;
            if let Some(confirmed) = &confirmed {
                let cfg =
                    json!({"template": confirmed.get("template").cloned().unwrap_or(Value::Null)});
                repo::upsert_setting(
                    conn,
                    t,
                    "order_confirmed",
                    confirmed.get("enabled").and_then(Value::as_bool) == Some(true),
                    cfg,
                )
                .await?;
            }
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(Value::Array(status_views_now(&s, t).await?)))
}

pub async fn list_logs(
    State(s): State<OrderSmsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<LogsQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let page = q.page.as_deref().and_then(parse_int_js).unwrap_or(1).max(1);
    let per_page = q
        .per_page
        .as_deref()
        .and_then(parse_int_js)
        .unwrap_or(20)
        .clamp(1, 100);
    let (data, total) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            repo::list_logs(
                conn,
                t,
                repo::LogFilter {
                    status: q.status.as_deref(),
                    order_id: q.order_id.as_deref(),
                    event_type: q.event_type.as_deref(),
                    search: q.search.as_deref(),
                },
                (page - 1) * per_page,
                per_page,
            )
            .await
        })
    })
    .await?;
    Ok(Json(json!({
        "data": data,
        "meta": {"total": total, "page": page, "perPage": per_page,
                 "totalPages": (total + per_page - 1) / per_page},
    })))
}

/// Node getBalance: platform proxy, counts-only shape passthrough.
pub async fn get_balance(
    State(_s): State<OrderSmsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let base = std::env::var("PLATFORM_API_URL").unwrap_or_default();
    let base = base.trim_end_matches('/').to_string();
    let secret = std::env::var("INTERNAL_SERVICE_SECRET").unwrap_or_default();
    if base.is_empty() || secret.is_empty() {
        return Err(ApiError(HttpError::new(
            503,
            "SMS balance is not available for this workspace",
        )));
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| {
            ApiError(HttpError::new(
                503,
                "SMS balance is temporarily unavailable",
            ))
        })?;
    let res = client
        .get(format!("{base}/internal/sms-balance?tenantId={t}"))
        .header("x-platform-service-token", &secret)
        .send()
        .await
        .map_err(|_| {
            ApiError(HttpError::new(
                503,
                "SMS balance is temporarily unavailable",
            ))
        })?;
    if !res.status().is_success() {
        return Err(ApiError(HttpError::new(
            502,
            "SMS balance is temporarily unavailable",
        )));
    }
    let body = res.json::<Value>().await.unwrap_or(Value::Null);
    Ok(Json(body))
}
