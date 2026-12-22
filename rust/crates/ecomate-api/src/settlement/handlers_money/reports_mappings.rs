use super::*;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RangeQuery {
    employee_id: Option<String>,
    department_id: Option<String>,
    from: Option<String>,
    to: Option<String>,
    purpose: Option<String>,
    days: Option<String>,
    page: Option<String>,
    per_page: Option<String>,
}

impl RangeQuery {
    fn range(&self) -> Range {
        Range {
            employee_id: self.employee_id.clone(),
            department_id: self.department_id.clone(),
            from: self.from.clone(),
            to: self.to.clone(),
        }
    }
}

pub(crate) async fn report(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<RangeQuery>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    let range = q.range();
    Ok(Json(
        with_tenant(&state.db, t, read_opts(), |conn| {
            Box::pin(async move { repo_reports::report_summary(conn, t, &range).await })
        })
        .await?,
    ))
}

pub(crate) async fn report_by_rule(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<RangeQuery>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    let range = q.range();
    Ok(Json(
        with_tenant(&state.db, t, read_opts(), |conn| {
            Box::pin(async move { repo_reports::report_by_rule(conn, t, &range).await })
        })
        .await?,
    ))
}

pub(crate) async fn report_trend(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<RangeQuery>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    let days = q
        .days
        .as_deref()
        .and_then(|d| d.parse::<i64>().ok())
        .unwrap_or(30);
    let emp = q.employee_id.clone();
    Ok(Json(
        with_tenant(&state.db, t, read_opts(), |conn| {
            Box::pin(async move { repo_reports::report_trend(conn, t, emp.as_deref(), days).await })
        })
        .await?,
    ))
}

pub(crate) async fn report_drilldown(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<RangeQuery>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    if q.employee_id.as_deref().is_none_or(str::is_empty) {
        return Err(ApiError::bad("employeeId is required"));
    }
    let range = q.range();
    let purpose = q.purpose.clone();
    let page = q.page.as_deref().and_then(|v| v.parse().ok()).unwrap_or(1);
    let per = q
        .per_page
        .as_deref()
        .and_then(|v| v.parse().ok())
        .unwrap_or(20);
    Ok(Json(
        with_tenant(&state.db, t, read_opts(), |conn| {
            Box::pin(async move {
                repo_reports::report_drilldown(conn, t, &range, purpose.as_deref(), page, per).await
            })
        })
        .await?,
    ))
}

pub(crate) async fn earning_detail(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    Ok(Json(
        with_tenant(&state.db, t, read_opts(), |conn| {
            Box::pin(async move { repo_reports::earning_detail(conn, t, &id).await })
        })
        .await?,
    ))
}

pub(crate) async fn reverse_earning(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Option<Extension<super::super::dto::ActorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    let reason = body
        .get("reason")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if reason.trim().is_empty() {
        return Err(ApiError::bad("reason is required"));
    }
    let order_id = body
        .get("orderId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let refunded = match body.get("refundedAmount") {
        None | Some(Value::Null) => None,
        Some(v) => Some(money2(v, "refundedAmount")?),
    };
    if refunded.is_some_and(|d| d < Decimal::new(1, 2)) {
        return Err(ApiError::bad("refundedAmount must not be less than 0.01"));
    }
    let actor_id = actor.and_then(|Extension(a)| a.0);
    Ok(Json(
        with_tenant(&state.db, t, ecomate_db::TxOptions::default(), |conn| {
            Box::pin(async move {
                repo_reports::reverse_earning(
                    conn,
                    t,
                    &id,
                    order_id.as_deref(),
                    &reason,
                    refunded,
                    actor_id.as_deref(),
                )
                .await
            })
        })
        .await?,
    ))
}

pub(crate) async fn create_mapping(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Option<Extension<super::super::dto::ActorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    let courier = body
        .get("courier")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let header = body
        .get("sourceHeader")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let field = body
        .get("field")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let always = body
        .get("alwaysUse")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let actor_id = actor.and_then(|Extension(a)| a.0);
    Ok(Json(
        with_tenant(&state.db, t, ecomate_db::TxOptions::default(), |conn| {
            Box::pin(async move {
                repo_reports::propose_mapping(
                    conn,
                    t,
                    &courier,
                    &header,
                    &field,
                    always,
                    actor_id.as_deref(),
                )
                .await
            })
        })
        .await?,
    ))
}

pub(crate) async fn activate_mapping(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    Ok(Json(
        with_tenant(&state.db, t, ecomate_db::TxOptions::default(), |conn| {
            Box::pin(async move { repo_reports::set_mapping_active(conn, t, &id, true).await })
        })
        .await?,
    ))
}

pub(crate) async fn deactivate_mapping(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    Ok(Json(
        with_tenant(&state.db, t, ecomate_db::TxOptions::default(), |conn| {
            Box::pin(async move { repo_reports::set_mapping_active(conn, t, &id, false).await })
        })
        .await?,
    ))
}
