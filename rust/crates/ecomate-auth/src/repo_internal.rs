//! Internal service-to-service writes (Node auth-service
//! internal-routes.ts + org-limits.ts): central user create/update
//! and organization provisioning for signup / tenant-create
//! provisioning. Adapter-level rows only — no session is minted
//! and no verification mail is sent for a system-created user.
//! Passwords arrive pre-hashed (BA scrypt) and are never selected
//! back or logged.

use sqlx::PgPool;
use time::OffsetDateTime;
use uuid::Uuid;

use crate::model::OrgRow;

/// Outcome of an organization provision attempt (Node
/// provisionOrganization error codes).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProvisionOrg {
    /// Org + owner member ensured (created or idempotent retry).
    Done {
        id: String,
        name: String,
        slug: String,
    },
    /// The user does not exist.
    UserNotFound,
    /// Slug/id belongs to a different org or owner.
    AlreadyExists,
    /// The user already belongs to the organization limit.
    LimitReached,
}

/// Create a central user (+ credential account when a hash is
/// given, + member row when org/role are given) in one tx.
/// `email_verified` defaults true at the handler (Node D7 flip).
/// Returns false on a unique-email clash (409 email_exists).
#[allow(clippy::too_many_arguments)]
pub async fn insert_internal_user(
    pool: &PgPool,
    id: &str,
    name: &str,
    email: &str,
    email_verified: bool,
    password_hash: Option<&str>,
    organization_id: Option<&str>,
    org_role: Option<&str>,
    now: OffsetDateTime,
) -> sqlx::Result<bool> {
    let mut tx = pool.begin().await?;
    let inserted = sqlx::query(
        "INSERT INTO \"user\" (id, name, email, \"emailVerified\", role, \
         \"createdAt\", \"updatedAt\") VALUES ($1,$2,$3,$4,'user',$5,$5) \
         ON CONFLICT (email) DO NOTHING",
    )
    .bind(id)
    .bind(name)
    .bind(email)
    .bind(email_verified)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    if inserted.rows_affected() == 0 {
        tx.rollback().await?;
        return Ok(false);
    }
    if let Some(hash) = password_hash {
        sqlx::query(
            "INSERT INTO account (id, \"accountId\", \"providerId\", \"userId\", password, \
             \"createdAt\", \"updatedAt\") VALUES ($1,$2,'credential',$2,$3,$4,$4)",
        )
        .bind(format!("acc_{}", Uuid::new_v4()))
        .bind(id)
        .bind(hash)
        .bind(now)
        .execute(&mut *tx)
        .await?;
    }
    if let (Some(org_id), Some(role)) = (organization_id, org_role) {
        sqlx::query(
            "INSERT INTO member (id, \"organizationId\", \"userId\", role, \"createdAt\") \
             VALUES ($1,$2,$3,$4,$5)",
        )
        .bind(format!("mem_{}", Uuid::new_v4()))
        .bind(org_id)
        .bind(id)
        .bind(role)
        .bind(now)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(true)
}

/// Patch a central user (name/email/emailVerified subset) in one
/// tx with the optional credential upsert and member-row change.
/// `org_role: Some(None)` removes the membership (Node orgRole
/// null). Member-limit breach rolls the whole tx back and
/// returns `Ok(false)`; the caller maps it to 403.
#[allow(clippy::too_many_arguments)]
pub async fn update_internal_user(
    pool: &PgPool,
    user_id: &str,
    name: Option<&str>,
    email: Option<&str>,
    email_verified: Option<bool>,
    password_hash: Option<&str>,
    organization_id: Option<&str>,
    org_role: Option<Option<&str>>,
    membership_limit: i64,
    now: OffsetDateTime,
) -> sqlx::Result<bool> {
    let mut tx = pool.begin().await?;
    if name.is_some() || email.is_some() || email_verified.is_some() {
        sqlx::query(
            "UPDATE \"user\" SET name = COALESCE($2, name), \
             email = COALESCE($3, email), \
             \"emailVerified\" = COALESCE($4, \"emailVerified\"), \
             \"updatedAt\" = $5 WHERE id = $1",
        )
        .bind(user_id)
        .bind(name)
        .bind(email)
        .bind(email_verified)
        .bind(now)
        .execute(&mut *tx)
        .await?;
    }
    if let Some(hash) = password_hash {
        let updated = sqlx::query(
            "UPDATE account SET password = $1, \"updatedAt\" = $2 \
             WHERE \"userId\" = $3 AND \"providerId\" = 'credential'",
        )
        .bind(hash)
        .bind(now)
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() == 0 {
            sqlx::query(
                "INSERT INTO account (id, \"accountId\", \"providerId\", \"userId\", password, \
                 \"createdAt\", \"updatedAt\") VALUES ($1,$2,'credential',$2,$3,$4,$4)",
            )
            .bind(format!("acc_{}", Uuid::new_v4()))
            .bind(user_id)
            .bind(hash)
            .bind(now)
            .execute(&mut *tx)
            .await?;
        }
    }
    if let Some(org_id) = organization_id {
        match org_role {
            Some(None) => {
                sqlx::query("DELETE FROM member WHERE \"organizationId\" = $1 AND \"userId\" = $2")
                    .bind(org_id)
                    .bind(user_id)
                    .execute(&mut *tx)
                    .await?;
            }
            Some(Some(role)) => {
                let existing: Option<(String,)> = sqlx::query_as(
                    "SELECT id FROM member WHERE \"organizationId\" = $1 AND \"userId\" = $2 LIMIT 1",
                )
                .bind(org_id)
                .bind(user_id)
                .fetch_optional(&mut *tx)
                .await?;
                if let Some((member_id,)) = existing {
                    sqlx::query("UPDATE member SET role = $2 WHERE id = $1")
                        .bind(member_id)
                        .bind(role)
                        .execute(&mut *tx)
                        .await?;
                } else {
                    let (count,): (i64,) =
                        sqlx::query_as("SELECT count(*) FROM member WHERE \"organizationId\" = $1")
                            .bind(org_id)
                            .fetch_one(&mut *tx)
                            .await?;
                    if count >= membership_limit {
                        tx.rollback().await?;
                        return Ok(false);
                    }
                    sqlx::query(
                        "INSERT INTO member (id, \"organizationId\", \"userId\", role, \"createdAt\") \
                         VALUES ($1,$2,$3,$4,$5)",
                    )
                    .bind(format!("mem_{}", Uuid::new_v4()))
                    .bind(org_id)
                    .bind(user_id)
                    .bind(role)
                    .bind(now)
                    .execute(&mut *tx)
                    .await?;
                }
            }
            None => {}
        }
    }
    tx.commit().await?;
    Ok(true)
}

/// Member count of an org (membership-limit guard).
pub async fn member_count(pool: &PgPool, org_id: &str) -> sqlx::Result<i64> {
    let (count,): (i64,) =
        sqlx::query_as("SELECT count(*) FROM member WHERE \"organizationId\" = $1")
            .bind(org_id)
            .fetch_one(pool)
            .await?;
    Ok(count)
}

/// Provision an organization + owner member (Node
/// provisionOrganization): idempotent only for the exact tenant
/// org (id + slug, same owner); a slug/id owned by someone else
/// is a conflict, never stolen. The org limit applies to new
/// orgs only.
pub async fn provision_organization(
    pool: &PgPool,
    user_id: &str,
    name: &str,
    slug: &str,
    organization_id: Option<&str>,
    org_limit: i64,
    now: OffsetDateTime,
) -> sqlx::Result<ProvisionOrg> {
    if crate::repo::user_by_id(pool, user_id).await?.is_none() {
        return Ok(ProvisionOrg::UserNotFound);
    }
    let by_slug = crate::repo_org::org_by_slug(pool, slug).await?;
    if let Some(existing) = &by_slug
        && organization_id != Some(existing.id.as_str())
    {
        return Ok(ProvisionOrg::AlreadyExists);
    }
    if let Some(org_id) = organization_id
        && let Some(existing) = crate::repo::org_by_id(pool, org_id).await?
    {
        if existing.slug.as_deref() != Some(slug) {
            return Ok(ProvisionOrg::AlreadyExists);
        }
        return ensure_owner_member(pool, &existing, user_id, now).await;
    }
    let (count,): (i64,) = sqlx::query_as("SELECT count(*) FROM member WHERE \"userId\" = $1")
        .bind(user_id)
        .fetch_one(pool)
        .await?;
    if count >= org_limit.clamp(1, 1000) {
        return Ok(ProvisionOrg::LimitReached);
    }
    let org_id = organization_id
        .map(str::to_string)
        .unwrap_or_else(|| format!("org_{}", Uuid::new_v4()));
    let mut tx = pool.begin().await?;
    sqlx::query("INSERT INTO organization (id, name, slug, \"createdAt\") VALUES ($1,$2,$3,$4)")
        .bind(&org_id)
        .bind(name)
        .bind(slug)
        .bind(now)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT INTO member (id, \"organizationId\", \"userId\", role, \"createdAt\") \
         VALUES ($1,$2,$3,'owner',$4)",
    )
    .bind(format!("mem_{}", Uuid::new_v4()))
    .bind(&org_id)
    .bind(user_id)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(ProvisionOrg::Done {
        id: org_id,
        name: name.to_string(),
        slug: slug.to_string(),
    })
}

/// Idempotent-retry leg: the exact org exists; ensure this user
/// is its owner member without stealing another owner's org.
async fn ensure_owner_member(
    pool: &PgPool,
    org: &OrgRow,
    user_id: &str,
    now: OffsetDateTime,
) -> sqlx::Result<ProvisionOrg> {
    let role = crate::repo::membership_role(pool, &org.id, user_id).await?;
    if role.as_deref() == Some("owner") {
        return Ok(done(org));
    }
    let (owners,): (i64,) = sqlx::query_as(
        "SELECT count(*) FROM member WHERE \"organizationId\" = $1 AND role = 'owner'",
    )
    .bind(&org.id)
    .fetch_one(pool)
    .await?;
    if owners > 0 {
        return Ok(ProvisionOrg::AlreadyExists);
    }
    if role.is_some() {
        sqlx::query(
            "UPDATE member SET role = 'owner' WHERE \"organizationId\" = $1 AND \"userId\" = $2",
        )
        .bind(&org.id)
        .bind(user_id)
        .execute(pool)
        .await?;
    } else {
        sqlx::query(
            "INSERT INTO member (id, \"organizationId\", \"userId\", role, \"createdAt\") \
             VALUES ($1,$2,$3,'owner',$4)",
        )
        .bind(format!("mem_{}", Uuid::new_v4()))
        .bind(&org.id)
        .bind(user_id)
        .bind(now)
        .execute(pool)
        .await?;
    }
    Ok(done(org))
}

fn done(org: &OrgRow) -> ProvisionOrg {
    ProvisionOrg::Done {
        id: org.id.clone(),
        name: org.name.clone(),
        slug: org.slug.clone().unwrap_or_default(),
    }
}
