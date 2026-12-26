use super::*;

/// POST /api/billing/enforcement/postpaid/grant
pub async fn grant_postpaid(
    conn: &mut PgConnection,
    tenant_id: &str,
    metric: &str,
    actor_id: &str,
    reason: Option<&str>,
) -> Result<Value, ApiError> {
    let tenant = fetch_row(
        conn,
        "SELECT id FROM \"Tenant\" WHERE id = $1 LIMIT 1",
        &vec![s(tenant_id)],
    )
    .await?;
    if tenant.is_none() {
        return Err(not_found("Tenant not found"));
    }
    let prior = fetch_row(
        conn,
        "SELECT id,(\"revokedAt\" IS NULL) AS active FROM \"PostpaidGrant\" \
         WHERE \"tenantId\"::text = $1::text AND metric = $2 LIMIT 1 FOR UPDATE",
        &vec![s(tenant_id), s(metric)],
    )
    .await?;
    if let Some(prior) = prior {
        if prior.get::<bool, _>("active") {
            return Err(conflict(format!(
                "Tenant already has an active postpaid grant for \"{metric}\""
            )));
        }
        let prior_id: String = prior.get("id");
        let sql = format!(
            "UPDATE \"PostpaidGrant\" SET \"revokedAt\" = NULL, \"revokedById\" = NULL, \
             \"grantedById\" = COALESCE($1,\"grantedById\"), \
             reason = COALESCE($2,reason), \"updatedAt\" = $3::timestamp \
             WHERE id = $4 AND \"revokedAt\" IS NOT NULL RETURNING {} AS j",
            obj_json("", GRANT)
        );
        return fetch_json_row(
            conn,
            &sql,
            &vec![
                s(actor_id),
                reason.map(str::to_string),
                s(&wall_now()),
                s(&prior_id),
            ],
        )
        .await?
        .ok_or_else(|| {
            conflict(format!(
                "Tenant already has an active postpaid grant for \"{metric}\""
            ))
        });
    }
    let now = wall_now();
    let sql = format!(
        "INSERT INTO \"PostpaidGrant\" (\"id\",\"tenantId\",\"metric\",\"grantedById\",\
         \"reason\",\"revokedAt\",\"revokedById\",\"depositHeldAmount\",\
         \"peakMonthlyAmount\",\"createdAt\",\"updatedAt\") VALUES \
         ($1,$2::uuid,$3,$4,$5,NULL,NULL,0,0,$6::timestamp,$6::timestamp) \
         ON CONFLICT (\"tenantId\",metric) DO NOTHING RETURNING {} AS j",
        obj_json("", GRANT)
    );
    fetch_json_row(
        conn,
        &sql,
        &vec![
            s(&new_id()),
            s(tenant_id),
            s(metric),
            s(actor_id),
            reason.map(str::to_string),
            s(&now),
        ],
    )
    .await?
    .ok_or_else(|| {
        conflict(format!(
            "Tenant already has an active postpaid grant for \"{metric}\""
        ))
    })
}

/// POST /api/billing/enforcement/postpaid/revoke
pub async fn revoke_postpaid(
    conn: &mut PgConnection,
    tenant_id: &str,
    metric: &str,
    actor_id: &str,
) -> Result<Value, ApiError> {
    let grant = fetch_row(
        conn,
        "SELECT id,(\"revokedAt\" IS NULL) AS active FROM \"PostpaidGrant\" \
         WHERE \"tenantId\"::text = $1::text AND metric = $2 LIMIT 1 FOR UPDATE",
        &vec![s(tenant_id), s(metric)],
    )
    .await?;
    let Some(grant) = grant.filter(|g| g.get::<bool, _>("active")) else {
        return Err(not_found(format!(
            "No active postpaid grant for \"{metric}\" on this tenant"
        )));
    };
    let grant_id: String = grant.get("id");
    let sql = format!(
        "UPDATE \"PostpaidGrant\" SET \"revokedAt\" = $1::timestamp, \
         \"revokedById\" = $2, \"updatedAt\" = $1::timestamp \
         WHERE id = $3 AND \"revokedAt\" IS NULL RETURNING {} AS j",
        obj_json("", GRANT)
    );
    fetch_json_row(conn, &sql, &vec![s(&wall_now()), s(actor_id), s(&grant_id)])
        .await?
        .ok_or_else(|| {
            not_found(format!(
                "No active postpaid grant for \"{metric}\" on this tenant"
            ))
        })
}

