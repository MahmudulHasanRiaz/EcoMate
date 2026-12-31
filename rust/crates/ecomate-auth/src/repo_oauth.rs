//! OAuth account + handoff SQL (wave 17). Same tables as Node:
//! `account`, `social_handoff`, `impersonation_handoff`,
//! `verification` (OAuth state). Claims are single conditional
//! UPDATE..RETURNING — never read-then-write (service-tables.ts).

use sqlx::PgPool;
use time::OffsetDateTime;

use crate::model::UserRow;

/// `account` row (OAuth-relevant columns).
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct AccountRow {
    /// id
    pub id: String,
    /// accountId (provider subject)
    #[sqlx(rename = "accountId")]
    pub account_id: String,
    /// providerId
    #[sqlx(rename = "providerId")]
    pub provider_id: String,
    /// userId
    #[sqlx(rename = "userId")]
    pub user_id: String,
}

const ACCOUNT_COLS: &str = "id, \"accountId\", \"providerId\", \"userId\"";

/// Account owner lookup (BA findAccountOwnerByKey): the account row
/// for (providerId, accountId), if any. Duplicate rows are possible
/// (index deliberately not unique) — oldest wins, corpus-owed.
pub async fn account_by_provider_key(
    pool: &PgPool,
    provider_id: &str,
    account_id: &str,
) -> sqlx::Result<Option<AccountRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {ACCOUNT_COLS} FROM account WHERE \"providerId\" = $1 \
         AND \"accountId\" = $2 ORDER BY \"createdAt\" ASC LIMIT 1"
    )))
    .bind(provider_id)
    .bind(account_id)
    .fetch_optional(pool)
    .await
}

/// OAuth tokens to persist on an account row. Values are stored
/// exactly as BA stores them with `encryptOAuthTokens` unset
/// (plaintext; EcoMate does not enable it — auth-options).
#[derive(Default, Clone)]
pub struct AccountTokens {
    /// accessToken
    pub access_token: Option<String>,
    /// refreshToken
    pub refresh_token: Option<String>,
    /// idToken
    pub id_token: Option<String>,
    /// accessTokenExpiresAt
    pub access_token_expires_at: Option<OffsetDateTime>,
    /// refreshTokenExpiresAt
    pub refresh_token_expires_at: Option<OffsetDateTime>,
    /// scope (comma-joined)
    pub scope: Option<String>,
}

/// Insert an OAuth account row (link / sign-up).
#[allow(clippy::too_many_arguments)]
pub async fn insert_oauth_account(
    pool: &PgPool,
    provider_id: &str,
    account_id: &str,
    user_id: &str,
    tokens: &AccountTokens,
    now: OffsetDateTime,
) -> sqlx::Result<()> {
    sqlx::query(
        "INSERT INTO account (id, \"accountId\", \"providerId\", \"userId\", \
         \"accessToken\", \"refreshToken\", \"idToken\", \
         \"accessTokenExpiresAt\", \"refreshTokenExpiresAt\", scope, \
         \"createdAt\", \"updatedAt\") \
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11)",
    )
    .bind(crate::formats::generate_id(32))
    .bind(account_id)
    .bind(provider_id)
    .bind(user_id)
    .bind(&tokens.access_token)
    .bind(&tokens.refresh_token)
    .bind(&tokens.id_token)
    .bind(tokens.access_token_expires_at)
    .bind(tokens.refresh_token_expires_at)
    .bind(&tokens.scope)
    .bind(now)
    .execute(pool)
    .await?;
    Ok(())
}

/// Refresh tokens on an existing account (updateAccountOnSignIn).
/// Only provided fields overwrite (BA drops undefined).
pub async fn update_oauth_account_tokens(
    pool: &PgPool,
    id: &str,
    tokens: &AccountTokens,
    now: OffsetDateTime,
) -> sqlx::Result<()> {
    sqlx::query(
        "UPDATE account SET \
         \"accessToken\" = COALESCE($1, \"accessToken\"), \
         \"refreshToken\" = COALESCE($2, \"refreshToken\"), \
         \"idToken\" = COALESCE($3, \"idToken\"), \
         \"accessTokenExpiresAt\" = COALESCE($4, \"accessTokenExpiresAt\"), \
         \"refreshTokenExpiresAt\" = COALESCE($5, \"refreshTokenExpiresAt\"), \
         \"updatedAt\" = $6 WHERE id = $7",
    )
    .bind(&tokens.access_token)
    .bind(&tokens.refresh_token)
    .bind(&tokens.id_token)
    .bind(tokens.access_token_expires_at)
    .bind(tokens.refresh_token_expires_at)
    .bind(now)
    .bind(id)
    .execute(pool)
    .await?;
    Ok(())
}

