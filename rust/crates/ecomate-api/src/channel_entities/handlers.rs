//! Channel-entities handlers (Node service + drizzle repo).
//! Gaps (COVERAGE.md): central-auth memberRoles bulk call not in
//! state -> Node fail-soft roles ('employee'/'customer');
//! profile-picture backfill (best-effort in Node) not ported.
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct ChannelEntitiesState {
    pub db: Arc<DbPool>,
}
fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError::bad("Tenant context required"))
}
fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
type ReportOrder = (
    String,
    String,
    String,
    Value,
    Option<String>,
    Option<String>,
);
type IssueRow = (
    String,
    String,
    String,
    Option<String>,
    Option<String>,
    String,
);
type IssueKey = (String, String, String, Option<String>, Option<String>);
fn js(v: &Value, k: &str) -> Option<String> {
    v.get(k).and_then(Value::as_str).map(str::to_string)
}
fn num(v: &Option<String>) -> f64 {
    v.as_deref().and_then(|x| x.parse().ok()).unwrap_or(0.0)
}
/// Merge cleaned provided fields over a current row JSON.
fn merge(cur: &mut Value, fields: &[(&str, Option<Option<String>>)]) {
    if let Some(o) = cur.as_object_mut() {
        for (k, v) in fields {
            if let Some(v) = v {
                o.insert(k.to_string(), json!(v));
            }
        }
    }
}
fn merge_bool(cur: &mut Value, k: &str, v: &OptBool) {
    if let (Some(o), Some(v)) = (cur.as_object_mut(), v) {
        o.insert(k.to_string(), json!(v));
    }
}

async fn ensure_phone(s: &ChannelEntitiesState, t: Uuid) {
    // Node fail-soft: never break listing/overview.
    let _ = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move { repo::ensure_default_phone(conn, t).await })
    })
    .await;
}

pub async fn entities(
    State(s): State<ChannelEntitiesState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<EntitiesQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    if q.channel.as_deref().is_none_or(|c| c == "PHONE_CALL") {
        ensure_phone(&s, t).await;
    }
    let channel = q.channel.clone().filter(|c| !c.is_empty());
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {} AS j FROM "SalesChannelEntity" e WHERE e.tenant_id=$1 AND ($2::text IS NULL OR e.channel=$2) ORDER BY e."sortOrder" ASC, e."createdAt" ASC, e.id ASC"#,
                repo::ENTITY_JSON
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(channel)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(Value::Array(rows.into_iter().map(|r| r.0).collect()))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn create_entity(
    State(s): State<ChannelEntitiesState>,
    ctx: Option<Extension<TenantContext>>,
    Json(d): Json<CreateEntity>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let channel = d.channel.clone().unwrap_or_default();
    if !matches!(channel.as_str(), "MESSAGING" | "PHONE_CALL") {
        return Err(ApiError::bad(
            "channel must be one of the following values: MESSAGING, PHONE_CALL",
        ));
    }
    let name = clean(&d.name).flatten();
    if name.as_deref().is_none_or(|n| n.trim().is_empty()) {
        return Err(ApiError::bad("Name is required"));
    }
    let platform = clean(&d.platform).flatten();
    if channel == "MESSAGING" {
        if platform
            .as_deref()
            .is_none_or(|p| !MESSAGING_PLATFORMS.contains(&p))
        {
            return Err(ApiError::bad("Select a messaging platform"));
        }
        let has = |v: &OptStr| clean(v).flatten().is_some_and(|x| !x.trim().is_empty());
        if platform.as_deref() == Some("whatsapp") {
            if !has(&d.phone) {
                return Err(ApiError::bad("WhatsApp number is required"));
            }
        } else if !has(&d.username) && !has(&d.link) {
            return Err(ApiError::bad("Username or profile link is required"));
        }
    }
    if channel == "PHONE_CALL"
        && clean(&d.phone)
            .flatten()
            .is_none_or(|p| p.trim().is_empty())
    {
        return Err(ApiError::bad("Phone number is required"));
    }
    let id = Uuid::new_v4().to_string();
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"INSERT INTO "SalesChannelEntity" AS e (tenant_id,id,channel,platform,name,username,link,phone,address,note,"logoUrl",icon,"isActive","sortOrder","createdAt","updatedAt")
                   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,COALESCE($13,true),0,(now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC')) RETURNING {} AS j"#,
                repo::ENTITY_JSON
            );
            let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(id)
                .bind(channel.clone())
                .bind(if channel == "PHONE_CALL" {
                    None
                } else {
                    platform
                })
                .bind(name)
                .bind(clean(&d.username).flatten())
                .bind(clean(&d.link).flatten())
                .bind(clean(&d.phone).flatten())
                .bind(clean(&d.address).flatten())
                .bind(clean(&d.note).flatten())
                .bind(clean(&d.logo_url).flatten())
                .bind(clean(&d.icon).flatten())
                .bind(d.is_active.flatten())
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.0)
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn update_entity(
    State(s): State<ChannelEntitiesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(d): Json<UpdateEntity>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let mut cur = repo::must_entity(conn, t, &id, true).await?;
            // Merged validation (Node buildData over {...current,...dto};
            // raw dto values, so "" name fails here).
            let merged_name = match &d.name {
                Some(v) => v.clone(),
                None => js(&cur, "name"),
            };
            if merged_name.as_deref().is_none_or(|n| n.trim().is_empty()) {
                return Err(ApiError::bad("Name is required"));
            }
            let channel = js(&cur, "channel").unwrap_or_default();
            let merged = |v: &OptStr, k: &str| match v {
                Some(x) => x.clone(),
                None => js(&cur, k),
            };
            if channel == "PHONE_CALL"
                && merged(&d.phone, "phone").is_none_or(|p| p.trim().is_empty())
            {
                return Err(ApiError::bad("Phone number is required"));
            }
            if channel == "MESSAGING"
                && merged(&d.platform, "platform").as_deref() == Some("whatsapp")
                && merged(&d.phone, "phone").is_none_or(|p| p.trim().is_empty())
            {
                return Err(ApiError::bad("WhatsApp number is required"));
            }
            merge(
                &mut cur,
                &[
                    ("platform", clean(&d.platform)),
                    ("name", clean(&d.name)),
                    ("username", clean(&d.username)),
                    ("link", clean(&d.link)),
                    ("phone", clean(&d.phone)),
                    ("address", clean(&d.address)),
                    ("note", clean(&d.note)),
                    ("logoUrl", clean(&d.logo_url)),
                    ("icon", clean(&d.icon)),
                ],
            );
            merge_bool(&mut cur, "isActive", &d.is_active);
            if channel == "PHONE_CALL"
                && let Some(o) = cur.as_object_mut()
            {
                o.insert("platform".into(), Value::Null);
            }
            let sql = format!(
                r#"UPDATE "SalesChannelEntity" AS e SET platform=$3,name=$4,username=$5,link=$6,phone=$7,address=$8,note=$9,"logoUrl"=$10,icon=$11,"isActive"=$12,"updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE e.tenant_id=$1 AND e.id=$2 RETURNING {} AS j"#,
                repo::ENTITY_JSON
            );
            let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .bind(js(&cur, "platform"))
                .bind(js(&cur, "name"))
                .bind(js(&cur, "username"))
                .bind(js(&cur, "link"))
                .bind(js(&cur, "phone"))
                .bind(js(&cur, "address"))
                .bind(js(&cur, "note"))
                .bind(js(&cur, "logoUrl"))
                .bind(js(&cur, "icon"))
                .bind(cur.get("isActive").and_then(Value::as_bool))
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.0)
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn remove_entity(
    State(s): State<ChannelEntitiesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::must_entity(conn, t, &id, false).await?;
            sqlx::query(
                r#"DELETE FROM "SalesChannelEntity" AS e WHERE e.tenant_id=$1 AND e.id=$2"#,
            )
            .bind(t)
            .bind(&id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({"message": "Entity deleted"})))
}

