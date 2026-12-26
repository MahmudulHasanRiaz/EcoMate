//! Thin referral handlers (Node referrals.service.ts).
//! convertLead mints coupon rewards in one tx (wave 28).
use super::dto::*;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use ecomate_domain::orders::{normalize_phone, phone_variants};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct ReferralsState {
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
fn page_take(q: &PageQuery) -> (i64, i64) {
    let page = q
        .page
        .as_deref()
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(1);
    let per = q
        .per_page
        .as_deref()
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(20);
    (page, per.clamp(1, 100))
}
async fn settings(s: &ReferralsState, t: Uuid) -> Result<Value, ApiError> {
    let raw = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::settings_value(conn, t).await })
    })
    .await?;
    Ok(parse_settings(raw.as_deref()))
}

pub async fn get_settings(
    State(s): State<ReferralsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    Ok(Json(settings(&s, tenant(&ctx)?).await?))
}

pub async fn update_settings(
    State(s): State<ReferralsState>,
    ctx: Option<Extension<TenantContext>>,
    Json(dto): Json<SettingsBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    for (field, value, max) in [
        (
            "rewardAmountPoisha",
            &dto.reward_amount_poisha,
            MAX_REWARD_POISHA,
        ),
        (
            "friendRewardAmountPoisha",
            &dto.friend_reward_amount_poisha,
            MAX_REWARD_POISHA,
        ),
        (
            "minOrderPoisha",
            &dto.min_order_poisha,
            MAX_MIN_ORDER_POISHA,
        ),
    ] {
        if let Some(v) = value {
            let ok = v.as_i64().is_some_and(|n| (0..=max).contains(&n));
            if !ok {
                return Err(ApiError::bad(format!(
                    "{field} must be an integer between 0 and {max} poisha"
                )));
            }
        }
    }
    if let Some(trigger) = &dto.reward_trigger
        && trigger != "delivered"
        && trigger != "placed"
    {
        return Err(ApiError::bad(
            "rewardTrigger must be 'delivered' or 'placed'",
        ));
    }
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let current = repo::settings_value(conn, t).await?;
            let mut next = parse_settings(current.as_deref());
            if let Some(v) = dto.enabled {
                next["enabled"] = json!(v);
            }
            if let Some(v) = &dto.reward_amount_poisha {
                next["rewardAmountPoisha"] = v.clone();
            }
            if let Some(v) = &dto.friend_reward_amount_poisha {
                next["friendRewardAmountPoisha"] = v.clone();
            }
            if let Some(v) = &dto.min_order_poisha {
                next["minOrderPoisha"] = v.clone();
            }
            if let Some(v) = &dto.reward_trigger {
                next["rewardTrigger"] = json!(v);
            }
            sqlx::query(
                r#"INSERT INTO "SystemSetting" AS s (tenant_id,key,value,"updatedAt")
                   VALUES ($1::uuid,'referral_settings',$2,(now() AT TIME ZONE 'UTC'))
                   ON CONFLICT (tenant_id,key) DO UPDATE
                   SET value=EXCLUDED.value,"updatedAt"=(now() AT TIME ZONE 'UTC')"#,
            )
            .bind(t)
            .bind(next.to_string())
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(next)
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn my_referral(
    State(s): State<ReferralsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let settings = settings(&s, t).await?;
    let user_id = user
        .map(|Extension(u)| u.user_id)
        .ok_or_else(|| ApiError::unauthorized("Authentication required"))?;
    let candidates: Vec<String> = (0..5).map(|_| random_code()).collect();
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {} AS j FROM "Referral" r
                   WHERE r.tenant_id=$1::uuid AND r."referrerId"=$2
                   ORDER BY r.id ASC LIMIT 1"#,
                repo::REFERRAL_JSON
            );
            let existing: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&user_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let mut referral = match existing {
                Some((v,)) => v,
                None => {
                    let mut created = None;
                    for code in &candidates {
                        let clash: Option<(String,)> = sqlx::query_as(
                            r#"SELECT r.id FROM "Referral" r
                               WHERE r.tenant_id=$1::uuid AND r.code=$2 LIMIT 1"#,
                        )
                        .bind(t)
                        .bind(code)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                        if clash.is_some() {
                            continue;
                        }
                        let ins = format!(
                            r#"INSERT INTO "Referral" AS r
                               (tenant_id,id,code,"referrerId","totalReferrals",
                                "totalReward","isActive","createdAt","updatedAt")
                               VALUES ($1::uuid,$2,$3,$4,0,0::numeric,true,
                                       (now() AT TIME ZONE 'UTC'),
                                       (now() AT TIME ZONE 'UTC'))
                               RETURNING {} AS j"#,
                            repo::REFERRAL_JSON
                        );
                        let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(ins.as_str()))
                            .bind(t)
                            .bind(Uuid::new_v4().to_string())
                            .bind(code)
                            .bind(&user_id)
                            .fetch_one(&mut *conn)
                            .await
                            .map_err(repo::db_err)?;
                        created = Some(r.0);
                        break;
                    }
                    created.ok_or_else(|| ApiError(HttpError::internal()))?
                }
            };
            let referral_id = referral["id"].as_str().unwrap_or_default().to_string();
            let rewards = repo::rewards_for(conn, t, &referral_id).await?;
            let (pending, converted): (i64, i64) = sqlx::query_as(
                r#"SELECT COUNT(*) FILTER (WHERE l.status='pending')::bigint,
                          COUNT(*) FILTER (WHERE l.status='converted')::bigint
                   FROM "ReferralLead" l
                   WHERE l.tenant_id=$1::uuid AND l."referralId"=$2"#,
            )
            .bind(t)
            .bind(&referral_id)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            referral["rewards"] = Value::Array(
                rewards
                    .into_iter()
                    .map(|mut r| {
                        r["couponCode"] =
                            json!(coupon_code_from_description(r["description"].as_str()));
                        r
                    })
                    .collect(),
            );
            referral["pendingReferrals"] = json!(pending);
            referral["convertedReferrals"] = json!(converted);
            referral["settings"] = settings;
            Ok::<_, ApiError>(referral)
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn validate_code(
    State(s): State<ReferralsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let settings = settings(&s, t).await?;
    if settings["enabled"] != json!(true) {
        return Ok(Json(json!({"valid": false})));
    }
    let code = p1.trim().to_uppercase();
    let active = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Option<(bool,)> = sqlx::query_as(
                r#"SELECT r."isActive" FROM "Referral" r
                   WHERE r.tenant_id=$1::uuid AND r.code=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&code)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.map(|x| x.0).unwrap_or(false))
        })
    })
    .await?;
    if !active {
        return Ok(Json(json!({"valid": false})));
    }
    Ok(Json(json!({
        "valid": true,
        "rewardAmountPoisha": settings["rewardAmountPoisha"],
        "friendRewardAmountPoisha": settings["friendRewardAmountPoisha"],
        "minOrderPoisha": settings["minOrderPoisha"],
    })))
}