/// Insert user + OAuth account in one tx (social sign-up).
/// platformRole is never written (input:false + hook strip).
#[allow(clippy::too_many_arguments)]
pub async fn insert_user_with_oauth_account(
    pool: &PgPool,
    user: &UserRow,
    provider_id: &str,
    account_id: &str,
    tokens: &AccountTokens,
    now: OffsetDateTime,
) -> sqlx::Result<()> {
    let mut tx = pool.begin().await?;
    sqlx::query(
        "INSERT INTO \"user\" (id, name, email, \"emailVerified\", image, \
         \"createdAt\", \"updatedAt\") VALUES ($1,$2,$3,$4,$5,$6,$6)",
    )
    .bind(&user.id)
    .bind(&user.name)
    .bind(&user.email)
    .bind(user.email_verified)
    .bind(&user.image)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO account (id, \"accountId\", \"providerId\", \"userId\", \
         \"accessToken\", \"refreshToken\", \"idToken\", \
         \"accessTokenExpiresAt\", \"refreshTokenExpiresAt\", scope, \
         \"createdAt\", \"updatedAt\") \
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11)",
    )
    .bind(crate::formats::generate_id(32))
    .bind(account_id)
    .bind(provider_id)
    .bind(&user.id)
    .bind(&tokens.access_token)
    .bind(&tokens.refresh_token)
    .bind(&tokens.id_token)
    .bind(tokens.access_token_expires_at)
    .bind(tokens.refresh_token_expires_at)
    .bind(&tokens.scope)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await
}

/// Atomically consume a verification row by identifier
/// (OAuth state parse: find + delete in BA; one DELETE..RETURNING
/// here so a state can never be replayed concurrently).
pub async fn consume_verification_value(
    pool: &PgPool,
    identifier: &str,
) -> sqlx::Result<Option<String>> {
    let row: Option<(String,)> = sqlx::query_as(
        "DELETE FROM verification WHERE id = ( \
           SELECT id FROM verification WHERE identifier = $1 \
           ORDER BY \"createdAt\" DESC LIMIT 1) RETURNING value",
    )
    .bind(identifier)
    .fetch_optional(pool)
    .await?;
    Ok(row.map(|(v,)| v))
}

/// `social_handoff` row.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct SocialHandoffRow {
    /// id
    pub id: String,
    /// userId
    #[sqlx(rename = "userId")]
    pub user_id: String,
    /// organizationId (tenant id or `platform` sentinel)
    #[sqlx(rename = "organizationId")]
    pub organization_id: String,
    /// returnTo (full URL, or `app`)
    #[sqlx(rename = "returnTo")]
    pub return_to: String,
}

/// Mint a social handoff row (hash only at rest; UUID id, Node parity).
pub async fn insert_social_handoff(
    pool: &PgPool,
    code_hash: &str,
    user_id: &str,
    organization_id: &str,
    return_to: &str,
    expires_at: OffsetDateTime,
    now: OffsetDateTime,
) -> sqlx::Result<()> {
    sqlx::query(
        "INSERT INTO social_handoff (id, \"codeHash\", \"userId\", \
         \"organizationId\", \"returnTo\", \"expiresAt\", \"usedAt\", \
         \"consumedIp\", \"consumedUserAgent\", \"createdAt\") \
         VALUES ($1,$2,$3,$4,$5,$6,NULL,NULL,NULL,$7)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(code_hash)
    .bind(user_id)
    .bind(organization_id)
    .bind(return_to)
    .bind(expires_at)
    .bind(now)
    .execute(pool)
    .await?;
    Ok(())
}

/// Atomic single-use claim (usedAt IS NULL AND expiresAt > now).
pub async fn claim_social_handoff(
    pool: &PgPool,
    code_hash: &str,
    now: OffsetDateTime,
    consumed_ip: Option<&str>,
    consumed_user_agent: Option<&str>,
) -> sqlx::Result<Option<SocialHandoffRow>> {
    sqlx::query_as(
        "UPDATE social_handoff SET \"usedAt\" = $2, \"consumedIp\" = $3, \
         \"consumedUserAgent\" = $4 WHERE \"codeHash\" = $1 \
         AND \"usedAt\" IS NULL AND \"expiresAt\" > $2 \
         RETURNING id, \"userId\", \"organizationId\", \"returnTo\"",
    )
    .bind(code_hash)
    .bind(now)
    .bind(consumed_ip)
    .bind(consumed_user_agent)
    .fetch_optional(pool)
    .await
}

/// `impersonation_handoff` row.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct ImpersonationHandoffRow {
    /// id
    pub id: String,
    /// organizationId
    #[sqlx(rename = "organizationId")]
    pub organization_id: String,
    /// targetUserId
    #[sqlx(rename = "targetUserId")]
    pub target_user_id: String,
    /// adminUserId
    #[sqlx(rename = "adminUserId")]
    pub admin_user_id: String,
    /// adminSessionTokenEnc (symmetric-encrypted)
    #[sqlx(rename = "adminSessionTokenEnc")]
    pub admin_session_token_enc: String,
}