pub async fn showrooms(
    State(s): State<ChannelEntitiesState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let start = repo::rfc3339(repo::start_of_dhaka_day_sec(repo::now_sec()));
    let mut out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            // Node listShowrooms include tree + today aggregate.
            // posStaff user role: memberRoles fail-soft 'employee'.
            let sql = format!(
                r#"SELECT {w} || jsonb_build_object(
                  'posStaff', COALESCE((SELECT jsonb_agg({staff} || jsonb_build_object('user',
                      CASE WHEN u.id IS NULL THEN NULL ELSE {user} || jsonb_build_object('role','employee') END)
                      ORDER BY s."createdAt" ASC, s.id ASC)
                    FROM "PosShowroomStaff" s LEFT JOIN "User" u ON u.id=s."userId" AND u.tenant_id=$1
                    WHERE s.tenant_id=$1 AND s."showroomId"=w.id),'[]'::jsonb),
                  'posTerminals', COALESCE((SELECT jsonb_agg({term} ORDER BY t."createdAt" ASC, t.id ASC)
                    FROM "PosTerminal" t WHERE t.tenant_id=$1 AND t."showroomId"=w.id),'[]'::jsonb),
                  'posSessions', COALESCE((SELECT jsonb_agg(jsonb_build_object('id',ps.id,'cashierId',ps."cashierId",
                      'openedAt',(ps."openedAt" AT TIME ZONE 'UTC'),'terminalId',ps."terminalId")
                      ORDER BY ps."openedAt" ASC, ps.id ASC)
                    FROM "PosSession" ps WHERE ps.tenant_id=$1 AND ps."showroomId"=w.id AND ps.status::text='open'),'[]'::jsonb),
                  'ordersToday', COALESCE(agg.cnt,0),
                  'salesToday', COALESCE(agg.total::float8,0)) AS j
                  FROM "Warehouse" w
                  LEFT JOIN LATERAL (SELECT COUNT(*)::int AS cnt, SUM(o.total) AS total FROM "Order" o
                    WHERE o.tenant_id=$1 AND o."showroomId"=w.id
                    AND o."createdAt" >= ($2::timestamptz AT TIME ZONE 'UTC')) agg ON true
                  WHERE w.tenant_id=$1 AND w.type::text='showroom'
                  ORDER BY w."createdAt" ASC, w.id ASC"#,
                w = repo::WAREHOUSE_JSON,
                staff = repo::STAFF_JSON,
                user = repo::USER_JSON,
                term = repo::TERMINAL_JSON,
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(start)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows.into_iter().map(|r| r.0).collect::<Vec<_>>())
        })
    })
    .await?;
    let mins = repo::dhaka_minutes(repo::now_sec());
    for w in &mut out {
        let open = w.get("isActive").and_then(Value::as_bool).unwrap_or(false)
            && repo::is_open_now(w.get("hours").and_then(Value::as_str), mins);
        if let Some(o) = w.as_object_mut() {
            o.insert("isOpenNow".into(), json!(open));
        }
    }
    Ok(Json(Value::Array(out)))
}

pub async fn warehouses(
    State(s): State<ChannelEntitiesState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT jsonb_build_object('id',w.id,'name',w.name,'type',w.type::text,'city',w.city) AS j
                   FROM "Warehouse" w WHERE w.tenant_id=$1 AND w."isActive"=true ORDER BY w.name ASC, w.id ASC"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(Value::Array(rows.into_iter().map(|r| r.0).collect()))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn create_showroom(
    State(s): State<ChannelEntitiesState>,
    ctx: Option<Extension<TenantContext>>,
    Json(d): Json<CreateShowroom>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let name = clean(&d.name).flatten();
    if name.as_deref().is_none_or(|n| n.is_empty()) {
        return Err(ApiError::bad(
            "name must be longer than or equal to 1 characters",
        ));
    }
    let base_slug = repo::slugify(name.as_deref().unwrap_or_default());
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            if let Some(wid) = &d.warehouse_id {
                // Convert existing warehouse (Node updateRow merge).
                let sql = format!(
                    r#"SELECT {} AS j FROM "Warehouse" w WHERE w.tenant_id=$1 AND w.id=$2 FOR UPDATE"#,
                    repo::WAREHOUSE_JSON
                );
                let cur: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .bind(wid)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                let mut cur = cur
                    .map(|r| r.0)
                    .ok_or_else(|| ApiError::not_found("Warehouse not found"))?;
                merge(
                    &mut cur,
                    &[
                        ("name", clean(&d.name)),
                        ("address", clean(&d.address)),
                        ("city", clean(&d.city)),
                        ("phone", clean(&d.phone)),
                        ("hours", clean(&d.hours)),
                        ("logoUrl", clean(&d.logo_url)),
                    ],
                );
                if let Some(o) = cur.as_object_mut() {
                    o.insert("type".into(), json!("showroom"));
                    o.insert("isActive".into(), json!(true));
                }
                return update_warehouse(conn, t, wid, &cur).await;
            }
            let mut slug = base_slug.clone();
            let mut n = 2;
            loop {
                let clash: Option<(String,)> = sqlx::query_as(
                    r#"SELECT w.id FROM "Warehouse" w WHERE w.tenant_id=$1 AND w.slug=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(&slug)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                if clash.is_none() {
                    break;
                }
                slug = format!("{base_slug}-{n}");
                n += 1;
            }
            let sql = format!(
                r#"INSERT INTO "Warehouse" AS w (tenant_id,id,name,slug,type,address,city,country,phone,email,"logoUrl",hours,"isActive","createdAt","updatedAt")
                   VALUES ($1,$2,$3,$4,'showroom'::"WarehouseType",$5,$6,'Bangladesh',$7,NULL,$8,$9,true,(now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC')) RETURNING {} AS j"#,
                repo::WAREHOUSE_JSON
            );
            let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(name)
                .bind(slug)
                .bind(clean(&d.address).flatten())
                .bind(clean(&d.city).flatten())
                .bind(clean(&d.phone).flatten())
                .bind(clean(&d.logo_url).flatten())
                .bind(clean(&d.hours).flatten())
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.0)
        })
    })
    .await?;
    Ok(Json(out))
}

