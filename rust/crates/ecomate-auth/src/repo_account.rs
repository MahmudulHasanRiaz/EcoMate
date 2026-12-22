//! `account` SQL for the BA account endpoints (wave 27 lane A):
//! list-accounts, unlink-account, get-access-token, refresh-token,
//! account-info, link-social. Same table/columns as Node; the
//! `password` column is never selected here. Token columns are
//! plaintext at rest (`encryptOAuthTokens` unset in EcoMate
//! auth-options) and must never be logged.

use serde_json::{Value, json};
use sqlx::PgPool;
use time::OffsetDateTime;

use crate::model::iso_ms;
use crate::repo_oauth::AccountTokens;

/// Full `account` row minus `password` (BA account schema fields).
/// Debug is hand-written: token fields are redacted so a stray
/// `{:?}` can never leak provider tokens into logs.
#[derive(Clone, sqlx::FromRow)]
pub struct FullAccountRow {
    /// id (Better Auth account id)
    pub id: String,
    /// accountId (provider subject; `credential` rows use user id)
    #[sqlx(rename = "accountId")]
    pub account_id: String,
    /// providerId (`credential`, `google`, `github`, `facebook`, …)
    #[sqlx(rename = "providerId")]
    pub provider_id: String,
    /// userId (owner)
    #[sqlx(rename = "userId")]
    pub user_id: String,
    /// accessToken (never log)
    #[sqlx(rename = "accessToken")]
    pub access_token: Option<String>,
    /// refreshToken (never log)
    #[sqlx(rename = "refreshToken")]
    pub refresh_token: Option<String>,
    /// idToken (never log)
    #[sqlx(rename = "idToken")]
    pub id_token: Option<String>,
    /// accessTokenExpiresAt
    #[sqlx(rename = "accessTokenExpiresAt")]
    pub access_token_expires_at: Option<OffsetDateTime>,
    /// refreshTokenExpiresAt
    #[sqlx(rename = "refreshTokenExpiresAt")]
    pub refresh_token_expires_at: Option<OffsetDateTime>,
    /// scope (comma-joined)
    pub scope: Option<String>,
    /// createdAt
    #[sqlx(rename = "createdAt")]
    pub created_at: OffsetDateTime,
    /// updatedAt
    #[sqlx(rename = "updatedAt")]
    pub updated_at: OffsetDateTime,
}

impl std::fmt::Debug for FullAccountRow {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FullAccountRow")
            .field("id", &self.id)
            .field("account_id", &self.account_id)
            .field("provider_id", &self.provider_id)
            .field("user_id", &self.user_id)
            .field("access_token", &"[redacted]")
            .field("refresh_token", &"[redacted]")
            .field("id_token", &"[redacted]")
            .field("scope", &self.scope)
            .finish_non_exhaustive()
    }
}

impl FullAccountRow {
    /// BA list-accounts item: `parseAccountOutput` strips every token
    /// field, then the handler replaces `scope` with `scopes: [...]`.
    pub fn to_list_json(&self) -> Value {
        json!({
            "id": self.id,
            "accountId": self.account_id,
            "providerId": self.provider_id,
            "userId": self.user_id,
            "createdAt": iso_ms(self.created_at),
            "updatedAt": iso_ms(self.updated_at),
            "scopes": parse_stored_scopes(self.scope.as_deref()),
        })
    }
}

/// BA `parseStoredScopes`: comma split, trim, drop empties.
pub fn parse_stored_scopes(scope: Option<&str>) -> Vec<String> {
    scope
        .map(|s| {
            s.split(',')
                .map(str::trim)
                .filter(|p| !p.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// BA `mergeScopes`: existing ∪ incoming, order-preserving dedupe.
pub fn merge_scopes(stored: Option<&str>, incoming: &[String]) -> String {
    let mut out: Vec<String> = Vec::new();
    for scope in parse_stored_scopes(stored)
        .into_iter()
        .chain(incoming.iter().map(|s| s.trim().to_string()))
    {
        if !scope.is_empty() && !out.contains(&scope) {
            out.push(scope);
        }
    }
    out.join(",")
}

const FULL_COLS: &str = "id, \"accountId\", \"providerId\", \"userId\", \
    \"accessToken\", \"refreshToken\", \"idToken\", \
    \"accessTokenExpiresAt\"::timestamptz AS \"accessTokenExpiresAt\", \"refreshTokenExpiresAt\"::timestamptz AS \"refreshTokenExpiresAt\", scope, \
    \"createdAt\"::timestamptz AS \"createdAt\", \"updatedAt\"::timestamptz AS \"updatedAt\"";

/// All accounts owned by a user (BA `findAccounts`). BA leaves the
/// order to the adapter; oldest-first is deterministic here.
pub async fn list_accounts(pool: &PgPool, user_id: &str) -> sqlx::Result<Vec<FullAccountRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {FULL_COLS} FROM account WHERE \"userId\" = $1 \
         ORDER BY \"createdAt\" ASC, id ASC"
    )))
    .bind(user_id)
    .fetch_all(pool)
    .await
}

/// One account by Better Auth account id (owner checked by caller /
/// in the DELETE below — never trust a bare id from the client).
pub async fn account_by_id(pool: &PgPool, id: &str) -> sqlx::Result<Option<FullAccountRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {FULL_COLS} FROM account WHERE id = $1"
    )))
    .bind(id)
    .fetch_optional(pool)
    .await
}

/// Delete one account, scoped to its owner (unlink-account; the
/// service has already proven ownership + not-last-account).
pub async fn delete_account(pool: &PgPool, id: &str, user_id: &str) -> sqlx::Result<u64> {
    let res = sqlx::query("DELETE FROM account WHERE id = $1 AND \"userId\" = $2")
        .bind(id)
        .bind(user_id)
        .execute(pool)
        .await?;
    Ok(res.rows_affected())
}

/// Persist refreshed/linked tokens (BA `updateAccount` drops
/// `undefined` fields — `None` here keeps the stored value, exactly
/// like `update_oauth_account_tokens`, plus optional scope merge).
/// Returns the updated row so refresh-token can echo stored scope.
pub async fn update_account_tokens(
    pool: &PgPool,
    id: &str,
    tokens: &AccountTokens,
    scope: Option<&str>,
    now: OffsetDateTime,
) -> sqlx::Result<Option<FullAccountRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "UPDATE account SET \
         \"accessToken\" = COALESCE($1, \"accessToken\"), \
         \"refreshToken\" = COALESCE($2, \"refreshToken\"), \
         \"idToken\" = COALESCE($3, \"idToken\"), \
         \"accessTokenExpiresAt\" = COALESCE($4, \"accessTokenExpiresAt\"), \
         \"refreshTokenExpiresAt\" = COALESCE($5, \"refreshTokenExpiresAt\"), \
         scope = COALESCE($6, scope), \
         \"updatedAt\" = $7 WHERE id = $8 RETURNING {FULL_COLS}"
    )))
    .bind(&tokens.access_token)
    .bind(&tokens.refresh_token)
    .bind(&tokens.id_token)
    .bind(tokens.access_token_expires_at)
    .bind(tokens.refresh_token_expires_at)
    .bind(scope)
    .bind(now)
    .bind(id)
    .fetch_optional(pool)
    .await
}
