//! Wave 10 accounting/payroll SQL tranche: accounts CRUD/tree,
//! financial periods, opening balances, salary structure reads,
//! payroll summary, payslip payments list, payslip list/detail.
//! Node evidence: accounts/financial-periods/opening-balances/
//! payroll drizzle repositories on main 69d487c. tenant_id binds
//! are Uuid (uuid oid); string binds that hit tenant_id carry
//! $n::uuid casts. Money ::text exact, never f64.

use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection, Row};
use uuid::Uuid;

use super::dto::ApiError;
use ecomate_core::error::HttpError;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "accounting query failed");
    ApiError(HttpError::internal())
}

fn conflict(msg: String) -> ApiError {
    ApiError(HttpError::conflict(msg))
}
fn bad(msg: &str) -> ApiError {
    ApiError(HttpError::bad_request(msg.to_string()))
}
fn not_found(msg: String) -> ApiError {
    ApiError::not_found_msg(msg)
}

/// Account JSON (Node ACCOUNT_SPEC, tenantId first).
pub(super) const ACCOUNT_JSON: &str = "jsonb_build_object(\
 'tenantId',a.tenant_id,'id',a.id,'code',a.code,'name',a.name,\
 'type',a.type::text,'parentId',a.\"parentId\",'description',a.description,\
 'isActive',a.\"isActive\",'isGroup',a.\"isGroup\",'isSystem',a.\"isSystem\",\
 'createdBy',a.\"createdBy\",'updatedBy',a.\"updatedBy\",\
 'createdAt',a.\"createdAt\",'updatedAt',a.\"updatedAt\")";

async fn account_children(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    accounts: Vec<Value>,
) -> Result<Vec<Value>, ApiError> {
    if accounts.is_empty() {
        return Ok(accounts);
    }
    let ids: Vec<String> = accounts
        .iter()
        .filter_map(|a| a.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    let sql = format!(
        "SELECT {ACCOUNT_JSON} AS j FROM \"Account\" a \
         WHERE a.tenant_id = $1::uuid AND a.\"parentId\" = ANY($2::text[]) \
         ORDER BY a.code ASC, a.id ASC"
    );
    let rows = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(&ids)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    let mut out = accounts;
    for acct in &mut out {
        let id = acct.get("id").and_then(Value::as_str).unwrap_or_default();
        let children: Vec<Value> = rows
            .iter()
            .map(|r| r.get::<Value, _>("j"))
            .filter(|c| c.get("parentId").and_then(Value::as_str) == Some(id))
            .collect();
        if let Value::Object(map) = acct {
            map.insert("children".into(), json!(children));
        }
    }
    Ok(out)
}

/// Seed/default payment account (cycle-17: tenant with no asset
/// leaf could not create an expense at all). Only when NO active
/// asset leaf exists: create system "Cash in Hand"
/// (code cash-in-hand, same code the gateway settlement ensure
/// uses). Idempotent; returns the default asset account id.
pub async fn ensure_default_asset_account(
    conn: &mut PgConnection,
    tenant_id: Uuid,
) -> Result<String, ApiError> {
    let existing: Option<(String,)> = sqlx::query_as(
        "SELECT id FROM \"Account\" WHERE tenant_id = $1::uuid \
         AND type::text = 'asset' AND \"isGroup\" = false \
         AND COALESCE(\"isActive\", true) = true \
         ORDER BY (code = 'cash-in-hand') DESC, code ASC, id ASC LIMIT 1",
    )
    .bind(tenant_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if let Some((id,)) = existing {
        return Ok(id);
    }
    sqlx::query(
        "INSERT INTO \"Account\" (tenant_id, id, code, name, type, \
         \"isGroup\", \"isActive\", \"isSystem\", \"createdAt\", \"updatedAt\") \
         VALUES ($1::uuid, gen_random_uuid(), 'cash-in-hand', 'Cash in Hand', \
         'asset'::\"AccountType\", false, true, true, \
         (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) \
         ON CONFLICT (tenant_id, code) DO NOTHING",
    )
    .bind(tenant_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    let (id,): (String,) = sqlx::query_as(
        "SELECT id FROM \"Account\" WHERE tenant_id = $1::uuid \
         AND code = 'cash-in-hand' LIMIT 1",
    )
    .bind(tenant_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(id)
}

/// Accounts list (optional type filter) with children, code ASC.
pub async fn list_accounts(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    type_filter: Option<&str>,
) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        "SELECT {ACCOUNT_JSON} AS j FROM \"Account\" a \
         WHERE a.tenant_id = $1::uuid \
         AND ($2::text IS NULL OR a.type::text = $2) \
         ORDER BY a.code ASC, a.id ASC"
    );
    let rows = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(type_filter)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    let accounts: Vec<Value> = rows.iter().map(|r| r.get("j")).collect();
    account_children(conn, tenant_id, accounts).await
}

/// Chart of accounts tree (type ASC, code ASC; orphans dropped,
/// Node service assembly verbatim).
pub async fn account_tree(
    conn: &mut PgConnection,
    tenant_id: Uuid,
) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        "SELECT {ACCOUNT_JSON} AS j FROM \"Account\" a \
         WHERE a.tenant_id = $1::uuid ORDER BY a.type ASC, a.code ASC, a.id ASC"
    );
    let rows = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    let all: Vec<Value> = rows.iter().map(|r| r.get("j")).collect();
    Ok(build_tree(&all))
}

