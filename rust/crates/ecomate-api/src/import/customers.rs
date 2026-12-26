//! Customer CSV import (residual sweep Lane C): the customers page
//! Import button used to bounce to a help topic — no backend
//! existed. Synchronous (capped) import with per-row validation,
//! dedupe by normalised phone OR email, and a created / skipped /
//! errors report. Re-importing the same file is idempotent: every
//! row resolves to an existing customer and is skipped, never
//! duplicated and never rewritten (same rule as order import's
//! find-or-create).
//!
//! Accepted headers (case-insensitive, extra columns ignored — so
//! our own customers export re-imports cleanly):
//! `name` | `firstName`+`lastName`, `phone` | `phoneNumber` |
//! `mobile`, `email`. A row needs a name and at least one of
//! phone/email; a present email must look like an email and a
//! present phone must normalise.

use std::collections::HashSet;

use serde_json::{Value, json};
use uuid::Uuid;

use super::csv::{CsvRow, parse_csv};
use super::customer::{find_or_create_customer, normalize_or_fallback};
use super::dto::{Ctx, SResult};

/// Synchronous cap: larger files belong in a background job (the
/// product/order import shape); reject with a clear message
/// instead of timing out mid-file.
pub(super) const MAX_ROWS: usize = 5000;
const MAX_ERRORS_REPORTED: usize = 100;

#[derive(Debug, Clone, PartialEq)]
pub(super) struct CustomerRow {
    pub name: String,
    pub phone: Option<String>,
    pub email: Option<String>,
}

fn pick(row: &CsvRow, headers: &[String], aliases: &[&str]) -> Option<String> {
    for header in headers {
        if aliases.iter().any(|a| header.eq_ignore_ascii_case(a)) {
            if let Some(v) = row.get(header) {
                let v = v.trim();
                if !v.is_empty() {
                    return Some(v.to_string());
                }
            }
        }
    }
    None
}

fn valid_email(email: &str) -> bool {
    let mut parts = email.split('@');
    match (parts.next(), parts.next(), parts.next()) {
        (Some(local), Some(domain), None) => {
            !local.is_empty()
                && domain.contains('.')
                && !domain.starts_with('.')
                && !domain.ends_with('.')
                && !email.contains(char::is_whitespace)
        }
        _ => false,
    }
}

/// Validate one parsed row. Pure — unit-tested without a DB.
pub(super) fn validate_row(row: &CsvRow, headers: &[String]) -> Result<CustomerRow, String> {
    let name = pick(row, headers, &["name", "fullName", "customerName"]).or_else(|| {
        let first = pick(row, headers, &["firstName", "first_name"]);
        let last = pick(row, headers, &["lastName", "last_name"]);
        match (first, last) {
            (Some(f), Some(l)) => Some(format!("{f} {l}")),
            (Some(f), None) => Some(f),
            (None, Some(l)) => Some(l),
            (None, None) => None,
        }
    });
    let name = name.ok_or_else(|| "Name is required".to_string())?;
    let phone_raw = pick(row, headers, &["phone", "phoneNumber", "mobile", "contact"]);
    let phone = match &phone_raw {
        Some(raw) => {
            Some(normalize_or_fallback(raw).ok_or_else(|| format!("Invalid phone number: {raw}"))?)
        }
        None => None,
    };
    let email = pick(row, headers, &["email", "emailAddress"]).map(|e| e.to_lowercase());
    if let Some(email) = &email {
        if !valid_email(email) {
            return Err(format!("Invalid email: {email}"));
        }
    }
    if phone.is_none() && email.is_none() {
        return Err("Phone or email is required".to_string());
    }
    Ok(CustomerRow { name, phone, email })
}

/// In-file dedupe keys: a second row with the same phone or email
/// is skipped before it ever reaches the DB.
fn dedupe_keys(row: &CustomerRow) -> Vec<String> {
    let mut keys = Vec::new();
    if let Some(phone) = &row.phone {
        keys.push(format!("p:{phone}"));
    }
    if let Some(email) = &row.email {
        keys.push(format!("e:{email}"));
    }
    keys
}

