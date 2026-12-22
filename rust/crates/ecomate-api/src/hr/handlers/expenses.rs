use super::*;

const EXP_J: &str = "((to_jsonb(e)-'tenant_id')||jsonb_build_object('tenantId',e.tenant_id::text,\
'amount',e.amount::text,'taxAmount',e.\"taxAmount\"::text,\
'category',CASE WHEN c.id IS NULL THEN NULL ELSE (to_jsonb(c)-'tenant_id')||jsonb_build_object('tenantId',c.tenant_id::text,\
'account',CASE WHEN ca.id IS NULL THEN NULL ELSE jsonb_build_object('id',ca.id,'code',ca.code,'name',ca.name) END) END,\
'paymentAccount',CASE WHEN pa.id IS NULL THEN NULL ELSE jsonb_build_object('id',pa.id,'code',pa.code,'name',pa.name) END,\
'journalEntry',CASE WHEN j.id IS NULL THEN NULL ELSE (to_jsonb(j)-'tenant_id')||jsonb_build_object('tenantId',j.tenant_id::text,\
'totalDebit',j.\"totalDebit\"::text,'totalCredit',j.\"totalCredit\"::text) END))";
const EXP_JOINS: &str = "LEFT JOIN \"expense_categories\" c ON c.id=e.\"categoryId\" AND c.tenant_id=$1::uuid \
LEFT JOIN \"Account\" ca ON ca.id=c.\"accountId\" AND ca.tenant_id=$1::uuid \
LEFT JOIN \"Account\" pa ON pa.id=e.\"paymentAccountId\" AND pa.tenant_id=$1::uuid \
LEFT JOIN \"JournalEntry\" j ON j.id=e.\"journalEntryId\" AND j.tenant_id=$1::uuid";

async fn expense_row(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT {EXP_J} AS j FROM \"Expense\" e {EXP_JOINS} WHERE e.tenant_id=$1::uuid AND e.id=$2"
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(repo::db_err)?;
    Ok(row.map(|r| r.0))
}

pub async fn expenses_list(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ExpenseListQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    if let Some(c) = &q.category_id
        && Uuid::parse_str(c).is_err()
    {
        return Err(ApiError::bad(format!("Invalid categoryId: {c}")));
    }
    let (pg, per) = repo::page(&q.page, &q.per_page, 10);
    let (cat, from, to) = (
        q.category_id.clone(),
        q.from_date.clone(),
        q.to_date.clone(),
    );
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT {EXP_J} AS j, count(*) OVER() AS total FROM \"Expense\" e {EXP_JOINS} \
                 WHERE e.tenant_id=$1::uuid \
                 AND ($2::text IS NULL OR e.\"categoryId\"=$2) \
                 AND ($3::text IS NULL OR e.\"expenseDate\">=$3::timestamp) \
                 AND ($4::text IS NULL OR e.\"expenseDate\"<($4::date+1)::timestamp) \
                 ORDER BY e.\"expenseDate\" DESC, e.id DESC LIMIT $5 OFFSET $6"
            );
            let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(cat)
                .bind(from)
                .bind(to)
                .bind(per)
                .bind((pg - 1) * per)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let total = rows.first().map(|r| r.1).unwrap_or(0);
            Ok::<_, ApiError>(
                json!({"data":rows.into_iter().map(|r|r.0).collect::<Vec<_>>(),
                "meta":repo::meta(total,pg,per)}),
            )
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn expense_get(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            expense_row(conn, t, &id)
                .await?
                .ok_or_else(|| ApiError::not_found(format!("Expense with ID {id} not found")))
        })
    })
    .await?;
    Ok(Json(out))
}

