//! Organization-write repo (AUTH-DESIGN §2 tables: organization,
//! member, invitation, organizationRole). Same tables, no DDL.
//! All values parameter-bound; camelCase identifiers quoted.

use serde_json::{Value, json};
use sqlx::PgPool;
use time::OffsetDateTime;

use crate::model::{MemberRow, OrgRow, iso_ms};

const MEMBER_COLS: &str =
    "id, \"organizationId\", \"userId\", role, \"createdAt\"::timestamptz AS \"createdAt\"";
const ORG_COLS: &str =
    "id, name, slug, logo, \"createdAt\"::timestamptz AS \"createdAt\", metadata";
// AUTH-DESIGN §2 lists no invitation.createdAt; select typed NULL
// so the JSON shape keeps the key without assuming the column.
const INV_COLS: &str = "id, \"organizationId\", email, role, status, \"expiresAt\"::timestamptz AS \"expiresAt\", \
    \"inviterId\", NULL::timestamptz AS \"createdAt\"";
const ROLE_COLS: &str = "id, \"organizationId\", role, permission, \"createdAt\"::timestamptz AS \"createdAt\", \"updatedAt\"::timestamptz AS \"updatedAt\"";

/// `invitation` row.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct InvitationRow {
    /// id
    pub id: String,
    /// organizationId
    #[sqlx(rename = "organizationId")]
    pub organization_id: String,
    /// email (lower-cased on write)
    pub email: String,
    /// role
    pub role: String,
    /// status: pending/accepted/rejected/canceled
    pub status: String,
    /// expiresAt (48 h from creation)
    #[sqlx(rename = "expiresAt")]
    pub expires_at: OffsetDateTime,
    /// inviterId
    #[sqlx(rename = "inviterId")]
    pub inviter_id: String,
    /// createdAt (may be absent in older DDL; selected when present)
    #[sqlx(rename = "createdAt")]
    pub created_at: Option<OffsetDateTime>,
}

impl InvitationRow {
    /// BA invitation JSON.
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "organizationId": self.organization_id,
            "email": self.email,
            "role": self.role,
            "status": self.status,
            "expiresAt": iso_ms(self.expires_at),
            "inviterId": self.inviter_id,
            "createdAt": self.created_at.map(iso_ms),
        })
    }
}

/// `organizationRole` row (dynamic access control).
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct OrgRoleRow {
    /// id
    pub id: String,
    /// organizationId
    #[sqlx(rename = "organizationId")]
    pub organization_id: String,
    /// role name
    pub role: String,
    /// permission JSON text
    pub permission: String,
    /// createdAt
    #[sqlx(rename = "createdAt")]
    pub created_at: Option<OffsetDateTime>,
    /// updatedAt
    #[sqlx(rename = "updatedAt")]
    pub updated_at: Option<OffsetDateTime>,
}

impl OrgRoleRow {
    /// BA dynamic-role JSON (permission parsed).
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "organizationId": self.organization_id,
            "role": self.role,
            "permission": crate::org_access::permission_value(&self.permission),
            "createdAt": self.created_at.map(iso_ms),
            "updatedAt": self.updated_at.map(iso_ms),
        })
    }
}

/// Organization by slug (check-slug / update uniqueness).
pub async fn org_by_slug(pool: &PgPool, slug: &str) -> sqlx::Result<Option<OrgRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {ORG_COLS} FROM organization WHERE slug = $1 LIMIT 1"
    )))
    .bind(slug)
    .fetch_optional(pool)
    .await
}

/// Update organization fields; `None` leaves the column unchanged
/// (metadata stored as JSON text, BA shape).
#[allow(clippy::too_many_arguments)]
pub async fn update_org(
    pool: &PgPool,
    org_id: &str,
    name: Option<&str>,
    slug: Option<&str>,
    logo: Option<Option<&str>>,
    metadata: Option<Option<&str>>,
) -> sqlx::Result<Option<OrgRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "UPDATE organization SET name = COALESCE($2, name), slug = COALESCE($3, slug), \
         logo = CASE WHEN $4 THEN $5 ELSE logo END, \
         metadata = CASE WHEN $6 THEN $7 ELSE metadata END \
         WHERE id = $1 RETURNING {ORG_COLS}"
    )))
    .bind(org_id)
    .bind(name)
    .bind(slug)
    .bind(logo.is_some())
    .bind(logo.flatten())
    .bind(metadata.is_some())
    .bind(metadata.flatten())
    .fetch_optional(pool)
    .await
}

