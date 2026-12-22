use super::*;

pub async fn employees_list(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<EmployeeListQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let (pg, per) = repo::page(&q.page, &q.per_page, 20);
    let sort = match q.sort_by.as_deref().unwrap_or("createdAt") {
        "createdAt" => "e.\"createdAt\"",
        "joiningDate" => "e.\"joiningDate\"",
        "employeeId" => "e.\"employeeId\"",
        "name" => "up.\"firstName\"",
        _ => "e.\"createdAt\"",
    };
    let dir = if q.sort_order.as_deref() == Some("asc") {
        "ASC"
    } else {
        "DESC"
    };
    let pat = q
        .search
        .as_ref()
        .map(|x| format!("%{}%", repo::escape_like(x)));
    let (status, dept, desig, rep, method) = (
        q.status.clone(),
        q.department_id.clone(),
        q.designation_id.clone(),
        q.reporting_to_id.clone(),
        q.attendance_method.clone(),
    );
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT {EMP_J} AS j, count(*) OVER() AS total FROM \"Employee\" e {EMP_JOINS} \
                 WHERE e.tenant_id=$1::uuid \
                 AND ($2::text IS NULL OR e.status::text=$2) \
                 AND ($3::text IS NULL OR e.\"departmentId\"=$3) \
                 AND ($4::text IS NULL OR e.\"designationId\"=$4) \
                 AND ($5::text IS NULL OR e.\"reportingToId\"=$5) \
                 AND ($6::text IS NULL OR e.\"attendanceMethod\"::text=$6) \
                 AND ($7::text IS NULL OR e.\"employeeId\" ILIKE $7 ESCAPE '\\' \
                      OR up.\"firstName\" ILIKE $7 ESCAPE '\\' OR up.\"lastName\" ILIKE $7 ESCAPE '\\' \
                      OR up.email ILIKE $7 ESCAPE '\\' OR up.\"phoneNumber\" ILIKE $7 ESCAPE '\\') \
                 ORDER BY {sort} {dir}, e.id DESC LIMIT $8 OFFSET $9"
            );
            let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(status)
                .bind(dept)
                .bind(desig)
                .bind(rep)
                .bind(method)
                .bind(pat)
                .bind(per)
                .bind((pg - 1) * per)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let total = rows.first().map(|r| r.1).unwrap_or(0);
            Ok::<_, ApiError>(json!({"data":rows.into_iter().map(|r|r.0).collect::<Vec<_>>(),
                "meta":repo::meta(total,pg,per)}))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn employee_get(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT {EMP_J} AS j FROM \"Employee\" e {EMP_JOINS} \
                 WHERE e.tenant_id=$1::uuid AND e.id=$2"
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let mut emp = row
                .map(|r| r.0)
                .ok_or_else(|| ApiError::not_found("Employee not found"))?;
            let bank_sql = format!(
                "SELECT {} AS j FROM \"EmployeeBankAccount\" b \
                 WHERE b.tenant_id=$1::uuid AND b.\"employeeId\"=$2 \
                 ORDER BY b.\"isPrimary\" DESC, b.\"createdAt\" ASC",
                repo::jrow("b")
            );
            let banks: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(bank_sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let sal_sql = format!(
                "SELECT {} AS j FROM \"SalaryStructure\" ss \
                 WHERE ss.tenant_id=$1::uuid AND ss.\"employeeId\"=$2 AND ss.\"isActive\" \
                 ORDER BY ss.\"effectiveFrom\" DESC LIMIT 1",
                repo::jrow("ss")
            );
            let sal: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sal_sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            if let Some(o) = emp.as_object_mut() {
                o.insert(
                    "bankAccounts".into(),
                    Value::Array(banks.into_iter().map(|r| r.0).collect()),
                );
                o.insert(
                    "salaryStructures".into(),
                    Value::Array(sal.into_iter().map(|r| r.0).collect()),
                );
            }
            Ok::<_, ApiError>(emp)
        })
    })
    .await?;
    Ok(Json(out))
}

// ---- Bank accounts (primary rule + EmploymentHistory audit) ----

