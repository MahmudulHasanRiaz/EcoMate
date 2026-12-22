use super::*;

/// GET /api/courier-settlement/overview
pub(crate) async fn courier_overview(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<InvoiceListQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let now = time::OffsetDateTime::now_utc();
    // Node startOfMonth uses server-local time; UTC here (gap noted).
    let (from_wall, from_iso) = match &q.from {
        Some(raw) => {
            let w = query_wall(raw)?;
            (w.clone(), format!("{}Z", w.replacen(' ', "T", 1)))
        }
        None => (
            format!(
                "{:04}-{:02}-01 00:00:00.000",
                now.year(),
                u8::from(now.month())
            ),
            format!(
                "{:04}-{:02}-01T00:00:00.000Z",
                now.year(),
                u8::from(now.month())
            ),
        ),
    };
    let (to_wall, to_iso) = match &q.to {
        Some(raw) => {
            let w = query_wall(raw)?;
            (w.clone(), format!("{}Z", w.replacen(' ', "T", 1)))
        }
        None => (
            iso_ms(now)
                .replacen('T', " ", 1)
                .trim_end_matches('Z')
                .to_string(),
            iso_ms(now),
        ),
    };
    let account = AccountFilter::from_query(q.credential_set_id.as_deref());
    let courier = q.courier.clone();
    let range = json!({ "from": from_iso, "to": to_iso });
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            repo_courier::overview(
                conn,
                tenant_id,
                &from_wall,
                &to_wall,
                range,
                courier.as_deref(),
                &account,
            )
            .await
        })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/courier-settlement/invoices
pub(crate) async fn courier_invoices(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<InvoiceListQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let draft = q.draft.as_deref() == Some("true");
    let params = InvoiceListParams {
        page: num_or(&q.page, 1).max(1),
        limit: num_or(&q.limit, 25).clamp(1, 100),
        state: if draft { None } else { q.state.clone() },
        draft,
        courier: q.courier.clone().filter(|s| !s.is_empty()),
        account: AccountFilter::from_query(q.credential_set_id.as_deref()),
        search: q.search.clone().filter(|s| !s.is_empty()),
        from_wall: q.from.as_deref().map(query_wall).transpose()?,
        to_wall: q.to.as_deref().map(query_wall).transpose()?,
    };
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_courier::list_invoices(conn, tenant_id, &params).await })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/courier-settlement/balances
pub(crate) async fn courier_balances(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<BalanceQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let account = AccountFilter::from_query(q.credential_set_id.as_deref());
    let courier = q.courier.clone().filter(|s| !s.is_empty());
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            repo_courier::balances(conn, tenant_id, courier.as_deref(), &account).await
        })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/courier-settlement/exceptions
pub(crate) async fn courier_exceptions(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ExceptionsQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    // Controller: take = min(500, Number(limit) > 0 ? floor : 500).
    let raw_limit = num_or(&q.limit, 500);
    let limit = if raw_limit <= 0 {
        500
    } else {
        raw_limit.min(500)
    };
    let (invoice_id, status, severity) = (
        q.invoice_id.clone().filter(|s| !s.is_empty()),
        q.status.clone().filter(|s| !s.is_empty()),
        q.severity.clone().filter(|s| !s.is_empty()),
    );
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            repo_courier_detail::list_exceptions(
                conn,
                tenant_id,
                invoice_id.as_deref(),
                status.as_deref(),
                severity.as_deref(),
                limit,
            )
            .await
        })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/courier-settlement/invoices/:id
pub(crate) async fn courier_invoice_detail(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Query(q): Query<InvoiceDetailQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let page = num_or(&q.rows_page, 1).max(1);
    let limit = num_or(&q.rows_limit, 250).clamp(1, 500);
    let exc_limit = num_or(&q.exceptions_limit, 200).clamp(1, 1000);
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            repo_courier_detail::invoice_detail(conn, tenant_id, &id, page, limit, exc_limit).await
        })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/courier-settlement/invoices/:id/historical
pub(crate) async fn courier_historical(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_courier_detail::historical(conn, tenant_id, &id).await })
    })
    .await?;
    row.map(Json).ok_or_else(|| {
        ApiError(HttpError::not_found(
            "No finalization snapshot exists for this invoice",
        ))
    })
}

/// GET /api/courier-settlement/invoices/:id/effective
pub(crate) async fn courier_effective(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_courier_detail::effective(conn, tenant_id, &id).await })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/courier-settlement/invoices/:id/activity
pub(crate) async fn courier_activity(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_courier_detail::list_activity(conn, tenant_id, &id).await })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/courier-settlement/invoices/:id/adjustments
pub(crate) async fn courier_adjustments(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_courier_detail::list_adjustments(conn, tenant_id, &id).await })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/courier-settlement/mappings
pub(crate) async fn courier_mappings(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<MappingsQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let courier = q.courier.clone().filter(|s| !s.is_empty());
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            repo_courier_detail::list_mappings(conn, tenant_id, courier.as_deref()).await
        })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/courier-settlement/finance-rules
pub(crate) async fn courier_finance_rules(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_courier_detail::list_finance_rules(conn, tenant_id).await })
    })
    .await?;
    Ok(Json(row))
}

// ── Wave 17: reports / reverse / mappings ──
