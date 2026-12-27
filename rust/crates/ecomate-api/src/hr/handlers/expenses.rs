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

/// Journal branch (Node createPrisma): accounting_enabled +
/// category account + payment account -> category account id.
async fn journal_branch(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
    category_id: &str,
    payment_account_id: &Option<String>,
) -> Result<Option<String>, ApiError> {
    if payment_account_id.is_none() {
        return Ok(None);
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
        Some((Some(acct), Some(v))) if v == json!(true) || v == json!("true") => Some(acct),
        _ => None,
    })
}

fn dec_of(v: &Value) -> rust_decimal::Decimal {
    match v {
        Value::String(s) => s.parse().unwrap_or_default(),
        Value::Number(n) => n.to_string().parse().unwrap_or_default(),
        _ => rust_decimal::Decimal::ZERO,
    }
}

/// Dhaka YYMMDD for the EXP-JE counter (Node dhakaDateParts).
fn dhaka_yymmdd(expense_date: Option<&str>) -> String {
    let dt = expense_date
        .and_then(|d| {
            time::OffsetDateTime::parse(d, &time::format_description::well_known::Rfc3339).ok()
        })
        .map(|d| d + time::Duration::hours(6))
        .unwrap_or_else(|| time::OffsetDateTime::now_utc() + time::Duration::hours(6));
    // Date-only input: wall date is the Dhaka day (no shift).
    if let Some(d) = expense_date.filter(|d| d.len() == 10) {
        return format!("{}{}{}", &d[2..4], &d[5..7], &d[8..10]);
    }
    format!(
        "{:02}{:02}{:02}",
        dt.year() % 100,
        dt.month() as u8,
        dt.day()
    )
}

