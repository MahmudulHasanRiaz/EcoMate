//! Expense reads. Node: `business-analytics-drizzle.repository.ts`
//! expenseRows / expenseCategoriesFiltered / expenseList.
//! Narrow: categoryId, category.expenseKind, description ILIKE
//! (search also narrows categories by name in the categories read).
use rust_decimal::Decimal;
use sqlx::{AssertSqlSafe, PgConnection};
use uuid::Uuid;

use super::dto::{ApiError, FilterQuery};
use super::repo::{count_text, dec, epoch_ms, text, ts};

pub struct ExpenseRow {
    pub amount: Decimal,
    pub tax_amount: Decimal,
    pub expense_date_ms: i64,
    pub category_id: String,
    pub category_name: String,
    pub expense_kind: String,
}

/// Escape LIKE wildcards (Node repo `escapeLike`).
fn like_pattern(search: &str) -> String {
    let mut out = String::from("%");
    for c in search.chars() {
        if matches!(c, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('%');
    out
}

/// Rows in [start_ms, end_ms] with the expense narrow applied.
/// Binds: $1 tenant, $2 start, $3 end, $4 categoryId, $5 kind,
/// $6 description pattern (all nullable = unfiltered).
pub async fn expense_rows(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    q: &FilterQuery,
    start_ms: i64,
    end_ms: i64,
) -> Result<Vec<ExpenseRow>, ApiError> {
    let rows = sqlx::query(AssertSqlSafe(format!(
        "SELECT e.amount::text AS amount, e.\"taxAmount\"::text AS \"taxAmount\", \
         {} AS \"expenseDateMs\", cat.id AS \"catId\", cat.name AS \"catName\", \
         cat.\"expenseKind\" AS \"catKind\" \
         FROM \"Expense\" e JOIN \"expense_categories\" cat \
         ON cat.id = e.\"categoryId\" AND cat.tenant_id = $1::uuid \
         WHERE e.tenant_id = $1::uuid \
         AND e.\"expenseDate\" >= ($2::timestamptz AT TIME ZONE 'UTC') \
         AND e.\"expenseDate\" <= ($3::timestamptz AT TIME ZONE 'UTC') \
         AND ($4::text IS NULL OR e.\"categoryId\" = $4) \
         AND ($5::text IS NULL OR cat.\"expenseKind\" = $5) \
         AND ($6::text IS NULL OR e.description ILIKE $6)",
        epoch_ms("e.\"expenseDate\"")
    )))
    .bind(tenant_id)
    .bind(ts(start_ms))
    .bind(ts(end_ms))
    .bind(q.expense_category_id.clone())
    .bind(q.expense_kind.clone())
    .bind(q.search.as_deref().map(like_pattern))
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .iter()
        .map(|r| ExpenseRow {
            amount: dec(r, "amount"),
            tax_amount: dec(r, "taxAmount"),
            expense_date_ms: super::repo::int(r, "expenseDateMs"),
            category_id: text(r, "catId").unwrap_or_default(),
            category_name: text(r, "catName").unwrap_or_default(),
            expense_kind: text(r, "catKind").unwrap_or_default(),
        })
        .collect())
}

pub struct ExpenseCategory {
    pub id: String,
    pub name: String,
    pub expense_kind: String,
}

/// Node `expenseCategoriesFiltered`: id/kind exact, search on name.
pub async fn expense_categories(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    q: &FilterQuery,
) -> Result<Vec<ExpenseCategory>, ApiError> {
    let rows = sqlx::query(
        "SELECT cat.id, cat.name, cat.\"expenseKind\" AS kind \
         FROM \"expense_categories\" cat WHERE cat.tenant_id = $1::uuid \
         AND ($2::text IS NULL OR cat.id = $2) \
         AND ($3::text IS NULL OR cat.\"expenseKind\" = $3) \
         AND ($4::text IS NULL OR cat.name ILIKE $4)",
    )
    .bind(tenant_id)
    .bind(q.expense_category_id.clone())
    .bind(q.expense_kind.clone())
    .bind(q.search.as_deref().map(like_pattern))
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .iter()
        .map(|r| ExpenseCategory {
            id: text(r, "id").unwrap_or_default(),
            name: text(r, "name").unwrap_or_default(),
            expense_kind: text(r, "kind").unwrap_or_default(),
        })
        .collect())
}