async fn update_warehouse(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
    id: &str,
    cur: &Value,
) -> Result<Value, ApiError> {
    let sql = format!(
        r#"UPDATE "Warehouse" AS w SET name=$3,slug=$4,type=$5::"WarehouseType",address=$6,city=$7,country=$8,phone=$9,email=$10,"logoUrl"=$11,hours=$12,"isActive"=$13,"updatedAt"=(now() AT TIME ZONE 'UTC')
           WHERE w.tenant_id=$1 AND w.id=$2 RETURNING {} AS j"#,
        repo::WAREHOUSE_JSON
    );
    let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .bind(js(cur, "name"))
        .bind(js(cur, "slug"))
        .bind(js(cur, "type"))
        .bind(js(cur, "address"))
        .bind(js(cur, "city"))
        .bind(js(cur, "country"))
        .bind(js(cur, "phone"))
        .bind(js(cur, "email"))
        .bind(js(cur, "logoUrl"))
        .bind(js(cur, "hours"))
        .bind(cur.get("isActive").and_then(Value::as_bool))
        .fetch_one(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    Ok(r.0)
}

pub async fn update_showroom(
    State(s): State<ChannelEntitiesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(d): Json<UpdateShowroom>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    if let Some(Some(n)) = &d.name
        && n.is_empty()
    {
        return Err(ApiError::bad(
            "name must be longer than or equal to 1 characters",
        ));
    }
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let mut cur = repo::must_showroom(conn, t, &id, true).await?;
            merge(
                &mut cur,
                &[
                    ("name", clean(&d.name)),
                    ("address", clean(&d.address)),
                    ("city", clean(&d.city)),
                    ("phone", clean(&d.phone)),
                    ("hours", clean(&d.hours)),
                    ("logoUrl", clean(&d.logo_url)),
                ],
            );
            merge_bool(&mut cur, "isActive", &d.is_active);
            update_warehouse(conn, t, &id, &cur).await
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn remove_showroom(
    State(s): State<ChannelEntitiesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let w = repo::must_showroom(conn, t, &id, true).await?;
            let counts: (i32, i32, i32) = sqlx::query_as(
                r#"SELECT (SELECT COUNT(*)::int FROM "PosShowroomStaff" s WHERE s.tenant_id=$1 AND s."showroomId"=$2),
                          (SELECT COUNT(*)::int FROM "PosTerminal" t WHERE t.tenant_id=$1 AND t."showroomId"=$2),
                          (SELECT COUNT(*)::int FROM "PosSession" p WHERE p.tenant_id=$1 AND p."showroomId"=$2 AND p.status::text='open')"#,
            )
            .bind(t)
            .bind(&id)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (staff, terminals, sessions) = counts;
            if sessions > 0 {
                return Err(ApiError::bad(
                    "Close open POS sessions before deleting this showroom",
                ));
            }
            let mut cur = w.clone();
            let (message, closed) = if staff > 0 || terminals > 0 {
                if let Some(o) = cur.as_object_mut() {
                    o.insert("isActive".into(), json!(false));
                }
                ("Showroom closed", true)
            } else {
                if let Some(o) = cur.as_object_mut() {
                    o.insert("type".into(), json!("storage"));
                    o.insert("isActive".into(), json!(false));
                }
                ("Showroom deleted", false)
            };
            update_warehouse(conn, t, &id, &cur).await?;
            Ok::<_, ApiError>(json!({"message": message, "closed": closed, "name": w.get("name")}))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn staff_candidates(
    State(s): State<ChannelEntitiesState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    // Tenant isolation, fail-closed: only central org members
    // of THIS tenant are staff. Profile rows alone include
    // customers, console-operator support profiles and people
    // whose membership is in another tenant.
    let roles = crate::users::member_roles(&t.to_string())
        .await
        .map_err(|e| {
            if e.0.status == 501 {
                ApiError::bad("Central auth client is not configured")
            } else {
                ApiError(e.0)
            }
        })?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {} AS j FROM "User" u
                   WHERE u.tenant_id=$1 AND u.status::text='active'
                     AND COALESCE(u.username,'') NOT LIKE 'console-operator-%'
                     AND COALESCE(u.email,'') NOT LIKE '%@ecomate-support.invalid'
                   ORDER BY u."firstName" ASC, u.id ASC"#,
                repo::USER_JSON
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let staff: Vec<Value> = rows
                .into_iter()
                .filter_map(|r| {
                    let role = r.0["betterAuthUserId"]
                        .as_str()
                        .and_then(|id| roles.get(id))?;
                    let mut v = r.0;
                    if let Some(o) = v.as_object_mut() {
                        o.insert("role".into(), json!(role));
                    }
                    Some(v)
                })
                .collect();
            Ok::<_, ApiError>(Value::Array(staff))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn assign_staff(
    State(s): State<ChannelEntitiesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(d): Json<AssignStaff>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let user_id = d
        .user_id
        .clone()
        .filter(|u| !u.is_empty())
        .ok_or_else(|| ApiError::bad("userId must be longer than or equal to 1 characters"))?;
    let mut roles: Vec<String> = Vec::new();
    for r in d.roles.clone().unwrap_or_default() {
        if !POS_ROLES.contains(&r.as_str()) {
            return Err(ApiError::bad(format!(
                "each value in roles must be one of the following values: {}",
                POS_ROLES.join(", ")
            )));
        }
        if !roles.contains(&r) {
            roles.push(r);
        }
    }
    if d.roles.is_none() {
        return Err(ApiError::bad("roles must be an array"));
    }
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::must_showroom(conn, t, &id, false).await?;
            let sql = format!(
                r#"SELECT {} AS j FROM "User" u WHERE u.tenant_id=$1 AND u.id=$2 LIMIT 1"#,
                repo::USER_JSON
            );
            let user: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&user_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let mut user = user
                .map(|r| r.0)
                .ok_or_else(|| ApiError::not_found("User not found"))?;
            if let Some(o) = user.as_object_mut() {
                o.insert("role".into(), json!("employee"));
            }
            let sql = format!(
                r#"INSERT INTO "PosShowroomStaff" AS s (tenant_id,id,"showroomId","userId",roles,"createdAt","updatedAt")
                   VALUES ($1,$2,$3,$4,$5::text[],(now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))
                   ON CONFLICT ("showroomId","userId") DO UPDATE SET roles=EXCLUDED.roles,"updatedAt"=(now() AT TIME ZONE 'UTC')
                   RETURNING {} AS j"#,
                repo::STAFF_JSON
            );
            let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(&id)
                .bind(&user_id)
                .bind(&roles)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let mut out = r.0;
            if let Some(o) = out.as_object_mut() {
                o.insert("user".into(), user);
            }
            Ok::<_, ApiError>(out)
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn remove_staff(
    State(s): State<ChannelEntitiesState>,
    ctx: Option<Extension<TenantContext>>,
    Path((id, user_id)): Path<(String, String)>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::must_showroom(conn, t, &id, false).await?;
            sqlx::query(
                r#"DELETE FROM "PosShowroomStaff" AS s WHERE s.tenant_id=$1 AND s."showroomId"=$2 AND s."userId"=$3"#,
            )
            .bind(t)
            .bind(&id)
            .bind(&user_id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({"message": "Staff removed"})))
}

pub async fn create_terminal(
    State(s): State<ChannelEntitiesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(d): Json<Terminal>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let name = clean(&d.name).flatten();
    if name.as_deref().is_none_or(|n| n.is_empty()) {
        return Err(ApiError::bad(
            "name must be longer than or equal to 1 characters",
        ));
    }
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::must_showroom(conn, t, &id, false).await?;
            let sql = format!(
                r#"INSERT INTO "PosTerminal" AS t (tenant_id,id,"showroomId",name,device,printer,"cashDrawer","barcodeScanner","cardMachine","offlineSelling",shift,"isActive","lastSeenAt","offlineQueueCount","createdAt","updatedAt")
                   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,COALESCE($10,true),$11,COALESCE($12,true),NULL,0,(now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC')) RETURNING {} AS j"#,
                repo::TERMINAL_JSON
            );
            let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(&id)
                .bind(name)
                .bind(clean(&d.device).flatten())
                .bind(clean(&d.printer).flatten())
                .bind(clean(&d.cash_drawer).flatten())
                .bind(clean(&d.barcode_scanner).flatten())
                .bind(clean(&d.card_machine).flatten())
                .bind(d.offline_selling.flatten())
                .bind(clean(&d.shift).flatten())
                .bind(d.is_active.flatten())
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.0)
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn update_terminal(
    State(s): State<ChannelEntitiesState>,
    ctx: Option<Extension<TenantContext>>,
    Path((id, tid)): Path<(String, String)>,
    Json(d): Json<UpdateTerminal>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    if let Some(Some(n)) = &d.name
        && n.is_empty()
    {
        return Err(ApiError::bad(
            "name must be longer than or equal to 1 characters",
        ));
    }
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let mut cur = repo::must_terminal(conn, t, &id, &tid, true).await?;
            merge(
                &mut cur,
                &[
                    ("name", clean(&d.name)),
                    ("device", clean(&d.device)),
                    ("printer", clean(&d.printer)),
                    ("cashDrawer", clean(&d.cash_drawer)),
                    ("barcodeScanner", clean(&d.barcode_scanner)),
                    ("cardMachine", clean(&d.card_machine)),
                    ("shift", clean(&d.shift)),
                ],
            );
            merge_bool(&mut cur, "offlineSelling", &d.offline_selling);
            merge_bool(&mut cur, "isActive", &d.is_active);
            let sql = format!(
                r#"UPDATE "PosTerminal" AS t SET name=$3,device=$4,printer=$5,"cashDrawer"=$6,"barcodeScanner"=$7,"cardMachine"=$8,"offlineSelling"=$9,shift=$10,"isActive"=$11,"updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE t.tenant_id=$1 AND t.id=$2 RETURNING {} AS j"#,
                repo::TERMINAL_JSON
            );
            let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&tid)
                .bind(js(&cur, "name"))
                .bind(js(&cur, "device"))
                .bind(js(&cur, "printer"))
                .bind(js(&cur, "cashDrawer"))
                .bind(js(&cur, "barcodeScanner"))
                .bind(js(&cur, "cardMachine"))
                .bind(cur.get("offlineSelling").and_then(Value::as_bool))
                .bind(js(&cur, "shift"))
                .bind(cur.get("isActive").and_then(Value::as_bool))
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.0)
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn remove_terminal(
    State(s): State<ChannelEntitiesState>,
    ctx: Option<Extension<TenantContext>>,
    Path((id, tid)): Path<(String, String)>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::must_terminal(conn, t, &id, &tid, false).await?;
            sqlx::query(r#"DELETE FROM "PosTerminal" AS t WHERE t.tenant_id=$1 AND t.id=$2"#)
                .bind(t)
                .bind(&tid)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({"message": "Terminal deleted"})))
}

pub async fn heartbeat(
    State(s): State<ChannelEntitiesState>,
    ctx: Option<Extension<TenantContext>>,
    Path((id, tid)): Path<(String, String)>,
    Json(d): Json<Heartbeat>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    if d.offline_queue_count.is_some_and(|v| v < 0) {
        return Err(ApiError::bad("offlineQueueCount must not be less than 0"));
    }
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let cur = repo::must_terminal(conn, t, &id, &tid, false).await?;
            let queue = d
                .offline_queue_count
                .or_else(|| cur.get("offlineQueueCount").and_then(Value::as_i64))
                .unwrap_or(0);
            let sql = format!(
                r#"UPDATE "PosTerminal" AS t SET "lastSeenAt"=(now() AT TIME ZONE 'UTC'),"offlineQueueCount"=$3,"updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE t.tenant_id=$1 AND t.id=$2 RETURNING {} AS j"#,
                repo::TERMINAL_JSON
            );
            let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&tid)
                .bind(queue)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.0)
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn report(
    State(s): State<ChannelEntitiesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Query(q): Query<ReportQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            repo::must_showroom(conn, t, &id, false).await?;
            // Node showroomReportData where-clause, optional binds.
            const WHERE: &str = r#"o.tenant_id=$1 AND o."showroomId"=$2
              AND ($3::text IS NULL OR o."createdAt" >= ($3::timestamptz AT TIME ZONE 'UTC'))
              AND ($4::text IS NULL OR o."createdAt" <= ($4::timestamptz AT TIME ZONE 'UTC'))
              AND ($5::text IS NULL OR EXISTS (SELECT 1 FROM "PosSession" ps WHERE ps.tenant_id=$1 AND ps.id=o."posSessionId" AND ps."cashierId"=$5))
              AND ($6::text IS NULL OR EXISTS (SELECT 1 FROM "Payment" p WHERE p.tenant_id=$1 AND p."orderId"=o.id AND p."gatewayCode"=$6 AND p.status::text='PAID'))"#;
            let from = q.from.clone().filter(|v| !v.is_empty());
            let to = q.to.clone().filter(|v| !v.is_empty());
            let staff = q.staff_id.clone().filter(|v| !v.is_empty());
            let payment = q.payment.clone().filter(|v| !v.is_empty());
            macro_rules! bind_where {
                ($query:expr) => {
                    $query
                        .bind(t)
                        .bind(&id)
                        .bind(&from)
                        .bind(&to)
                        .bind(&staff)
                        .bind(&payment)
                };
            }
            let totals: (i32, Option<String>) = bind_where!(sqlx::query_as(
                sqlx::AssertSqlSafe(
                    format!(
                        r#"SELECT COUNT(*)::int, SUM(o.total)::text FROM "Order" o WHERE {WHERE}"#
                    )
                    .as_str()
                )
            ))
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let by_session: Vec<(Option<String>, i32, Option<String>)> =
                bind_where!(sqlx::query_as(sqlx::AssertSqlSafe(
                    format!(
                        r#"SELECT o."posSessionId", COUNT(*)::int, SUM(o.total)::text FROM "Order" o WHERE {WHERE} GROUP BY o."posSessionId" ORDER BY o."posSessionId" ASC NULLS LAST"#
                    )
                    .as_str()
                )))
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let by_day: Vec<(String, String, Option<String>)> =
                bind_where!(sqlx::query_as(sqlx::AssertSqlSafe(
                    format!(
                        r#"SELECT ((o."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dhaka')::date::text, COUNT(*)::text, SUM(o.total)::text
                           FROM "Order" o WHERE {WHERE}
                           GROUP BY ((o."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dhaka')::date ORDER BY 1 ASC"#
                    )
                    .as_str()
                )))
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let refund: (i32, Option<String>) = sqlx::query_as(
                r#"SELECT COUNT(*)::int, SUM(r.amount)::text FROM "Refund" r
                   JOIN "Order" o ON o.id=r."orderId" AND o.tenant_id=$1
                   WHERE r.tenant_id=$1 AND r.status='completed' AND o."showroomId"=$2
                   AND ($3::text IS NULL OR EXISTS (SELECT 1 FROM "PosSession" ps WHERE ps.tenant_id=$1 AND ps.id=o."posSessionId" AND ps."cashierId"=$3))
                   AND ($4::text IS NULL OR r."createdAt" >= ($4::timestamptz AT TIME ZONE 'UTC'))
                   AND ($5::text IS NULL OR r."createdAt" <= ($5::timestamptz AT TIME ZONE 'UTC'))"#,
            )
            .bind(t)
            .bind(&id)
            .bind(&staff)
            .bind(&from)
            .bind(&to)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let orders: Vec<ReportOrder> =
                bind_where!(sqlx::query_as(sqlx::AssertSqlSafe(
                    format!(
                        r#"SELECT o.id, o."displayId", o.total::text, to_jsonb(o."createdAt" AT TIME ZONE 'UTC'),
                                  o."posSessionId", ps."cashierId" FROM "Order" o
                           LEFT JOIN "PosSession" ps ON ps.id=o."posSessionId" AND ps.tenant_id=$1
                           WHERE {WHERE} ORDER BY o."createdAt" DESC, o.id DESC LIMIT 500"#
                    )
                    .as_str()
                )))
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let order_ids: Vec<String> = orders.iter().map(|o| o.0.clone()).collect();
            let payments: Vec<(String, String)> = if order_ids.is_empty() {
                Vec::new()
            } else {
                sqlx::query_as(
                    r#"SELECT p."orderId", p."gatewayCode" FROM "Payment" p
                       WHERE p.tenant_id=$1 AND p."orderId"=ANY($2::text[]) AND p.status::text='PAID'
                       ORDER BY p."createdAt" ASC, p.id ASC"#,
                )
                .bind(t)
                .bind(&order_ids)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?
            };
            let session_ids: Vec<String> = by_session
                .iter()
                .filter_map(|g| g.0.clone())
                .collect();
            let sessions: Vec<(String, String)> = if session_ids.is_empty() {
                Vec::new()
            } else {
                sqlx::query_as(
                    r#"SELECT s.id, s."cashierId" FROM "PosSession" s WHERE s.tenant_id=$1 AND s.id=ANY($2::text[])"#,
                )
                .bind(t)
                .bind(&session_ids)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?
            };
            let cashier: HashMap<String, String> = sessions.into_iter().collect();
            let sales = num(&totals.1);
            let order_count = totals.0;
            Ok::<_, ApiError>(json!({
                "orders": order_count,
                "sales": sales,
                "avgOrder": if order_count > 0 { sales / f64::from(order_count) } else { 0.0 },
                "refunds": num(&refund.1),
                "refundCount": refund.0,
                "truncated": orders.len() == 500,
                "rows": orders.iter().map(|o| {
                    let mut methods: Vec<String> = Vec::new();
                    for (oid, code) in &payments {
                        if oid == &o.0 && !methods.contains(code) {
                            methods.push(code.clone());
                        }
                    }
                    json!({"id": o.0, "displayId": o.1, "total": num(&Some(o.2.clone())),
                           "createdAt": o.3,
                           "staffId": if o.4.is_some() { json!(o.5) } else { Value::Null },
                           "paymentMethods": methods})
                }).collect::<Vec<_>>(),
                "byStaff": by_session.iter().map(|g| json!({
                    "staffId": g.0.as_ref().and_then(|sid| cashier.get(sid)).cloned().unwrap_or_else(|| "unknown".into()),
                    "orders": g.1, "sales": num(&g.2)})).collect::<Vec<_>>(),
                "byDay": by_day.iter().map(|r| json!({
                    "date": r.0, "orders": r.1.parse::<i64>().unwrap_or(0), "sales": num(&r.2)
                })).collect::<Vec<_>>(),
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

async fn day_close_report_value(
    s: &ChannelEntitiesState,
    t: Uuid,
    id: &str,
    date: Option<&str>,
) -> Result<Value, ApiError> {
    let day = match date.filter(|d| !d.is_empty()) {
        Some(d) => {
            repo::dhaka_day_start(d).ok_or_else(|| ApiError::bad(format!("Invalid date: {d}")))?
        }
        None => repo::start_of_dhaka_day_sec(repo::now_sec()),
    };
    let (from, to) = (repo::rfc3339(day), repo::rfc3339(day + 86_400));
    let id = id.to_string();
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            repo::must_showroom(conn, t, &id, false).await?;
            let sessions: Vec<Value> = {
                let rows: Vec<(Value,)> = sqlx::query_as(
                    r#"SELECT jsonb_build_object('id',s.id,'cashierId',s."cashierId",'terminalId',s."terminalId",
                         'status',s.status::text,'openingBalance',s."openingBalance"::text,
                         'closingBalance',s."closingBalance"::text,'expectedBalance',s."expectedBalance"::text,
                         'openedAt',(s."openedAt" AT TIME ZONE 'UTC'),'closedAt',(s."closedAt" AT TIME ZONE 'UTC')) AS j
                       FROM "PosSession" s WHERE s.tenant_id=$1 AND s."showroomId"=$2
                       AND s."openedAt" >= ($3::timestamptz AT TIME ZONE 'UTC')
                       AND s."openedAt" < ($4::timestamptz AT TIME ZONE 'UTC')
                       ORDER BY s."openedAt" ASC, s.id ASC"#,
                )
                .bind(t)
                .bind(&id)
                .bind(&from)
                .bind(&to)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                rows.into_iter().map(|r| r.0).collect()
            };
            let orders: Vec<(String, String)> = sqlx::query_as(
                r#"SELECT o.id, o.total::text FROM "Order" o WHERE o.tenant_id=$1 AND o."showroomId"=$2
                   AND o."createdAt" >= ($3::timestamptz AT TIME ZONE 'UTC')
                   AND o."createdAt" < ($4::timestamptz AT TIME ZONE 'UTC')
                   ORDER BY o."createdAt" ASC, o.id ASC"#,
            )
            .bind(t)
            .bind(&id)
            .bind(&from)
            .bind(&to)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let order_ids: Vec<String> = orders.iter().map(|o| o.0.clone()).collect();
            let payments: Vec<(String, String)> = if order_ids.is_empty() {
                Vec::new()
            } else {
                sqlx::query_as(
                    r#"SELECT p."gatewayCode", p.amount::text FROM "Payment" p
                       WHERE p.tenant_id=$1 AND p."orderId"=ANY($2::text[]) AND p.status::text='PAID'
                       ORDER BY p."createdAt" ASC, p.id ASC"#,
                )
                .bind(t)
                .bind(&order_ids)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?
            };
            let refund: (i32, Option<String>) = sqlx::query_as(
                r#"SELECT COUNT(*)::int, SUM(r.amount)::text FROM "Refund" r
                   JOIN "Order" o ON o.id=r."orderId" AND o.tenant_id=$1
                   WHERE r.tenant_id=$1 AND r.status='completed' AND o."showroomId"=$2
                   AND r."createdAt" >= ($3::timestamptz AT TIME ZONE 'UTC')
                   AND r."createdAt" < ($4::timestamptz AT TIME ZONE 'UTC')"#,
            )
            .bind(t)
            .bind(&id)
            .bind(&from)
            .bind(&to)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            // Node shapeDayClose.
            let mut by_payment: Vec<(String, f64)> = Vec::new();
            for (code, amount) in &payments {
                let amt = num(&Some(amount.clone()));
                if let Some(e) = by_payment.iter_mut().find(|e| &e.0 == code) {
                    e.1 += amt;
                } else {
                    by_payment.push((code.clone(), amt));
                }
            }
            let opening: f64 = sessions
                .iter()
                .map(|x| num(&js(x, "openingBalance")))
                .sum();
            let cash = by_payment
                .iter()
                .find(|e| e.0 == "cash")
                .map(|e| e.1)
                .unwrap_or(0.0);
            let refunds = num(&refund.1);
            Ok::<_, ApiError>(json!({
                "date": repo::dhaka_date_string(day),
                "orders": orders.len(),
                "sales": orders.iter().map(|o| num(&Some(o.1.clone()))).sum::<f64>(),
                "byPayment": by_payment.iter().map(|(m, a)| json!({"method": m, "amount": a})).collect::<Vec<_>>(),
                "refunds": refunds,
                "refundCount": refund.0,
                "openingBalance": opening,
                "expectedCash": opening + cash - refunds,
                "openSessions": sessions.iter().filter(|x| x.get("status").and_then(Value::as_str) == Some("open")).count(),
                "sessions": sessions.iter().map(|x| {
                    let mut x = x.clone();
                    let ob = num(&js(&x, "openingBalance"));
                    let cb = js(&x, "closingBalance");
                    let eb = js(&x, "expectedBalance");
                    if let Some(o) = x.as_object_mut() {
                        o.insert("openingBalance".into(), json!(ob));
                        o.insert("closingBalance".into(), if cb.is_some() { json!(num(&cb)) } else { Value::Null });
                        o.insert("expectedBalance".into(), if eb.is_some() { json!(num(&eb)) } else { Value::Null });
                    }
                    x
                }).collect::<Vec<_>>(),
            }))
        })
    })
    .await
}

pub async fn day_close_report(
    State(s): State<ChannelEntitiesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Query(q): Query<DayCloseQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    Ok(Json(
        day_close_report_value(&s, t, &id, q.date.as_deref()).await?,
    ))
}

pub async fn day_close(
    State(s): State<ChannelEntitiesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(d): Json<DayClose>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    if d.closing_balance.is_some_and(|v| !v.is_finite()) {
        return Err(ApiError::bad("closingBalance must be a finite number"));
    }
    let day = match d.date.as_deref().filter(|x| !x.is_empty()) {
        Some(x) => {
            repo::dhaka_day_start(x).ok_or_else(|| ApiError::bad(format!("Invalid date: {x}")))?
        }
        None => repo::start_of_dhaka_day_sec(repo::now_sec()),
    };
    let (from, to) = (repo::rfc3339(day), repo::rfc3339(day + 86_400));
    let closing = d.closing_balance.map(|v| v.to_string());
    let notes = d.notes.clone().filter(|n| !n.is_empty());
    let id2 = id.clone();
    let closed = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let guard: Option<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "Warehouse" WHERE tenant_id=$1 AND id=$2 AND type::text='showroom' LIMIT 1"#,
            )
            .bind(t)
            .bind(&id2)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if guard.is_none() {
                return Err(ApiError::not_found("Showroom not found"));
            }
            let sessions: Vec<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "PosSession" WHERE tenant_id=$1 AND "showroomId"=$2 AND status::text='open'
                   AND "openedAt" >= ($3::timestamptz AT TIME ZONE 'UTC')
                   AND "openedAt" < ($4::timestamptz AT TIME ZONE 'UTC')
                   ORDER BY id ASC FOR UPDATE"#,
            )
            .bind(t)
            .bind(&id2)
            .bind(&from)
            .bind(&to)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let mut closed = 0u64;
            for (sid,) in sessions {
                // Exact SQL-numeric expectedBalance (Node packet28).
                let r = sqlx::query(
                    r#"UPDATE "PosSession" SET status='closed',
                         "closedAt"=(now() AT TIME ZONE 'UTC'),
                         "expectedBalance"="openingBalance" + COALESCE((
                           SELECT SUM(o.total) FROM "Order" o
                           WHERE o.tenant_id=$1 AND o."posSessionId"=$2
                           AND o."paymentStatus"::text='PAID'),0),
                         "updatedAt"=(now() AT TIME ZONE 'UTC'),
                         "closingBalance"=CASE WHEN $3::text IS NULL THEN "closingBalance" ELSE $3::numeric END,
                         notes=CASE WHEN $4::text IS NULL THEN notes ELSE $4 END
                       WHERE tenant_id=$1 AND id=$2 AND status::text='open'"#,
                )
                .bind(t)
                .bind(&sid)
                .bind(&closing)
                .bind(&notes)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                closed += r.rows_affected();
            }
            Ok::<_, ApiError>(closed)
        })
    })
    .await?;
    let z = day_close_report_value(&s, t, &id, d.date.as_deref()).await?;
    Ok(Json(json!({"closedSessions": closed, "z": z})))
}

