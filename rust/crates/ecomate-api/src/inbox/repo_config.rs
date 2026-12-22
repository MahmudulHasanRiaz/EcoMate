//! Saved-reply / auto-reply / entity config writes (split from
//! repo_write.rs, same Node shapes).

use serde_json::Value;
use sqlx::PgConnection;

use super::repo::{RepoResult, TS, db_err};

const NOW: &str = "(now() AT TIME ZONE 'UTC')";

fn saved_reply_json() -> String {
    format!(
        r#"jsonb_build_object('tenantId', tenant_id, 'id', id, 'title', title,
           'body', body, 'channel', channel, 'isActive', "isActive",
           'createdByUserId', "createdByUserId",
           'createdAt', to_char("createdAt" AT TIME ZONE 'UTC', {TS}),
           'updatedAt', to_char("updatedAt" AT TIME ZONE 'UTC', {TS}))"#
    )
}

/// Create saved reply.
pub async fn create_saved_reply(
    conn: &mut PgConnection,
    tenant_id: &str,
    title: &str,
    body: &str,
    channel: Option<&str>,
    is_active: bool,
    created_by: Option<&str>,
) -> RepoResult<Value> {
    let id = uuid::Uuid::new_v4().to_string();
    let sql = format!(
        r#"INSERT INTO "InboxSavedReply"
             (tenant_id, id, title, body, channel, "isActive",
              "createdByUserId", "createdAt", "updatedAt")
           VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, {NOW}, {NOW})
           RETURNING {}"#,
        saved_reply_json()
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(&id)
        .bind(title)
        .bind(body)
        .bind(channel)
        .bind(is_active)
        .bind(created_by)
        .fetch_one(conn)
        .await
        .map_err(db_err)
}