/// Pure tree assembly (Node getChartOfAccounts).
pub fn build_tree(all: &[Value]) -> Vec<Value> {
    fn node(all: &[Value], acct: &Value, depth: usize) -> Value {
        let id = acct.get("id").and_then(Value::as_str).unwrap_or_default();
        let children: Vec<Value> = if depth > 64 {
            Vec::new()
        } else {
            all.iter()
                .filter(|c| c.get("parentId").and_then(Value::as_str) == Some(id))
                .map(|c| node(all, c, depth + 1))
                .collect()
        };
        let mut out = acct.clone();
        if let Value::Object(map) = &mut out {
            map.insert("children".into(), json!(children));
        }
        out
    }
    all.iter()
        .filter(|a| a.get("parentId").is_none_or(Value::is_null))
        .map(|a| node(all, a, 0))
        .collect()
}

/// One account with children.
pub async fn get_account(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT {ACCOUNT_JSON} AS j FROM \"Account\" a \
         WHERE a.tenant_id = $1::uuid AND a.id = $2 LIMIT 1"
    );
    let row = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    let Some(row) = row else { return Ok(None) };
    let mut with = account_children(conn, tenant_id, vec![row.get("j")]).await?;
    Ok(with.pop())
}

async fn assert_parent(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    parent_id: &str,
) -> Result<(), ApiError> {
    let row = sqlx::query(
        "SELECT a.\"isGroup\" AS g FROM \"Account\" a \
         WHERE a.tenant_id = $1::uuid AND a.id = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(parent_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(row) = row else {
        return Err(not_found(format!(
            "Parent account with ID {parent_id} not found"
        )));
    };
    if !row.get::<bool, _>("g") {
        return Err(bad("Parent account must be a group account"));
    }
    Ok(())
}

/// Create account input (Node CreateAccountDto).
pub struct AccountInput<'a> {
    pub code: Option<&'a str>,
    pub name: Option<&'a str>,
    pub account_type: Option<&'a str>,
    pub parent_id: Option<Option<&'a str>>,
    pub description: Option<Option<&'a str>>,
    pub is_active: Option<bool>,
    pub is_group: Option<bool>,
}

/// Create account: code conflict + parent guards + insert, one tx
/// (caller wraps with_tenant).
pub async fn create_account(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    input: &AccountInput<'_>,
    created_by: Option<&str>,
) -> Result<Value, ApiError> {
    let code = input.code.unwrap_or_default();
    let existing: Option<i64> = sqlx::query_scalar(
        "SELECT 1::bigint FROM \"Account\" a WHERE a.tenant_id = $1::uuid AND a.code = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(code)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if existing.is_some() {
        return Err(conflict(format!("Account with code {code} already exists")));
    }
    let parent_id = input.parent_id.flatten();
    if let Some(parent) = parent_id.filter(|p| !p.is_empty()) {
        assert_parent(conn, tenant_id, parent).await?;
    }
    let id = Uuid::new_v4().to_string();
    let sql = format!(
        "INSERT INTO \"Account\" AS a (tenant_id,id,code,name,type,\"parentId\",description,\
         \"isActive\",\"isGroup\",\"isSystem\",\"createdBy\",\"updatedBy\",\"createdAt\",\"updatedAt\") \
         VALUES ($1::uuid,$2,$3,$4,$5::\"AccountType\",$6,$7,$8,$9,false,$10,NULL,\
         (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC')) RETURNING {ACCOUNT_JSON} AS j"
    );
    let row = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(&id)
        .bind(code)
        .bind(input.name.unwrap_or_default())
        .bind(input.account_type.unwrap_or_default())
        .bind(parent_id)
        .bind(input.description.flatten())
        .bind(input.is_active.unwrap_or(true))
        .bind(input.is_group.unwrap_or(false))
        .bind(created_by)
        .fetch_one(&mut *conn)
        .await
        .map_err(|e| map_pg(e, "Account"))?;
    let mut acct: Value = row.get("j");
    if let Value::Object(map) = &mut acct {
        map.insert("children".into(), json!([]));
    }
    Ok(acct)
}

