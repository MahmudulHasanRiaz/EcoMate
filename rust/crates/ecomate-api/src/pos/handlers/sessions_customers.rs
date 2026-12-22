use super::*;

pub async fn session_open(
    State(s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(d): Json<OpenSessionDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let cashier = user.map(|Extension(u)| u.user_id).unwrap_or_default();
    let showroom_id = d.showroom_id.clone().unwrap_or_default();
    let opening = dec_text(&d.opening_balance).unwrap_or_else(|| "0".into());
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
                .bind(format!("pos-session-open:{t}:{cashier}:{showroom_id}"))
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let active: Option<(String,)> = sqlx::query_as(
                "SELECT id FROM \"PosSession\" WHERE tenant_id=$1::uuid \
                 AND \"cashierId\"=$2 AND \"showroomId\"=$3 AND status::text='open' LIMIT 1",
            )
            .bind(t)
            .bind(&cashier)
            .bind(&showroom_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if active.is_some() {
                return Err(ApiError::bad(
                    "Active session already exists for this showroom",
                ));
            }
            let wh_sql = format!(
                "SELECT {} AS j, w.type::text AS ty FROM \"Warehouse\" w \
                 WHERE w.tenant_id=$1::uuid AND w.id=$2",
                repo::jrow("w")
            );
            let wh: Option<(Value, String)> = sqlx::query_as(sqlx::AssertSqlSafe(wh_sql.as_str()))
                .bind(t)
                .bind(&showroom_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let (showroom, ty) = wh.ok_or_else(|| ApiError::bad("Invalid showroom"))?;
            if ty != "showroom" {
                return Err(ApiError::bad("Invalid showroom"));
            }
            let new_id = repo::new_id();
            sqlx::query(
                "INSERT INTO \"PosSession\" (tenant_id,id,\"showroomId\",\"cashierId\",\
                 \"openingBalance\",status,\"openedAt\",\"createdAt\",\"updatedAt\") \
                 VALUES ($1::uuid,$2,$3,$4,$5::numeric,'open',now(),now(),now())",
            )
            .bind(t)
            .bind(&new_id)
            .bind(&showroom_id)
            .bind(&cashier)
            .bind(&opening)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let sql = format!(
                "SELECT {SESSION_J} AS j FROM \"PosSession\" s \
                 WHERE s.tenant_id=$1::uuid AND s.id=$2"
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&new_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let mut v = row.map(|r| r.0).unwrap_or(Value::Null);
            if let Some(o) = v.as_object_mut() {
                o.insert("showroom".into(), showroom);
            }
            Ok::<_, ApiError>(v)
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn session_active(
    State(s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Query(q): Query<ActiveQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let cashier = user.map(|Extension(u)| u.user_id).unwrap_or_default();
    let showroom_id = q.showroom_id.clone().unwrap_or_default();
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT ({SESSION_J}||jsonb_build_object('showroom',\
                 CASE WHEN w.id IS NULL THEN NULL ELSE {} END)) AS j \
                 FROM \"PosSession\" s LEFT JOIN \"Warehouse\" w \
                   ON w.id=s.\"showroomId\" AND w.tenant_id=$1::uuid \
                 WHERE s.tenant_id=$1::uuid AND s.\"cashierId\"=$2 \
                   AND s.\"showroomId\"=$3 AND s.status::text='open' \
                 ORDER BY s.\"openedAt\" DESC LIMIT 1",
                repo::jrow("w")
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&cashier)
                .bind(&showroom_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.map(|r| r.0).unwrap_or(Value::Null))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn session_close(
    State(s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(d): Json<CloseSessionDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let cashier = user.map(|Extension(u)| u.user_id).unwrap_or_default();
    let closing = dec_text(&d.closing_balance).unwrap_or_else(|| "0".into());
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let found: Option<(String,)> = sqlx::query_as(
                "SELECT \"openingBalance\"::text FROM \"PosSession\" \
                 WHERE tenant_id=$1::uuid AND id=$2 AND \"cashierId\"=$3 \
                   AND status::text='open' FOR UPDATE",
            )
            .bind(t)
            .bind(&id)
            .bind(&cashier)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (opening,) =
                found.ok_or_else(|| ApiError::not_found("Active session not found"))?;
            let (paid,): (String,) = sqlx::query_as(
                "SELECT COALESCE(SUM(total),0)::text FROM \"Order\" \
                 WHERE tenant_id=$1::uuid AND \"posSessionId\"=$2 \
                   AND \"paymentStatus\"::text='PAID'",
            )
            .bind(t)
            .bind(&id)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let expected = (Decimal::from_str(&opening).unwrap_or_default()
                + Decimal::from_str(&paid).unwrap_or_default())
            .round_dp(2)
            .to_string();
            sqlx::query(
                "UPDATE \"PosSession\" SET status='closed',\"closingBalance\"=$3::numeric,\
                 \"expectedBalance\"=$4::numeric,notes=COALESCE($5,notes),\
                 \"closedAt\"=now(),\"updatedAt\"=now() \
                 WHERE tenant_id=$1::uuid AND id=$2 AND status::text='open'",
            )
            .bind(t)
            .bind(&id)
            .bind(&closing)
            .bind(&expected)
            .bind(&d.notes)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let sql = format!(
                "SELECT {SESSION_J} AS j FROM \"PosSession\" s \
                 WHERE s.tenant_id=$1::uuid AND s.id=$2"
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            row.map(|r| r.0)
                .ok_or_else(|| ApiError::not_found("Active session not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn session_orders(
    State(s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT ({}||jsonb_build_object(\
                 'items',COALESCE((SELECT jsonb_agg({} ORDER BY i.\"createdAt\") \
                   FROM \"OrderItem\" i WHERE i.tenant_id=$1::uuid AND i.\"orderId\"=o.id),'[]'::jsonb),\
                 'payments',COALESCE((SELECT jsonb_agg({} ORDER BY p.\"createdAt\") \
                   FROM \"OrderPayment\" p WHERE p.tenant_id=$1::uuid AND p.\"orderId\"=o.id),'[]'::jsonb))) AS j \
                 FROM \"Order\" o WHERE o.tenant_id=$1::uuid AND o.\"posSessionId\"=$2 \
                   AND o.\"trashedAt\" IS NULL ORDER BY o.\"createdAt\" DESC",
                repo::jrow("o"),
                repo::jrow("i"),
                repo::jrow("p")
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(Value::Array(rows.into_iter().map(|r| r.0).collect()))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn customer_find(
    State(s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<CustomerQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let phone = q.phone.clone().unwrap_or_default();
    if phone.is_empty() {
        return Err(ApiError::bad("Phone required"));
    }
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            // Member exclusion leg (central auth) not wired:
            // candidates only, named in coverage doc.
            let sql = format!(
                "SELECT {} AS j FROM \"User\" u WHERE u.tenant_id=$1::uuid \
                 AND u.\"phoneNumber\"=$2 ORDER BY u.\"createdAt\" ASC LIMIT 1",
                repo::jrow("u")
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&phone)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.map(|r| r.0).unwrap_or(Value::Null))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn customer_quick(
    State(s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    Json(d): Json<QuickCustomerDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let phone = d.phone_number.clone().unwrap_or_default();
    if phone.is_empty() {
        return Err(ApiError::bad("Phone required"));
    }
    let digits: String = phone.chars().filter(|c| c.is_ascii_digit()).collect();
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT {} AS j FROM \"User\" u WHERE u.tenant_id=$1::uuid \
                 AND u.\"phoneNumber\"=$2 ORDER BY u.\"createdAt\" ASC LIMIT 1",
                repo::jrow("u")
            );
            let existing: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&phone)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            if let Some((v,)) = existing {
                return Ok::<_, ApiError>(v);
            }
            let new_id = repo::new_id();
            sqlx::query(
                "INSERT INTO \"User\" (tenant_id,id,\"firstName\",\"lastName\",username,email,\
                 \"phoneNumber\",\"createdAt\",\"updatedAt\") \
                 VALUES ($1::uuid,$2,$3,'',$4,$5,$6,now(),now())",
            )
            .bind(t)
            .bind(&new_id)
            .bind(d.first_name.as_deref().unwrap_or(&phone))
            .bind(format!("cust_{digits}"))
            .bind(format!("{digits}@pos.local"))
            .bind(&phone)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&phone)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok(row.map(|r| r.0).unwrap_or(Value::Null))
        })
    })
    .await?;
    Ok(Json(out))
}