/// Node createExpenseJournalEntry: Dr category account / Cr
/// payment account for amount+tax, EXP-JE counter, referenceNo =
/// expense id. No covering period = Node pre-check 400 (the
/// journal branch is only entered when accounting is on).
#[allow(clippy::too_many_arguments)]
async fn create_expense_journal(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
    expense_id: &str,
    total: rust_decimal::Decimal,
    expense_date: Option<&str>,
    description: &str,
    expense_account_id: &str,
    payment_account_id: &str,
    actor: &Option<String>,
) -> Result<(), ApiError> {
    let period: Option<(String,)> = sqlx::query_as(
        "SELECT id FROM \"FinancialPeriod\" WHERE tenant_id=$1::uuid \
         AND \"startDate\" <= COALESCE($2::timestamp, now()) \
         AND \"endDate\" >= COALESCE($2::timestamp, now()) \
         ORDER BY \"startDate\" DESC LIMIT 1",
    )
    .bind(t)
    .bind(expense_date)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let Some((period_id,)) = period else {
        return Err(ApiError::bad(
            "No open financial period covers this expense date. Create a financial period in Chart of Accounts first.",
        ));
    };
    let date_str = dhaka_yymmdd(expense_date);
    let (counter_date, seq): (String, i64) = sqlx::query_as(
        "INSERT INTO \"OrderCounter\" (tenant_id,date,family,seq) \
         VALUES ($1::uuid,$2,'EXP-JE',1) \
         ON CONFLICT (tenant_id,date,family) \
         DO UPDATE SET seq=\"OrderCounter\".seq+1 RETURNING date,seq",
    )
    .bind(t)
    .bind(&date_str)
    .fetch_one(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let total_text = total.normalize().to_string();
    let entry_id: String = sqlx::query_scalar(
        "INSERT INTO \"JournalEntry\" (tenant_id,id,\"entryNo\",\"periodId\",\
         \"entryDate\",description,\"totalDebit\",\"totalCredit\",\"isOpening\",\
         \"referenceNo\",\"createdBy\",\"createdAt\",\"updatedAt\") \
         VALUES ($1::uuid,gen_random_uuid(),$2,$3,\
         COALESCE($4::timestamp,now()),$5,$6::numeric,$6::numeric,false,$7,$8,now(),now()) \
         RETURNING id",
    )
    .bind(t)
    .bind(format!("EXP-JE-{counter_date}-{seq:04}"))
    .bind(&period_id)
    .bind(expense_date)
    .bind(format!("Expense: {description}"))
    .bind(&total_text)
    .bind(expense_id)
    .bind(actor)
    .fetch_one(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    for (account_id, debit, credit, line_desc) in [
        (expense_account_id, total_text.as_str(), "0", description),
        (
            payment_account_id,
            "0",
            total_text.as_str(),
            "Payment via account",
        ),
    ] {
        sqlx::query(
            "INSERT INTO \"JournalEntryLine\" (tenant_id,id,\"entryId\",\
             \"accountId\",debit,credit,description,\"createdAt\",\"updatedAt\") \
             VALUES ($1::uuid,gen_random_uuid(),$2,$3,$4::numeric,$5::numeric,$6,now(),now())",
        )
        .bind(t)
        .bind(&entry_id)
        .bind(account_id)
        .bind(debit)
        .bind(credit)
        .bind(line_desc)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    }
    sqlx::query(
        "UPDATE \"Expense\" SET \"journalEntryId\"=$3 \
         WHERE tenant_id=$1::uuid AND id=$2",
    )
    .bind(t)
    .bind(expense_id)
    .bind(&entry_id)
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(())
}

/// Default payment account when the form sends none (cycle-17:
/// no asset accounts = expense creation impossible). Existing
/// asset leaf first (cash-in-hand preferred), else seed it.
async fn default_payment_account(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
) -> Result<String, ApiError> {
    let existing: Option<(String,)> = sqlx::query_as(
        "SELECT id FROM \"Account\" WHERE tenant_id=$1::uuid \
         AND type::text='asset' AND \"isGroup\"=false \
         AND COALESCE(\"isActive\",true)=true \
         ORDER BY (code='cash-in-hand') DESC, code ASC, id ASC LIMIT 1",
    )
    .bind(t)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    if let Some((id,)) = existing {
        return Ok(id);
    }
    sqlx::query(
        "INSERT INTO \"Account\" (tenant_id,id,code,name,type,\"isGroup\",\
         \"isActive\",\"isSystem\",\"createdAt\",\"updatedAt\") \
         VALUES ($1::uuid,gen_random_uuid(),'cash-in-hand','Cash in Hand',\
         'asset'::\"AccountType\",false,true,true,\
         (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC')) \
         ON CONFLICT (tenant_id,code) DO NOTHING",
    )
    .bind(t)
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let (id,): (String,) = sqlx::query_as(
        "SELECT id FROM \"Account\" WHERE tenant_id=$1::uuid \
         AND code='cash-in-hand' LIMIT 1",
    )
    .bind(t)
    .fetch_one(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(id)
}

pub async fn expense_create(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(mut d): Json<ExpenseDto>,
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
    if tax
        .as_deref()
        .and_then(|x| x.parse::<rust_decimal::Decimal>().ok())
        .is_some_and(|x| x < rust_decimal::Decimal::ZERO)
    {
        return Err(ApiError::bad("taxAmount cannot be negative"));
    }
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
            if d.payment_account_id
                .as_deref()
                .is_none_or(|v| v.trim().is_empty())
            {
                d.payment_account_id = Some(default_payment_account(conn, t).await?);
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
            let journal_account =
                journal_branch(conn, t, &category_id, &d.payment_account_id).await?;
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
            if let (Some(expense_account), Some(payment_account)) =
                (&journal_account, &d.payment_account_id)
            {
                let tax_amt = tax
                    .as_deref()
                    .and_then(|x| x.parse::<rust_decimal::Decimal>().ok())
                    .unwrap_or_default();
                create_expense_journal(
                    conn,
                    t,
                    &new_id,
                    amt + tax_amt,
                    d.expense_date.as_deref(),
                    d.description.as_deref().unwrap_or_default(),
                    expense_account,
                    payment_account,
                    &actor,
                )
                .await?;
            }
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
            // Journal recompute (Node updatePrisma): journaled
            // expense + amount/tax/category/payment/date actually
            // changed -> rewrite entry totals + dr/cr lines in
            // place, same tx. No category account / payment
            // account = Node leaves the entry untouched.
            if let Some(journal_id) = existing["journalEntryId"].as_str() {
                let amount_changed = amount
                    .as_deref()
                    .and_then(|a| a.parse::<rust_decimal::Decimal>().ok())
                    .is_some_and(|a| a != dec_of(&existing["amount"]));
                let tax_changed = tax
                    .as_deref()
                    .and_then(|a| a.parse::<rust_decimal::Decimal>().ok())
                    .is_some_and(|a| a != dec_of(&existing["taxAmount"]));
                let category_changed = d
                    .category_id
                    .as_deref()
                    .is_some_and(|c| Some(c) != existing["categoryId"].as_str());
                let payment_changed = d
                    .payment_account_id
                    .as_deref()
                    .is_some_and(|c| Some(c) != existing["paymentAccountId"].as_str());
                let date_changed = d.expense_date.as_deref().is_some_and(|dt| {
                    existing["expenseDate"]
                        .as_str()
                        .is_none_or(|cur| !cur.starts_with(&dt[..dt.len().min(10)]))
                });
                if amount_changed
                    || tax_changed
                    || category_changed
                    || payment_changed
                    || date_changed
                {
                    let new_amount = amount
                        .as_deref()
                        .and_then(|a| a.parse::<rust_decimal::Decimal>().ok())
                        .unwrap_or_else(|| dec_of(&existing["amount"]));
                    let new_tax = tax
                        .as_deref()
                        .and_then(|a| a.parse::<rust_decimal::Decimal>().ok())
                        .unwrap_or_else(|| dec_of(&existing["taxAmount"]));
                    let total = (new_amount + new_tax).normalize().to_string();
                    let category_id = d
                        .category_id
                        .clone()
                        .or_else(|| existing["categoryId"].as_str().map(str::to_string));
                    let payment_account = d
                        .payment_account_id
                        .clone()
                        .or_else(|| existing["paymentAccountId"].as_str().map(str::to_string));
                    let cat_account: Option<Option<String>> = match &category_id {
                        Some(cid) => sqlx::query_scalar(
                            "SELECT \"accountId\" FROM \"expense_categories\" \
                             WHERE tenant_id=$1::uuid AND id=$2",
                        )
                        .bind(t)
                        .bind(cid)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(repo::db_err)?,
                        None => None,
                    };
                    if let (Some(Some(cat_account)), Some(payment_account)) =
                        (cat_account, payment_account)
                    {
                        sqlx::query(
                            "UPDATE \"JournalEntry\" SET \
                             \"totalDebit\"=$3::numeric,\"totalCredit\"=$3::numeric,\
                             description=COALESCE($4,description),\
                             \"entryDate\"=COALESCE($5::timestamp,\"entryDate\"),\
                             \"updatedBy\"=$6,\"updatedAt\"=now() \
                             WHERE tenant_id=$1::uuid AND id=$2",
                        )
                        .bind(t)
                        .bind(journal_id)
                        .bind(&total)
                        .bind(
                            d.description
                                .as_ref()
                                .map(|desc| format!("Expense: {desc}")),
                        )
                        .bind(if date_changed {
                            d.expense_date.as_deref()
                        } else {
                            None
                        })
                        .bind(&actor)
                        .execute(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                        // Lines by debit/credit nature (Node).
                        let lines: Vec<(String, String, String)> = sqlx::query_as(
                            "SELECT id,debit::text,credit::text \
                             FROM \"JournalEntryLine\" \
                             WHERE tenant_id=$1::uuid AND \"entryId\"=$2",
                        )
                        .bind(t)
                        .bind(journal_id)
                        .fetch_all(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                        for (line_id, debit, credit) in &lines {
                            let is_dr = debit
                                .parse::<rust_decimal::Decimal>()
                                .is_ok_and(|v| v > rust_decimal::Decimal::ZERO);
                            let is_cr = credit
                                .parse::<rust_decimal::Decimal>()
                                .is_ok_and(|v| v > rust_decimal::Decimal::ZERO);
                            if is_dr {
                                sqlx::query(
                                    "UPDATE \"JournalEntryLine\" SET \
                                     debit=$3::numeric,credit=0,\"accountId\"=$4 \
                                     WHERE tenant_id=$1::uuid AND id=$2",
                                )
                                .bind(t)
                                .bind(line_id)
                                .bind(&total)
                                .bind(&cat_account)
                                .execute(&mut *conn)
                                .await
                                .map_err(repo::db_err)?;
                            } else if is_cr {
                                sqlx::query(
                                    "UPDATE \"JournalEntryLine\" SET \
                                     credit=$3::numeric,debit=0,\"accountId\"=$4 \
                                     WHERE tenant_id=$1::uuid AND id=$2",
                                )
                                .bind(t)
                                .bind(line_id)
                                .bind(&total)
                                .bind(&payment_account)
                                .execute(&mut *conn)
                                .await
                                .map_err(repo::db_err)?;
                            }
                        }
                    }
                }
            }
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