pub async fn claim(
    State(s): State<ReferralsState>,
    ctx: Option<Extension<TenantContext>>,
    Json(dto): Json<ClaimBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let settings = settings(&s, t).await?;
    if settings["enabled"] != json!(true) {
        return Err(ApiError::bad("Referral program is not available"));
    }
    let code = dto.code.as_deref().unwrap_or("").trim().to_uppercase();
    if code.is_empty() {
        return Err(ApiError::bad("code should not be empty"));
    }
    let phone = normalize_phone(dto.phone.as_deref().unwrap_or(""))
        .ok_or_else(|| ApiError::bad("Enter a valid mobile number"))?;
    let variants = phone_variants(&phone);
    let name = dto
        .name
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .map(str::to_string);
    let since = {
        let ts = time::OffsetDateTime::now_utc() - time::Duration::hours(24);
        ts.format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_default()
    };
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let referral: Option<(String, bool, Option<String>)> = sqlx::query_as(
                r#"SELECT r.id, r."isActive", u."phoneNumber" FROM "Referral" r
                   LEFT JOIN "User" u ON u.id=r."referrerId" AND u.tenant_id=$1::uuid
                   WHERE r.tenant_id=$1::uuid AND r.code=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&code)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (referral_id, is_active, referrer_phone) =
                referral.ok_or_else(|| ApiError::not_found("Invalid referral code"))?;
            if !is_active {
                return Err(ApiError::bad("Referral code is inactive"));
            }
            if let Some(rp) = &referrer_phone
                && phone_variants(rp).contains(&phone)
            {
                return Err(ApiError::bad("You cannot use your own referral code"));
            }
            let existing: Option<(String,)> = sqlx::query_as(
                r#"SELECT l.id FROM "ReferralLead" l
                   WHERE l.tenant_id=$1::uuid AND l.phone = ANY($2::text[]) LIMIT 1"#,
            )
            .bind(t)
            .bind(&variants)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if existing.is_some() {
                return Err(ApiError::conflict(
                    "This number has already used a referral code",
                ));
            }
            let prior: Option<(String, i64)> = sqlx::query_as(
                r#"SELECT c.id,
                     (SELECT COUNT(*)::bigint FROM "Order" o
                      WHERE o.tenant_id=$1::uuid AND o."customerId"=c.id)
                   FROM "CustomerProfile" c
                   WHERE c.tenant_id=$1::uuid AND c.phone = ANY($2::text[])
                   ORDER BY c.id ASC LIMIT 1"#,
            )
            .bind(t)
            .bind(&variants)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if prior.is_some_and(|(_, orders)| orders > 0) {
                return Err(ApiError::conflict("This number is already a customer"));
            }
            let (recent,): (i64,) = sqlx::query_as(
                r#"SELECT COUNT(*)::bigint FROM "ReferralLead" l
                   WHERE l.tenant_id=$1::uuid AND l."referralId"=$2
                     AND l."createdAt" >= ($3::timestamptz AT TIME ZONE 'UTC')"#,
            )
            .bind(t)
            .bind(&referral_id)
            .bind(&since)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if recent >= 20 {
                return Err(ApiError::bad("Referral limit reached for today"));
            }
            let lead_id = Uuid::new_v4().to_string();
            sqlx::query(
                r#"INSERT INTO "ReferralLead" AS l
                   (tenant_id,id,"referralId",phone,name,status,"orderId",
                    "rewardAmount","rewardGiven","createdAt","updatedAt")
                   VALUES ($1::uuid,$2,$3,$4,$5,'pending',NULL,NULL,false,
                           (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))"#,
            )
            .bind(t)
            .bind(&lead_id)
            .bind(&referral_id)
            .bind(&phone)
            .bind(&name)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(json!({"id": lead_id, "status": "pending"}))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn list(
    State(s): State<ReferralsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (page, take) = page_take(&q);
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT ({} || jsonb_build_object('referrer',{},
                     '_count',jsonb_build_object('leads',
                       (SELECT COUNT(*)::bigint FROM "ReferralLead" l
                        WHERE l.tenant_id=$1::uuid AND l."referralId"=r.id)))) AS j
                   FROM "Referral" r
                   LEFT JOIN "User" u ON u.id=r."referrerId" AND u.tenant_id=$1::uuid
                   WHERE r.tenant_id=$1::uuid
                   ORDER BY r."createdAt" DESC, r.id DESC LIMIT $2 OFFSET $3"#,
                repo::REFERRAL_JSON,
                repo::REFERRER_JSON
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(take)
                .bind((page.max(1) - 1) * take)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let (total,): (i64,) = sqlx::query_as(
                r#"SELECT COUNT(*)::bigint FROM "Referral" r WHERE r.tenant_id=$1::uuid"#,
            )
            .bind(t)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(json!({
                "data": rows.into_iter().map(|x| x.0).collect::<Vec<_>>(),
                "meta": {"total": total, "page": page, "perPage": take,
                         "totalPages": (total + take - 1) / take},
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn find_one(
    State(s): State<ReferralsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT ({} || jsonb_build_object('referrer',{})) AS j
                   FROM "Referral" r
                   LEFT JOIN "User" u ON u.id=r."referrerId" AND u.tenant_id=$1::uuid
                   WHERE r.tenant_id=$1::uuid AND r.id=$2 LIMIT 1"#,
                repo::REFERRAL_JSON,
                repo::REFERRER_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&p1)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let mut referral = match r {
                Some((v,)) => v,
                None => return Ok::<_, ApiError>(None),
            };
            let lead_sql = format!(
                r#"SELECT {} AS j FROM "ReferralLead" l
                   WHERE l.tenant_id=$1::uuid AND l."referralId"=$2
                   ORDER BY l."createdAt" DESC, l.id DESC LIMIT 50"#,
                repo::LEAD_JSON
            );
            let leads: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(lead_sql.as_str()))
                .bind(t)
                .bind(&p1)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            referral["leads"] = Value::Array(leads.into_iter().map(|x| x.0).collect());
            Ok::<_, ApiError>(Some(referral))
        })
    })
    .await?;
    out.map(Json)
        .ok_or_else(|| ApiError::not_found("Referral not found"))
}

