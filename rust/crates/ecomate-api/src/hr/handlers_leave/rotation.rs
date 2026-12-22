use super::*;

pub async fn rotation_get(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let exists: Option<(String,)> =
                sqlx::query_as("SELECT id FROM \"Employee\" WHERE tenant_id=$1::uuid AND id=$2")
                    .bind(t)
                    .bind(&id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
            if exists.is_none() {
                return Err(ApiError::not_found("Employee not found"));
            }
            let rows: Vec<(Value,)> = sqlx::query_as(
                "SELECT jsonb_build_object('dayOfWeek',sa.\"dayOfWeek\",'shift',\
                 jsonb_build_object('id',sp.id,'name',sp.name,'code',sp.code)) AS j \
                 FROM \"ShiftAssignment\" sa JOIN \"ShiftPreset\" sp \
                   ON sp.id=sa.\"shiftPresetId\" AND sp.tenant_id=$1::uuid \
                 WHERE sa.tenant_id=$1::uuid AND sa.\"employeeId\"=$2 \
                   AND sa.\"effectiveTo\" IS NULL ORDER BY sa.\"dayOfWeek\" ASC",
            )
            .bind(t)
            .bind(&id)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(json!({"employeeId":id,
                "rotation":rows.into_iter().map(|r|r.0).collect::<Vec<_>>()}))
        })
    })
    .await?;
    Ok(Json(out))
}

async fn set_rotation_day(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
    employee_id: &str,
    day: i64,
    preset_id: Option<&str>,
    actor: &Option<String>,
) -> Result<Value, ApiError> {
    if !(0..=6).contains(&day) {
        return Err(ApiError::bad("dayOfWeek must be between 0 and 6"));
    }
    let exists: Option<(String,)> =
        sqlx::query_as("SELECT id FROM \"Employee\" WHERE tenant_id=$1::uuid AND id=$2")
            .bind(t)
            .bind(employee_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
    if exists.is_none() {
        return Err(ApiError::not_found("Employee not found"));
    }
    if let Some(pid) = preset_id
        && preset_row(conn, t, pid).await?.is_none()
    {
        return Err(ApiError::not_found("Shift preset not found"));
    }
    sqlx::query(
        "UPDATE \"ShiftAssignment\" SET \"effectiveTo\"=now(),\"updatedAt\"=now() \
         WHERE tenant_id=$1::uuid AND \"employeeId\"=$2 AND \"dayOfWeek\"=$3 \
           AND \"effectiveTo\" IS NULL",
    )
    .bind(t)
    .bind(employee_id)
    .bind(day)
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let mut created = Value::Null;
    if let Some(pid) = preset_id {
        let new_id = repo::new_id();
        sqlx::query(
            "INSERT INTO \"ShiftAssignment\" (tenant_id,id,\"employeeId\",\"shiftPresetId\",\
             \"dayOfWeek\",\"effectiveFrom\",\"effectiveTo\",\"createdById\",\"createdAt\",\"updatedAt\") \
             VALUES ($1::uuid,$2,$3,$4,$5,now(),NULL,$6,now(),now())",
        )
        .bind(t)
        .bind(&new_id)
        .bind(employee_id)
        .bind(pid)
        .bind(day)
        .bind(actor)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        let sql = format!(
            "SELECT {} AS j FROM \"ShiftAssignment\" sa WHERE sa.tenant_id=$1::uuid AND sa.id=$2",
            repo::jrow("sa")
        );
        let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(t)
            .bind(&new_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
        created = row.map(|r| r.0).unwrap_or(Value::Null);
    }
    Ok(json!({"employeeId":employee_id,"dayOfWeek":day,"assignment":created}))
}

pub async fn rotation_set(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(d): Json<RotationDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let actor = user.map(|Extension(u)| u.user_id);
    let day = d.day_of_week.unwrap_or(-1);
    let preset = d.shift_preset_id.clone();
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(
            async move { set_rotation_day(conn, t, &id, day, preset.as_deref(), &actor).await },
        )
    })
    .await?;
    Ok(Json(out))
}

pub async fn rotation_clear(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(d): Json<RotationDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let actor = user.map(|Extension(u)| u.user_id);
    let day = d.day_of_week.unwrap_or(-1);
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move { set_rotation_day(conn, t, &id, day, None, &actor).await })
    })
    .await?;
    Ok(Json(out))
}

pub async fn rotation_bulk(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(d): Json<BulkRotationDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let actor = user.map(|Extension(u)| u.user_id);
    let rotations = d.rotations.unwrap_or_default();
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let mut results = Vec::new();
            for r in &rotations {
                results.push(
                    set_rotation_day(
                        conn,
                        t,
                        &id,
                        r.day_of_week.unwrap_or(-1),
                        r.shift_preset_id.as_deref(),
                        &actor,
                    )
                    .await?,
                );
            }
            Ok::<_, ApiError>(json!({"employeeId":id,"rotations":results}))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn rotation_quick(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(d): Json<QuickAssignDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let actor = user.map(|Extension(u)| u.user_id);
    let days = d.days.clone().unwrap_or_else(|| vec![0, 1, 2, 3, 4]);
    let preset = d.shift_preset_id.clone();
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let mut results = Vec::new();
            for day in &days {
                results
                    .push(set_rotation_day(conn, t, &id, *day, preset.as_deref(), &actor).await?);
            }
            Ok::<_, ApiError>(json!({"employeeId":id,"rotations":results}))
        })
    })
    .await?;
    Ok(Json(out))
}