/// Update saved reply legs (presence-tracked by caller).
pub async fn update_saved_reply(
    conn: &mut PgConnection,
    tenant_id: &str,
    id: &str,
    title: Option<&str>,
    body: Option<&str>,
    channel: Option<Option<&str>>,
    is_active: Option<bool>,
) -> RepoResult<Option<Value>> {
    let sql = format!(
        r#"UPDATE "InboxSavedReply" SET
             title = COALESCE($3, title), body = COALESCE($4, body),
             channel = CASE WHEN $5::bool THEN $6 ELSE channel END,
             "isActive" = COALESCE($7, "isActive"), "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND id = $2 RETURNING {}"#,
        saved_reply_json()
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .bind(title)
        .bind(body)
        .bind(channel.is_some())
        .bind(channel.flatten())
        .bind(is_active)
        .fetch_optional(conn)
        .await
        .map_err(db_err)
}

/// Delete saved reply; removed count.
pub async fn delete_saved_reply(
    conn: &mut PgConnection,
    tenant_id: &str,
    id: &str,
) -> RepoResult<u64> {
    let res =
        sqlx::query(r#"DELETE FROM "InboxSavedReply" WHERE tenant_id = $1::uuid AND id = $2"#)
            .bind(tenant_id)
            .bind(id)
            .execute(conn)
            .await
            .map_err(db_err)?;
    Ok(res.rows_affected())
}

fn auto_reply_json() -> String {
    format!(
        r#"jsonb_build_object('tenantId', tenant_id, 'id', id, 'name', name,
           'triggerKeywords', "triggerKeywords", 'replyBody', "replyBody",
           'channel', channel, 'isEnabled', "isEnabled",
           'createdAt', to_char("createdAt" AT TIME ZONE 'UTC', {TS}),
           'updatedAt', to_char("updatedAt" AT TIME ZONE 'UTC', {TS}))"#
    )
}

/// Create auto-reply rule.
pub async fn create_auto_reply(
    conn: &mut PgConnection,
    tenant_id: &str,
    name: &str,
    keywords: &[String],
    reply_body: &str,
    channel: Option<&str>,
    is_enabled: bool,
) -> RepoResult<Value> {
    let id = uuid::Uuid::new_v4().to_string();
    let sql = format!(
        r#"INSERT INTO "InboxAutoReplyRule"
             (tenant_id, id, name, "triggerKeywords", "replyBody", channel,
              "isEnabled", "createdAt", "updatedAt")
           VALUES ($1::uuid, $2, $3, $4::text[], $5, $6, $7, {NOW}, {NOW})
           RETURNING {}"#,
        auto_reply_json()
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(&id)
        .bind(name)
        .bind(keywords)
        .bind(reply_body)
        .bind(channel)
        .bind(is_enabled)
        .fetch_one(conn)
        .await
        .map_err(db_err)
}

/// One auto-reply rule (update merge read).
pub async fn auto_reply_by_id(
    conn: &mut PgConnection,
    tenant_id: &str,
    id: &str,
) -> RepoResult<Option<Value>> {
    let sql = format!(
        r#"SELECT {} FROM "InboxAutoReplyRule" WHERE tenant_id = $1::uuid AND id = $2"#,
        auto_reply_json()
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(db_err)
}

/// Auto-reply patch legs (present-vs-absent per field).
pub struct AutoReplyPatch<'a> {
    pub name: Option<&'a str>,
    pub keywords: Option<&'a [String]>,
    pub reply_body: Option<&'a str>,
    pub channel: Option<Option<&'a str>>,
    pub is_enabled: Option<bool>,
}

/// Update auto-reply legs.
pub async fn update_auto_reply(
    conn: &mut PgConnection,
    tenant_id: &str,
    id: &str,
    patch: AutoReplyPatch<'_>,
) -> RepoResult<Option<Value>> {
    let AutoReplyPatch {
        name,
        keywords,
        reply_body,
        channel,
        is_enabled,
    } = patch;
    let sql = format!(
        r#"UPDATE "InboxAutoReplyRule" SET
             name = COALESCE($3, name),
             "triggerKeywords" = COALESCE($4::text[], "triggerKeywords"),
             "replyBody" = COALESCE($5, "replyBody"),
             channel = CASE WHEN $6::bool THEN $7 ELSE channel END,
             "isEnabled" = COALESCE($8, "isEnabled"), "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND id = $2 RETURNING {}"#,
        auto_reply_json()
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .bind(name)
        .bind(keywords)
        .bind(reply_body)
        .bind(channel.is_some())
        .bind(channel.flatten())
        .bind(is_enabled)
        .fetch_optional(conn)
        .await
        .map_err(db_err)
}

/// Delete auto-reply rule; removed count.
pub async fn delete_auto_reply(
    conn: &mut PgConnection,
    tenant_id: &str,
    id: &str,
) -> RepoResult<u64> {
    let res =
        sqlx::query(r#"DELETE FROM "InboxAutoReplyRule" WHERE tenant_id = $1::uuid AND id = $2"#)
            .bind(tenant_id)
            .bind(id)
            .execute(conn)
            .await
            .map_err(db_err)?;
    Ok(res.rows_affected())
}

/// Create messaging entity (Node createSalesChannelEntityWrite).
pub async fn create_entity(
    conn: &mut PgConnection,
    tenant_id: &str,
    platform: &str,
    name: &str,
    username: Option<&str>,
    link: Option<&str>,
    phone: Option<&str>,
) -> RepoResult<Value> {
    let id = uuid::Uuid::new_v4().to_string();
    let sql = format!(
        r#"INSERT INTO "SalesChannelEntity"
             (tenant_id, id, channel, platform, name, username, link, phone,
              "isActive", "sortOrder", "createdAt", "updatedAt")
           VALUES ($1::uuid, $2, 'MESSAGING', $3, $4, $5, $6, $7, true, 0, {NOW}, {NOW})
           RETURNING jsonb_build_object('tenantId', tenant_id, 'id', id,
             'channel', channel, 'platform', platform, 'name', name,
             'username', username, 'link', link, 'phone', phone,
             'address', address, 'note', note, 'logoUrl', "logoUrl",
             'icon', icon, 'isActive', "isActive", 'sortOrder', "sortOrder",
             'createdAt', to_char("createdAt" AT TIME ZONE 'UTC', {TS}),
             'updatedAt', to_char("updatedAt" AT TIME ZONE 'UTC', {TS}))"#
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(&id)
        .bind(platform)
        .bind(name)
        .bind(username)
        .bind(link)
        .bind(phone)
        .fetch_one(conn)
        .await
        .map_err(db_err)
}

/// Link/unlink connection entity; returns connection JSON + entity.
pub async fn link_connection_entity(
    conn: &mut PgConnection,
    tenant_id: &str,
    connection_id: &str,
    entity_id: Option<&str>,
) -> RepoResult<Option<Value>> {
    let sql = format!(
        r#"UPDATE "InboxChannelConnection" conn
           SET "salesChannelEntityId" = $3, "updatedAt" = {NOW}
           WHERE conn.tenant_id = $1::uuid AND conn.id = $2
           RETURNING jsonb_build_object(
             'tenantId', conn.tenant_id, 'id', conn.id,
             'channel', conn.channel, 'status', conn.status,
             'externalAccountId', conn."externalAccountId",
             'displayName', conn."displayName",
             'salesChannelEntityId', conn."salesChannelEntityId",
             'metadata', conn.metadata, 'lastError', conn."lastError",
             'connectedAt', to_char(conn."connectedAt" AT TIME ZONE 'UTC', {TS}),
             'createdAt', to_char(conn."createdAt" AT TIME ZONE 'UTC', {TS}),
             'updatedAt', to_char(conn."updatedAt" AT TIME ZONE 'UTC', {TS}))"#
    );
    let updated: Option<Value> = sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(connection_id)
        .bind(entity_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    let Some(mut row) = updated else {
        return Ok(None);
    };
    let entity: Option<Value> = match entity_id {
        Some(eid) => sqlx::query_scalar(
            r#"SELECT jsonb_build_object('id', id, 'name', name,
                     'platform', platform, 'username', username,
                     'phone', phone, 'link', link, 'isActive', "isActive",
                     'logoUrl', "logoUrl")
                   FROM "SalesChannelEntity"
                   WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1"#,
        )
        .bind(tenant_id)
        .bind(eid)
        .fetch_optional(conn)
        .await
        .map_err(db_err)?,
        None => None,
    };
    row["salesChannelEntity"] = entity.unwrap_or(Value::Null);
    Ok(Some(row))
}
