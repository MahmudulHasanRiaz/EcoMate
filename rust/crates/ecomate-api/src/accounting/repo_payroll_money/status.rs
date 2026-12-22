use super::*;

/// Lock payslip row, return status text (404 Node exact).
async fn lock_payslip_status(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
) -> Result<String, ApiError> {
    let status: Option<String> = sqlx::query_scalar(
        "SELECT status::text FROM \"Payslip\" \
         WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1 FOR UPDATE",
    )
    .bind(tenant_id)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    status.ok_or_else(|| not_found(format!("Payslip with ID {id} not found")))
}

/// approvePayslipMoney: draft -> paid + compensation expense,
/// one tx. Conditional UPDATE is the claim (row lock held).
pub async fn approve_payslip(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
) -> Result<Value, ApiError> {
    let status = lock_payslip_status(conn, tenant_id, id).await?;
    if status != "draft" {
        return Err(bad(format!(
            "Cannot approve payslip with status \"{status}\""
        )));
    }
    let updated = sqlx::query(
        "UPDATE \"Payslip\" SET status = 'paid', \
         \"paidAt\" = (now() AT TIME ZONE 'UTC'), \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2 AND status = 'draft' \
         RETURNING id",
    )
    .bind(tenant_id)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if updated.is_none() {
        let again = lock_payslip_status(conn, tenant_id, id).await?;
        return Err(bad(format!(
            "Cannot approve payslip with status \"{again}\""
        )));
    }
    post_salary_expense(conn, tenant_id, id).await?;
    bundle(conn, tenant_id, id).await
}

/// setStatus: reviewed (markPayslipReviewed) / approved /
/// cancelled (setStatusMoney + expense post/reverse). Unknown
/// target: Node falls through to 404-then-Invalid-transition-to.
pub async fn set_payslip_status(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
    target: &str,
    actor_id: Option<&str>,
) -> Result<Value, ApiError> {
    let status = lock_payslip_status(conn, tenant_id, id).await?;
    let allowed: &[&str] = match target {
        "reviewed" => &["draft"],
        "approved" => &["reviewed"],
        "cancelled" => &["draft", "reviewed"],
        _ => return Err(bad(format!("Invalid transition to \"{target}\""))),
    };
    if !allowed.contains(&status.as_str()) {
        return Err(bad(format!(
            "Invalid transition from \"{status}\" to \"{target}\""
        )));
    }
    // Conditional claim: status must still be an allowed source.
    let updated = match target {
        "reviewed" => sqlx::query(
            "UPDATE \"Payslip\" SET status = 'reviewed', \
             \"reviewedAt\" = (now() AT TIME ZONE 'UTC'), \
             \"reviewedById\" = $3, \
             \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
             WHERE tenant_id = $1::uuid AND id = $2 AND status = 'draft' \
             RETURNING id",
        )
        .bind(tenant_id)
        .bind(id)
        .bind(actor_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?,
        "approved" => sqlx::query(
            "UPDATE \"Payslip\" SET status = 'approved', \
             \"approvedAt\" = (now() AT TIME ZONE 'UTC'), \
             \"approvedById\" = $3, \
             \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
             WHERE tenant_id = $1::uuid AND id = $2 AND status = 'reviewed' \
             RETURNING id",
        )
        .bind(tenant_id)
        .bind(id)
        .bind(actor_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?,
        _ => sqlx::query(
            "UPDATE \"Payslip\" SET status = 'cancelled', \
             \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
             WHERE tenant_id = $1::uuid AND id = $2 \
             AND status IN ('draft', 'reviewed') RETURNING id",
        )
        .bind(tenant_id)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?,
    };
    if updated.is_none() {
        let again = lock_payslip_status(conn, tenant_id, id).await?;
        return Err(bad(format!(
            "Invalid transition from \"{again}\" to \"{target}\""
        )));
    }
    match target {
        "approved" => post_salary_expense(conn, tenant_id, id).await?,
        "cancelled" => reverse_salary_expense(conn, tenant_id, id).await?,
        _ => {}
    }
    bundle(conn, tenant_id, id).await
}
