use super::*;

pub(crate) async fn preset_row(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT {} AS j FROM \"ShiftPreset\" sp WHERE sp.tenant_id=$1::uuid AND sp.id=$2",
        repo::jrow("sp")
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(repo::db_err)?;
    Ok(row.map(|r| r.0))
}

#[derive(Debug, Default, Deserialize)]
pub struct PresetListQuery {
    #[serde(rename = "includeInactive")]
    pub include_inactive: Option<String>,
}

pub async fn shifts_list(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PresetListQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let include = q.include_inactive.as_deref() == Some("true");
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT ({}||jsonb_build_object('assignments',COALESCE((\
                   SELECT jsonb_agg(jsonb_build_object('id',sa.id,'employeeId',sa.\"employeeId\") \
                     ORDER BY sa.\"createdAt\") FROM \"ShiftAssignment\" sa \
                   WHERE sa.tenant_id=$1::uuid AND sa.\"shiftPresetId\"=sp.id \
                     AND sa.\"effectiveTo\" IS NULL),'[]'::jsonb))) AS j \
                 FROM \"ShiftPreset\" sp WHERE sp.tenant_id=$1::uuid \
                 AND ($2 OR sp.\"isActive\") ORDER BY sp.\"createdAt\" ASC, sp.id ASC",
                repo::jrow("sp")
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(include)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(Value::Array(rows.into_iter().map(|r| r.0).collect()))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn shift_get(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let mut preset = preset_row(conn, t, &id)
                .await?
                .ok_or_else(|| ApiError::not_found("Shift preset not found"))?;
            let sql = format!(
                "SELECT {} AS j FROM \"ShiftAssignment\" sa \
                 WHERE sa.tenant_id=$1::uuid AND sa.\"shiftPresetId\"=$2 \
                 AND sa.\"effectiveTo\" IS NULL ORDER BY sa.\"dayOfWeek\" ASC",
                repo::jrow("sa")
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            if let Some(o) = preset.as_object_mut() {
                o.insert(
                    "assignments".into(),
                    Value::Array(rows.into_iter().map(|r| r.0).collect()),
                );
            }
            Ok::<_, ApiError>(preset)
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn shift_create(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Json(d): Json<ShiftPresetDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let start = d.start_time.clone().unwrap_or_default();
    let end = d.end_time.clone().unwrap_or_default();
    let break_min = d.break_minutes.unwrap_or(0);
    let (standard, overnight) = repo::standard_minutes(&start, &end, break_min)?;
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let new_id = repo::new_id();
            sqlx::query(
                "INSERT INTO \"ShiftPreset\" (tenant_id,id,name,code,\"startTime\",\"endTime\",\
                 \"graceMinutes\",\"breakMinutes\",\"standardMinutes\",overnight,\"isActive\",notes,\
                 \"createdAt\",\"updatedAt\") VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,true,$11,now(),now())",
            )
            .bind(t)
            .bind(&new_id)
            .bind(&d.name)
            .bind(&d.code)
            .bind(&start)
            .bind(&end)
            .bind(d.grace_minutes.unwrap_or(0))
            .bind(break_min)
            .bind(standard)
            .bind(overnight)
            .bind(&d.notes)
            .execute(&mut *conn)
            .await
            .map_err(|e| match repo::db_err(e) {
                ApiError(h) if h.status == 409 => {
                    ApiError::conflict("A shift preset with that name or code already exists")
                }
                other => other,
            })?;
            preset_row(conn, t, &new_id)
                .await?
                .ok_or_else(|| ApiError::not_found("Shift preset not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn shift_update(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(d): Json<ShiftPresetDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let existing = preset_row(conn, t, &id)
                .await?
                .ok_or_else(|| ApiError::not_found("Shift preset not found"))?;
            let start = d
                .start_time
                .clone()
                .unwrap_or_else(|| existing["startTime"].as_str().unwrap_or_default().into());
            let end = d
                .end_time
                .clone()
                .unwrap_or_else(|| existing["endTime"].as_str().unwrap_or_default().into());
            let break_min = d
                .break_minutes
                .unwrap_or_else(|| existing["breakMinutes"].as_i64().unwrap_or(0));
            let (standard, overnight) = repo::standard_minutes(&start, &end, break_min)?;
            sqlx::query(
                "UPDATE \"ShiftPreset\" SET name=COALESCE($3,name),code=COALESCE($4,code),\
                 \"startTime\"=$5,\"endTime\"=$6,\"graceMinutes\"=COALESCE($7,\"graceMinutes\"),\
                 \"breakMinutes\"=$8,\"standardMinutes\"=$9,overnight=$10,\
                 notes=COALESCE($11,notes),\"updatedAt\"=now() \
                 WHERE tenant_id=$1::uuid AND id=$2",
            )
            .bind(t)
            .bind(&id)
            .bind(&d.name)
            .bind(&d.code)
            .bind(&start)
            .bind(&end)
            .bind(d.grace_minutes)
            .bind(break_min)
            .bind(standard)
            .bind(overnight)
            .bind(&d.notes)
            .execute(&mut *conn)
            .await
            .map_err(|e| match repo::db_err(e) {
                ApiError(h) if h.status == 409 => {
                    ApiError::conflict("A shift preset with that name or code already exists")
                }
                other => other,
            })?;
            preset_row(conn, t, &id)
                .await?
                .ok_or_else(|| ApiError::not_found("Shift preset not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn shift_delete(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            if preset_row(conn, t, &id).await?.is_none() {
                return Err(ApiError::not_found("Shift preset not found"));
            }
            let (live,): (i64,) = sqlx::query_as(
                "SELECT count(*) FROM \"ShiftAssignment\" WHERE tenant_id=$1::uuid \
                 AND \"shiftPresetId\"=$2 AND \"effectiveTo\" IS NULL",
            )
            .bind(t)
            .bind(&id)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if live > 0 {
                return Err(ApiError::conflict(
                    "Shift preset is in a live rotation and cannot be deactivated",
                ));
            }
            sqlx::query(
                "UPDATE \"ShiftPreset\" SET \"isActive\"=false,\"updatedAt\"=now() \
                 WHERE tenant_id=$1::uuid AND id=$2",
            )
            .bind(t)
            .bind(&id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            preset_row(conn, t, &id)
                .await?
                .ok_or_else(|| ApiError::not_found("Shift preset not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn shift_custom_preset(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Json(d): Json<ShiftPresetDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let start = d.start_time.clone().unwrap_or_default();
    let end = d.end_time.clone().unwrap_or_default();
    let grace = d.grace_minutes.unwrap_or(10);
    let break_min = d.break_minutes.unwrap_or(60);
    let (standard, overnight) = repo::standard_minutes(&start, &end, break_min)?;
    let name = d
        .name
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("Custom ({start}–{end})"));
    let base_code = format!("CUSTOM_{}_{}", start.replace(':', ""), end.replace(':', ""));
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let existing: Option<(String,)> = sqlx::query_as(
                "SELECT id FROM \"ShiftPreset\" WHERE tenant_id=$1::uuid AND \"isActive\" \
                 AND \"startTime\"=$2 AND \"endTime\"=$3 AND \"breakMinutes\"=$4 \
                 AND \"graceMinutes\"=$5 ORDER BY \"createdAt\" ASC LIMIT 1",
            )
            .bind(t)
            .bind(&start)
            .bind(&end)
            .bind(break_min)
            .bind(grace)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if let Some((id,)) = existing {
                return preset_row(conn, t, &id)
                    .await?
                    .ok_or_else(|| ApiError::not_found("Shift preset not found"));
            }
            // Unique code: suffix until free (Node find-or-create).
            let mut code = base_code.clone();
            for n in 2..100 {
                let taken: Option<(String,)> = sqlx::query_as(
                    "SELECT id FROM \"ShiftPreset\" WHERE tenant_id=$1::uuid AND code=$2",
                )
                .bind(t)
                .bind(&code)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                if taken.is_none() {
                    break;
                }
                code = format!("{base_code}_{n}");
            }
            let new_id = repo::new_id();
            sqlx::query(
                "INSERT INTO \"ShiftPreset\" (tenant_id,id,name,code,\"startTime\",\"endTime\",\
                 \"graceMinutes\",\"breakMinutes\",\"standardMinutes\",overnight,\"isActive\",notes,\
                 \"createdAt\",\"updatedAt\") VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,true,NULL,now(),now())",
            )
            .bind(t)
            .bind(&new_id)
            .bind(&name)
            .bind(&code)
            .bind(&start)
            .bind(&end)
            .bind(grace)
            .bind(break_min)
            .bind(standard)
            .bind(overnight)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            preset_row(conn, t, &new_id)
                .await?
                .ok_or_else(|| ApiError::not_found("Shift preset not found"))
        })
    })
    .await?;
    Ok(Json(out))
}
