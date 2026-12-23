//! Signup SQL (Node signup.reads.drizzle.ts +
//! signup.secret.drizzle.ts + direct-purchase.drizzle.ts +
//! tenants.provisioning expire-stale). Secrets are write/WHERE
//! binds only — passwordHash/verificationTokenHash are never
//! selected back except the resend previous hash held for the
//! compensating restore. Money decodes Decimal ::text; ids
//! decode ::text; uuid binds carry $n::uuid.

use serde_json::{Value, json};
use sqlx::PgConnection;

use super::dto::{
    ModuleSelection, bad, coupon_discount_poisha, is_quantity_module, parse_module_selections,
    parse_poisha, recurring_charge_poisha,
};
use crate::error::ApiError;
use crate::rowjson::{db_err, new_id, wall_now};
use ecomate_core::error::HttpError;

/// Wall-time text offset by milliseconds from now (UTC naive).
pub fn wall_offset_ms(offset_ms: i64) -> String {
    let now = time::OffsetDateTime::now_utc() + time::Duration::milliseconds(offset_ms);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}",
        now.year(),
        u8::from(now.month()),
        now.day(),
        now.hour(),
        now.minute(),
        now.second(),
        now.millisecond()
    )
}

/// checkSubdomainAvailability existence leg.
pub async fn slug_taken(conn: &mut PgConnection, slug: &str) -> Result<bool, ApiError> {
    let (taken,): (bool,) = sqlx::query_as(
        r#"SELECT (
             EXISTS (SELECT 1 FROM "Tenant" WHERE slug = $1) OR
             EXISTS (SELECT 1 FROM "SignupRequest" WHERE slug = $1 AND (
               status = 'VERIFIED'::"SignupStatus" OR
               (status = 'PENDING_EMAIL'::"SignupStatus"
                AND "verificationExpiresAt" > $2::timestamp)))
           )"#,
    )
    .bind(slug)
    .bind(wall_now())
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(taken)
}

/// assertAvailable conflicts, Node order preserved by caller.
pub struct Conflicts {
    /// Tenant slug exists.
    pub tenant_slug: bool,
    /// Pending/verified signup slug exists.
    pub pending_slug: bool,
    /// Tenant owner email exists.
    pub tenant_email: bool,
    /// Pending/verified signup email exists.
    pub pending_email: bool,
    /// Tenant owner phone variant exists.
    pub tenant_phone: bool,
    /// Pending/verified signup phone variant exists.
    pub pending_phone: bool,
}

/// One-snapshot existence read (signupAvailabilityConflicts).
pub async fn availability_conflicts(
    conn: &mut PgConnection,
    slug: &str,
    owner_email: &str,
    phones: &[String],
) -> Result<Conflicts, ApiError> {
    let row: (bool, bool, bool, bool, bool, bool) = sqlx::query_as(
        r#"SELECT
             EXISTS (SELECT 1 FROM "Tenant" WHERE slug = $1),
             EXISTS (SELECT 1 FROM "SignupRequest" WHERE slug = $1
               AND status IN ('PENDING_EMAIL'::"SignupStatus", 'VERIFIED'::"SignupStatus")),
             EXISTS (SELECT 1 FROM "Tenant" WHERE "ownerEmail" = $2),
             EXISTS (SELECT 1 FROM "SignupRequest" WHERE "ownerEmail" = $2
               AND status IN ('PENDING_EMAIL'::"SignupStatus", 'VERIFIED'::"SignupStatus")),
             EXISTS (SELECT 1 FROM "Tenant" WHERE "ownerPhone" = ANY($3::text[])),
             EXISTS (SELECT 1 FROM "SignupRequest" WHERE "ownerPhone" = ANY($3::text[])
               AND status IN ('PENDING_EMAIL'::"SignupStatus", 'VERIFIED'::"SignupStatus"))"#,
    )
    .bind(slug)
    .bind(owner_email)
    .bind(phones)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(Conflicts {
        tenant_slug: row.0,
        pending_slug: row.1,
        tenant_email: row.2,
        pending_email: row.3,
        tenant_phone: row.4,
        pending_phone: row.5,
    })
}