async fn bank_row(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT {} AS j FROM \"EmployeeBankAccount\" b WHERE b.tenant_id=$1::uuid AND b.id=$2",
        repo::jrow("b")
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(repo::db_err)?;
    Ok(row.map(|r| r.0))
}

async fn bank_audit(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
    employee_id: &str,
    old: Option<&Value>,
    new: Option<&Value>,
    actor: &Option<String>,
) -> Result<(), ApiError> {
    let snap = |v: Option<&Value>| {
        v.map(|x| {
            json!({"bankName":x["bankName"],"branchName":x["branchName"],
                "accountName":x["accountName"],"accountNumber":x["accountNumber"],
                "accountType":x["accountType"],"routingNumber":x["routingNumber"],
                "isPrimary":x["isPrimary"],"verificationStatus":x["verificationStatus"]})
            .to_string()
        })
    };
    sqlx::query(
        "INSERT INTO \"EmploymentHistory\" (tenant_id,id,\"employeeId\",field,\"oldValue\",\"newValue\",\
         \"effectiveFrom\",\"changedById\",\"createdAt\",\"updatedAt\") \
         VALUES ($1::uuid,$2,$3,'bankAccount',$4,$5,now(),$6,now(),now())",
    )
    .bind(t)
    .bind(repo::new_id())
    .bind(employee_id)
    .bind(snap(old))
    .bind(snap(new))
    .bind(actor)
    .execute(conn)
    .await
    .map_err(repo::db_err)?;
    Ok(())
}