/// Journal branch detection (Node pinned leg): accounting on +
/// category account + payment account. Returns true => 501.
async fn journal_branch(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
    category_id: &str,
    payment_account_id: &Option<String>,
) -> Result<bool, ApiError> {
    if payment_account_id.is_none() {
        return Ok(false);
    }
    let row: Option<(Option<String>, Option<Value>)> = sqlx::query_as(
        "SELECT c.\"accountId\", (SELECT ss.value FROM \"SystemSetting\" ss \
         WHERE ss.tenant_id=$1::uuid AND ss.key='accounting_enabled' LIMIT 1) \
         FROM \"expense_categories\" c WHERE c.tenant_id=$1::uuid AND c.id=$2",
    )
    .bind(t)
    .bind(category_id)
    .fetch_optional(conn)
    .await
    .map_err(repo::db_err)?;
    Ok(match row {
        Some((Some(_), Some(v))) => v == json!(true) || v == json!("true"),
        _ => false,
    })
}

pub async fn expense_create(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(d): Json<ExpenseDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let actor = user.map(|Extension(u)| u.user_id);
    let amount =
        repo::dec_text(&d.amount).ok_or_else(|| ApiError::bad("amount must be a valid decimal"))?;
    let amt = amount
        .parse::<rust_decimal::Decimal>()
        .map_err(|_| ApiError::bad("amount must be a valid decimal"))?;
    ecomate_domain::hr::validate_expense_amount(amt).map_err(|e| ApiError::bad(e.to_string()))?;
    let tax = repo::dec_text(&d.tax_amount);
    let category_id = d
        .category_id
        .clone()
        .ok_or_else(|| ApiError::bad("categoryId is required"))?;
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let cat: Option<(String,)> = sqlx::query_as(
                "SELECT id FROM \"expense_categories\" WHERE tenant_id=$1::uuid AND id=$2",
            )
            .bind(t)
            .bind(&category_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if cat.is_none() {
                return Err(ApiError::not_found(format!(
                    "Expense category {category_id} not found"
                )));
            }
            if let Some(pa) = &d.payment_account_id {
                let acct: Option<(String,)> = sqlx::query_as(
                    "SELECT type::text FROM \"Account\" WHERE tenant_id=$1::uuid AND id=$2",
                )
                .bind(t)
                .bind(pa)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                match acct {
                    None => {
                        return Err(ApiError::not_found(format!(
                            "Payment account {pa} not found"
                        )));
                    }
                    Some((ty,)) if ty != "asset" => {
                        return Err(ApiError::bad(
                            "Payment account must be an Asset-type account (Cash/Bank)",
                        ));
                    }
                    _ => {}
                }
            }
            if journal_branch(conn, t, &category_id, &d.payment_account_id).await? {
                return Err(ApiError::not_yet(
                    "expense journal-entry leg (accounting on)",
                ));
            }
            let new_id = repo::new_id();
            sqlx::query(
                "INSERT INTO \"Expense\" (tenant_id,id,description,\"categoryId\",amount,\
                 \"taxAmount\",\"expenseDate\",\"paymentMethod\",\"paymentAccountId\",\"referenceNo\",\
                 notes,\"receiptUrl\",\"createdBy\",\"createdAt\",\"updatedAt\") \
                 VALUES ($1::uuid,$2,$3,$4,$5::numeric,COALESCE($6::numeric,0),\
                 COALESCE($7::timestamp,now()),$8,$9,$10,$11,$12,$13,now(),now())",
            )
            .bind(t)
            .bind(&new_id)
            .bind(&d.description)
            .bind(&category_id)
            .bind(&amount)
            .bind(&tax)
            .bind(&d.expense_date)
            .bind(&d.payment_method)
            .bind(&d.payment_account_id)
            .bind(&d.reference_no)
            .bind(&d.notes)
            .bind(&d.receipt_url)
            .bind(&actor)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            expense_row(conn, t, &new_id)
                .await?
                .ok_or_else(|| ApiError::not_found("Expense not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn expense_update(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(d): Json<ExpenseDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let actor = user.map(|Extension(u)| u.user_id);
    let amount = repo::dec_text(&d.amount);
    let tax = repo::dec_text(&d.tax_amount);
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let existing = expense_row(conn, t, &id)
                .await?
                .ok_or_else(|| ApiError::not_found(format!("Expense with ID {id} not found")))?;
            // Journal recompute leg pinned in Node: refuse, never
            // silently skip journal rewrite.
            if existing["journalEntryId"].is_string()
                && (amount.is_some()
                    || tax.is_some()
                    || d.category_id.is_some()
                    || d.payment_account_id.is_some()
                    || d.expense_date.is_some())
            {
                return Err(ApiError::not_yet("expense journal recompute leg"));
            }
            sqlx::query(
                "UPDATE \"Expense\" SET description=COALESCE($3,description),\
                 \"categoryId\"=COALESCE($4,\"categoryId\"),\
                 amount=COALESCE($5::numeric,amount),\
                 \"taxAmount\"=COALESCE($6::numeric,\"taxAmount\"),\
                 \"expenseDate\"=COALESCE($7::timestamp,\"expenseDate\"),\
                 \"paymentMethod\"=COALESCE($8,\"paymentMethod\"),\
                 \"paymentAccountId\"=COALESCE($9,\"paymentAccountId\"),\
                 \"referenceNo\"=COALESCE($10,\"referenceNo\"),\
                 notes=COALESCE($11,notes),\"receiptUrl\"=COALESCE($12,\"receiptUrl\"),\
                 \"updatedBy\"=$13,\"updatedAt\"=now() \
                 WHERE tenant_id=$1::uuid AND id=$2",
            )
            .bind(t)
            .bind(&id)
            .bind(&d.description)
            .bind(&d.category_id)
            .bind(&amount)
            .bind(&tax)
            .bind(&d.expense_date)
            .bind(&d.payment_method)
            .bind(&d.payment_account_id)
            .bind(&d.reference_no)
            .bind(&d.notes)
            .bind(&d.receipt_url)
            .bind(&actor)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            expense_row(conn, t, &id)
                .await?
                .ok_or_else(|| ApiError::not_found("Expense not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn expense_delete(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let existing = expense_row(conn, t, &id)
                .await?
                .ok_or_else(|| ApiError::not_found(format!("Expense with ID {id} not found")))?;
            if let Some(jid) = existing["journalEntryId"].as_str() {
                sqlx::query(
                    "UPDATE \"Expense\" SET \"journalEntryId\"=NULL \
                     WHERE tenant_id=$1::uuid AND id=$2",
                )
                .bind(t)
                .bind(&id)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                sqlx::query(
                    "DELETE FROM \"JournalEntryLine\" WHERE tenant_id=$1::uuid AND \"entryId\"=$2",
                )
                .bind(t)
                .bind(jid)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                sqlx::query("DELETE FROM \"JournalEntry\" WHERE tenant_id=$1::uuid AND id=$2")
                    .bind(t)
                    .bind(jid)
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
            }
            sqlx::query("DELETE FROM \"Expense\" WHERE tenant_id=$1::uuid AND id=$2")
                .bind(t)
                .bind(&id)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(existing)
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn expenses_summary(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ExpenseListQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let (from, to) = (q.from_date.clone(), q.to_date.clone());
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(String, Option<String>, String, i64)> = sqlx::query_as(
                "SELECT e.\"categoryId\", c.name, COALESCE(sum(e.amount),0)::text, count(*) \
                 FROM \"Expense\" e LEFT JOIN \"expense_categories\" c \
                   ON c.id=e.\"categoryId\" AND c.tenant_id=$1::uuid \
                 WHERE e.tenant_id=$1::uuid \
                 AND ($2::text IS NULL OR e.\"expenseDate\">=$2::timestamp) \
                 AND ($3::text IS NULL OR e.\"expenseDate\"<($3::date+1)::timestamp) \
                 GROUP BY e.\"categoryId\", c.name ORDER BY 3 DESC",
            )
            .bind(t)
            .bind(from)
            .bind(to)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let mut total = rust_decimal::Decimal::ZERO;
            let cats: Vec<Value> = rows
                .into_iter()
                .map(|(cid, name, sum, count)| {
                    let amt: rust_decimal::Decimal = sum.parse().unwrap_or_default();
                    total += amt;
                    json!({"categoryId":cid,"categoryName":name,
                        "total":amt.to_string(),"count":count})
                })
                .collect();
            Ok::<_, ApiError>(json!({"categories":cats,"total":total.to_string()}))
        })
    })
    .await?;
    Ok(Json(out))
}