/// Node throwAvailabilityConflict order/messages.
pub fn throw_conflict(c: &Conflicts) -> Result<(), ApiError> {
    if c.tenant_slug || c.pending_slug {
        return Err(ApiError(HttpError::conflict(
            "This store address is already taken",
        )));
    }
    if c.tenant_email {
        return Err(ApiError(HttpError::conflict(
            "This email is already registered",
        )));
    }
    if c.pending_email {
        return Err(ApiError(HttpError::conflict(
            "A signup is already pending for this email. Resend the verification email.",
        )));
    }
    if c.tenant_phone || c.pending_phone {
        return Err(ApiError(HttpError::conflict(
            "A trial is already registered for this phone number. Contact support if you need another store.",
        )));
    }
    Ok(())
}

/// hasStaleSignup gate read.
pub async fn has_stale(conn: &mut PgConnection) -> Result<bool, ApiError> {
    let row: Option<(i32,)> = sqlx::query_as(
        r#"SELECT 1 FROM "SignupRequest"
           WHERE status = 'PENDING_EMAIL'::"SignupStatus"
             AND "verificationExpiresAt" < $1::timestamp LIMIT 1"#,
    )
    .bind(wall_now())
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.is_some())
}

/// expireStaleSignups conditional flip; returns rows expired.
pub async fn expire_stale(conn: &mut PgConnection) -> Result<i64, ApiError> {
    let rows: Vec<(String,)> = sqlx::query_as(
        r#"UPDATE "SignupRequest"
           SET status = 'EXPIRED'::"SignupStatus", "updatedAt" = $1::timestamp
           WHERE status = 'PENDING_EMAIL'::"SignupStatus"
             AND "verificationExpiresAt" < $1::timestamp
           RETURNING id::text"#,
    )
    .bind(wall_now())
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(rows.len() as i64)
}

/// Status read row (signup + job + tenant), secrets excluded.
pub async fn status_row(
    conn: &mut PgConnection,
    token_hash: &str,
) -> Result<Option<Value>, ApiError> {
    let row: Option<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object(
             'signup', jsonb_build_object(
               'id', s.id::text, 'status', s.status::text, 'slug', s.slug,
               'tenantName', s."tenantName", 'intent', s.intent,
               'planSlug', s."planSlug", 'billingMonths', s."billingMonths",
               'modules', s.modules, 'couponCode', s."couponCode"),
             'job', CASE WHEN j.id IS NULL THEN NULL ELSE jsonb_build_object(
               'status', j.status::text, 'step', j.step,
               'attempts', j.attempts) END,
             'tenant', CASE WHEN t.id IS NULL THEN NULL ELSE jsonb_build_object(
               'id', t.id::text, 'status', t.status::text) END) AS j
           FROM "SignupRequest" s
           LEFT JOIN "ProvisioningJob" j ON j."signupId"::text = s.id::text
           LEFT JOIN "Tenant" t ON t.slug = s.slug
           WHERE s."verificationTokenHash" = $1 LIMIT 1"#,
    )
    .bind(token_hash)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}

/// Latest invoice for purchase status (total Decimal ::text).
pub async fn latest_invoice(
    conn: &mut PgConnection,
    tenant_id: &str,
) -> Result<Option<Value>, ApiError> {
    let row: Option<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object(
             'id', id::text, 'number', number, 'status', status::text,
             'total', total::text, 'currency', currency,
             'dueAt', to_char("dueAt" AT TIME ZONE 'UTC',
               'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS j
           FROM "Invoice" WHERE "tenantId"::text = $1::text
           ORDER BY "createdAt" DESC, id DESC LIMIT 1"#,
    )
    .bind(tenant_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}

/// Retry decision read (signup + job).
pub async fn retry_row(
    conn: &mut PgConnection,
    token_hash: &str,
) -> Result<Option<Value>, ApiError> {
    let row: Option<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object(
             'signup', jsonb_build_object(
               'id', s.id::text, 'status', s.status::text),
             'job', CASE WHEN j.id IS NULL THEN NULL ELSE jsonb_build_object(
               'id', j.id::text, 'status', j.status::text, 'step', j.step,
               'attempts', j.attempts) END) AS j
           FROM "SignupRequest" s
           LEFT JOIN "ProvisioningJob" j ON j."signupId"::text = s.id::text
           WHERE s."verificationTokenHash" = $1 LIMIT 1"#,
    )
    .bind(token_hash)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}

/// Create insert input (hashes are write-only binds).
pub struct CreateRow<'a> {
    /// Store name (trimmed).
    pub tenant_name: &'a str,
    /// Slug.
    pub slug: &'a str,
    /// Owner email (lowercased).
    pub owner_email: &'a str,
    /// Canonical phone.
    pub owner_phone: Option<&'a str>,
    /// trial | purchase.
    pub intent: &'a str,
    /// Plan slug.
    pub plan_slug: Option<&'a str>,
    /// Billing months (purchase).
    pub billing_months: Option<i64>,
    /// Module selections JSON [{id, quantity}].
    pub modules: Value,
    /// Coupon code.
    pub coupon_code: Option<&'a str>,
    /// Password hash (never selected back).
    pub password_hash: &'a str,
    /// PENDING_EMAIL | VERIFIED.
    pub status: &'a str,
    /// Verification token hash (never selected back).
    pub verification_token_hash: Option<&'a str>,
    /// Token expiry wall time.
    pub verification_expires_at: Option<String>,
    /// Verified-at wall time (email verification off).
    pub verified_at: Option<String>,
    /// Request IP.
    pub ip_address: Option<&'a str>,
    /// Request user agent.
    pub user_agent: Option<&'a str>,
}