pub async fn overview(
    State(s): State<ChannelEntitiesState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    ensure_phone(&s, t).await;
    let now = repo::now_sec();
    let start = repo::rfc3339(repo::start_of_dhaka_day_sec(now));
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let stores: Vec<Value> = {
                let rows: Vec<(Value,)> = sqlx::query_as(
                    r#"SELECT jsonb_build_object('id',s.id,'kind',s.kind::text,'name',s.name,'status',s.status::text,
                         'healthState',s."healthState"::text,'autoSyncEnabled',s."autoSyncEnabled",'lastError',s."lastError",
                         'lastSyncEpoch',EXTRACT(EPOCH FROM (s."lastSyncAt" AT TIME ZONE 'UTC'))::bigint,
                         'createdEpoch',EXTRACT(EPOCH FROM (s."createdAt" AT TIME ZONE 'UTC'))::bigint) AS j
                       FROM "Store" s WHERE s.tenant_id=$1 ORDER BY s."createdAt" ASC, s.id ASC"#,
                )
                .bind(t)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                rows.into_iter().map(|r| r.0).collect()
            };
            let showrooms: Vec<(String, Option<String>, bool)> = sqlx::query_as(
                r#"SELECT w.id, w.hours, w."isActive" FROM "Warehouse" w
                   WHERE w.tenant_id=$1 AND w.type::text='showroom' ORDER BY w.id ASC"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let entities: Vec<(String, bool)> = sqlx::query_as(
                r#"SELECT e.channel, e."isActive" FROM "SalesChannelEntity" e
                   WHERE e.tenant_id=$1 AND e.channel IN ('MESSAGING','PHONE_CALL')"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let orders_today: Vec<(Option<String>, i32, Option<String>)> = sqlx::query_as(
                r#"SELECT o.channel::text, COUNT(*)::int, SUM(o.total)::text FROM "Order" o
                   WHERE o.tenant_id=$1 AND o."createdAt" >= ($2::timestamptz AT TIME ZONE 'UTC')
                   GROUP BY o.channel ORDER BY o.channel ASC NULLS LAST"#,
            )
            .bind(t)
            .bind(&start)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let terminals: Vec<Value> = {
                let rows: Vec<(Value,)> = sqlx::query_as(
                    r#"SELECT jsonb_build_object('id',t.id,'name',t.name,'showroomId',t."showroomId",
                         'lastSeenEpoch',EXTRACT(EPOCH FROM (t."lastSeenAt" AT TIME ZONE 'UTC'))::bigint,
                         'offlineQueueCount',t."offlineQueueCount",'showroomName',w.name) AS j
                       FROM "PosTerminal" t JOIN "Warehouse" w ON w.id=t."showroomId" AND w.tenant_id=$1
                       WHERE t.tenant_id=$1 AND t."isActive"=true ORDER BY t."createdAt" ASC, t.id ASC"#,
                )
                .bind(t)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                rows.into_iter().map(|r| r.0).collect()
            };
            let issues: Vec<IssueRow> = sqlx::query_as(
                r#"SELECT i."storeId", i.code, i.message, i."productId", i.field, i.status::text
                   FROM "StoreSyncIssue" i WHERE i.tenant_id=$1 AND i.status::text='OPEN'
                   ORDER BY i."lastSeenAt" DESC, i.id DESC"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let store_ids: Vec<String> = stores.iter().filter_map(|x| js(x, "id")).collect();
            let runs: Vec<(String, i64, Option<i64>)> = if store_ids.is_empty() {
                Vec::new()
            } else {
                sqlx::query_as(
                    r#"SELECT r."storeId",
                         EXTRACT(EPOCH FROM (r."startedAt" AT TIME ZONE 'UTC'))::bigint,
                         EXTRACT(EPOCH FROM (r."finishedAt" AT TIME ZONE 'UTC'))::bigint
                       FROM "SyncRun" r WHERE r.tenant_id=$1 AND r."storeId"=ANY($2::text[])
                       ORDER BY r."startedAt" DESC, r.id DESC LIMIT $3"#,
                )
                .bind(t)
                .bind(&store_ids)
                .bind((store_ids.len() * 14) as i64)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?
            };
            Ok::<_, ApiError>((stores, showrooms, entities, orders_today, terminals, issues, runs))
        })
    })
    .await?;
    let (stores, showrooms, entities, orders_today, terminals, issues, runs) = out;
    // Node dedupedIssueCountsByStore: helper not in lane evidence;
    // dedupe on the selected identity fields per store (gap noted).
    let mut seen: HashSet<IssueKey> = HashSet::new();
    let mut issue_map: HashMap<String, i64> = HashMap::new();
    for (store_id, code, message, product_id, field, _status) in &issues {
        let key = (
            store_id.clone(),
            code.clone(),
            message.clone(),
            product_id.clone(),
            field.clone(),
        );
        if seen.insert(key) {
            *issue_map.entry(store_id.clone()).or_insert(0) += 1;
        }
    }
    let mut last_run: HashMap<String, i64> = HashMap::new();
    for (store_id, started, finished) in &runs {
        last_run
            .entry(store_id.clone())
            .or_insert(finished.unwrap_or(*started));
    }
    let is_stale = |x: &Value| -> bool {
        let last = [
            x.get("lastSyncEpoch").and_then(Value::as_i64),
            js(x, "id").and_then(|id| last_run.get(&id).copied()),
        ]
        .into_iter()
        .flatten()
        .max();
        let cutoff = now - 24 * 3600;
        js(x, "status").as_deref() == Some("CONNECTED")
            && x.get("autoSyncEnabled").and_then(Value::as_bool) != Some(false)
            && match last {
                Some(l) => l < cutoff,
                None => x
                    .get("createdEpoch")
                    .and_then(Value::as_i64)
                    .is_some_and(|c| c < cutoff),
            }
    };
    let problem = |x: &Value| -> bool {
        let issues_n = js(x, "id")
            .and_then(|id| issue_map.get(&id).copied())
            .unwrap_or(0);
        js(x, "kind").as_deref() != Some("NATIVE")
            && (js(x, "status").as_deref() != Some("CONNECTED")
                || x.get("autoSyncEnabled").and_then(Value::as_bool) == Some(false)
                || matches!(
                    js(x, "healthState").as_deref(),
                    Some("ERROR" | "ATTENTION_REQUIRED")
                )
                || issues_n > 0
                || is_stale(x))
    };
    let online = |x: &Value| -> bool {
        x.get("lastSeenEpoch")
            .and_then(Value::as_i64)
            .is_some_and(|l| l >= now - 5 * 60)
    };
    let messaging: Vec<bool> = entities
        .iter()
        .filter(|e| e.0 == "MESSAGING")
        .map(|e| e.1)
        .collect();
    let phone: Vec<bool> = entities
        .iter()
        .filter(|e| e.0 == "PHONE_CALL")
        .map(|e| e.1)
        .collect();
    let mins = repo::dhaka_minutes(now);
    let mut attention: Vec<Value> = Vec::new();
    for x in stores.iter().filter(|x| {
        let issues_n = js(x, "id")
            .and_then(|id| issue_map.get(&id).copied())
            .unwrap_or(0);
        js(x, "kind").as_deref() != Some("NATIVE")
            && (js(x, "status").as_deref() != Some("CONNECTED")
                || matches!(
                    js(x, "healthState").as_deref(),
                    Some("ERROR" | "ATTENTION_REQUIRED")
                )
                || x.get("autoSyncEnabled").and_then(Value::as_bool) == Some(false)
                || issues_n > 0
                || is_stale(x))
    }) {
        let issues_n = js(x, "id")
            .and_then(|id| issue_map.get(&id).copied())
            .unwrap_or(0);
        let reason = if issues_n > 0 {
            format!(
                "{issues_n} open issue{}",
                if issues_n == 1 { "" } else { "s" }
            )
        } else if js(x, "status").as_deref() == Some("PENDING") {
            "Pending connection".into()
        } else if js(x, "status").as_deref() != Some("CONNECTED") {
            "Disconnected".into()
        } else if x.get("autoSyncEnabled").and_then(Value::as_bool) == Some(false) {
            "Sync off".into()
        } else if is_stale(x) {
            "Stale sync — needs attention".into()
        } else if js(x, "healthState").as_deref() == Some("ATTENTION_REQUIRED") {
            "Needs attention".into()
        } else {
            "Sync error".into()
        };
        attention.push(json!({
            "kind": "store", "id": x.get("id"),
            "title": format!("{} — {}", js(x, "name").unwrap_or_default(), reason),
            "detail": js(x, "lastError").unwrap_or_default(),
            "href": "/op/channels/website?view=issues",
        }));
    }
    for x in terminals
        .iter()
        .filter(|x| x.get("lastSeenEpoch").and_then(Value::as_i64).is_some() && !online(x))
    {
        let queue = x
            .get("offlineQueueCount")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        attention.push(json!({
            "kind": "terminal", "id": x.get("id"),
            "title": format!("{} offline — {}",
                js(x, "name").unwrap_or_default(), js(x, "showroomName").unwrap_or_default()),
            "detail": format!("Last heartbeat {}{}",
                repo::dhaka_locale(x.get("lastSeenEpoch").and_then(Value::as_i64).unwrap_or(0)),
                if queue > 0 { format!(" · {queue} in offline queue") } else { String::new() }),
            "href": "/op/channels/pos",
        }));
    }
    Ok(Json(json!({
        // Mutually exclusive buckets over EXTERNAL stores (NATIVE
        // storefront is not a connected channel): a connected store
        // with problems counts as problems, not connected+attention
        // ("2 connected + 2 attention of 2 total"). connected +
        // problems <= total always.
        "website": {
            "total": stores.iter().filter(|x| js(x, "kind").as_deref() != Some("NATIVE")).count(),
            "connected": stores.iter().filter(|x| js(x, "kind").as_deref() != Some("NATIVE") && js(x, "status").as_deref() == Some("CONNECTED") && !problem(x)).count(),
            "openIssues": issue_map.values().sum::<i64>(),
            "problems": stores.iter().filter(|x| problem(x)).count(),
        },
        "pos": {
            "showrooms": showrooms.len(),
            "openNow": showrooms.iter().filter(|w| w.2 && repo::is_open_now(w.1.as_deref(), mins)).count(),
            "terminalsOnline": terminals.iter().filter(|x| online(x)).count(),
            "terminalsTotal": terminals.len(),
            "offlineQueue": terminals.iter().map(|x| x.get("offlineQueueCount").and_then(Value::as_i64).unwrap_or(0)).sum::<i64>(),
        },
        "messaging": {
            "entities": messaging.len(),
            "active": messaging.iter().filter(|a| **a).count(),
            "paused": messaging.iter().filter(|a| !**a).count(),
        },
        "phone": {
            "entities": phone.len(),
            "active": phone.iter().filter(|a| **a).count(),
            "paused": phone.iter().filter(|a| !**a).count(),
        },
        "attention": attention,
        "ordersToday": orders_today.iter().map(|o| json!({
            "channel": o.0, "orders": o.1, "sales": num(&o.2)
        })).collect::<Vec<_>>(),
    })))
}