#[allow(clippy::too_many_arguments)]
async fn review_claim(
    conn: &mut PgConnection,
    table: &str,
    specs: &[Col],
    id: &str,
    decision: &str,
    actor_id: &str,
    rejection_reason: Option<&str>,
    not_found_msg: &str,
    decided_msg: &str,
) -> Result<(Value, String, i128, String), ApiError> {
    let sql = format!(
        "SELECT \"tenantId\"::text AS \"tenantId\",amount::text AS amount,currency,status::text AS status \
         FROM \"{table}\" WHERE id = $1 LIMIT 1 FOR UPDATE"
    );
    let row = fetch_row(conn, &sql, &vec![s(id)])
        .await?
        .ok_or_else(|| not_found(not_found_msg.to_string()))?;
    if row.get::<String, _>("status") != "PENDING" {
        return Err(conflict(decided_msg.to_string()));
    }
    if decision == "REJECTED" && rejection_reason.is_none_or(|r| r.trim().is_empty()) {
        return Err(bad("A rejection reason is required"));
    }
    let tenant_id: String = row.get("tenantId");
    let amount = parse_poisha(&row.get::<String, _>("amount"));
    let currency: String = row.get("currency");
    let now = wall_now();
    let sql = if decision == "APPROVED" {
        format!(
            "UPDATE \"{table}\" SET status = 'APPROVED', \"reviewedById\" = $2, \
             \"decidedAt\" = $3::timestamp, \"updatedAt\" = $3::timestamp \
             WHERE id = $1 AND status = 'PENDING' RETURNING {} AS j",
            obj_json("", specs)
        )
    } else {
        format!(
            "UPDATE \"{table}\" SET status = 'REJECTED', \"reviewedById\" = $2, \
             \"decidedAt\" = $3::timestamp, \"rejectionReason\" = $4, \
             \"updatedAt\" = $3::timestamp WHERE id = $1 AND status = 'PENDING' \
             RETURNING {} AS j",
            obj_json("", specs)
        )
    };
    let mut binds = vec![s(id), s(actor_id), s(&now)];
    if decision == "REJECTED" {
        binds.push(s(rejection_reason.unwrap_or_default().trim()));
    }
    let claimed = fetch_json_row(conn, &sql, &binds)
        .await?
        .ok_or_else(|| conflict(decided_msg.to_string()))?;
    Ok((claimed, tenant_id, amount, currency))
}

/// POST /api/billing/enforcement/refunds/{id}/review
pub async fn review_refund(
    conn: &mut PgConnection,
    id: &str,
    decision: &str,
    actor_id: &str,
    rejection_reason: Option<&str>,
) -> Result<Value, ApiError> {
    let (request, tenant_id, amount, currency) = review_claim(
        conn,
        "RefundRequest",
        REFUND,
        id,
        decision,
        actor_id,
        rejection_reason,
        "Refund request not found",
        "This refund request has already been decided",
    )
    .await?;
    if decision != "APPROVED" {
        return Ok(json!({ "request": request, "creditNote": Value::Null }));
    }
    let credit_note = insert_credit_note(
        conn,
        &tenant_id,
        amount,
        &currency,
        &format!("Refund approved (request {id})"),
        None,
    )
    .await?;
    Ok(json!({ "request": request, "creditNote": credit_note }))
}

/// POST /api/billing/enforcement/deposits/{id}/review
pub async fn review_deposit(
    conn: &mut PgConnection,
    id: &str,
    decision: &str,
    actor_id: &str,
    rejection_reason: Option<&str>,
) -> Result<Value, ApiError> {
    let (deposit, tenant_id, amount, currency) = review_claim(
        conn,
        "PrepaidDeposit",
        DEPOSIT,
        id,
        decision,
        actor_id,
        rejection_reason,
        "Deposit not found",
        "This deposit has already been decided",
    )
    .await?;
    if decision != "APPROVED" {
        return Ok(json!({ "deposit": deposit, "creditNote": Value::Null }));
    }
    let credit_note = insert_credit_note(
        conn,
        &tenant_id,
        amount,
        &currency,
        &format!("Flexible deposit approved ({id})"),
        None,
    )
    .await?;
    let credit_id = credit_note
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let sql = format!(
        "UPDATE \"PrepaidDeposit\" SET \"creditNoteId\" = $1, \
         \"updatedAt\" = $2::timestamp WHERE id = $3 RETURNING {} AS j",
        obj_json("", DEPOSIT)
    );
    let deposit = fetch_json_row(conn, &sql, &vec![s(&credit_id), s(&wall_now()), s(id)])
        .await?
        .unwrap_or(deposit);
    Ok(json!({ "deposit": deposit, "creditNote": credit_note }))
}