/// Existing customer by phone (linked numbers included) or email.
/// Returns the profile id when the row is a duplicate.
async fn existing_customer(ctx: &Ctx, row: &CustomerRow) -> SResult<Option<String>> {
    let t = ctx.tenant;
    let phone = row.phone.clone();
    let email = row.email.clone();
    ctx.run(|conn| {
        Box::pin(async move {
            let found: Option<(String,)> = sqlx::query_as(
                r#"SELECT cp.id FROM "CustomerProfile" cp
                   WHERE cp.tenant_id = $1::uuid
                     AND (
                       ($2::text IS NOT NULL AND cp.phone = $2)
                       OR ($3::text IS NOT NULL AND lower(cp.email) = $3)
                       OR ($2::text IS NOT NULL AND EXISTS (
                             SELECT 1 FROM "CustomerPhone" ph
                             WHERE ph.tenant_id = $1::uuid
                               AND ph."customerProfileId" = cp.id
                               AND ph.phone = $2))
                       OR ($2::text IS NOT NULL AND EXISTS (
                             SELECT 1 FROM "User" u
                             WHERE u.tenant_id = $1::uuid AND u.id = cp.id
                               AND u."phoneNumber" = $2))
                       OR ($3::text IS NOT NULL AND EXISTS (
                             SELECT 1 FROM "User" u
                             WHERE u.tenant_id = $1::uuid AND u.id = cp.id
                               AND lower(u.email) = $3))
                     )
                   LIMIT 1"#,
            )
            .bind(t)
            .bind(phone.as_deref())
            .bind(email.as_deref())
            .fetch_optional(&mut *conn)
            .await?;
            Ok(found.map(|(id,)| id))
        })
    })
    .await
}