pub async fn set_active(
    State(s): State<ReferralsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
    Json(dto): Json<ActiveBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let is_active = dto
        .is_active
        .ok_or_else(|| ApiError::bad("isActive must be a boolean value"))?;
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"UPDATE "Referral" AS r SET "isActive"=$3,
                     "updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE r.tenant_id=$1::uuid AND r.id=$2 RETURNING {} AS j"#,
                repo::REFERRAL_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&p1)
                .bind(is_active)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::not_found("Referral not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn find_leads(
    State(s): State<ReferralsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (page, take) = page_take(&q);
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT ({} || jsonb_build_object('order',
                     CASE WHEN o.id IS NULL THEN NULL ELSE jsonb_build_object(
                       'id',o.id,'displayId',o."displayId",
                       'total',trim_scale(o.total)::text,'statusId',o."statusId",
                       'createdAt',to_char(o."createdAt",
                         'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END)) AS j
                   FROM "ReferralLead" l
                   LEFT JOIN "Order" o ON o.id=l."orderId" AND o.tenant_id=$1::uuid
                   WHERE l.tenant_id=$1::uuid AND l."referralId"=$2
                   ORDER BY l."createdAt" DESC, l.id DESC LIMIT $3 OFFSET $4"#,
                repo::LEAD_JSON
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&p1)
                .bind(take)
                .bind((page.max(1) - 1) * take)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let (total,): (i64,) = sqlx::query_as(
                r#"SELECT COUNT(*)::bigint FROM "ReferralLead" l
                   WHERE l.tenant_id=$1::uuid AND l."referralId"=$2"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(json!({
                "data": rows.into_iter().map(|x| x.0).collect::<Vec<_>>(),
                "meta": {"total": total, "page": page, "perPage": take,
                         "totalPages": (total + take - 1) / take},
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

fn poisha_text(poisha: i64) -> String {
    format!("{}.{:02}", poisha / 100, (poisha % 100).abs())
}

/// POST /api/referrals/leads/{leadId}/convert (wave 28).
/// Body may carry {orderId}; otherwise the lead's order, else
/// the friend's latest order by phone. Gates: program enabled,
/// referral active, order total >= minOrderPoisha, delivered
/// trigger needs a Delivered order. Mints single-use flat
/// coupons + ReferralReward rows (referrer + friend), bumps
/// referral totals, marks the lead converted — one tx, lead row
/// locked, already-converted returns existing rewards without
/// double-minting.
pub async fn convert_lead(
    State(s): State<ReferralsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(lead_id): Path<String>,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let settings = settings(&s, t).await?;
    if settings["enabled"] != json!(true) {
        return Err(ApiError::bad("Referral program is not available"));
    }
    let reward_poisha = settings["rewardAmountPoisha"].as_i64().unwrap_or(0);
    let friend_poisha = settings["friendRewardAmountPoisha"].as_i64().unwrap_or(0);
    let min_order_poisha = settings["minOrderPoisha"].as_i64().unwrap_or(0);
    let trigger = settings["rewardTrigger"]
        .as_str()
        .unwrap_or("delivered")
        .to_string();
    let body_order = body
        .as_ref()
        .and_then(|Json(v)| v.get("orderId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            // Lock the lead: concurrent converts serialize here.
            let lead: Option<(String, String, String, Option<String>, bool)> = sqlx::query_as(
                r#"SELECT l."referralId", l.phone, l.status, l."orderId",
                         l."rewardGiven"
                       FROM "ReferralLead" l
                       WHERE l.tenant_id=$1::uuid AND l.id=$2
                       FOR UPDATE"#,
            )
            .bind(t)
            .bind(&lead_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (referral_id, phone, status, lead_order, reward_given) =
                lead.ok_or_else(|| ApiError::not_found("Referral lead not found"))?;
            let referral: Option<(String, bool)> = sqlx::query_as(
                r#"SELECT r.code, r."isActive" FROM "Referral" r
                   WHERE r.tenant_id=$1::uuid AND r.id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&referral_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (code, is_active) =
                referral.ok_or_else(|| ApiError::not_found("Referral not found"))?;

            if status == "converted" && reward_given {
                let rewards = repo::rewards_for(conn, t, &referral_id).await?;
                let mut lead = lead_json(conn, t, &lead_id).await?;
                lead["rewards"] = Value::Array(rewards);
                lead["alreadyConverted"] = json!(true);
                return Ok::<_, ApiError>(lead);
            }
            if !is_active {
                return Err(ApiError::bad("Referral code is inactive"));
            }

            // Resolve the qualifying order.
            let mut order_id = body_order.clone().or_else(|| lead_order.clone());
            if order_id.is_none() {
                let variants = phone_variants(&phone);
                let found: Option<(String,)> = sqlx::query_as(
                    r#"SELECT o.id FROM "Order" o
                       LEFT JOIN "CustomerProfile" c
                         ON c.id=o."customerId" AND c.tenant_id=$1::uuid
                       WHERE o.tenant_id=$1::uuid
                         AND (o."guestPhone" = ANY($2::text[])
                              OR c.phone = ANY($2::text[]))
                       ORDER BY o."createdAt" DESC, o.id DESC LIMIT 1"#,
                )
                .bind(t)
                .bind(&variants)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                order_id = found.map(|x| x.0);
            }
            match &order_id {
                Some(oid) => {
                    let order: Option<(String, Option<String>)> = sqlx::query_as(
                        r#"SELECT trim_scale(o.total)::text, st.name
                           FROM "Order" o
                           LEFT JOIN "OrderStatus" st
                             ON st.id=o."statusId" AND st.tenant_id=$1::uuid
                           WHERE o.tenant_id=$1::uuid AND o.id=$2 LIMIT 1"#,
                    )
                    .bind(t)
                    .bind(oid)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    let (total_text, status_name) =
                        order.ok_or_else(|| ApiError::not_found("Order not found"))?;
                    let total_poisha = total_text
                        .parse::<rust_decimal::Decimal>()
                        .map(|d| (d * rust_decimal::Decimal::from(100)).round())
                        .ok()
                        .and_then(|d| {
                            use rust_decimal::prelude::ToPrimitive;
                            d.to_i64()
                        })
                        .unwrap_or(0);
                    if total_poisha < min_order_poisha {
                        return Err(ApiError::bad(
                            "Order total is below the referral minimum order amount",
                        ));
                    }
                    if trigger == "delivered" && status_name.as_deref() != Some("Delivered") {
                        return Err(ApiError::bad(
                            "Referral reward is given after the order is delivered",
                        ));
                    }
                    let used: Option<(String,)> = sqlx::query_as(
                        r#"SELECT l.id FROM "ReferralLead" l
                           WHERE l.tenant_id=$1::uuid AND l."orderId"=$2
                             AND l.id <> $3 AND l.status='converted' LIMIT 1"#,
                    )
                    .bind(t)
                    .bind(oid)
                    .bind(&lead_id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    if used.is_some() {
                        return Err(ApiError::conflict(
                            "This order has already converted a referral lead",
                        ));
                    }
                }
                None => {
                    if min_order_poisha > 0 || trigger == "delivered" {
                        return Err(ApiError::bad(
                            "orderId is required to convert this referral lead",
                        ));
                    }
                }
            }

            // Mint coupons + rewards (referrer, then friend).
            let lead_short: String = lead_id
                .chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .take(6)
                .collect::<String>()
                .to_uppercase();
            let mut minted: Vec<Value> = Vec::new();
            for (poisha, who, suffix) in [
                (reward_poisha, "referrer", "R"),
                (friend_poisha, "friend", "F"),
            ] {
                if poisha <= 0 {
                    continue;
                }
                let coupon_code = format!("REF-{code}-{lead_short}-{suffix}");
                let amount = poisha_text(poisha);
                sqlx::query(
                    r#"INSERT INTO "Coupon" (tenant_id,id,code,type,value,
                         "minOrderValue","maxUses","maxUsesPerCustomer",
                         "usedCount","isActive",description,
                         "createdAt","updatedAt")
                       VALUES ($1::uuid,$2,$3,'flat',$4::numeric,
                         $5::numeric,1,1,0,true,$6,
                         (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))
                       ON CONFLICT DO NOTHING"#,
                )
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(&coupon_code)
                .bind(&amount)
                .bind(poisha_text(min_order_poisha))
                .bind(format!("Referral reward ({who})"))
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                let reward_id = Uuid::new_v4().to_string();
                sqlx::query(
                    r#"INSERT INTO "ReferralReward" (tenant_id,id,"referralId",
                         type,amount,description,"givenAt")
                       VALUES ($1::uuid,$2,$3,'coupon',$4::numeric,$5,
                         (now() AT TIME ZONE 'UTC'))"#,
                )
                .bind(t)
                .bind(&reward_id)
                .bind(&referral_id)
                .bind(&amount)
                .bind(format!("coupon:{coupon_code}:{who}"))
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                minted.push(json!({
                    "id": reward_id, "type": "coupon", "amount": amount,
                    "couponCode": coupon_code, "for": who,
                }));
            }
            sqlx::query(
                r#"UPDATE "Referral" r SET
                     "totalReferrals"=r."totalReferrals"+1,
                     "totalReward"=r."totalReward"+$3::numeric,
                     "updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE r.tenant_id=$1::uuid AND r.id=$2"#,
            )
            .bind(t)
            .bind(&referral_id)
            .bind(poisha_text(reward_poisha))
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            sqlx::query(
                r#"UPDATE "ReferralLead" l SET status='converted',
                     "orderId"=COALESCE($3,l."orderId"),
                     "rewardAmount"=$4::numeric,"rewardGiven"=true,
                     "updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE l.tenant_id=$1::uuid AND l.id=$2"#,
            )
            .bind(t)
            .bind(&lead_id)
            .bind(&order_id)
            .bind(poisha_text(reward_poisha))
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let mut lead = lead_json(conn, t, &lead_id).await?;
            lead["rewards"] = Value::Array(minted);
            Ok::<_, ApiError>(lead)
        })
    })
    .await?;
    Ok(Json(out))
}

async fn lead_json(
    conn: &mut sqlx::PgConnection,
    t: uuid::Uuid,
    lead_id: &str,
) -> Result<Value, ApiError> {
    let sql = format!(
        r#"SELECT {} AS j FROM "ReferralLead" l
           WHERE l.tenant_id=$1::uuid AND l.id=$2"#,
        repo::LEAD_JSON
    );
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(lead_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    r.map(|x| x.0)
        .ok_or_else(|| ApiError::not_found("Referral lead not found"))
}