/// Insert the signup row; 23505 -> Node 409 slug-taken.
pub async fn insert_signup(
    conn: &mut PgConnection,
    input: &CreateRow<'_>,
) -> Result<Value, ApiError> {
    let row: (Value,) = sqlx::query_as(
        r#"INSERT INTO "SignupRequest" (id, "tenantName", slug, "ownerEmail",
             "ownerPhone", "passwordHash", intent, "planSlug", "billingMonths",
             modules, "couponCode", status, "verificationTokenHash",
             "verificationExpiresAt", "verifiedAt", "ipAddress", "userAgent",
             "createdAt", "updatedAt")
           VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,
             $12::"SignupStatus",$13,$14::timestamp,$15::timestamp,$16,$17,
             $18::timestamp,$18::timestamp)
           RETURNING jsonb_build_object(
             'id', id::text, 'tenantName', "tenantName",
             'status', status::text) AS j"#,
    )
    .bind(new_id())
    .bind(input.tenant_name)
    .bind(input.slug)
    .bind(input.owner_email)
    .bind(input.owner_phone)
    .bind(input.password_hash)
    .bind(input.intent)
    .bind(input.plan_slug)
    .bind(input.billing_months)
    .bind(&input.modules)
    .bind(input.coupon_code)
    .bind(input.status)
    .bind(input.verification_token_hash)
    .bind(input.verification_expires_at.as_deref())
    .bind(input.verified_at.as_deref())
    .bind(input.ip_address)
    .bind(input.user_agent)
    .bind(wall_now())
    .fetch_one(&mut *conn)
    .await
    .map_err(|e| {
        if e.as_database_error()
            .and_then(|d| d.code())
            .is_some_and(|c| c == "23505")
        {
            ApiError(HttpError::conflict("This store address is already taken"))
        } else {
            db_err(e)
        }
    })?;
    Ok(row.0)
}

/// Compensating delete after verification-mail failure.
pub async fn delete_signup(conn: &mut PgConnection, id: &str) -> Result<bool, ApiError> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"DELETE FROM "SignupRequest" WHERE id::text = $1::text RETURNING id::text"#,
    )
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.is_some())
}

