//! Wave 24: tracking events/context/page-view (Node
//! tracking.controller + capture SQL leaf). Helpers in
//! handlers_shared; identity in handlers_identity.
use super::dto::*;
use super::handlers::{TrackingState, tenant_pub};
use super::handlers_shared::*;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, State};
use axum::http::HeaderMap;
use ecomate_db::with_tenant;
use serde_json::{Map, Value, json};
use uuid::Uuid;

type ProfileRow = (String, Option<String>, Option<String>, Option<String>);
pub async fn events(
    State(s): State<TrackingState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> HandlerResult {
    let mut errors = Vec::new();
    let event_name = req_string(&body, "eventName", &mut errors);
    let event_id = opt_string(&body, "eventId", &mut errors);
    let custom = opt_object(&body, "customData", &mut errors);
    let user_data = opt_object(&body, "userData", &mut errors);
    let ctx_id = opt_string(&body, "ctxId", &mut errors);
    let body_target = (
        opt_string(&body, "targetKind", &mut errors),
        opt_string(&body, "targetId", &mut errors),
    );
    if !errors.is_empty() {
        return Err(validation(errors));
    }
    // Opt-out cookie: best-effort skip, never a failure.
    let cookie = header(&headers, "cookie");
    if cookie
        .split(';')
        .any(|c| c.trim().starts_with("ecomate_tracking_optout"))
    {
        return Ok(Json(json!({"success": true})));
    }
    let event_type = match event_name.as_str() {
        "page_view" => Some("PageView"),
        "view_content" => Some("ViewContent"),
        "add_to_cart" => Some("AddToCart"),
        "add_to_wishlist" => Some("AddToWishlist"),
        "initiate_checkout" => Some("InitiateCheckout"),
        "add_payment_info" => Some("AddPaymentInfo"),
        "purchase" => Some("Purchase"),
        "search" => Some("Search"),
        "complete_registration" => Some("CompleteRegistration"),
        "lead" => Some("Lead"),
        _ => None,
    };
    // Best-effort: any capture failure still returns success.
    let capture = async move {
        let t = tenant_pub(&ctx)?;
        if let Some(event_type) = event_type {
            let ba_id = user
                .as_ref()
                .map(|Extension(u)| u.central_user_id.clone())
                .filter(|x| !x.is_empty());
            let profile: Option<ProfileRow> = match &ba_id {
                Some(ba) => {
                    let ba = ba.clone();
                    with_tenant(&s.db, t, ro(), |conn| {
                            Box::pin(async move {
                                let r = sqlx::query_as(
                                    r#"SELECT id, email, phone, name FROM "CustomerProfile"
                                       WHERE tenant_id = $1::uuid AND "betterAuthUserId" = $2 LIMIT 1"#,
                                )
                                .bind(t).bind(&ba)
                                .fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
                                Ok::<_, ApiError>(r)
                            })
                        })
                        .await
                        .ok()
                        .flatten()
                }
                None => None,
            };
            let custom = custom.clone().unwrap_or_else(|| json!({}));
            let ud = user_data.clone().unwrap_or_else(|| json!({}));
            let pick = |v: &Value, profile_v: &Option<String>| -> Option<Value> {
                match v {
                    Value::String(x) if !x.is_empty() => Some(json!(x)),
                    Value::Null => profile_v.clone().map(|x| json!(x)),
                    other if !other.is_null() => Some(other.clone()),
                    _ => profile_v.clone().map(|x| json!(x)),
                }
            };
            let mut customer = Map::new();
            let prof = |i: usize| -> Option<String> {
                profile.as_ref().and_then(|p| match i {
                    1 => p.1.clone(),
                    2 => p.2.clone(),
                    _ => p.3.clone(),
                })
            };
            if let Some(v) = pick(&ud["email"], &prof(1)) {
                customer.insert("email".into(), v);
            }
            if let Some(v) = pick(&ud["phone"], &prof(2)) {
                customer.insert("phone".into(), v);
            }
            let first = if ud["firstName"].as_str().is_some_and(|x| !x.is_empty()) {
                Some(ud["firstName"].clone())
            } else if ud["name"].as_str().is_some_and(|x| !x.is_empty()) {
                Some(ud["name"].clone())
            } else {
                prof(3).map(|x| json!(x))
            };
            if let Some(v) = first {
                customer.insert("firstName".into(), v);
            }
            for (out_key, in_key) in [
                ("lastName", "lastName"),
                ("city", "city"),
                ("state", "state"),
                ("country", "country"),
                ("zip", "zip"),
            ] {
                if !ud[in_key].is_null() {
                    customer.insert(out_key.into(), ud[in_key].clone());
                }
            }
            if let Some(fb) = ud["fbLoginId"].as_str() {
                customer.insert("fbLoginId".into(), json!(fb));
            }
            let mut payload = Map::new();
            if event_type == "Purchase" {
                payload.insert("triggerMode".into(), json!("browser"));
            }
            if let Some(p) = &profile {
                payload.insert("customerId".into(), json!(p.0));
            }
            for key in [
                "value",
                "currency",
                "content_ids",
                "content_type",
                "content_name",
                "content_category",
                "contents",
                "num_items",
                "search_string",
            ] {
                if !custom[key].is_null() {
                    payload.insert(key.into(), custom[key].clone());
                }
            }
            if !custom["order_id"].is_null() {
                payload.insert("orderId".into(), custom["order_id"].clone());
            }
            payload.insert("customer".into(), Value::Object(customer));
            // Target: explicit landing/store/custom from the
            // caller, else the resolved EcoMate Website. Group
            // assignment override resolves against this target.
            let target = match (body_target.0.as_deref(), body_target.1.as_deref()) {
                (Some(kind), Some(id))
                    if ecomate_domain::tracking::groups::valid_target_kind(kind)
                        && !id.is_empty()
                        && id.len() <= 128 =>
                {
                    Some((kind, id))
                }
                _ => None,
            };
            let mut snapshot = config_snapshot_for(&s, t, &ctx, target).await;
            snapshot["source"] = json!("browser");
            snapshot["capturedAt"] = json!(now_iso());
            snapshot["ip"] = json!(client_ip(&headers));
            let ua = header(&headers, "user-agent");
            if !ua.is_empty() {
                snapshot["userAgent"] = json!(ua);
            }
            let order_id = custom["order_id"].as_str().map(str::to_string);
            let event_id = event_id
                .clone()
                .filter(|x| !x.is_empty())
                .unwrap_or_else(|| Uuid::new_v4().to_string());
            let event_time = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            let payload_v = Value::Object(payload);
            let ctx_clone = ctx_id.clone();
            with_tenant(&s.db, t, rw(), |conn| {
                Box::pin(async move {
                    let snapshot_id = Uuid::new_v4().to_string();
                    let inserted: Vec<(String,)> = sqlx::query_as(
                        r#"INSERT INTO "TrackingSnapshot" AS sn
                             (tenant_id, id, "eventId", "eventType", "orderId", "ctxId",
                              "eventTime", "actionSource", "schemaVersion", payload, "createdAt")
                           VALUES ($1::uuid, $2, $3, $4, $5, $6, $7::bigint, 'website', 1,
                             $8::jsonb, (now() AT TIME ZONE 'UTC'))
                           ON CONFLICT DO NOTHING RETURNING sn.id"#,
                    )
                    .bind(t)
                    .bind(&snapshot_id)
                    .bind(&event_id)
                    .bind(event_type)
                    .bind(&order_id)
                    .bind(&ctx_clone)
                    .bind(event_time)
                    .bind(&payload_v)
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    if inserted.is_empty() {
                        // DEDUPED marker, savepoint-contained.
                        let _ = sqlx::query("SAVEPOINT tracking_capture_dedup")
                            .execute(&mut *conn)
                            .await;
                        let existing: Option<(String,)> = sqlx::query_as(
                            r#"SELECT id FROM "TrackingSnapshot"
                               WHERE tenant_id = $1::uuid AND "eventId" = $2 LIMIT 1"#,
                        )
                        .bind(t)
                        .bind(&event_id)
                        .fetch_optional(&mut *conn)
                        .await
                        .ok()
                        .flatten();
                        if let Some((existing_id,)) = existing {
                            let _ = sqlx::query(
                                r#"INSERT INTO "TrackingDispatchEvent"
                                     (tenant_id, id, "snapshotId", "eventId", "orderId", "ctxId",
                                      provider, "toStatus", message, "createdAt")
                                   VALUES ($1::uuid, $2, $3, $4, $5, $6, NULL, 'DEDUPED',
                                     'capture dedup', (now() AT TIME ZONE 'UTC'))"#,
                            )
                            .bind(t)
                            .bind(Uuid::new_v4().to_string())
                            .bind(&existing_id)
                            .bind(&event_id)
                            .bind(&order_id)
                            .bind(&ctx_clone)
                            .execute(&mut *conn)
                            .await;
                        }
                        let _ = sqlx::query("RELEASE SAVEPOINT tracking_capture_dedup")
                            .execute(&mut *conn)
                            .await;
                        return Ok::<_, ApiError>(());
                    }
                    let priority = if event_type == "Purchase" { 10 } else { 0 };
                    sqlx::query(
                        r#"INSERT INTO "TrackingOutbox"
                             (tenant_id, id, "snapshotId", "configSnapshot", status,
                              "nextAttemptAt", priority, "createdAt")
                           VALUES ($1::uuid, $2, $3, $4::jsonb, 'PENDING',
                             (now() AT TIME ZONE 'UTC'), $5, (now() AT TIME ZONE 'UTC'))
                           ON CONFLICT ("snapshotId") DO NOTHING"#,
                    )
                    .bind(t)
                    .bind(Uuid::new_v4().to_string())
                    .bind(&snapshot_id)
                    .bind(&snapshot)
                    .bind(priority)
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    Ok::<_, ApiError>(())
                })
            })
            .await?;
        } else {
            tracing::warn!("unknown tracking event dropped");
        }
        // Context fold on every mirror event with ctxId.
        if let Some(ctx_id) = &ctx_id {
            let ud = user_data.clone().unwrap_or_else(|| json!({}));
            let mut fbc = ud["fbc"]
                .as_str()
                .filter(|x| !x.is_empty())
                .map(str::to_string);
            if fbc.is_none() && !ud["fbclid"].is_null() {
                // stored context fbc first, else synthesize.
                let ctx_lookup = ctx_id.clone();
                let stored: Option<(Value,)> = with_tenant(&s.db, t, ro(), |conn| {
                    Box::pin(async move {
                        let r = sqlx::query_as(
                            r#"SELECT identifiers FROM "TrackingContext"
                               WHERE tenant_id = $1::uuid AND "ctxId" = $2 LIMIT 1"#,
                        )
                        .bind(t)
                        .bind(&ctx_lookup)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                        Ok::<_, ApiError>(r)
                    })
                })
                .await
                .ok()
                .flatten();
                fbc = stored
                    .and_then(|(ids,)| ids["meta"]["fbc"]["value"].as_str().map(str::to_string))
                    .filter(|x| !x.is_empty());
                if fbc.is_none() {
                    let fbclid = ud["fbclid"]
                        .as_str()
                        .map(str::to_string)
                        .unwrap_or_else(|| ud["fbclid"].to_string());
                    let v = fbclid.trim();
                    if !v.is_empty() {
                        fbc = Some(if v.starts_with("fb.") {
                            v.to_string()
                        } else {
                            let ms = std::time::SystemTime::now()
                                .duration_since(std::time::UNIX_EPOCH)
                                .map(|d| d.as_millis())
                                .unwrap_or(0);
                            format!("fb.1.{ms}.{v}")
                        });
                    }
                }
            }
            let mut meta = Map::new();
            if !ud["fbp"].is_null() {
                meta.insert("fbp".into(), ud["fbp"].clone());
            }
            if let Some(fbc) = fbc {
                meta.insert("fbc".into(), json!(fbc));
            }
            let input = json!({
                "identifiers": {"meta": Value::Object(meta)},
                "url": ud["url"].as_str(),
                "referrer": ud["referrer"].as_str(),
            });
            upsert_context(
                &s,
                t,
                ctx_id,
                &input,
                &client_ip(&headers),
                &header(&headers, "user-agent"),
            )
            .await;
        }
        Ok::<_, ApiError>(())
    };
    if capture.await.is_err() {
        tracing::error!("tracking capture failed");
    }
    Ok(Json(json!({"success": true})))
}
pub async fn context(
    State(s): State<TrackingState>,
    ctx: Option<Extension<TenantContext>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> HandlerResult {
    let mut errors = Vec::new();
    let ctx_id = req_string(&body, "ctxId", &mut errors);
    let identifiers = opt_object(&body, "identifiers", &mut errors);
    let url = opt_string(&body, "url", &mut errors);
    let referrer = opt_string(&body, "referrer", &mut errors);
    if !errors.is_empty() {
        return Err(validation(errors));
    }
    let t = tenant_pub(&ctx)?;
    let input = json!({"identifiers": identifiers, "url": url, "referrer": referrer});
    upsert_context(
        &s,
        t,
        &ctx_id,
        &input,
        &client_ip(&headers),
        &header(&headers, "user-agent"),
    )
    .await;
    Ok(Json(json!({"success": true})))
}
fn classify_source(referrer: Option<&str>) -> &'static str {
    let Some(referrer) = referrer.filter(|x| !x.is_empty()) else {
        return "direct";
    };
    let host = referrer
        .split("://")
        .nth(1)
        .unwrap_or("")
        .split(['/', ':', '?', '#'])
        .next()
        .unwrap_or("")
        .to_lowercase();
    if host.is_empty() {
        return "other";
    }
    if host.contains("facebook")
        || host == "fb.com"
        || host == "fb.me"
        || host.contains(".facebook.")
    {
        "facebook"
    } else if host.contains("instagram") || host.contains(".cdninstagram") {
        "instagram"
    } else if host.contains("google.") || host.contains("goo.gl") {
        "google"
    } else if host.contains("tiktok") {
        "tiktok"
    } else {
        "other"
    }
}
pub async fn page_view(
    State(s): State<TrackingState>,
    ctx: Option<Extension<TenantContext>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> HandlerResult {
    let mut errors = Vec::new();
    let url = req_string(&body, "url", &mut errors);
    let referrer = opt_string(&body, "referrer", &mut errors);
    let session = opt_string(&body, "sessionId", &mut errors);
    if !errors.is_empty() {
        return Err(validation(errors));
    }
    let t = tenant_pub(&ctx)?;
    // Phase 7 gap: stamp the host-resolved EcoMate Website
    // (server-side only; a body websiteId is never read). Dark
    // (flag off / no active website) = legacy INSERT, so the
    // website_id column is never referenced pre-DDL.
    let website_id = crate::website_commerce::resolve_context(ctx.as_ref().map(|Extension(c)| c))
        .map(|c| c.website_id);
    let source = classify_source(referrer.as_deref());
    let clean_url = sanitize_url(Some(&url)).unwrap_or_default();
    let clean_ref = sanitize_url(referrer.as_deref());
    let ua = header(&headers, "user-agent");
    let ip = client_ip(&headers);
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let q = sqlx::query(sqlx::AssertSqlSafe(page_view_insert_sql(
                website_id.is_some(),
            )))
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(&clean_url)
            .bind(&clean_ref)
            .bind(source)
            .bind(&ua)
            .bind(&ip)
            .bind(&session);
            let q = match website_id {
                Some(w) => q.bind(w),
                None => q,
            };
            q.execute(&mut *conn).await.map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({"ok": true})))
}

/// PageView INSERT shape. Dark = legacy columns only (pre-DDL
/// safe); website-stamped adds `website_id` as $9.
fn page_view_insert_sql(website: bool) -> &'static str {
    if website {
        r#"INSERT INTO "PageView"
             (tenant_id, id, url, referrer, source, "userAgent", ip, "sessionId", "timestamp", website_id)
           VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, (now() AT TIME ZONE 'UTC'), $9::uuid)"#
    } else {
        r#"INSERT INTO "PageView"
             (tenant_id, id, url, referrer, source, "userAgent", ip, "sessionId", "timestamp")
           VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, (now() AT TIME ZONE 'UTC'))"#
    }
}

#[cfg(test)]
mod page_view_sql_tests {
    use super::page_view_insert_sql;

    #[test]
    fn dark_insert_never_names_website_id() {
        assert!(!page_view_insert_sql(false).contains("website_id"));
        assert!(page_view_insert_sql(true).contains("website_id"));
        assert!(page_view_insert_sql(true).contains("$9::uuid"));
    }
}