/// Delete an organization and its dependent rows in one tx.
/// Children deleted explicitly (FK cascade presence is DDL-drift
/// territory, AUTH-DESIGN §2 — never rely on it); sessions pointing
/// at the org have activeOrganizationId cleared, not deleted.
pub async fn delete_org(pool: &PgPool, org_id: &str) -> sqlx::Result<u64> {
    let mut tx = pool.begin().await?;
    sqlx::query(
        "UPDATE session SET \"activeOrganizationId\" = NULL WHERE \"activeOrganizationId\" = $1",
    )
    .bind(org_id)
    .execute(&mut *tx)
    .await?;
    for table in ["invitation", "\"organizationRole\"", "member"] {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "DELETE FROM {table} WHERE \"organizationId\" = $1"
        )))
        .bind(org_id)
        .execute(&mut *tx)
        .await?;
    }
    let r = sqlx::query("DELETE FROM organization WHERE id = $1")
        .bind(org_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(r.rows_affected())
}

/// Member count of an org (membershipLimit gate).
pub async fn count_members(pool: &PgPool, org_id: &str) -> sqlx::Result<i64> {
    let row: (i64,) = sqlx::query_as("SELECT COUNT(*) FROM member WHERE \"organizationId\" = $1")
        .bind(org_id)
        .fetch_one(pool)
        .await?;
    Ok(row.0)
}

/// Count of members whose role list contains owner.
pub async fn count_owners(pool: &PgPool, org_id: &str) -> sqlx::Result<i64> {
    let roles: Vec<(String,)> =
        sqlx::query_as("SELECT role FROM member WHERE \"organizationId\" = $1")
            .bind(org_id)
            .fetch_all(pool)
            .await?;
    Ok(roles
        .iter()
        .filter(|(r,)| crate::org_access::is_owner(r))
        .count() as i64)
}

/// Member by member-id within an org.
pub async fn member_by_id(
    pool: &PgPool,
    org_id: &str,
    member_id: &str,
) -> sqlx::Result<Option<MemberRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {MEMBER_COLS} FROM member WHERE \"organizationId\" = $1 AND id = $2"
    )))
    .bind(org_id)
    .bind(member_id)
    .fetch_optional(pool)
    .await
}

/// Member of an org by user email (remove-member email form).
pub async fn member_by_email(
    pool: &PgPool,
    org_id: &str,
    email: &str,
) -> sqlx::Result<Option<MemberRow>> {
    sqlx::query_as(
        "SELECT m.id, m.\"organizationId\", m.\"userId\", m.role, m.\"createdAt\"::timestamptz AS \"createdAt\" \
         FROM member m JOIN \"user\" u ON u.id = m.\"userId\" \
         WHERE m.\"organizationId\" = $1 AND lower(u.email) = lower($2) LIMIT 1",
    )
    .bind(org_id)
    .bind(email)
    .fetch_optional(pool)
    .await
}

/// Member row for (org, user).
pub async fn member_of(
    pool: &PgPool,
    org_id: &str,
    user_id: &str,
) -> sqlx::Result<Option<MemberRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {MEMBER_COLS} FROM member WHERE \"organizationId\" = $1 AND \"userId\" = $2 LIMIT 1"
    )))
    .bind(org_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await
}

/// Members page with user summary (list-members BA shape).
pub async fn list_members_page(
    pool: &PgPool,
    org_id: &str,
    limit: i64,
    offset: i64,
) -> sqlx::Result<Vec<Value>> {
    #[derive(sqlx::FromRow)]
    struct Row {
        id: String,
        #[sqlx(rename = "organizationId")]
        organization_id: String,
        #[sqlx(rename = "userId")]
        user_id: String,
        role: String,
        #[sqlx(rename = "createdAt")]
        created_at: OffsetDateTime,
        user_name: String,
        user_email: String,
        user_image: Option<String>,
    }
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT m.id, m.\"organizationId\", m.\"userId\", m.role, m.\"createdAt\"::timestamptz AS \"createdAt\", \
         u.name AS user_name, u.email AS user_email, u.image AS user_image \
         FROM member m JOIN \"user\" u ON u.id = m.\"userId\" \
         WHERE m.\"organizationId\" = $1 ORDER BY m.\"createdAt\" ASC LIMIT $2 OFFSET $3",
    )
    .bind(org_id)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .iter()
        .map(|r| {
            json!({
                "id": r.id, "organizationId": r.organization_id, "userId": r.user_id,
                "role": r.role, "createdAt": iso_ms(r.created_at),
                "user": {"id": r.user_id, "name": r.user_name, "email": r.user_email, "image": r.user_image},
            })
        })
        .collect())
}