pub async fn bank_list(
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
            let sql = format!(
                "SELECT {} AS j FROM \"EmployeeBankAccount\" b \
                 WHERE b.tenant_id=$1::uuid AND b.\"employeeId\"=$2 \
                 ORDER BY b.\"isPrimary\" DESC, b.\"createdAt\" ASC",
                repo::jrow("b")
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

pub async fn bank_create(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(d): Json<BankAccountDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let actor = user.map(|Extension(u)| u.user_id);
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let exists: Option<(String,)> = sqlx::query_as(
                "SELECT id FROM \"Employee\" WHERE tenant_id=$1::uuid AND id=$2",
            )
            .bind(t)
            .bind(&id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if exists.is_none() {
                return Err(ApiError::not_found("Employee not found"));
            }
            let (count,): (i64,) = sqlx::query_as(
                "SELECT count(*) FROM \"EmployeeBankAccount\" \
                 WHERE tenant_id=$1::uuid AND \"employeeId\"=$2",
            )
            .bind(t)
            .bind(&id)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let is_primary = d.is_primary == Some(true) || count == 0;
            if is_primary && count > 0 {
                sqlx::query(
                    "UPDATE \"EmployeeBankAccount\" SET \"isPrimary\"=false,\"updatedAt\"=now() \
                     WHERE tenant_id=$1::uuid AND \"employeeId\"=$2 AND \"isPrimary\"",
                )
                .bind(t)
                .bind(&id)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            }
            let new_id = repo::new_id();
            sqlx::query(
                "INSERT INTO \"EmployeeBankAccount\" (tenant_id,id,\"employeeId\",\"bankName\",\
                 \"branchName\",\"accountName\",\"accountNumber\",\"accountType\",\"routingNumber\",\
                 \"isPrimary\",\"verificationStatus\",notes,\"createdById\",\"createdAt\",\"updatedAt\") \
                 VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,COALESCE($8,'SAVINGS'),$9,$10,\
                 COALESCE($11,'PENDING'),$12,$13,now(),now())",
            )
            .bind(t)
            .bind(&new_id)
            .bind(&id)
            .bind(&d.bank_name)
            .bind(&d.branch_name)
            .bind(&d.account_name)
            .bind(&d.account_number)
            .bind(&d.account_type)
            .bind(&d.routing_number)
            .bind(is_primary)
            .bind(&d.verification_status)
            .bind(&d.notes)
            .bind(&actor)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let row = bank_row(conn, t, &new_id).await?;
            bank_audit(conn, t, &id, None, row.as_ref(), &actor).await?;
            Ok::<_, ApiError>(row.unwrap_or(Value::Null))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn bank_update(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(account_id): Path<String>,
    Json(d): Json<BankAccountDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let actor = user.map(|Extension(u)| u.user_id);
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let old = bank_row(conn, t, &account_id)
                .await?
                .ok_or_else(|| ApiError::not_found("Bank account not found"))?;
            let employee_id = old["employeeId"].as_str().unwrap_or_default().to_string();
            if d.is_primary == Some(true) {
                sqlx::query(
                    "UPDATE \"EmployeeBankAccount\" SET \"isPrimary\"=false,\"updatedAt\"=now() \
                     WHERE tenant_id=$1::uuid AND \"employeeId\"=$2 AND \"isPrimary\" AND id<>$3",
                )
                .bind(t)
                .bind(&employee_id)
                .bind(&account_id)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            }
            sqlx::query(
                "UPDATE \"EmployeeBankAccount\" SET \
                 \"bankName\"=COALESCE($3,\"bankName\"),\"branchName\"=COALESCE($4,\"branchName\"),\
                 \"accountName\"=COALESCE($5,\"accountName\"),\"accountNumber\"=COALESCE($6,\"accountNumber\"),\
                 \"accountType\"=COALESCE($7,\"accountType\"),\"routingNumber\"=COALESCE($8,\"routingNumber\"),\
                 \"isPrimary\"=COALESCE($9,\"isPrimary\"),\
                 \"verificationStatus\"=COALESCE($10,\"verificationStatus\"),\
                 \"verificationNote\"=COALESCE($11,\"verificationNote\"),\
                 notes=COALESCE($12,notes),\"updatedById\"=$13,\"updatedAt\"=now() \
                 WHERE tenant_id=$1::uuid AND id=$2",
            )
            .bind(t)
            .bind(&account_id)
            .bind(&d.bank_name)
            .bind(&d.branch_name)
            .bind(&d.account_name)
            .bind(&d.account_number)
            .bind(&d.account_type)
            .bind(&d.routing_number)
            .bind(d.is_primary)
            .bind(&d.verification_status)
            .bind(&d.verification_note)
            .bind(&d.notes)
            .bind(&actor)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let row = bank_row(conn, t, &account_id).await?;
            bank_audit(conn, t, &employee_id, Some(&old), row.as_ref(), &actor).await?;
            Ok::<_, ApiError>(row.unwrap_or(Value::Null))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn bank_primary(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(account_id): Path<String>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let actor = user.map(|Extension(u)| u.user_id);
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let old = bank_row(conn, t, &account_id)
                .await?
                .ok_or_else(|| ApiError::not_found("Bank account not found"))?;
            let employee_id = old["employeeId"].as_str().unwrap_or_default().to_string();
            sqlx::query(
                "UPDATE \"EmployeeBankAccount\" SET \"isPrimary\"=false,\"updatedAt\"=now() \
                 WHERE tenant_id=$1::uuid AND \"employeeId\"=$2 AND \"isPrimary\" AND id<>$3",
            )
            .bind(t)
            .bind(&employee_id)
            .bind(&account_id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            sqlx::query(
                "UPDATE \"EmployeeBankAccount\" SET \"isPrimary\"=true,\"updatedById\"=$3,\
                 \"updatedAt\"=now() WHERE tenant_id=$1::uuid AND id=$2",
            )
            .bind(t)
            .bind(&account_id)
            .bind(&actor)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let row = bank_row(conn, t, &account_id).await?;
            bank_audit(conn, t, &employee_id, Some(&old), row.as_ref(), &actor).await?;
            Ok::<_, ApiError>(row.unwrap_or(Value::Null))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn bank_delete(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(account_id): Path<String>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let actor = user.map(|Extension(u)| u.user_id);
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let old = bank_row(conn, t, &account_id)
                .await?
                .ok_or_else(|| ApiError::not_found("Bank account not found"))?;
            let employee_id = old["employeeId"].as_str().unwrap_or_default().to_string();
            sqlx::query("DELETE FROM \"EmployeeBankAccount\" WHERE tenant_id=$1::uuid AND id=$2")
                .bind(t)
                .bind(&account_id)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            bank_audit(conn, t, &employee_id, Some(&old), None, &actor).await?;
            Ok::<_, ApiError>(old)
        })
    })
    .await?;
    Ok(Json(out))
}

// ---- Expenses (non-journal legs; journal branch honest 501) ----