/// Verify claim outcome (Node SignupVerifyClaim).
pub enum VerifyClaim {
    /// No row for the token hash.
    NotFound,
    /// Already VERIFIED (idempotent).
    AlreadyVerified(Value),
    /// CANCELLED.
    Cancelled(#[allow(dead_code)] Value),
    /// Expired (flipped = this call flipped it).
    Expired(#[allow(dead_code)] Value, #[allow(dead_code)] bool),
    /// This call verified it (exactly-once conditional UPDATE).
    Verified(Value),
}

/// Exactly-once verify claim: row-locked decision read (safe
/// columns only) + status-conditional flip, one tx.
pub async fn claim_verification(
    conn: &mut PgConnection,
    token_hash: &str,
) -> Result<VerifyClaim, ApiError> {
    let row: Option<(Value, Option<String>)> = sqlx::query_as(
        r#"SELECT jsonb_build_object(
             'id', id::text, 'slug', slug, 'tenantName', "tenantName",
             'intent', intent, 'planSlug', "planSlug",
             'status', status::text) AS j,
             to_char("verificationExpiresAt" AT TIME ZONE 'UTC',
               'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
           FROM "SignupRequest" WHERE "verificationTokenHash" = $1
           LIMIT 1 FOR UPDATE"#,
    )
    .bind(token_hash)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some((signup, expires_at)) = row else {
        return Ok(VerifyClaim::NotFound);
    };
    let status = signup
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let id = signup
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if status == "VERIFIED" {
        return Ok(VerifyClaim::AlreadyVerified(signup));
    }
    if status == "CANCELLED" {
        return Ok(VerifyClaim::Cancelled(signup));
    }
    let now = wall_now();
    let expired = status == "EXPIRED"
        || expires_at
            .as_deref()
            .is_none_or(|exp| exp.trim_end_matches('Z') < now.as_str());
    if expired {
        let mut flipped = false;
        if status != "EXPIRED" {
            let updated: Option<(String,)> = sqlx::query_as(
                r#"UPDATE "SignupRequest"
                   SET status = 'EXPIRED'::"SignupStatus",
                       "updatedAt" = $2::timestamp
                   WHERE id::text = $1::text
                     AND status = 'PENDING_EMAIL'::"SignupStatus"
                   RETURNING id::text"#,
            )
            .bind(&id)
            .bind(&now)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
            flipped = updated.is_some();
        }
        return Ok(VerifyClaim::Expired(signup, flipped));
    }
    let updated: Option<(String,)> = sqlx::query_as(
        r#"UPDATE "SignupRequest"
           SET status = 'VERIFIED'::"SignupStatus",
               "verifiedAt" = $2::timestamp, "updatedAt" = $2::timestamp
           WHERE id::text = $1::text AND status = 'PENDING_EMAIL'::"SignupStatus'
           RETURNING id::text"#,
    )
    .bind(&id)
    .bind(&now)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if updated.is_none() {
        // Unreachable under the row lock; fail closed loudly.
        tracing::error!(signup_id = id, status, "verification claim matched no row");
        return Err(ApiError(HttpError::internal()));
    }
    Ok(VerifyClaim::Verified(signup))
}

/// Resend rotation outcome.
pub struct Rotation {
    /// Signup id.
    pub id: String,
    /// Tenant name for the mail.
    pub tenant_name: String,
    /// Previous hash (restore only, never returned/logged).
    pub previous_hash: Option<String>,
    /// Previous expiry wall time (restore only).
    pub previous_expires_at: Option<String>,
}

/// Rotate the verification token: latest PENDING_EMAIL row for
/// the email, row-locked, hash-conditional UPDATE. None = no
/// pending signup or lost race (enumeration-safe message).
pub async fn rotate_verification(
    conn: &mut PgConnection,
    owner_email: &str,
    new_token_hash: &str,
    expires_at: &str,
) -> Result<Option<Rotation>, ApiError> {
    let row: Option<(String, String, Option<String>, Option<String>)> = sqlx::query_as(
        r#"SELECT id::text, "tenantName", "verificationTokenHash",
             to_char("verificationExpiresAt" AT TIME ZONE 'UTC',
               'YYYY-MM-DD"T"HH24:MI:SS.MS')
           FROM "SignupRequest" WHERE "ownerEmail" = $1
             AND status = 'PENDING_EMAIL'::"SignupStatus"
           ORDER BY "createdAt" DESC, id DESC LIMIT 1 FOR UPDATE"#,
    )
    .bind(owner_email)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some((id, tenant_name, previous_hash, previous_expires_at)) = row else {
        return Ok(None);
    };
    let updated: Option<(String,)> = sqlx::query_as(
        r#"UPDATE "SignupRequest"
           SET "verificationTokenHash" = $2,
               "verificationExpiresAt" = $3::timestamp,
               status = 'PENDING_EMAIL'::"SignupStatus",
               "updatedAt" = $4::timestamp
           WHERE id::text = $1::text
             AND status = 'PENDING_EMAIL'::"SignupStatus"
             AND "verificationTokenHash" IS NOT DISTINCT FROM $5
           RETURNING id::text"#,
    )
    .bind(&id)
    .bind(new_token_hash)
    .bind(expires_at)
    .bind(wall_now())
    .bind(previous_hash.as_deref())
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if updated.is_none() {
        return Ok(None);
    }
    Ok(Some(Rotation {
        id,
        tenant_name,
        previous_hash,
        previous_expires_at,
    }))
}

/// Compensating restore after mail failure, conditional on the
/// rotated hash still being current.
pub async fn restore_verification(
    conn: &mut PgConnection,
    id: &str,
    rotated_hash: &str,
    previous_hash: Option<&str>,
    previous_expires_at: Option<&str>,
) -> Result<bool, ApiError> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"UPDATE "SignupRequest"
           SET "verificationTokenHash" = $3,
               "verificationExpiresAt" = $4::timestamp,
               "updatedAt" = $5::timestamp
           WHERE id::text = $1::text AND "verificationTokenHash" = $2
           RETURNING id::text"#,
    )
    .bind(id)
    .bind(rotated_hash)
    .bind(previous_hash)
    .bind(previous_expires_at)
    .bind(wall_now())
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.is_some())
}