/// Update account: load, code conflict, parent/cycle guards, update.
pub async fn update_account(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
    input: &AccountInput<'_>,
) -> Result<Value, ApiError> {
    let current = get_account(conn, tenant_id, id)
        .await?
        .ok_or_else(|| not_found(format!("Account with ID {id} not found")))?;
    if let Some(code) = input.code
        && !code.is_empty()
        && current.get("code").and_then(Value::as_str) != Some(code)
    {
        let existing: Option<i64> = sqlx::query_scalar(
            "SELECT 1::bigint FROM \"Account\" a WHERE a.tenant_id = $1::uuid AND a.code = $2 LIMIT 1",
        )
        .bind(tenant_id)
        .bind(code)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        if existing.is_some() {
            return Err(conflict(format!("Account with code {code} already exists")));
        }
    }
    if let Some(parent_opt) = input.parent_id {
        if parent_opt == Some(id) {
            return Err(bad("Account cannot be its own parent"));
        }
        if let Some(parent) = parent_opt.filter(|p| !p.is_empty()) {
            assert_parent(conn, tenant_id, parent).await?;
            // Cycle walk (Node ancestor loop).
            let mut cursor = Some(parent.to_string());
            let mut hops = 0;
            while let Some(cur) = cursor {
                if cur == id {
                    return Err(bad(
                        "Cannot set parent to a descendant account (cycle detected)",
                    ));
                }
                hops += 1;
                if hops > 256 {
                    break;
                }
                cursor = sqlx::query_scalar::<_, Option<String>>(
                    "SELECT a.\"parentId\" FROM \"Account\" a \
                     WHERE a.tenant_id = $1::uuid AND a.id = $2 LIMIT 1",
                )
                .bind(tenant_id)
                .bind(&cur)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_err)?
                .flatten();
            }
        }
    }
    // COALESCE update: absent keeps current (explicit null for
    // parentId/description clears via sentinel flags).
    let sql = format!(
        "UPDATE \"Account\" AS a SET \
         code = COALESCE($3, a.code), name = COALESCE($4, a.name), \
         type = COALESCE($5::\"AccountType\", a.type), \
         \"parentId\" = CASE WHEN $6 THEN $7 ELSE a.\"parentId\" END, \
         description = CASE WHEN $8 THEN $9 ELSE a.description END, \
         \"isActive\" = COALESCE($10, a.\"isActive\"), \
         \"isGroup\" = COALESCE($11, a.\"isGroup\"), \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE a.tenant_id = $1::uuid AND a.id = $2 RETURNING {ACCOUNT_JSON} AS j"
    );
    let row = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .bind(input.code)
        .bind(input.name)
        .bind(input.account_type)
        .bind(input.parent_id.is_some())
        .bind(input.parent_id.flatten())
        .bind(input.description.is_some())
        .bind(input.description.flatten())
        .bind(input.is_active)
        .bind(input.is_group)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|e| map_pg(e, "Account"))?;
    let row = row.ok_or_else(|| not_found(format!("Account with ID {id} not found")))?;
    let mut with = account_children(conn, tenant_id, vec![row.get("j")]).await?;
    Ok(with.pop().unwrap_or_else(|| json!({})))
}

/// Delete account with Node guards (system/children/journal/gateway).
pub async fn delete_account(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
) -> Result<Value, ApiError> {
    let current = get_account(conn, tenant_id, id)
        .await?
        .ok_or_else(|| not_found(format!("Account with ID {id} not found")))?;
    if current.get("isSystem").and_then(Value::as_bool) == Some(true) {
        return Err(bad(
            "System accounts cannot be deleted. Deactivate the account instead.",
        ));
    }
    for (table, col, msg) in [
        (
            "Account",
            "\"parentId\"",
            "Cannot delete account with children",
        ),
        (
            "JournalEntryLine",
            "\"accountId\"",
            "Account has journal entries and cannot be deleted. Deactivate it instead.",
        ),
        (
            "PaymentGateway",
            "\"accountId\"",
            "Account is a gateway settlement account. Change the gateway mapping first.",
        ),
    ] {
        let sql = format!(
            "SELECT count(*)::bigint FROM \"{table}\" t WHERE t.tenant_id = $1::uuid AND t.{col} = $2"
        );
        let count: i64 = sqlx::query_scalar(AssertSqlSafe(sql.as_str()))
            .bind(tenant_id)
            .bind(id)
            .fetch_one(&mut *conn)
            .await
            .map_err(db_err)?;
        if count > 0 {
            return Err(bad(msg));
        }
    }
    let sql = format!(
        "DELETE FROM \"Account\" AS a WHERE a.tenant_id = $1::uuid AND a.id = $2 \
         RETURNING {ACCOUNT_JSON} AS j"
    );
    let row = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|e| map_pg(e, "Account"))?;
    let row = row.ok_or_else(|| not_found(format!("Account with ID {id} not found")))?;
    Ok(row.get("j"))
}