/// Mint an impersonation handoff row (hash only at rest; the
/// raw token travels once in the returned consume URL).
#[allow(clippy::too_many_arguments)]
pub async fn insert_impersonation_handoff(
    pool: &PgPool,
    token_hash: &str,
    organization_id: &str,
    target_user_id: &str,
    admin_user_id: &str,
    admin_session_token_enc: &str,
    expires_at: OffsetDateTime,
    now: OffsetDateTime,
) -> sqlx::Result<String> {
    let id = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO impersonation_handoff (id, \"tokenHash\", \
         \"organizationId\", \"targetUserId\", \"adminUserId\", \
         \"adminSessionTokenEnc\", \"expiresAt\", \"usedAt\", \
         \"consumedIp\", \"consumedUserAgent\", \"createdAt\") \
         VALUES ($1,$2,$3,$4,$5,$6,$7,NULL,NULL,NULL,$8)",
    )
    .bind(&id)
    .bind(token_hash)
    .bind(organization_id)
    .bind(target_user_id)
    .bind(admin_user_id)
    .bind(admin_session_token_enc)
    .bind(expires_at)
    .bind(now)
    .execute(pool)
    .await?;
    Ok(id)
}

/// The organization's owner member user id, if any (oldest wins
/// when duplicate owner rows exist).
pub async fn owner_member_user_id(
    pool: &PgPool,
    organization_id: &str,
) -> sqlx::Result<Option<String>> {
    let row: Option<(String,)> = sqlx::query_as(
        "SELECT \"userId\" FROM member \
         WHERE \"organizationId\" = $1 AND role = 'owner' \
         ORDER BY \"createdAt\" ASC LIMIT 1",
    )
    .bind(organization_id)
    .fetch_optional(pool)
    .await?;
    Ok(row.map(|(id,)| id))
}

/// Atomic single-use impersonation claim.
pub async fn claim_impersonation_handoff(
    pool: &PgPool,
    token_hash: &str,
    now: OffsetDateTime,
    consumed_ip: Option<&str>,
    consumed_user_agent: Option<&str>,
) -> sqlx::Result<Option<ImpersonationHandoffRow>> {
    sqlx::query_as(
        "UPDATE impersonation_handoff SET \"usedAt\" = $2, \
         \"consumedIp\" = $3, \"consumedUserAgent\" = $4 \
         WHERE \"tokenHash\" = $1 AND \"usedAt\" IS NULL \
         AND \"expiresAt\" > $2 RETURNING id, \"organizationId\", \
         \"targetUserId\", \"adminUserId\", \"adminSessionTokenEnc\"",
    )
    .bind(token_hash)
    .bind(now)
    .bind(consumed_ip)
    .bind(consumed_user_agent)
    .fetch_optional(pool)
    .await
}

/// Member existence for (org, user), any role.
pub async fn member_exists(pool: &PgPool, org_id: &str, user_id: &str) -> sqlx::Result<bool> {
    let row: (bool,) = sqlx::query_as(
        "SELECT EXISTS(SELECT 1 FROM member \
         WHERE \"organizationId\" = $1 AND \"userId\" = $2)",
    )
    .bind(org_id)
    .bind(user_id)
    .fetch_one(pool)
    .await?;
    Ok(row.0)
}

/// Member with a specific role (impersonation owner check).
pub async fn member_with_role_exists(
    pool: &PgPool,
    org_id: &str,
    user_id: &str,
    role: &str,
) -> sqlx::Result<bool> {
    let row: (bool,) = sqlx::query_as(
        "SELECT EXISTS(SELECT 1 FROM member \
         WHERE \"organizationId\" = $1 AND \"userId\" = $2 AND role = $3)",
    )
    .bind(org_id)
    .bind(user_id)
    .bind(role)
    .fetch_one(pool)
    .await?;
    Ok(row.0)
}
