//! Thin referral handlers (Node referrals.service.ts).
//! convertLead (coupon/reward minting money closure) honest 501.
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
                r#"SELECT COUNT(*) FILTER (WHERE l.status='pending')::int,
                          COUNT(*) FILTER (WHERE l.status='converted')::int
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
                     (SELECT COUNT(*)::int FROM "Order" o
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
                r#"SELECT COUNT(*)::int FROM "ReferralLead" l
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
                       (SELECT COUNT(*)::int FROM "ReferralLead" l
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
                r#"SELECT COUNT(*)::int FROM "Referral" r WHERE r.tenant_id=$1::uuid"#,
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
                r#"SELECT COUNT(*)::int FROM "ReferralLead" l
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

pub async fn convert_lead() -> HandlerResult {
    Err(ApiError::not_implemented(
        "not yet ported (wave 11 referrals: convertLead coupon/reward minting money closure)",
    ))
}