fn map_pg(e: sqlx::Error, what: &str) -> ApiError {
    if let sqlx::Error::Database(db) = &e {
        match db.code().as_deref() {
            Some("23505") => {
                return ApiError(HttpError::coded_db(
                    "P2002",
                    &format!("Unique constraint failed ({what})"),
                ));
            }
            Some("23503") => {
                return ApiError(HttpError::coded_db(
                    "P2003",
                    &format!("Foreign key constraint failed ({what})"),
                ));
            }
            _ => {}
        }
    }
    db_err(e)
}

/// Financial period JSON.
pub(super) const PERIOD_JSON: &str = "jsonb_build_object(\
 'tenantId',p.tenant_id,'id',p.id,'name',p.name,'startDate',p.\"startDate\",\
 'endDate',p.\"endDate\",'isClosed',p.\"isClosed\",'createdAt',p.\"createdAt\",\
 'updatedAt',p.\"updatedAt\")";

/// Periods list, startDate DESC.
pub async fn list_periods(
    conn: &mut PgConnection,
    tenant_id: Uuid,
) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        "SELECT {PERIOD_JSON} AS j FROM \"FinancialPeriod\" p \
         WHERE p.tenant_id = $1::uuid ORDER BY p.\"startDate\" DESC, p.id ASC"
    );
    let rows = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(rows.iter().map(|r| r.get("j")).collect())
}

/// One period.
pub async fn get_period_row(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT {PERIOD_JSON} AS j FROM \"FinancialPeriod\" p \
         WHERE p.tenant_id = $1::uuid AND p.id = $2 LIMIT 1"
    );
    let row = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| r.get("j")))
}

/// Create period: overlap pre-read + insert (Node order/messages).
pub async fn create_period(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    name: &str,
    start_iso: &str,
    end_iso: &str,
) -> Result<Value, ApiError> {
    let overlapping: Option<i64> = sqlx::query_scalar(
        "SELECT 1::bigint FROM \"FinancialPeriod\" p WHERE p.tenant_id = $1::uuid \
         AND p.\"startDate\" <= ($2::timestamptz AT TIME ZONE 'UTC') \
         AND p.\"endDate\" >= ($3::timestamptz AT TIME ZONE 'UTC') LIMIT 1",
    )
    .bind(tenant_id)
    .bind(end_iso)
    .bind(start_iso)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if overlapping.is_some() {
        return Err(conflict(
            "A financial period already exists for this date range".into(),
        ));
    }
    let sql = format!(
        "INSERT INTO \"FinancialPeriod\" AS p \
         (tenant_id,id,name,\"startDate\",\"endDate\",\"isClosed\",\"createdAt\",\"updatedAt\") \
         VALUES ($1::uuid,$2,$3,($4::timestamptz AT TIME ZONE 'UTC'),\
         ($5::timestamptz AT TIME ZONE 'UTC'),false,\
         (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC')) RETURNING {PERIOD_JSON} AS j"
    );
    let row = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(Uuid::new_v4().to_string())
        .bind(name)
        .bind(start_iso)
        .bind(end_iso)
        .fetch_one(&mut *conn)
        .await
        .map_err(|e| map_pg(e, "FinancialPeriod tenant/start/end"))?;
    Ok(row.get("j"))
}