/// Email-only rows have no phone for find-or-create; create the
/// same User + UserSettings + CustomerProfile triple directly.
async fn create_email_customer(ctx: &Ctx, row: &CustomerRow) -> SResult<String> {
    let t = ctx.tenant;
    let id = Uuid::new_v4().to_string();
    let mut parts = row.name.split_whitespace();
    let first = parts.next().unwrap_or("Unknown").to_string();
    let last = parts.collect::<Vec<_>>().join(" ");
    let email = row.email.clone().unwrap_or_default();
    let username = format!("cust_{}", &id[..8]);
    let (cid, nm) = (id.clone(), row.name.clone());
    ctx.run(|conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "User"
                     (tenant_id, id, "firstName", "lastName", username, email,
                      "createdAt", "updatedAt")
                   VALUES ($1::uuid,$2,$3,$4,$5,$6,now(),now())"#,
            )
            .bind(t)
            .bind(&cid)
            .bind(&first)
            .bind(&last)
            .bind(&username)
            .bind(&email)
            .execute(&mut *conn)
            .await?;
            sqlx::query(
                r#"INSERT INTO "UserSettings" (tenant_id, id, "userId", "createdAt", "updatedAt")
                   VALUES ($1::uuid,$2,$3,now(),now())"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(&cid)
            .execute(&mut *conn)
            .await?;
            sqlx::query(
                r#"INSERT INTO "CustomerProfile"
                     (tenant_id, id, email, name, "createdAt", "updatedAt")
                   VALUES ($1::uuid,$2,$3,$4,now(),now())"#,
            )
            .bind(t)
            .bind(&cid)
            .bind(&email)
            .bind(&nm)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await?;
    Ok(id)
}

/// Fill a missing profile email from the import row (never
/// overwrite an existing identity value).
async fn backfill_email(ctx: &Ctx, customer_id: &str, email: &str) -> SResult<()> {
    let t = ctx.tenant;
    let (cid, em) = (customer_id.to_string(), email.to_string());
    ctx.run(|conn| {
        Box::pin(async move {
            sqlx::query(
                r#"UPDATE "CustomerProfile"
                   SET email = $3, "updatedAt" = now()
                   WHERE tenant_id = $1::uuid AND id = $2
                     AND (email IS NULL OR email = '')"#,
            )
            .bind(t)
            .bind(&cid)
            .bind(&em)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await
}

/// Import entry: parse, validate, dedupe, create. The report is
/// the contract the dialog renders: counts + row errors.
pub(super) async fn import_customers_csv(ctx: &Ctx, csv: &str) -> SResult<Value> {
    let parsed = parse_csv(csv);
    if let Some(err) = parsed.critical_error() {
        return Err(super::dto::Fail(err.message.clone()));
    }
    if parsed.rows.len() > MAX_ROWS {
        return Err(super::dto::Fail(format!(
            "Too many rows: {} (max {MAX_ROWS} per import)",
            parsed.rows.len()
        )));
    }
    let headers = parsed.headers.clone();
    let has_identity_header = headers.iter().any(|h| {
        [
            "phone",
            "phoneNumber",
            "mobile",
            "contact",
            "email",
            "emailAddress",
        ]
        .iter()
        .any(|a| h.eq_ignore_ascii_case(a))
    });
    if !has_identity_header {
        return Err(super::dto::Fail(
            "CSV must include a phone or email column".to_string(),
        ));
    }

    let mut created = 0i64;
    let mut skipped = 0i64;
    let mut errors: Vec<Value> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    for (index, raw) in parsed.rows.iter().enumerate() {
        let line = index + 2; // header is line 1
        let row = match validate_row(raw, &headers) {
            Ok(r) => r,
            Err(message) => {
                if errors.len() < MAX_ERRORS_REPORTED {
                    errors.push(json!({ "row": line, "message": message }));
                }
                continue;
            }
        };
        let keys = dedupe_keys(&row);
        if keys.iter().any(|k| seen.contains(k)) {
            skipped += 1;
            continue;
        }
        seen.extend(keys);

        let outcome: SResult<bool> = async {
            if existing_customer(ctx, &row).await?.is_some() {
                return Ok(false);
            }
            let id = match &row.phone {
                Some(phone) => find_or_create_customer(ctx, phone, &row.name).await?,
                None => create_email_customer(ctx, &row).await?,
            };
            if let Some(email) = &row.email {
                let _ = backfill_email(ctx, &id, email).await;
            }
            Ok(true)
        }
        .await;
        match outcome {
            Ok(true) => created += 1,
            Ok(false) => skipped += 1,
            Err(e) => {
                if errors.len() < MAX_ERRORS_REPORTED {
                    errors.push(json!({ "row": line, "message": e.0 }));
                }
            }
        }
    }

    Ok(json!({
        "status": "completed",
        "summary": {
            "total": parsed.rows.len(),
            "created": created,
            "skipped": skipped,
            "failed": parsed.rows.len() as i64 - created - skipped,
        },
        "errors": errors,
    }))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    fn rows(csv: &str) -> (Vec<String>, Vec<CsvRow>) {
        let parsed = parse_csv(csv);
        (parsed.headers, parsed.rows)
    }

    #[test]
    fn accepts_export_headers_and_normalises_phone() {
        let (headers, rows) = rows(
            "Name,Phone,Email,Registered,Orders\nRahim Uddin,01712345678,Rahim@Example.com,2026-01-01,3\n",
        );
        let row = validate_row(&rows[0], &headers).unwrap();
        assert_eq!(row.name, "Rahim Uddin");
        assert_eq!(row.phone.as_deref(), Some("+8801712345678"));
        assert_eq!(row.email.as_deref(), Some("rahim@example.com"));
    }

    #[test]
    fn first_last_and_mobile_aliases() {
        let (headers, rows) = rows("firstName,lastName,mobile\nAyesha,Khatun,+8801812345678\n");
        let row = validate_row(&rows[0], &headers).unwrap();
        assert_eq!(row.name, "Ayesha Khatun");
        assert!(row.phone.is_some());
    }

    #[test]
    fn rejects_missing_name_identity_and_bad_values() {
        let (h, r) = rows("Name,Phone,Email\n,01712345678,\n");
        assert_eq!(validate_row(&r[0], &h).unwrap_err(), "Name is required");
        let (h, r) = rows("Name,Phone,Email\nRahim,,\n");
        assert_eq!(
            validate_row(&r[0], &h).unwrap_err(),
            "Phone or email is required"
        );
        let (h, r) = rows("Name,Phone,Email\nRahim,123,\n");
        assert!(
            validate_row(&r[0], &h)
                .unwrap_err()
                .contains("Invalid phone")
        );
        let (h, r) = rows("Name,Phone,Email\nRahim,,not-an-email\n");
        assert!(
            validate_row(&r[0], &h)
                .unwrap_err()
                .contains("Invalid email")
        );
    }

    #[test]
    fn email_only_row_is_valid() {
        let (h, r) = rows("Name,Email\nRahim,rahim@example.com\n");
        let row = validate_row(&r[0], &h).unwrap();
        assert!(row.phone.is_none());
        assert_eq!(dedupe_keys(&row), vec!["e:rahim@example.com".to_string()]);
    }
}