// ── Catalogue (direct-purchase) ─────────────────────────────────

/// Latest usable plan version + plan summary (price ::text).
async fn latest_plan_version(
    conn: &mut PgConnection,
    plan_slug: &str,
) -> Result<Option<Value>, ApiError> {
    let row: Option<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object(
             'id', pv.id::text, 'planId', pv."planId"::text,
             'version', pv.version, 'price', pv.price::text,
             'interval', pv.interval::text,
             'intervalDays', pv."intervalDays",
             'features', pv.features, 'pricing', pv.pricing,
             'plan', jsonb_build_object(
               'id', p.id::text, 'slug', p.slug, 'name', p.name,
               'isActive', p."isActive", 'isPublic', p."isPublic",
               'isFree', p."isFree")) AS j
           FROM "PlanVersion" pv JOIN "Plan" p ON p.id::text = pv."planId"::text
           WHERE pv."archivedAt" IS NULL
             AND pv."effectiveFrom" <= $2::timestamp
             AND p.slug = $1 AND p."isActive" = true
           ORDER BY pv.version DESC, pv.id DESC LIMIT 1"#,
    )
    .bind(plan_slug)
    .bind(wall_now())
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}

/// Trial package resolution (resolveTrialPlanVersionSql).
pub async fn resolve_trial(
    conn: &mut PgConnection,
    plan_slug: Option<&str>,
) -> Result<Value, ApiError> {
    let slug = plan_slug
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("trial");
    let version = latest_plan_version(conn, slug).await?.ok_or_else(|| {
        bad(format!(
            "The trial package \"{slug}\" is not available. Please contact support."
        ))
    })?;
    let price =
        parse_poisha(version.get("price").and_then(Value::as_str).unwrap_or("0")).unwrap_or(0);
    let is_free = version
        .pointer("/plan/isFree")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !is_free && price > 0 {
        let name = version
            .pointer("/plan/name")
            .and_then(Value::as_str)
            .unwrap_or_default();
        return Err(bad(format!(
            "\"{name}\" is a paid package — choose it as a purchase, not a trial."
        )));
    }
    Ok(version)
}

/// Resolved purchase basket.
pub struct ResolvedPurchase {
    /// Plan version row (with plan summary).
    pub plan_version: Value,
    /// (add-on row, quantity) in selection order.
    pub modules: Vec<(Value, i64)>,
    /// Billing months.
    pub billing_months: i64,
    /// Normalised coupon code.
    pub coupon_code: Option<String>,
}