/// Close/open period flip with Node guards.
pub async fn flip_period(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
    close: bool,
) -> Result<Value, ApiError> {
    let period = get_period_row(conn, tenant_id, id)
        .await?
        .ok_or_else(|| not_found(format!("Financial period with ID {id} not found")))?;
    let is_closed = period.get("isClosed").and_then(Value::as_bool) == Some(true);
    if close && is_closed {
        return Err(bad("Financial period is already closed"));
    }
    if !close && !is_closed {
        return Err(bad("Financial period is already open"));
    }
    if close {
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*)::bigint FROM \"JournalEntry\" j \
             WHERE j.tenant_id = $1::uuid AND j.\"periodId\"::text = $2",
        )
        .bind(tenant_id)
        .bind(id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
        if count == 0 {
            return Err(bad(
                "Cannot close a financial period with no journal entries",
            ));
        }
    }
    let sql = format!(
        "UPDATE \"FinancialPeriod\" AS p SET \"isClosed\" = $3, \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE p.tenant_id = $1::uuid AND p.id = $2 RETURNING {PERIOD_JSON} AS j"
    );
    let row = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .bind(close)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    let row = row.ok_or_else(|| not_found(format!("Financial period with ID {id} not found")))?;
    Ok(row.get("j"))
}

/// Opening balances for a period + account summary. Money ::text.
pub async fn opening_balances(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    period_id: &str,
) -> Result<Vec<Value>, ApiError> {
    let rows = sqlx::query(
        "SELECT jsonb_build_object('tenantId',b.tenant_id,'id',b.id,\
         'accountId',b.\"accountId\",'periodId',b.\"periodId\",\
         'debit',b.debit::text,'credit',b.credit::text,\
         'createdAt',b.\"createdAt\",'updatedAt',b.\"updatedAt\",\
         'account',CASE WHEN a.id IS NULL THEN NULL ELSE \
           jsonb_build_object('id',a.id,'name',a.name,'code',a.code) END) AS j \
         FROM \"OpeningBalance\" b \
         LEFT JOIN \"Account\" a ON a.id = b.\"accountId\" AND a.tenant_id = $1::uuid \
         WHERE b.tenant_id = $1::uuid AND b.\"periodId\" = $2 ORDER BY b.id ASC",
    )
    .bind(tenant_id)
    .bind(period_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(rows.iter().map(|r| r.get("j")).collect())
}

/// Set opening balance upsert (money tx; HALF_UP 2dp done by caller).
pub async fn set_opening_balance(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    account_id: &str,
    period_id: &str,
    debit: Decimal,
    credit: Decimal,
) -> Result<Value, ApiError> {
    let acct: Option<i64> = sqlx::query_scalar(
        "SELECT 1::bigint FROM \"Account\" WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(account_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if acct.is_none() {
        return Err(not_found(format!("Account with ID {account_id} not found")));
    }
    let period = sqlx::query(
        "SELECT \"isClosed\" AS c FROM \"FinancialPeriod\" \
         WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(period_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(period) = period else {
        return Err(not_found(format!(
            "Financial period with ID {period_id} not found"
        )));
    };
    if period.get::<bool, _>("c") {
        return Err(bad("Cannot modify opening balances for a closed period"));
    }
    let row = sqlx::query(
        "INSERT INTO \"OpeningBalance\" AS b \
         (tenant_id,id,\"accountId\",\"periodId\",debit,credit,\"createdAt\",\"updatedAt\") \
         VALUES ($1::uuid,$2,$3,$4,$5::numeric,$6::numeric,\
         (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC')) \
         ON CONFLICT (\"accountId\",\"periodId\") DO UPDATE SET \
         debit = EXCLUDED.debit, credit = EXCLUDED.credit, \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE b.tenant_id = $1::uuid \
         RETURNING jsonb_build_object('tenantId',b.tenant_id,'id',b.id,\
         'accountId',b.\"accountId\",'periodId',b.\"periodId\",\
         'debit',b.debit::text,'credit',b.credit::text,\
         'createdAt',b.\"createdAt\",'updatedAt',b.\"updatedAt\") AS j",
    )
    .bind(tenant_id)
    .bind(Uuid::new_v4().to_string())
    .bind(account_id)
    .bind(period_id)
    .bind(debit.to_string())
    .bind(credit.to_string())
    .fetch_optional(&mut *conn)
    .await
    .map_err(|e| map_pg(e, "OpeningBalance"))?;
    let row = row.ok_or_else(|| {
        ApiError(HttpError::coded_db(
            "P2002",
            "Unique constraint failed on the fields: (`accountId`,`periodId`)",
        ))
    })?;
    Ok(row.get("j"))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn tree_drops_orphans_and_nests() {
        let all = vec![
            json!({"id":"1","parentId":null,"code":"1000"}),
            json!({"id":"2","parentId":"1","code":"1100"}),
            json!({"id":"3","parentId":"missing","code":"1200"}),
        ];
        let tree = build_tree(&all);
        assert_eq!(tree.len(), 1);
        assert_eq!(tree[0]["children"].as_array().unwrap().len(), 1);
        assert_eq!(tree[0]["children"][0]["id"], "2");
    }
}