/// Insert a member row.
pub async fn insert_member(
    pool: &PgPool,
    id: &str,
    org_id: &str,
    user_id: &str,
    role: &str,
    now: OffsetDateTime,
) -> sqlx::Result<MemberRow> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "INSERT INTO member (id, \"organizationId\", \"userId\", role, \"createdAt\") \
         VALUES ($1,$2,$3,$4,$5) RETURNING {MEMBER_COLS}"
    )))
    .bind(id)
    .bind(org_id)
    .bind(user_id)
    .bind(role)
    .bind(now)
    .fetch_one(pool)
    .await
}

/// Delete a member row by id; clears that user's active-org pointer
/// for this org in the same tx.
pub async fn delete_member(pool: &PgPool, org_id: &str, member: &MemberRow) -> sqlx::Result<()> {
    let mut tx = pool.begin().await?;
    sqlx::query(
        "UPDATE session SET \"activeOrganizationId\" = NULL \
         WHERE \"userId\" = $1 AND \"activeOrganizationId\" = $2",
    )
    .bind(&member.user_id)
    .bind(org_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM member WHERE id = $1 AND \"organizationId\" = $2")
        .bind(&member.id)
        .bind(org_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await
}

/// Update a member's role.
pub async fn update_member_role(
    pool: &PgPool,
    org_id: &str,
    member_id: &str,
    role: &str,
) -> sqlx::Result<Option<MemberRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "UPDATE member SET role = $3 WHERE \"organizationId\" = $1 AND id = $2 \
         RETURNING {MEMBER_COLS}"
    )))
    .bind(org_id)
    .bind(member_id)
    .bind(role)
    .fetch_optional(pool)
    .await
}

/// Invitation by id.
pub async fn invitation_by_id(pool: &PgPool, id: &str) -> sqlx::Result<Option<InvitationRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {INV_COLS} FROM invitation WHERE id = $1"
    )))
    .bind(id)
    .fetch_optional(pool)
    .await
}

/// Pending invitation for (org, email), if any.
pub async fn pending_invitation(
    pool: &PgPool,
    org_id: &str,
    email: &str,
) -> sqlx::Result<Option<InvitationRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {INV_COLS} FROM invitation WHERE \"organizationId\" = $1 \
         AND lower(email) = lower($2) AND status = 'pending' AND \"expiresAt\" > now() \
         ORDER BY \"expiresAt\" DESC LIMIT 1"
    )))
    .bind(org_id)
    .bind(email)
    .fetch_optional(pool)
    .await
}

/// All invitations of an org, newest first.
pub async fn list_invitations(pool: &PgPool, org_id: &str) -> sqlx::Result<Vec<InvitationRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {INV_COLS} FROM invitation WHERE \"organizationId\" = $1 \
         ORDER BY \"expiresAt\" DESC"
    )))
    .bind(org_id)
    .fetch_all(pool)
    .await
}

/// Insert an invitation (status pending).
#[allow(clippy::too_many_arguments)]
pub async fn insert_invitation(
    pool: &PgPool,
    id: &str,
    org_id: &str,
    email: &str,
    role: &str,
    expires_at: OffsetDateTime,
    inviter_id: &str,
    _now: OffsetDateTime,
) -> sqlx::Result<InvitationRow> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "INSERT INTO invitation (id, \"organizationId\", email, role, status, \
         \"expiresAt\", \"inviterId\") \
         VALUES ($1,$2,$3,$4,'pending',$5,$6) RETURNING {INV_COLS}"
    )))
    .bind(id)
    .bind(org_id)
    .bind(email)
    .bind(role)
    .bind(expires_at)
    .bind(inviter_id)
    .fetch_one(pool)
    .await
}