pub struct ExpenseListRow {
    pub id: String,
    pub description: String,
    pub amount: Decimal,
    pub tax_amount: Decimal,
    pub expense_date_ms: i64,
    pub reference_no: Option<String>,
    pub category_id: String,
    pub category_name: String,
    pub expense_kind: String,
}

/// Node `expenseList`: count + page, sort total->amount /
/// name->description / else expenseDate, tie-break id ASC.
#[allow(clippy::too_many_arguments)]
pub async fn expense_list(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    q: &FilterQuery,
    start_ms: i64,
    end_ms: i64,
    sort: &str,
    dir: &str,
    skip: i64,
    take: i64,
) -> Result<(i64, Vec<ExpenseListRow>), ApiError> {
    let where_sql = "e.tenant_id = $1::uuid \
        AND e.\"expenseDate\" >= ($2::timestamptz AT TIME ZONE 'UTC') \
        AND e.\"expenseDate\" <= ($3::timestamptz AT TIME ZONE 'UTC') \
        AND ($4::text IS NULL OR e.\"categoryId\" = $4) \
        AND ($5::text IS NULL OR cat.\"expenseKind\" = $5) \
        AND ($6::text IS NULL OR e.description ILIKE $6)";
    macro_rules! bind_all {
        ($query:expr) => {
            $query
                .bind(tenant_id)
                .bind(ts(start_ms))
                .bind(ts(end_ms))
                .bind(q.expense_category_id.clone())
                .bind(q.expense_kind.clone())
                .bind(q.search.as_deref().map(like_pattern))
        };
    }
    let count = bind_all!(sqlx::query(AssertSqlSafe(format!(
        "SELECT COUNT(*)::text AS count FROM \"Expense\" e \
         JOIN \"expense_categories\" cat ON cat.id = e.\"categoryId\" \
         AND cat.tenant_id = $1::uuid WHERE {where_sql}"
    ))))
    .fetch_one(&mut *conn)
    .await?;
    let sort_col = match sort {
        "total" => "e.amount",
        "name" => "e.description",
        _ => "e.\"expenseDate\"",
    };
    let sort_dir = if dir == "asc" { "ASC" } else { "DESC" };
    let rows = bind_all!(sqlx::query(AssertSqlSafe(format!(
        "SELECT e.id, e.description, e.amount::text AS amount, \
         e.\"taxAmount\"::text AS \"taxAmount\", {} AS \"expenseDateMs\", \
         e.\"referenceNo\" AS \"referenceNo\", cat.id AS \"catId\", \
         cat.name AS \"catName\", cat.\"expenseKind\" AS \"catKind\" \
         FROM \"Expense\" e JOIN \"expense_categories\" cat \
         ON cat.id = e.\"categoryId\" AND cat.tenant_id = $1::uuid \
         WHERE {where_sql} ORDER BY {sort_col} {sort_dir}, e.id ASC \
         LIMIT $7 OFFSET $8",
        epoch_ms("e.\"expenseDate\"")
    ))))
    .bind(take)
    .bind(skip)
    .fetch_all(&mut *conn)
    .await?;
    Ok((
        count_text(&count, "count"),
        rows.iter()
            .map(|r| ExpenseListRow {
                id: text(r, "id").unwrap_or_default(),
                description: text(r, "description").unwrap_or_default(),
                amount: dec(r, "amount"),
                tax_amount: dec(r, "taxAmount"),
                expense_date_ms: super::repo::int(r, "expenseDateMs"),
                reference_no: text(r, "referenceNo"),
                category_id: text(r, "catId").unwrap_or_default(),
                category_name: text(r, "catName").unwrap_or_default(),
                expense_kind: text(r, "catKind").unwrap_or_default(),
            })
            .collect(),
    ))
}