/// Purchase basket resolution (resolvePurchaseSelectionSql).
pub async fn resolve_purchase(
    conn: &mut PgConnection,
    plan_slug: Option<&str>,
    billing_months: Option<i64>,
    modules: &[ModuleSelection],
    coupon_code: Option<&str>,
) -> Result<ResolvedPurchase, ApiError> {
    let plan_slug = plan_slug.map(str::trim).unwrap_or_default();
    if plan_slug.is_empty() {
        return Err(bad("Choose a plan to purchase"));
    }
    let billing_months = billing_months.unwrap_or(1);
    if ![1, 12, 24].contains(&billing_months) {
        return Err(bad("billingMonths must be 1, 12 or 24"));
    }
    let selections = parse_module_selections(modules)?;
    let coupon_code = coupon_code
        .map(|c| c.trim().to_uppercase())
        .filter(|c| !c.is_empty());
    let plan_version = latest_plan_version(conn, plan_slug).await?;
    let Some(plan_version) =
        plan_version.filter(|v| v.pointer("/plan/isPublic").and_then(Value::as_bool) == Some(true))
    else {
        return Err(bad(format!(
            "The plan \"{plan_slug}\" is not available for purchase"
        )));
    };
    let price = parse_poisha(
        plan_version
            .get("price")
            .and_then(Value::as_str)
            .unwrap_or("0"),
    )
    .unwrap_or(0);
    let plan_name = plan_version
        .pointer("/plan/name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if plan_version
        .pointer("/plan/isFree")
        .and_then(Value::as_bool)
        == Some(true)
        || price <= 0
    {
        return Err(bad(format!(
            "\"{plan_name}\" is a free package — start it as a trial instead of purchasing it."
        )));
    }
    let interval = plan_version
        .get("interval")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if interval == "ONE_TIME" {
        return Err(bad("This plan cannot be purchased directly"));
    }
    let interval_days = plan_version.get("intervalDays").and_then(Value::as_i64);
    let interval_months = super::dto::interval_months(&interval, interval_days);
    if billing_months < interval_months {
        return Err(bad(format!(
            "This plan is billed every {interval_months} months — choose a billing period of at least {interval_months} months"
        )));
    }
    let mut resolved_modules: Vec<(Value, i64)> = Vec::new();
    if !selections.is_empty() {
        let ids: Vec<String> = selections.iter().map(|s| s.id.clone()).collect();
        let rows: Vec<(Value,)> = sqlx::query_as(
            r#"SELECT jsonb_build_object(
                 'id', id::text, 'slug', slug, 'name', name,
                 'price', price::text, 'interval', interval::text,
                 'intervalDays', "intervalDays", 'features', features) AS j
               FROM "AddOn"
               WHERE "isActive" = true AND "isPublic" = true
                 AND (id::text = ANY($1::text[]) OR slug = ANY($1::text[]))
               ORDER BY id ASC"#,
        )
        .bind(&ids)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        let add_ons: Vec<Value> = rows.into_iter().map(|r| r.0).collect();
        let mut seen: Vec<String> = Vec::new();
        for selection in &selections {
            let add_on = add_ons.iter().find(|a| {
                a.get("id").and_then(Value::as_str) == Some(selection.id.as_str())
                    || a.get("slug").and_then(Value::as_str) == Some(selection.id.as_str())
            });
            let Some(add_on) = add_on else {
                return Err(bad(format!(
                    "The module \"{}\" is not available for purchase",
                    selection.id
                )));
            };
            let add_on_id = add_on
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            if seen.contains(&add_on_id) {
                continue;
            }
            seen.push(add_on_id);
            if selection.quantity > 1
                && !is_quantity_module(
                    add_on
                        .get("slug")
                        .and_then(Value::as_str)
                        .unwrap_or_default(),
                    add_on.get("features").unwrap_or(&Value::Null),
                )
            {
                let name = add_on
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                return Err(bad(format!(
                    "\"{name}\" can only be purchased once (quantity 1)"
                )));
            }
            resolved_modules.push((add_on.clone(), selection.quantity));
        }
    }
    if let Some(code) = &coupon_code {
        let plan_id = plan_version
            .pointer("/plan/id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        assert_coupon_usable(conn, code, &plan_id).await?;
    }
    Ok(ResolvedPurchase {
        plan_version,
        modules: resolved_modules,
        billing_months,
        coupon_code,
    })
}

/// Coupon usability (assertCouponUsableSql); returns coupon row
/// (value Decimal ::text).
pub async fn assert_coupon_usable(
    conn: &mut PgConnection,
    code: &str,
    plan_id: &str,
) -> Result<Value, ApiError> {
    let normalized = code.trim().to_uppercase();
    let row: Option<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object(
             'id', id::text, 'code', code, 'type', type::text,
             'value', value::text, 'planIds', "planIds",
             'maxRedemptions', "maxRedemptions",
             'redeemedCount', "redeemedCount", 'isActive', "isActive",
             'expiresAt', to_char("expiresAt" AT TIME ZONE 'UTC',
               'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS j
           FROM "Coupon" WHERE code = $1 LIMIT 1"#,
    )
    .bind(&normalized)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(coupon) = row.map(|r| r.0) else {
        return Err(bad("Coupon code not found"));
    };
    if coupon.get("isActive").and_then(Value::as_bool) != Some(true) {
        return Err(bad("This coupon is not active"));
    }
    if let Some(expires) = coupon.get("expiresAt").and_then(Value::as_str)
        && expires.trim_end_matches('Z') <= wall_now().as_str()
    {
        return Err(bad("This coupon has expired"));
    }
    if let Some(max) = coupon.get("maxRedemptions").and_then(Value::as_i64) {
        let redeemed = coupon
            .get("redeemedCount")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        if redeemed >= max {
            return Err(bad("This coupon has reached its redemption limit"));
        }
    }
    let plan_ids: Vec<&str> = coupon
        .get("planIds")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    if !plan_ids.is_empty() && !plan_ids.contains(&plan_id) {
        return Err(bad("This coupon does not apply to this plan"));
    }
    Ok(coupon)
}

/// Purchase invoice totals in poisha: (subtotal, advance_discount).
/// Node buildPurchaseInvoice (lines collapsed to totals; the
/// included-in-package rule prices a module 0).
pub fn purchase_totals_poisha(resolved: &ResolvedPurchase) -> (i128, i128) {
    let version = &resolved.plan_version;
    let base_fee = version
        .pointer("/pricing/baseFee/amount")
        .and_then(|v| match v {
            Value::Number(n) => parse_poisha(&n.to_string()),
            Value::String(s) => parse_poisha(s),
            _ => None,
        });
    let plan_price = base_fee.unwrap_or_else(|| {
        parse_poisha(version.get("price").and_then(Value::as_str).unwrap_or("0")).unwrap_or(0)
    });
    let (plan_gross, mut advance) = recurring_charge_poisha(
        plan_price,
        version
            .get("interval")
            .and_then(Value::as_str)
            .unwrap_or(""),
        version.get("intervalDays").and_then(Value::as_i64),
        1,
        resolved.billing_months,
    );
    let mut subtotal = plan_gross;
    let plan_features: Vec<&str> = version
        .get("features")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    for (add_on, quantity) in &resolved.modules {
        let features: Vec<&str> = add_on
            .get("features")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        let included = !features.is_empty() && features.iter().all(|k| plan_features.contains(k));
        if included {
            continue;
        }
        let price =
            parse_poisha(add_on.get("price").and_then(Value::as_str).unwrap_or("0")).unwrap_or(0);
        let interval = add_on.get("interval").and_then(Value::as_str).unwrap_or("");
        if interval == "ONE_TIME" {
            subtotal += price * *quantity as i128;
            continue;
        }
        let (gross, discount) = recurring_charge_poisha(
            price,
            interval,
            add_on.get("intervalDays").and_then(Value::as_i64),
            *quantity,
            resolved.billing_months,
        );
        advance += discount;
        subtotal += gross;
    }
    (subtotal, advance)
}

/// Coupon discount for a quote (poisha).
pub fn quote_coupon_discount(coupon: &Value, after_advance: i128) -> i128 {
    coupon_discount_poisha(
        coupon
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default(),
        coupon.get("value").and_then(Value::as_str).unwrap_or("0"),
        after_advance,
    )
}

/// Trial defaults from stored settings rows (Node
/// SettingsService.getTrialDefaults defaults).
pub fn trial_flags(rows: &serde_json::Map<String, Value>) -> (bool, bool) {
    let trial = rows.get("trial_defaults").and_then(Value::as_object);
    let require_email = trial
        .and_then(|t| t.get("requireEmailVerification"))
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let require_phone = trial
        .and_then(|t| t.get("requirePhoneVerification"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    (require_email, require_phone)
}

/// Basket JSON for the signup row / response.
pub fn basket_json(intent: &str, plan_slug: &str, modules: &[(String, i64)]) -> Value {
    let _ = (intent, plan_slug);
    json!(
        modules
            .iter()
            .map(|(id, quantity)| json!({"id": id, "quantity": quantity}))
            .collect::<Vec<_>>()
    )
}