/// Refresh a pending invitation on resend (new expiry/role/inviter).
pub async fn refresh_invitation(
    pool: &PgPool,
    id: &str,
    role: &str,
    expires_at: OffsetDateTime,
    inviter_id: &str,
) -> sqlx::Result<Option<InvitationRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "UPDATE invitation SET role = $2, \"expiresAt\" = $3, \"inviterId\" = $4, \
         status = 'pending' WHERE id = $1 RETURNING {INV_COLS}"
    )))
    .bind(id)
    .bind(role)
    .bind(expires_at)
    .bind(inviter_id)
    .fetch_optional(pool)
    .await
}

/// Set invitation status (accepted/rejected/canceled).
pub async fn set_invitation_status(
    pool: &PgPool,
    id: &str,
    status: &str,
) -> sqlx::Result<Option<InvitationRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "UPDATE invitation SET status = $2 WHERE id = $1 RETURNING {INV_COLS}"
    )))
    .bind(id)
    .bind(status)
    .fetch_optional(pool)
    .await
}

/// Dynamic roles of an org.
pub async fn list_org_roles(pool: &PgPool, org_id: &str) -> sqlx::Result<Vec<OrgRoleRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {ROLE_COLS} FROM \"organizationRole\" WHERE \"organizationId\" = $1 \
         ORDER BY \"createdAt\" ASC"
    )))
    .bind(org_id)
    .fetch_all(pool)
    .await
}

/// Dynamic role by name within an org.
pub async fn org_role_by_name(
    pool: &PgPool,
    org_id: &str,
    role: &str,
) -> sqlx::Result<Option<OrgRoleRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {ROLE_COLS} FROM \"organizationRole\" \
         WHERE \"organizationId\" = $1 AND role = $2 LIMIT 1"
    )))
    .bind(org_id)
    .bind(role)
    .fetch_optional(pool)
    .await
}

/// Dynamic role by id within an org.
pub async fn org_role_by_id(
    pool: &PgPool,
    org_id: &str,
    id: &str,
) -> sqlx::Result<Option<OrgRoleRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {ROLE_COLS} FROM \"organizationRole\" \
         WHERE \"organizationId\" = $1 AND id = $2 LIMIT 1"
    )))
    .bind(org_id)
    .bind(id)
    .fetch_optional(pool)
    .await
}

/// Insert a dynamic role.
pub async fn insert_org_role(
    pool: &PgPool,
    id: &str,
    org_id: &str,
    role: &str,
    permission: &str,
    now: OffsetDateTime,
) -> sqlx::Result<OrgRoleRow> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "INSERT INTO \"organizationRole\" (id, \"organizationId\", role, permission, \
         \"createdAt\", \"updatedAt\") VALUES ($1,$2,$3,$4,$5,$5) RETURNING {ROLE_COLS}"
    )))
    .bind(id)
    .bind(org_id)
    .bind(role)
    .bind(permission)
    .bind(now)
    .fetch_one(pool)
    .await
}

/// Update a dynamic role's name and/or permission.
pub async fn update_org_role(
    pool: &PgPool,
    org_id: &str,
    id: &str,
    role: Option<&str>,
    permission: Option<&str>,
    now: OffsetDateTime,
) -> sqlx::Result<Option<OrgRoleRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "UPDATE \"organizationRole\" SET role = COALESCE($3, role), \
         permission = COALESCE($4, permission), \"updatedAt\" = $5 \
         WHERE \"organizationId\" = $1 AND id = $2 RETURNING {ROLE_COLS}"
    )))
    .bind(org_id)
    .bind(id)
    .bind(role)
    .bind(permission)
    .bind(now)
    .fetch_optional(pool)
    .await
}

/// Delete a dynamic role by id within an org.
pub async fn delete_org_role(pool: &PgPool, org_id: &str, id: &str) -> sqlx::Result<u64> {
    let r =
        sqlx::query("DELETE FROM \"organizationRole\" WHERE \"organizationId\" = $1 AND id = $2")
            .bind(org_id)
            .bind(id)
            .execute(pool)
            .await?;
    Ok(r.rows_affected())
}
