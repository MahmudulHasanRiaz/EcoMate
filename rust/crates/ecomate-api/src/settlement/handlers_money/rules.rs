use super::*;

// ── Body parsing (Node DTO + service messages) ──

fn req_string(v: &Option<Value>, field: &str) -> Result<String, ApiError> {
    match v {
        Some(Value::String(s)) => Ok(s.clone()),
        _ => Err(ApiError::bad(format!("{field} should not be empty"))),
    }
}

/// Absent/null -> None; string -> Some. Non-string = DTO error.
fn opt_string(v: &Option<Value>, field: &str) -> Result<Option<String>, ApiError> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        _ => Err(ApiError::bad(format!("{field} must be a string"))),
    }
}

/// Nullable patch field: absent None, null Some(None), value Some(Some).
fn patch_string(v: &Option<Value>, field: &str) -> Result<Option<Option<String>>, ApiError> {
    match v {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(Value::String(s)) => Ok(Some(Some(s.clone()))),
        _ => Err(ApiError::bad(format!("{field} must be a string"))),
    }
}

/// Exact money with Node DTO maxDecimalPlaces: 2.
pub(crate) fn money2(v: &Value, field: &str) -> Result<Decimal, ApiError> {
    let d = money(v)?;
    if d.normalize().scale() > 2 {
        return Err(ApiError::bad(format!(
            "{field} must be a number conforming to the specified constraints"
        )));
    }
    Ok(d)
}

fn opt_money2(v: &Option<Value>, field: &str) -> Result<Option<Option<Decimal>>, ApiError> {
    match v {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(other) => Ok(Some(Some(money2(other, field)?))),
    }
}

fn opt_count(v: &Option<Value>) -> Result<Option<Option<i64>>, ApiError> {
    match v {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(Value::Number(n)) => n
            .as_i64()
            .map(|x| Some(Some(x)))
            .ok_or_else(|| ApiError::bad("Minimum count must be a positive whole number")),
        Some(Value::String(s)) => s
            .trim()
            .parse::<i64>()
            .map(|x| Some(Some(x)))
            .map_err(|_| ApiError::bad("Minimum count must be a positive whole number")),
        _ => Err(ApiError::bad(
            "Minimum count must be a positive whole number",
        )),
    }
}

fn amount_type(v: &Option<Value>) -> Result<Option<String>, ApiError> {
    match opt_string(v, "amountType")? {
        None => Ok(None),
        Some(s) if matches!(s.as_str(), "fixed" | "percent") => Ok(Some(s)),
        Some(_) => Err(ApiError::bad(
            "amountType must be one of the following values: fixed, percent",
        )),
    }
}

fn is_active(v: &Option<Value>) -> Result<Option<bool>, ApiError> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        _ => Err(ApiError::bad("isActive must be a boolean value")),
    }
}

/// POST /api/hr/commissions/v2/rules
pub(crate) async fn create_rule_v2(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<RuleV2Body>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let fields = RuleV2Fields {
        employee_id: req_string(&body.employee_id, "employeeId")?,
        name: opt_string(&body.name, "name")?,
        purpose: req_string(&body.purpose, "purpose")?,
        amount_type: amount_type(&body.amount_type)?
            .ok_or_else(|| ApiError::bad("amountType should not be empty"))?,
        amount: match &body.amount {
            Some(v) if !v.is_null() => money2(v, "amount")?,
            _ => return Err(ApiError::bad("Commission amount must be greater than zero")),
        },
        value_basis: opt_string(&body.value_basis, "valueBasis")?
            .unwrap_or_else(|| "order_total".to_string()),
        min_order_amount: opt_money2(&body.min_order_amount, "minOrderAmount")?.flatten(),
        cap_per_order: opt_money2(&body.cap_per_order, "capPerOrder")?.flatten(),
        minimum_count: opt_count(&body.minimum_count)?.flatten(),
        threshold_period: opt_string(&body.threshold_period, "thresholdPeriod")?,
        effective_from: opt_string(&body.effective_from, "effectiveFrom")?,
        effective_to: opt_string(&body.effective_to, "effectiveTo")?,
        is_active: is_active(&body.is_active)?.unwrap_or(true),
    };
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move { repo_money::create_rule_v2(conn, tenant_id, &fields).await })
    })
    .await?;
    Ok(Json(row))
}

/// PATCH /api/hr/commissions/v2/rules/:id
pub(crate) async fn update_rule_v2(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<RuleV2Body>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let patch = RuleV2Patch {
        name: patch_string(&body.name, "name")?,
        purpose: opt_string(&body.purpose, "purpose")?,
        amount_type: amount_type(&body.amount_type)?,
        amount: match &body.amount {
            None | Some(Value::Null) => None,
            Some(v) => Some(money2(v, "amount")?),
        },
        value_basis: opt_string(&body.value_basis, "valueBasis")?,
        min_order_amount: opt_money2(&body.min_order_amount, "minOrderAmount")?,
        cap_per_order: opt_money2(&body.cap_per_order, "capPerOrder")?,
        minimum_count: opt_count(&body.minimum_count)?,
        threshold_period: patch_string(&body.threshold_period, "thresholdPeriod")?,
        effective_from: patch_string(&body.effective_from, "effectiveFrom")?,
        effective_to: patch_string(&body.effective_to, "effectiveTo")?,
        is_active: is_active(&body.is_active)?,
    };
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move { repo_money::update_rule_v2(conn, tenant_id, &id, &patch).await })
    })
    .await?;
    Ok(Json(row))
}

/// POST /api/hr/commissions/v2/rules/:id/active
pub(crate) async fn set_rule_v2_active(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<SetActiveBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo_money::set_rule_v2_active(conn, tenant_id, &id, body.is_active).await
        })
    })
    .await?;
    Ok(Json(row))
}

/// POST /api/hr/commissions/v2/rules/:id/end
pub(crate) async fn end_rule_v2(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move { repo_money::end_rule_v2(conn, tenant_id, &id).await })
    })
    .await?;
    Ok(Json(row))
}

// ── Courier-settlement reads ──

/// Node Number(text) || default, floored where controller floors.
pub(crate) fn num_or(v: &Option<String>, default: i64) -> i64 {
    v.as_deref()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|n| n.is_finite() && *n != 0.0)
        .map(|n| n.floor() as i64)
        .unwrap_or(default)
}

/// Query date -> UTC wall (Node wall(new Date(x))): date-only is
/// UTC midnight; offset instants convert; naive kept as wall.
pub(crate) fn query_wall(raw: &str) -> Result<String, ApiError> {
    let s = raw.trim();
    if s.len() == 10 {
        // Validate via normalize (Dhaka from) is wrong here; check
        // shape then keep date at UTC midnight like new Date().
        let ok = time::OffsetDateTime::parse(
            &format!("{s}T00:00:00Z"),
            &time::format_description::well_known::Rfc3339,
        )
        .is_ok();
        if ok {
            return Ok(format!("{s} 00:00:00.000"));
        }
    }
    repo_money::normalize_bound(s, false, "date")
        .map_err(|_| ApiError::bad(format!("Invalid date: {raw}")))
}

pub(crate) fn iso_ms(t: time::OffsetDateTime) -> String {
    let u = t.to_offset(time::UtcOffset::UTC);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        u.year(),
        u8::from(u.month()),
        u.day(),
        u.hour(),
        u.minute(),
        u.second(),
        u.millisecond()
    )
}
