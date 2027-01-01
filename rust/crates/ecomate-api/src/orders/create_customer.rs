//! Order-create customer identity legs: phone-link dedupe,
//! find-or-create (never rewrites existing identity), linked user,
//! ensure customer profile. Split from create_repo (size rule).

use ecomate_core::error::HttpError;
use sqlx::{PgConnection, Row};

use super::create_repo::{internal, map_pg};

type R<T> = Result<T, HttpError>;

pub(super) async fn customer_by_linked_phone(
    conn: &mut PgConnection,
    tid: &str,
    phone: &str,
) -> R<Option<String>> {
    let row = sqlx::query(
        "SELECT cp.\"customerProfileId\" AS id FROM \"CustomerPhone\" cp \
         WHERE cp.tenant_id = $1::uuid AND cp.phone = $2 LIMIT 1",
    )
    .bind(tid)
    .bind(phone)
    .fetch_optional(&mut *conn)
    .await
    .map_err(internal)?;
    Ok(row.map(|r| r.get("id")))
}

/// Link phone; conflict with another owner -> Node Conflict message.
pub(super) async fn link_phone(
    conn: &mut PgConnection,
    tid: &str,
    customer_id: &str,
    phone: &str,
    source: &str,
) -> R<()> {
    if let Some(owner) = customer_by_linked_phone(&mut *conn, tid, phone).await? {
        if owner != customer_id {
            return Err(HttpError::conflict(
                "This phone number is already linked to another customer.",
            ));
        }
        return Ok(());
    }
    sqlx::query(
        "INSERT INTO \"CustomerPhone\" (tenant_id, id, \"customerProfileId\", phone, source, \"createdAt\") \
         VALUES ($1::uuid, $2, $3, $4, $5, now() AT TIME ZONE 'UTC') \
         ON CONFLICT DO NOTHING",
    )
    .bind(tid)
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(customer_id)
    .bind(phone)
    .bind(source)
    .execute(&mut *conn)
    .await
    .map_err(map_pg)?;
    Ok(())
}

/// Guarantee a CustomerProfile row exists for `id` before any
/// FK-bearing write (CustomerPhone, CustomerAddress, Order.
/// customerId). find-or-create inserts the profile with
/// ON CONFLICT DO NOTHING: a phone/email unique owned by another
/// profile silently skips the insert, the returned id then has
/// no profile row, and the next insert dies P2003 "Referenced
/// record not found" (Gur landing COD on staging, where the
/// checkout phone belonged to a legacy User). Contact fields
/// stay null here — identity enrichment already ran; this only
/// makes the referenced row exist.
pub(super) async fn ensure_profile_row(
    conn: &mut PgConnection,
    tid: &str,
    id: &str,
    name: &str,
) -> R<()> {
    sqlx::query(
        "INSERT INTO \"CustomerProfile\" (tenant_id, id, phone, name, email, \"createdAt\", \"updatedAt\") \
         VALUES ($1::uuid,$2,NULL,$3,NULL, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC') \
         ON CONFLICT DO NOTHING",
    )
    .bind(tid)
    .bind(id)
    .bind(name)
    .execute(&mut *conn)
    .await
    .map_err(map_pg)?;
    Ok(())
}

/// Linked phones of a customer (for blocked sweep).
pub(super) async fn linked_phones(
    conn: &mut PgConnection,
    tid: &str,
    customer_id: &str,
) -> R<Vec<String>> {
    let rows = sqlx::query(
        "SELECT cp.phone FROM \"CustomerPhone\" cp WHERE cp.tenant_id = $1::uuid \
         AND cp.\"customerProfileId\" = $2 ORDER BY cp.source ASC, cp.\"createdAt\" ASC",
    )
    .bind(tid)
    .bind(customer_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(internal)?;
    Ok(rows.iter().map(|r| r.get("phone")).collect())
}

fn is_synthetic_email(email: Option<&str>, phone: Option<&str>) -> bool {
    // Node: cust_<digits>@<domain> placeholder.
    match (email, phone) {
        (Some(e), Some(p)) => {
            let digits: String = p.chars().filter(|c| c.is_ascii_digit()).collect();
            e.starts_with(&format!("cust_{digits}@"))
        }
        _ => false,
    }
}

/// findOrCreateCustomer port (pre-tx autocommit quirk preserved by
/// caller running this in its own tx). Ownership: existing identity
/// never rewritten; synthetic email may be enriched.
pub(super) async fn find_or_create_customer(
    conn: &mut PgConnection,
    tid: &str,
    phone: &str,
    name: &str,
    email: Option<&str>,
) -> R<String> {
    if let Some(id) = customer_by_linked_phone(&mut *conn, tid, phone).await? {
        let row = sqlx::query(
            "SELECT cp.id, cp.email, cp.phone FROM \"CustomerProfile\" cp \
             WHERE cp.tenant_id = $1::uuid AND cp.id = $2 LIMIT 1",
        )
        .bind(tid)
        .bind(&id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(internal)?;
        if let Some(r) = row {
            let cur_email: Option<String> = r.try_get("email").ok().flatten();
            let cur_phone: Option<String> = r.try_get("phone").ok().flatten();
            if let Some(e) = email
                && is_synthetic_email(cur_email.as_deref(), cur_phone.as_deref())
            {
                sqlx::query(
                    "UPDATE \"CustomerProfile\" SET email = $3 WHERE tenant_id = $1::uuid AND id = $2",
                )
                .bind(tid)
                .bind(&id)
                .bind(e)
                .execute(&mut *conn)
                .await
                .map_err(internal)?;
            }
            if let Some(p) = cur_phone {
                let _ = link_phone(&mut *conn, tid, &id, &p, "primary").await;
            }
            return Ok(id);
        }
    }
    let existing = sqlx::query(
        "SELECT cp.id, cp.email, cp.phone FROM \"CustomerProfile\" cp \
         WHERE cp.tenant_id = $1::uuid AND cp.phone = $2 LIMIT 1",
    )
    .bind(tid)
    .bind(phone)
    .fetch_optional(&mut *conn)
    .await
    .map_err(internal)?;
    if let Some(r) = existing {
        let id: String = r.get("id");
        let cur_email: Option<String> = r.try_get("email").ok().flatten();
        let cur_phone: Option<String> = r.try_get("phone").ok().flatten();
        if let Some(e) = email
            && is_synthetic_email(cur_email.as_deref(), cur_phone.as_deref())
        {
            sqlx::query(
                "UPDATE \"CustomerProfile\" SET email = $3 WHERE tenant_id = $1::uuid AND id = $2",
            )
            .bind(tid)
            .bind(&id)
            .bind(e)
            .execute(&mut *conn)
            .await
            .map_err(internal)?;
        }
        let _ = link_phone(&mut *conn, tid, &id, phone, "primary").await;
        return Ok(id);
    }
    // Legacy user profile by phone (staff exemption remaining).
    let legacy = sqlx::query(
        "SELECT u.id FROM \"User\" u WHERE u.tenant_id = $1::uuid AND u.\"phoneNumber\" = $2 LIMIT 1",
    )
    .bind(tid)
    .bind(phone)
    .fetch_optional(&mut *conn)
    .await
    .map_err(internal)?;
    if let Some(r) = legacy {
        let id: String = r.get("id");
        sqlx::query(
            "INSERT INTO \"CustomerProfile\" (tenant_id, id, phone, name, email, \"createdAt\", \"updatedAt\") \
             VALUES ($1::uuid,$2,$3,$4,$5, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC') \
             ON CONFLICT DO NOTHING",
        )
        .bind(tid)
        .bind(&id)
        .bind(phone)
        .bind(name)
        .bind(email)
        .execute(&mut *conn)
        .await
        .map_err(map_pg)?;
        ensure_profile_row(&mut *conn, tid, &id, name).await?;
        let _ = link_phone(&mut *conn, tid, &id, phone, "primary").await;
        return Ok(id);
    }
    let id = uuid::Uuid::new_v4().to_string();
    let (first, last) = ecomate_domain::orders::split_name(name.trim());
    let first = if first.is_empty() {
        "Unknown".to_string()
    } else {
        first
    };
    let phone_key: String = phone.chars().filter(|c| c.is_ascii_digit()).collect();
    // Synthetic email domain: Node getEmailDomain() not yet extracted;
    // placeholder domain documented as unknown in coverage.
    let synthetic = format!("cust_{phone_key}@customer.ecomate.local");
    let inserted = sqlx::query(
        "INSERT INTO \"User\" (tenant_id, id, \"firstName\", \"lastName\", username, email, \"phoneNumber\", \"createdAt\", \"updatedAt\") \
         VALUES ($1::uuid,$2,$3,$4,$5,$6,$7, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC') \
         ON CONFLICT DO NOTHING",
    )
    .bind(tid)
    .bind(&id)
    .bind(&first)
    .bind(&last)
    .bind(format!("cust_{phone_key}"))
    .bind(email.unwrap_or(&synthetic))
    .bind(phone)
    .execute(&mut *conn)
    .await
    .map_err(map_pg)?;
    if inserted.rows_affected() == 0 {
        // A unique (email/username/phone, any shape incl. legacy
        // global) already owns this identity: adopt that row
        // instead of failing the order with P2002.
        let existing = sqlx::query(
            "SELECT u.id FROM \"User\" u WHERE u.tenant_id = $1::uuid \
             AND (u.\"phoneNumber\" = $2 OR u.email = $3 OR u.username = $4) \
             LIMIT 1",
        )
        .bind(tid)
        .bind(phone)
        .bind(email.unwrap_or(&synthetic))
        .bind(format!("cust_{phone_key}"))
        .fetch_optional(&mut *conn)
        .await
        .map_err(internal)?;
        if let Some(r) = existing {
            let existing_id: String = r.get("id");
            ensure_customer_profile(&mut *conn, tid, &existing_id, None, phone, name, email)
                .await?;
            let _ = link_phone(&mut *conn, tid, &existing_id, phone, "primary").await;
            return Ok(existing_id);
        }
    }
    sqlx::query(
        "INSERT INTO \"UserSettings\" (tenant_id, id, \"userId\", \"createdAt\", \"updatedAt\") \
         VALUES ($1::uuid,$2,$3, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC') \
         ON CONFLICT DO NOTHING",
    )
    .bind(tid)
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&id)
    .execute(&mut *conn)
    .await
    .map_err(map_pg)?;
    sqlx::query(
        "INSERT INTO \"CustomerProfile\" (tenant_id, id, phone, name, email, \"createdAt\", \"updatedAt\") \
         VALUES ($1::uuid,$2,$3,$4,$5, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC') \
         ON CONFLICT DO NOTHING",
    )
    .bind(tid)
    .bind(&id)
    .bind(phone)
    .bind(name)
    .bind(email)
    .execute(&mut *conn)
    .await
    .map_err(map_pg)?;
    ensure_profile_row(&mut *conn, tid, &id, name).await?;
    let _ = link_phone(&mut *conn, tid, &id, phone, "primary").await;
    Ok(id)
}

/// Linked user profile snapshot fields.
pub(super) struct LinkedUser {
    pub status: Option<String>,
    pub phone: Option<String>,
    pub first_name: Option<String>,
    pub last_name: Option<String>,
    pub email: Option<String>,
}

/// linkedUserProfile select.
pub(super) async fn linked_user(
    conn: &mut PgConnection,
    tid: &str,
    id: &str,
) -> R<Option<LinkedUser>> {
    let row = sqlx::query(
        "SELECT u.status::text AS status, u.\"phoneNumber\", u.\"firstName\", \
         u.\"lastName\", u.email FROM \"User\" u WHERE u.tenant_id = $1::uuid AND u.id = $2 LIMIT 1",
    )
    .bind(tid)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(internal)?;
    Ok(row.map(|r| LinkedUser {
        status: r.try_get("status").ok().flatten(),
        phone: r.try_get("phoneNumber").ok().flatten(),
        first_name: r.try_get("firstName").ok().flatten(),
        last_name: r.try_get("lastName").ok().flatten(),
        email: r.try_get("email").ok().flatten(),
    }))
}

/// ensureCustomerProfile: insert only when absent, never overwrite.
pub(super) async fn ensure_customer_profile(
    conn: &mut PgConnection,
    tid: &str,
    id: &str,
    guest_phone: Option<&str>,
    desired_phone: &str,
    name: &str,
    email: Option<&str>,
) -> R<()> {
    let mut phone = desired_phone.to_string();
    if let Some(gp) = guest_phone {
        let owner = sqlx::query(
            "SELECT c.id FROM \"CustomerProfile\" c WHERE c.tenant_id = $1::uuid \
             AND c.phone = $2 AND c.id <> $3 LIMIT 1",
        )
        .bind(tid)
        .bind(gp)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(internal)?;
        if owner.is_some() {
            phone = desired_phone.to_string();
        }
    }
    let existing = sqlx::query(
        "SELECT c.id FROM \"CustomerProfile\" c WHERE c.tenant_id = $1::uuid AND c.id = $2 LIMIT 1",
    )
    .bind(tid)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(internal)?;
    if existing.is_some() {
        return Ok(());
    }
    let inserted = sqlx::query(
        "INSERT INTO \"CustomerProfile\" (tenant_id, id, phone, name, email, \"createdAt\", \"updatedAt\") \
         VALUES ($1::uuid,$2,$3,$4,$5, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC') \
         ON CONFLICT DO NOTHING",
    )
    .bind(tid)
    .bind(id)
    .bind(&phone)
    .bind(name)
    .bind(email)
    .execute(&mut *conn)
    .await
    .map_err(map_pg)?;
    if inserted.rows_affected() == 0 {
        // Phone/email unique owned by another profile (any
        // shape): still create this customer's profile row with
        // null contact fields instead of failing the order.
        sqlx::query(
            "INSERT INTO \"CustomerProfile\" (tenant_id, id, phone, name, email, \"createdAt\", \"updatedAt\") \
             VALUES ($1::uuid,$2,NULL,$3,NULL, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC') \
             ON CONFLICT DO NOTHING",
        )
        .bind(tid)
        .bind(id)
        .bind(name)
        .execute(&mut *conn)
        .await
        .map_err(map_pg)?;
    }
    Ok(())
}

/// Read-only mirror of find_or_create_customer's lookup order
/// (linked phone -> profile phone -> legacy user phone). Lets the
/// caller resolve an existing customer pre-tx while deferring all
/// customer WRITES into the order transaction, so a failed order
/// create never leaves a partially created customer behind.
pub(super) async fn resolve_existing_customer(
    conn: &mut PgConnection,
    tid: &str,
    phone: &str,
) -> R<Option<String>> {
    if let Some(id) = customer_by_linked_phone(&mut *conn, tid, phone).await? {
        let exists = sqlx::query(
            "SELECT cp.id FROM \"CustomerProfile\" cp \
             WHERE cp.tenant_id = $1::uuid AND cp.id = $2 LIMIT 1",
        )
        .bind(tid)
        .bind(&id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(internal)?;
        if exists.is_some() {
            return Ok(Some(id));
        }
    }
    let row = sqlx::query(
        "SELECT cp.id FROM \"CustomerProfile\" cp \
         WHERE cp.tenant_id = $1::uuid AND cp.phone = $2 LIMIT 1",
    )
    .bind(tid)
    .bind(phone)
    .fetch_optional(&mut *conn)
    .await
    .map_err(internal)?;
    if let Some(r) = row {
        return Ok(Some(r.get("id")));
    }
    let legacy = sqlx::query(
        "SELECT u.id FROM \"User\" u WHERE u.tenant_id = $1::uuid AND u.\"phoneNumber\" = $2 LIMIT 1",
    )
    .bind(tid)
    .bind(phone)
    .fetch_optional(&mut *conn)
    .await
    .map_err(internal)?;
    Ok(legacy.map(|r| r.get("id")))
}

#[cfg(test)]
mod ensure_profile_row_pg_tests {
    use super::ensure_profile_row;
    use sqlx::Connection;

    /// Gur landing COD P2003: the checkout phone belonged to a
    /// legacy User whose profile insert was skipped by a phone
    /// unique owned by another profile (ON CONFLICT DO NOTHING),
    /// so Order.customerId referenced a missing CustomerProfile.
    /// ensure_profile_row must create the referenced row (null
    /// contact fields) and be idempotent.
    #[tokio::test]
    #[ignore = "needs throwaway Postgres (rust-ci service)"]
    #[allow(clippy::expect_used)]
    async fn pg_ensure_profile_row_creates_missing_referenced_row() {
        let url = std::env::var("ECOMATE_MIGRATE_TEST_DATABASE_URL")
            .expect("ECOMATE_MIGRATE_TEST_DATABASE_URL must point at a throwaway Postgres");
        let schema = format!("ensure_profile_{}", uuid::Uuid::new_v4().simple());
        let mut conn = sqlx::PgConnection::connect(&url).await.expect("connect");
        for stmt in [
            format!("CREATE SCHEMA {schema}"),
            format!("SET search_path TO {schema}"),
            "CREATE TABLE \"CustomerProfile\" (tenant_id uuid, id text, phone text UNIQUE, \
             name text, email text UNIQUE, \"createdAt\" timestamp, \"updatedAt\" timestamp, \
             PRIMARY KEY (tenant_id, id))"
                .to_string(),
            // Another profile already owns the checkout phone.
            "INSERT INTO \"CustomerProfile\" VALUES \
             ('11111111-1111-4111-8111-111111111111','other','01712345678','Other',NULL,now(),now())"
                .to_string(),
        ] {
            sqlx::query(sqlx::AssertSqlSafe(stmt))
                .execute(&mut conn)
                .await
                .expect("setup");
        }
        let tid = "11111111-1111-4111-8111-111111111111";
        ensure_profile_row(&mut conn, tid, "legacy-owner", "Guest")
            .await
            .expect("ensure");
        ensure_profile_row(&mut conn, tid, "legacy-owner", "Guest")
            .await
            .expect("ensure idempotent");
        let n: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM \"CustomerProfile\" WHERE tenant_id = $1::uuid AND id = 'legacy-owner'",
        )
        .bind(tid)
        .fetch_one(&mut conn)
        .await
        .expect("count");
        assert_eq!(n, 1, "referenced profile row must exist exactly once");
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "DROP SCHEMA {schema} CASCADE"
        )))
        .execute(&mut conn)
        .await
        .expect("drop schema");
    }
}
