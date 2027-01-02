//! SQL legs for inbox_extra (wave 8): operator profile mapping,
//! visitor website chat, webhook ingest. Parameterized, explicit
//! tenant_id predicates on top of RLS. Column shapes from Node
//! inbox pinned/thread/webhook drizzle repositories (main 69d487c);
//! verify against DDL at golden pass — no live-DB proof yet.

use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;

pub type RepoResult<T> = Result<T, HttpError>;

pub fn db_err(e: sqlx::Error) -> HttpError {
    tracing::error!(error = %e, "inbox_extra query failed");
    HttpError::internal()
}

const NOW: &str = "(now() AT TIME ZONE 'UTC')";
const TS: &str = "'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'";

fn message_json() -> String {
    format!(
        r#"jsonb_build_object(
          'tenantId', m.tenant_id, 'id', m.id,
          'conversationId', m."conversationId", 'direction', m.direction,
          'body', m.body, 'senderUserId', m."senderUserId",
          'actorKind', to_jsonb(m)->>'actor_kind',
          'replyToMessageId', m."replyToMessageId",
          'quotedBody', m."quotedBody", 'quotedDirection', m."quotedDirection",
          'quotedSenderLabel', m."quotedSenderLabel",
          'externalMessageId', m."externalMessageId", 'status', m.status,
          'attempts', m.attempts, 'lastError', m."lastError",
          'metadata', m.metadata, 'mediaStatus', m."mediaStatus",
          'mediaExpiredAt', to_char(m."mediaExpiredAt" AT TIME ZONE 'UTC', {TS}),
          'editedAt', to_char(m."editedAt" AT TIME ZONE 'UTC', {TS}),
          'deletedAt', to_char(m."deletedAt" AT TIME ZONE 'UTC', {TS}),
          'createdAt', to_char(m."createdAt" AT TIME ZONE 'UTC', {TS}),
          'updatedAt', to_char(m."updatedAt" AT TIME ZONE 'UTC', {TS})
        )"#
    )
}

// ── Operator profile mapping (internal console) ─────────────────────

/// (id, firstName, lastName, status) by central operator id.
pub async fn operator_profile(
    conn: &mut PgConnection,
    tenant_id: &str,
    operator_id: &str,
) -> RepoResult<Option<(String, String, String, String)>> {
    sqlx::query_as(
        r#"SELECT id::text, "firstName", "lastName", status::text AS status FROM "User"
           WHERE tenant_id = $1::uuid AND "betterAuthUserId" = $2 LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(operator_id)
    .fetch_optional(conn)
    .await
    .map_err(db_err)
}

pub async fn heal_operator_profile(
    conn: &mut PgConnection,
    tenant_id: &str,
    id: &str,
    first: &str,
    last: &str,
) -> RepoResult<()> {
    sqlx::query(
        r#"UPDATE "User" SET "firstName" = $3, "lastName" = $4,
             status = 'active', "updatedAt" = now()
           WHERE tenant_id = $1::uuid AND id::text = $2::text"#,
    )
    .bind(tenant_id)
    .bind(id)
    .bind(first)
    .bind(last)
    .execute(conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// Create mapped operator profile; Err on unique race/email clash
/// (caller re-reads / falls back to placeholder, Node exact).
pub async fn create_operator_profile(
    conn: &mut PgConnection,
    tenant_id: &str,
    first: &str,
    last: &str,
    username: &str,
    email: &str,
    operator_id: &str,
) -> RepoResult<String> {
    let id = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        r#"INSERT INTO "User"
             (tenant_id, id, "firstName", "lastName", username, email, "phoneNumber",
              "emailVerified", "betterAuthUserId", status, "createdAt", "updatedAt")
           VALUES ($1::uuid,$2,$3,$4,$5,$6,'',false,$7,'active',now(),now())"#,
    )
    .bind(tenant_id)
    .bind(&id)
    .bind(first)
    .bind(last)
    .bind(username)
    .bind(email)
    .bind(operator_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    sqlx::query(
        r#"INSERT INTO "UserSettings" (tenant_id, id, "userId", "createdAt", "updatedAt")
           VALUES ($1::uuid,$2,$3,now(),now()) ON CONFLICT DO NOTHING"#,
    )
    .bind(tenant_id)
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&id)
    .execute(conn)
    .await
    .map_err(db_err)?;
    Ok(id)
}

/// Mapped operator profiles for staff-candidates.
pub async fn operator_profiles(
    conn: &mut PgConnection,
    tenant_id: &str,
    username_prefix: &str,
) -> RepoResult<Vec<Value>> {
    sqlx::query_scalar(
        r#"SELECT jsonb_build_object('id', id::text, 'firstName', "firstName",
             'lastName', "lastName", 'betterAuthUserId', "betterAuthUserId",
             'email', email)
           FROM "User"
           WHERE tenant_id = $1::uuid AND username LIKE $2 || '%'
           ORDER BY "createdAt" ASC"#,
    )
    .bind(tenant_id)
    .bind(username_prefix)
    .fetch_all(conn)
    .await
    .map_err(db_err)
}

// ── Disconnect connection ───────────────────────────────────────────

/// Node disconnectConnection SQL leg: wipe tokens, deactivate.
/// Returns false when the connection does not exist.
pub async fn disconnect_connection(
    conn: &mut PgConnection,
    tenant_id: &str,
    id: &str,
) -> RepoResult<bool> {
    let sql = r#"UPDATE "InboxChannelConnection" SET status = 'DISCONNECTED',
             "accessTokenEnc" = NULL, "refreshTokenEnc" = NULL,
             "connectedAt" = NULL, "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND id = $2"#
        .replace("{NOW}", NOW);
    let done = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .execute(conn)
        .await
        .map_err(db_err)?;
    Ok(done.rows_affected() > 0)
}

// ── Website visitor chat ────────────────────────────────────────────

/// Node websiteChatEnabled DB leg: no row = default ON,
/// explicit DISCONNECTED = off. (Feature legs are guard-owned;
/// registry features checked by caller when present.)
pub async fn website_connection_status(
    conn: &mut PgConnection,
    tenant_id: &str,
) -> RepoResult<Option<String>> {
    sqlx::query_scalar(
        r#"SELECT status::text AS status FROM "InboxChannelConnection"
           WHERE tenant_id = $1::uuid AND channel = 'WEBSITE'
             AND "externalAccountId" = 'website' LIMIT 1"#,
    )
    .bind(tenant_id)
    .fetch_optional(conn)
    .await
    .map_err(db_err)
}

/// Ensure WEBSITE connection row exists (Node ensureWebsiteConnection).
pub async fn ensure_website_connection(
    conn: &mut PgConnection,
    tenant_id: &str,
) -> RepoResult<String> {
    let id = uuid::Uuid::new_v4().to_string();
    let sql = format!(
        r#"INSERT INTO "InboxChannelConnection" AS conn
             (tenant_id, id, channel, status, "externalAccountId",
              "displayName", "connectedAt", "createdAt", "updatedAt")
           VALUES ($1, $2, 'WEBSITE', 'CONNECTED', 'website', 'Website chat',
             {NOW}, {NOW}, {NOW})
           ON CONFLICT (tenant_id, channel, "externalAccountId")
           DO UPDATE SET "updatedAt" = {NOW}
           RETURNING conn.id"#
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(&id)
        .fetch_one(conn)
        .await
        .map_err(db_err)
}

/// Known-visitor lookup (name/id only): linked phone -> profile ->
/// prior conversation -> order snapshot, Node order.
pub async fn known_visitor(
    conn: &mut PgConnection,
    tenant_id: &str,
    variants: &[String],
) -> RepoResult<Option<(Option<String>, String)>> {
    // Linked customer phone.
    let row: Option<(Option<String>, String)> = sqlx::query_as(
        r#"SELECT cp.id, cp.name FROM "CustomerPhone" ph
           JOIN "CustomerProfile" cp
             ON cp.tenant_id = ph.tenant_id AND cp.id = ph."customerProfileId"
           WHERE ph.tenant_id = $1::uuid AND ph.phone = ANY($2::text[])
           LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(variants)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if let Some((id, name)) = row
        && !name.trim().is_empty()
    {
        return Ok(Some((id, name)));
    }
    let row: Option<(Option<String>, String)> = sqlx::query_as(
        r#"SELECT id, name FROM "CustomerProfile"
           WHERE tenant_id = $1::uuid AND phone = ANY($2::text[]) LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(variants)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if let Some((id, name)) = row
        && !name.trim().is_empty()
    {
        return Ok(Some((id, name)));
    }
    let row: Option<(Option<String>, Option<String>)> = sqlx::query_as(
        r#"SELECT "customerId", "customerName" FROM "InboxConversation"
           WHERE tenant_id = $1::uuid AND "customerPhone" = ANY($2::text[])
             AND "customerName" IS NOT NULL
           ORDER BY "createdAt" DESC LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(variants)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if let Some((id, Some(name))) = row
        && !name.trim().is_empty()
    {
        return Ok(Some((id, name)));
    }
    let row: Option<(Option<String>, Option<String>)> = sqlx::query_as(
        r#"SELECT "customerId",
             COALESCE(NULLIF(trim(concat_ws(' ', "customerFirstName",
               "customerLastName")), ''), "guestName")
           FROM "Order"
           WHERE tenant_id = $1::uuid
             AND ("customerPhone" = ANY($2::text[])
               OR "guestPhone" = ANY($2::text[]))
           ORDER BY "createdAt" DESC LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(variants)
    .fetch_optional(conn)
    .await
    .map_err(db_err)?;
    Ok(row.and_then(|(id, name)| name.filter(|n| !n.trim().is_empty()).map(|n| (id, n))))
}

#[allow(clippy::too_many_arguments)]
pub async fn create_visitor_conversation(
    conn: &mut PgConnection,
    tenant_id: &str,
    connection_id: &str,
    visitor_id: &str,
    customer_id: Option<&str>,
    customer_name: Option<&str>,
    customer_phone: &str,
    customer_profile_picture_url: Option<&str>,
    // Phase 7 source website (resolved host, flag-gated by
    // caller; None = legacy insert, pre-DDL safe).
    website: Option<(uuid::Uuid, Option<String>)>,
) -> RepoResult<String> {
    let id = uuid::Uuid::new_v4().to_string();
    let (cols, vals) = if website.is_some() {
        (", website_id, website_name_snapshot", ",$8::uuid,$9")
    } else {
        ("", "")
    };
    let sql = format!(
        r#"INSERT INTO "InboxConversation"
             (tenant_id, id, "connectionId", channel, "externalThreadId",
              "customerId", "customerName", "customerPhone", status,
              "unreadCount", "createdAt", "updatedAt"{cols})
           VALUES ($1::uuid,$2,$3,'WEBSITE',$4,$5,$6,$7,'OPEN',0,{NOW},{NOW}{vals})"#
    );
    let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(&id)
        .bind(connection_id)
        .bind(visitor_id)
        .bind(customer_id)
        .bind(customer_name)
        .bind(customer_phone);
    if let Some((website_id, website_name)) = &website {
        q = q.bind(website_id).bind(website_name);
    }
    q.execute(&mut *conn).await.map_err(db_err)?;
    crate::inbox::bridge::record_conversation_event(conn, tenant_id, &id, "session_started", None)
        .await?;
    // Live Chat photo when the visitor surface supplied one;
    // schema-guarded inside (generated avatar until DDL lands).
    crate::inbox::store_customer_profile(
        conn,
        tenant_id,
        &id,
        None,
        customer_profile_picture_url,
        false,
    )
    .await?;
    Ok(id)
}

/// (id, customerName) for a WEBSITE conversation.
pub async fn visitor_conversation(
    conn: &mut PgConnection,
    tenant_id: &str,
    id: &str,
) -> RepoResult<Option<(String, Option<String>, Option<uuid::Uuid>)>> {
    // Phase 7: website tag read only when the flag is on
    // (dark SQL never names the column).
    let website_col = if crate::website_commerce::enabled() {
        "website_id"
    } else {
        "NULL::uuid"
    };
    sqlx::query_as(sqlx::AssertSqlSafe(
        format!(
            r#"SELECT id, "customerName", {website_col}
               FROM "InboxConversation"
               WHERE tenant_id = $1::uuid AND id = $2
                 AND channel = 'WEBSITE' LIMIT 1"#
        )
        .as_str(),
    ))
    .bind(tenant_id)
    .bind(id)
    .fetch_optional(conn)
    .await
    .map_err(db_err)
}

/// Visitor profile update: name and/or Live Chat photo.
pub async fn update_customer_profile(
    conn: &mut PgConnection,
    tenant_id: &str,
    id: &str,
    name: Option<&str>,
    profile_picture_url: Option<&str>,
) -> RepoResult<Option<String>> {
    crate::inbox::store_customer_profile(
        &mut *conn,
        tenant_id,
        id,
        name,
        profile_picture_url,
        false,
    )
    .await?;
    let row = visitor_conversation(conn, tenant_id, id).await?;
    Ok(row.and_then(|(_, customer_name, _)| customer_name))
}

/// Message by clientMessageId (idempotent resend).
pub async fn message_by_client_id(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    client_message_id: &str,
) -> RepoResult<Option<Value>> {
    let sql = format!(
        r#"SELECT {} FROM "InboxMessage" m
           WHERE m.tenant_id = $1::uuid AND m."conversationId" = $2
             AND m.metadata->>'clientMessageId' = $3
           ORDER BY m."createdAt" ASC LIMIT 1"#,
        message_json()
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(conversation_id)
        .bind(client_message_id)
        .fetch_optional(conn)
        .await
        .map_err(db_err)
}

/// Insert inbound visitor message + conversation touch
/// (unread+1, preview, lastMessageAt, reopen resolved).
#[allow(clippy::too_many_arguments)]
pub async fn insert_inbound_message(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    body: &str,
    reply_to: Option<&str>,
    quote: Option<&(String, String, String)>,
    metadata: Option<&Value>,
    preview: &str,
) -> RepoResult<Value> {
    let id = uuid::Uuid::new_v4().to_string();
    let sql = format!(
        r#"INSERT INTO "InboxMessage"
             (tenant_id, id, "conversationId", direction, body,
              "replyToMessageId", "quotedBody", "quotedDirection",
              "quotedSenderLabel", status, attempts, metadata,
              "mediaStatus", "createdAt", "updatedAt")
           VALUES ($1::uuid,$2,$3,'INBOUND',$4,$5,$6,$7,$8,'SENT',0,$9::jsonb,
                   'ACTIVE',{NOW},{NOW})"#
    );
    sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(&id)
        .bind(conversation_id)
        .bind(body)
        .bind(reply_to)
        .bind(quote.map(|q| q.0.as_str()))
        .bind(quote.map(|q| q.1.as_str()))
        .bind(quote.map(|q| q.2.as_str()))
        .bind(metadata.map(|m| m.to_string()))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    crate::inbox::bridge::stamp_actor_kind(conn, tenant_id, &id, "customer").await?;
    let prev_status: Option<String> = sqlx::query_scalar(
        r#"SELECT status::text FROM "InboxConversation"
            WHERE tenant_id = $1::uuid AND id = $2"#,
    )
    .bind(tenant_id)
    .bind(conversation_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let sql = format!(
        r#"UPDATE "InboxConversation" SET
             "lastMessagePreview" = $3, "lastMessageAt" = {NOW},
             "unreadCount" = "unreadCount" + 1,
             status = CASE WHEN status = 'RESOLVED' THEN 'OPEN' ELSE status END,
             "resolvedAt" = CASE WHEN status = 'RESOLVED' THEN NULL
               ELSE "resolvedAt" END,
             "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND id = $2"#
    );
    sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(conversation_id)
        .bind(preview)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    if prev_status.as_deref() == Some("RESOLVED") {
        crate::inbox::bridge::record_conversation_event(
            conn,
            tenant_id,
            conversation_id,
            "reopened",
            None,
        )
        .await?;
        crate::inbox::bridge::record_conversation_event(
            conn,
            tenant_id,
            conversation_id,
            "session_started",
            None,
        )
        .await?;
    }
    message_by_id(conn, tenant_id, conversation_id, &id)
        .await?
        .ok_or_else(HttpError::internal)
}

pub async fn message_by_id(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    id: &str,
) -> RepoResult<Option<Value>> {
    let sql = format!(
        r#"SELECT {} FROM "InboxMessage" m
           WHERE m.tenant_id = $1::uuid AND m."conversationId" = $2 AND m.id = $3"#,
        message_json()
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(conversation_id)
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(db_err)
}

/// Resolve quote snapshot (body, direction, senderLabel).
pub async fn resolve_quote(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    reply_to: &str,
) -> RepoResult<Option<(String, String, String)>> {
    sqlx::query_as(
        r#"SELECT body, direction::text AS direction,
             CASE WHEN direction = 'INBOUND' THEN 'Customer' ELSE 'Staff' END
           FROM "InboxMessage"
           WHERE tenant_id = $1::uuid AND "conversationId" = $2 AND id = $3
             AND direction IN ('INBOUND','OUTBOUND')
             AND "deletedAt" IS NULL LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(conversation_id)
    .bind(reply_to)
    .fetch_optional(conn)
    .await
    .map_err(db_err)
}

/// Visitor own-message guard row: (direction, deletedAt ISO).
pub async fn visitor_message_guard(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    message_id: &str,
) -> RepoResult<Option<(String, Option<String>)>> {
    let sql = format!(
        r#"SELECT direction::text AS direction,
             to_char("deletedAt" AT TIME ZONE 'UTC', {TS})
           FROM "InboxMessage"
           WHERE tenant_id = $1::uuid AND "conversationId" = $2 AND id = $3 LIMIT 1"#
    );
    sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(conversation_id)
        .bind(message_id)
        .fetch_optional(conn)
        .await
        .map_err(db_err)
}

pub async fn mutate_visitor_message(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    message_id: &str,
    kind: &str,
    body: &str,
    preview: &str,
) -> RepoResult<Value> {
    let sql = format!(
        r#"UPDATE "InboxMessage" SET body = $4,
             "editedAt" = CASE WHEN $5 = 'edit' THEN {NOW} ELSE "editedAt" END,
             "deletedAt" = CASE WHEN $5 = 'delete' THEN {NOW} ELSE "deletedAt" END,
             "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND "conversationId" = $2 AND id = $3"#
    );
    sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(conversation_id)
        .bind(message_id)
        .bind(body)
        .bind(kind)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    let sql = format!(
        r#"UPDATE "InboxConversation" c SET "lastMessagePreview" = $3,
             "updatedAt" = {NOW}
           WHERE c.tenant_id = $1::uuid AND c.id = $2
             AND NOT EXISTS (SELECT 1 FROM "InboxMessage" m
               WHERE m.tenant_id = $1::uuid AND m."conversationId" = $2
                 AND (m."createdAt", m.id) > (SELECT "createdAt", id
                   FROM "InboxMessage" WHERE tenant_id = $1::uuid AND id = $4))"#
    );
    sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(conversation_id)
        .bind(preview)
        .bind(message_id)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    message_by_id(conn, tenant_id, conversation_id, message_id)
        .await?
        .ok_or_else(HttpError::internal)
}

/// Record/remove visitor reaction (actorKey customer:visitor).
pub async fn record_visitor_reaction(
    conn: &mut PgConnection,
    tenant_id: &str,
    message_id: &str,
    emoji: &str,
) -> RepoResult<()> {
    if emoji.is_empty() {
        sqlx::query(
            r#"DELETE FROM "InboxMessageReaction"
               WHERE tenant_id = $1::uuid AND "messageId" = $2
                 AND "actorKey" = 'customer:visitor'"#,
        )
        .bind(tenant_id)
        .bind(message_id)
        .execute(conn)
        .await
        .map_err(db_err)?;
        return Ok(());
    }
    let id = uuid::Uuid::new_v4().to_string();
    let sql = format!(
        r#"INSERT INTO "InboxMessageReaction"
             (tenant_id, id, "messageId", emoji, "actorType", "actorKey",
              "actorUserId", "createdAt", "updatedAt")
           VALUES ($1::uuid,$2,$3,$4,'CUSTOMER','customer:visitor',NULL,{NOW},{NOW})
           ON CONFLICT (tenant_id, "messageId", "actorKey")
           DO UPDATE SET emoji = $4, "actorType" = 'CUSTOMER',
             "updatedAt" = {NOW}"#
    );
    sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(&id)
        .bind(message_id)
        .bind(emoji)
        .execute(conn)
        .await
        .map_err(db_err)?;
    Ok(())
}

pub async fn reactions_for_message(
    conn: &mut PgConnection,
    tenant_id: &str,
    message_id: &str,
) -> RepoResult<Vec<Value>> {
    sqlx::query_scalar(
        r#"SELECT jsonb_build_object('emoji', emoji, 'actorType', "actorType"::text,
             'actorKey', "actorKey", 'actorUserId', "actorUserId")
           FROM "InboxMessageReaction"
           WHERE tenant_id = $1::uuid AND "messageId" = $2
           ORDER BY "createdAt" ASC"#,
    )
    .bind(tenant_id)
    .bind(message_id)
    .fetch_all(conn)
    .await
    .map_err(db_err)
}

/// Public message page (newest first, INBOUND/OUTBOUND only) +
/// read watermarks. Cursor = (createdAt ISO, id) boundary.
pub async fn visitor_message_page(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    cursor: Option<(&str, &str)>,
    limit: i64,
) -> RepoResult<(Vec<Value>, Option<String>, Option<String>)> {
    let sql = format!(
        r#"SELECT {} FROM "InboxMessage" m
           WHERE m.tenant_id = $1::uuid AND m."conversationId" = $2
             AND m.direction IN ('INBOUND','OUTBOUND')
             AND ($3::timestamptz IS NULL
               OR (m."createdAt", m.id) < ($3::timestamptz, $4))
           ORDER BY m."createdAt" DESC, m.id DESC LIMIT $5"#,
        message_json()
    );
    let rows: Vec<Value> = sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(conversation_id)
        .bind(cursor.map(|c| c.0))
        .bind(cursor.map(|c| c.1))
        .bind(limit + 1)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    let wm_sql = format!(
        r#"SELECT to_char("customerReadThroughAt" AT TIME ZONE 'UTC', {TS}),
             to_char("staffReadThroughAt" AT TIME ZONE 'UTC', {TS})
           FROM "InboxConversation" WHERE tenant_id = $1::uuid AND id = $2"#
    );
    let wm: Option<(Option<String>, Option<String>)> =
        sqlx::query_as(sqlx::AssertSqlSafe(wm_sql.as_str()))
            .bind(tenant_id)
            .bind(conversation_id)
            .fetch_optional(conn)
            .await
            .map_err(db_err)?;
    let (customer, staff) = wm.unwrap_or((None, None));
    Ok((rows, customer, staff))
}

// ── Webhook ingest ──────────────────────────────────────────────────

/// Find-or-create conversation for a provider thread. Existing rows
/// are enriched too (name/phone/photo), never frozen at first sight.
#[allow(clippy::too_many_arguments)]
pub async fn ingest_conversation(
    conn: &mut PgConnection,
    tenant_id: &str,
    connection_id: &str,
    channel: &str,
    external_thread_id: &str,
    customer_name: Option<&str>,
    customer_phone: Option<&str>,
    customer_profile_picture_url: Option<&str>,
) -> RepoResult<String> {
    let existing: Option<String> = sqlx::query_scalar(
        r#"SELECT id FROM "InboxConversation"
           WHERE tenant_id = $1::uuid AND "connectionId" = $2
             AND "externalThreadId" = $3 LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(connection_id)
    .bind(external_thread_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if let Some(id) = existing {
        if customer_phone.is_some() {
            sqlx::query(
                r#"UPDATE "InboxConversation"
                   SET "customerPhone" = COALESCE($3, "customerPhone")
                   WHERE tenant_id = $1::uuid AND id = $2"#,
            )
            .bind(tenant_id)
            .bind(&id)
            .bind(customer_phone)
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        }
        crate::inbox::store_customer_profile(
            conn,
            tenant_id,
            &id,
            customer_name,
            customer_profile_picture_url,
            false,
        )
        .await?;
        // Known phone -> same customer as their other accounts;
        // conversations themselves stay separate per account.
        crate::inbox::auto_link_by_phone(conn, tenant_id, &id, customer_phone).await?;
        return Ok(id);
    }
    let id = uuid::Uuid::new_v4().to_string();
    let sql = format!(
        r#"INSERT INTO "InboxConversation"
             (tenant_id, id, "connectionId", channel, "externalThreadId",
              "customerName", "customerPhone", status, "unreadCount",
              "createdAt", "updatedAt")
           VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,'OPEN',0,{NOW},{NOW})
           ON CONFLICT DO NOTHING RETURNING id"#
    );
    let inserted: Option<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(&id)
        .bind(connection_id)
        .bind(channel)
        .bind(external_thread_id)
        .bind(customer_name)
        .bind(customer_phone)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    if let Some(id) = inserted {
        crate::inbox::bridge::record_conversation_event(
            conn,
            tenant_id,
            &id,
            "session_started",
            None,
        )
        .await?;
        crate::inbox::store_customer_profile(
            conn,
            tenant_id,
            &id,
            None,
            customer_profile_picture_url,
            false,
        )
        .await?;
        crate::inbox::auto_link_by_phone(conn, tenant_id, &id, customer_phone).await?;
        return Ok(id);
    }
    // Race: re-read, then enrich the winning row.
    let id: String = sqlx::query_scalar(
        r#"SELECT id FROM "InboxConversation"
           WHERE tenant_id = $1::uuid AND "connectionId" = $2
             AND "externalThreadId" = $3 LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(connection_id)
    .bind(external_thread_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    crate::inbox::store_customer_profile(
        conn,
        tenant_id,
        &id,
        customer_name,
        customer_profile_picture_url,
        false,
    )
    .await?;
    crate::inbox::auto_link_by_phone(conn, tenant_id, &id, customer_phone).await?;
    Ok(id)
}

/// Ingest one provider message, deduped by externalMessageId
/// (primary+standby double delivery safe). Returns inserted?
#[allow(clippy::too_many_arguments)]
pub async fn ingest_message(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    direction: &str,
    external_message_id: &str,
    body: &str,
    status: &str,
    metadata: &Value,
    preview: &str,
    provider_at: Option<&str>,
) -> RepoResult<bool> {
    let existing: Option<String> = sqlx::query_scalar(
        r#"SELECT id FROM "InboxMessage"
           WHERE tenant_id = $1::uuid AND "externalMessageId" = $2 LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(external_message_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if existing.is_some() {
        return Ok(false);
    }
    // Echo merge behavior (documented, pre-AI gate): claim
    // matches body+recent+clientMessageId only; reply-quote and
    // media refs are NOT repointed (the claimed staff row keeps
    // its own replyTo/media, the echo's refs are dropped with
    // the echo). Identical-body ambiguity: newest claimable row
    // wins. Unclaimed echoes insert with derive_echo appId
    // classification below.
    // Echo of our own send (Boss 2027-01-01: sent "1" once, thread
    // showed pending Retry + sent): Meta echo can land before the
    // worker stamps externalMessageId on the staff row. Inserting
    // it created a second OUTBOUND bubble. Claim the recent staff
    // row instead: stamp provider id + SENT, insert nothing.
    if direction == "OUTBOUND" && metadata.get("echo").and_then(Value::as_bool) == Some(true) {
        let claimed: Option<String> = sqlx::query_scalar(
            r#"UPDATE "InboxMessage" SET "externalMessageId" = $4,
                 status = CASE WHEN status = 'QUEUED' THEN 'SENT' ELSE status END,
                 "updatedAt" = (now() AT TIME ZONE 'UTC')
               WHERE id = (SELECT id FROM "InboxMessage"
                 WHERE tenant_id = $1::uuid AND "conversationId" = $2
                   AND direction = 'OUTBOUND' AND body = $3
                   AND "externalMessageId" IS NULL
                   AND status IN ('QUEUED','SENT')
                   AND metadata->>'clientMessageId' IS NOT NULL
                   AND "createdAt" >= (now() AT TIME ZONE 'UTC') - interval '10 minutes'
                 ORDER BY "createdAt" DESC LIMIT 1)
               RETURNING id"#,
        )
        .bind(tenant_id)
        .bind(conversation_id)
        .bind(body)
        .bind(external_message_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        if claimed.is_some() {
            return Ok(false);
        }
    }
    let id = uuid::Uuid::new_v4().to_string();
    let sql = format!(
        r#"INSERT INTO "InboxMessage"
             (tenant_id, id, "conversationId", direction, body,
              "externalMessageId", status, attempts, metadata,
              "mediaStatus", "createdAt", "updatedAt")
           VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,0,$8::jsonb,'ACTIVE',{NOW},{NOW})
           ON CONFLICT DO NOTHING"#
    );
    let done = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(&id)
        .bind(conversation_id)
        .bind(direction)
        .bind(body)
        .bind(external_message_id)
        .bind(status)
        .bind(metadata.to_string())
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    if done.rows_affected() == 0 {
        return Ok(false);
    }
    // Actor taxonomy at ingest: customer inbound; echo with
    // Meta appId = bot/third-party/app send, never human_agent
    // (pre-AI gate); app-less echo = human in Meta inbox;
    // auto-reply metadata is system evidence; anything else
    // outbound is unknown and never anchors human metrics.
    let actor_kind = if direction == "INBOUND" {
        "customer"
    } else if metadata
        .get("autoReplyRuleId")
        .is_some_and(|v| !v.is_null())
    {
        "system_auto_reply"
    } else if metadata.get("echo").and_then(Value::as_bool) == Some(true) {
        match metadata.get("appId").and_then(Value::as_str) {
            Some(id) if !id.trim().is_empty() => "bot",
            _ => "human_agent",
        }
    } else {
        "unknown"
    };
    crate::inbox::bridge::stamp_actor_kind(conn, tenant_id, &id, actor_kind).await?;
    // Provider timestamp (P1): preserved beside the ingest
    // clock so late webhooks keep true chronology in metrics.
    // Schema-guarded update: code-before-DDL safe, and a
    // malformed/future provider value is dropped, not stored.
    if let Some(at) = provider_at {
        let _ = sqlx::query(
            r#"UPDATE "InboxMessage"
                  SET "providerAt" = ($3::timestamptz AT TIME ZONE 'UTC')
                WHERE tenant_id = $1::uuid AND id = $2
                  AND $3::timestamptz <= now() + interval '5 minutes'
                  AND $3::timestamptz >= now() - interval '400 days'"#,
        )
        .bind(tenant_id)
        .bind(&id)
        .bind(at)
        .execute(&mut *conn)
        .await;
    }
    let prev_status: Option<String> = sqlx::query_scalar(
        r#"SELECT status::text FROM "InboxConversation"
            WHERE tenant_id = $1::uuid AND id = $2"#,
    )
    .bind(tenant_id)
    .bind(conversation_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let sql = format!(
        r#"UPDATE "InboxConversation" SET
             "lastMessagePreview" = $3, "lastMessageAt" = {NOW},
             "unreadCount" = CASE WHEN $4 = 'INBOUND'
               THEN "unreadCount" + 1 ELSE "unreadCount" END,
             status = CASE WHEN $4 = 'INBOUND' AND status = 'RESOLVED'
               THEN 'OPEN' ELSE status END,
             "resolvedAt" = CASE WHEN $4 = 'INBOUND'
               AND status = 'RESOLVED' THEN NULL
               ELSE "resolvedAt" END,
             "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND id = $2"#
    );
    sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(conversation_id)
        .bind(preview)
        .bind(direction)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    if direction == "INBOUND" && prev_status.as_deref() == Some("RESOLVED") {
        crate::inbox::bridge::record_conversation_event(
            conn,
            tenant_id,
            conversation_id,
            "reopened",
            None,
        )
        .await?;
        crate::inbox::bridge::record_conversation_event(
            conn,
            tenant_id,
            conversation_id,
            "session_started",
            None,
        )
        .await?;
    }
    Ok(true)
}

/// Provider status update by externalMessageId (SENT/DELIVERED/
/// READ/FAILED). Forward-only state machine: SENT ->
/// DELIVERED/READ/FAILED, DELIVERED -> READ/FAILED, READ and
/// FAILED are terminal. QUEUED -> DELIVERED/READ is allowed
/// when the external id matches: the provider only knows that
/// id because it accepted the message, so a delivery/read
/// webhook racing the worker settle is proof of delivery, not
/// a fake tick. When no row carries the external id yet (the
/// settle has not written it), DELIVERED/READ is buffered in
/// AuditLog and the worker settle reconciles it. Returns
/// (conversationId, messageId) of rows actually changed so the
/// caller can publish the tick realtime instead of leaving it
/// to a thread refetch.
pub async fn ingest_status(
    conn: &mut PgConnection,
    tenant_id: &str,
    external_message_id: &str,
    status: &str,
    error: Option<&str>,
) -> RepoResult<Vec<(String, String)>> {
    let sql = r#"UPDATE "InboxMessage" SET status = $3,
             "lastError" = COALESCE($4, "lastError"), "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND "externalMessageId" = $2
             AND direction = 'OUTBOUND'
             AND CASE status
                   WHEN 'QUEUED' THEN $3 IN ('DELIVERED','READ','FAILED')
                   WHEN 'SENT' THEN $3 IN ('DELIVERED','READ','FAILED')
                   WHEN 'DELIVERED' THEN $3 IN ('READ','FAILED')
                   ELSE false
                 END
           RETURNING "conversationId", id"#
        .replace("{NOW}", NOW);
    let patches: Vec<(String, String)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(external_message_id)
        .bind(status)
        .bind(error)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    if patches.is_empty() && matches!(status, "DELIVERED" | "READ") {
        // No row matched: either the settle has not written the
        // external id yet (buffer for settle reconcile) or the
        // row is already terminal/inbound (nothing to buffer).
        let known: bool = sqlx::query_scalar(
            r#"SELECT EXISTS (SELECT 1 FROM "InboxMessage"
                 WHERE tenant_id = $1::uuid
                   AND "externalMessageId" = $2)"#,
        )
        .bind(tenant_id)
        .bind(external_message_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
        if !known {
            let id = uuid::Uuid::new_v4().to_string();
            let sql = format!(
                r#"INSERT INTO "AuditLog"
                     (tenant_id, id, action, "entityType", "entityId",
                      metadata, "createdAt")
                   VALUES ($1::uuid,$2,'inbox.delivery.buffered',
                           'inbox-message',$3,
                           jsonb_build_object('status', $4::text),{NOW})"#
            );
            sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(tenant_id)
                .bind(&id)
                .bind(external_message_id)
                .bind(status)
                .execute(conn)
                .await
                .map_err(db_err)?;
        }
    }
    Ok(patches)
}

/// Read watermark: outbound messages up to watermark -> READ,
/// conversation customerReadThroughAt stamped.
pub async fn ingest_read_watermark(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    watermark_iso: Option<&str>,
    seen_external_id: Option<&str>,
) -> RepoResult<Vec<(String, String)>> {
    let sql = format!(
        r#"UPDATE "InboxMessage" SET status = 'READ', "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND "conversationId" = $2
             AND direction = 'OUTBOUND'
             AND (status IN ('SENT','DELIVERED')
                  OR (status = 'QUEUED' AND $4::text IS NOT NULL
                      AND "externalMessageId" = $4))
             AND ($3::timestamptz IS NULL OR "createdAt" <= $3::timestamptz)
             AND ($4::text IS NULL OR "externalMessageId" = $4
               OR "createdAt" <= (SELECT "createdAt" FROM "InboxMessage"
                 WHERE tenant_id = $1::uuid AND "externalMessageId" = $4))
           RETURNING "conversationId", id"#
    );
    let patches: Vec<(String, String)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(conversation_id)
        .bind(watermark_iso)
        .bind(seen_external_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    let sql = format!(
        r#"UPDATE "InboxConversation" SET
             "customerReadThroughAt" = COALESCE($3::timestamptz, {NOW}),
             "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND id = $2"#
    );
    sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(conversation_id)
        .bind(watermark_iso)
        .execute(conn)
        .await
        .map_err(db_err)?;
    Ok(patches)
}

/// Delivery watermark: SENT outbound up to watermark -> DELIVERED.
pub async fn ingest_delivery_watermark(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    watermark_iso: &str,
) -> RepoResult<Vec<(String, String)>> {
    let sql = format!(
        r#"UPDATE "InboxMessage" SET status = 'DELIVERED',
             "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND "conversationId" = $2
             AND direction = 'OUTBOUND' AND status = 'SENT'
             AND "createdAt" <= $3::timestamptz
           RETURNING "conversationId", id"#
    );
    sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(conversation_id)
        .bind(watermark_iso)
        .fetch_all(conn)
        .await
        .map_err(db_err)
}

/// Provider reaction on a message by external id.
pub async fn ingest_reaction(
    conn: &mut PgConnection,
    tenant_id: &str,
    target_external_id: &str,
    emoji: &str,
    actor_key: &str,
) -> RepoResult<()> {
    let message_id: Option<String> = sqlx::query_scalar(
        r#"SELECT id FROM "InboxMessage"
           WHERE tenant_id = $1::uuid AND "externalMessageId" = $2 LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(target_external_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(message_id) = message_id else {
        return Ok(());
    };
    if emoji.is_empty() {
        sqlx::query(
            r#"DELETE FROM "InboxMessageReaction"
               WHERE tenant_id = $1::uuid AND "messageId" = $2 AND "actorKey" = $3"#,
        )
        .bind(tenant_id)
        .bind(&message_id)
        .bind(actor_key)
        .execute(conn)
        .await
        .map_err(db_err)?;
        return Ok(());
    }
    let id = uuid::Uuid::new_v4().to_string();
    let sql = format!(
        r#"INSERT INTO "InboxMessageReaction"
             (tenant_id, id, "messageId", emoji, "actorType", "actorKey",
              "actorUserId", "createdAt", "updatedAt")
           VALUES ($1::uuid,$2,$3,$4,'CUSTOMER',$5,NULL,{NOW},{NOW})
           ON CONFLICT (tenant_id, "messageId", "actorKey")
           DO UPDATE SET emoji = $4, "updatedAt" = {NOW}"#
    );
    sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(&id)
        .bind(&message_id)
        .bind(emoji)
        .bind(actor_key)
        .execute(conn)
        .await
        .map_err(db_err)?;
    Ok(())
}

/// Provider message edit/delete by external id.
pub async fn ingest_message_edit(
    conn: &mut PgConnection,
    tenant_id: &str,
    external_message_id: &str,
    body: Option<&str>,
    deleted: bool,
) -> RepoResult<()> {
    let sql = format!(
        r#"UPDATE "InboxMessage" SET
             body = CASE WHEN $4 THEN '' ELSE COALESCE($3, body) END,
             "editedAt" = CASE WHEN $4 THEN "editedAt" ELSE {NOW} END,
             "deletedAt" = CASE WHEN $4 THEN {NOW} ELSE "deletedAt" END,
             "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND "externalMessageId" = $2"#
    );
    sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(external_message_id)
        .bind(body)
        .bind(deleted)
        .execute(conn)
        .await
        .map_err(db_err)?;
    Ok(())
}

/// Provider event audit row (handover/optin/referral/standby).
pub async fn record_provider_event(
    conn: &mut PgConnection,
    tenant_id: &str,
    channel: &str,
    kind: &str,
    detail: &Value,
) -> RepoResult<()> {
    let id = uuid::Uuid::new_v4().to_string();
    let sql = format!(
        r#"INSERT INTO "AuditLog"
             (tenant_id, id, action, "entityType", "entityId", metadata,
              "createdAt")
           VALUES ($1::uuid,$2,$3,'inbox-channel',$4,$5::jsonb,{NOW})"#
    );
    // Audit failure must not fail ingest (Node audit() warn-only).
    let _ = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(&id)
        .bind(format!("inbox.{kind}"))
        .bind(channel)
        .bind(detail.to_string())
        .execute(conn)
        .await;
    Ok(())
}

/// Connected WhatsApp connection probe (operator start).
pub async fn connected_whatsapp(
    conn: &mut PgConnection,
    tenant_id: &str,
    connection_id: Option<&str>,
) -> RepoResult<Option<String>> {
    sqlx::query_scalar(
        r#"SELECT id FROM "InboxChannelConnection"
           WHERE tenant_id = $1::uuid AND channel = 'WHATSAPP'
             AND status = 'CONNECTED'
             AND ($2::text IS NULL OR id = $2)
           ORDER BY "createdAt" ASC, id ASC LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(connection_id)
    .fetch_optional(conn)
    .await
    .map_err(db_err)
}

/// Operator start: find-or-create/reopen WhatsApp thread by digits.
pub async fn start_operator_conversation(
    conn: &mut PgConnection,
    tenant_id: &str,
    connection_id: &str,
    digits: &str,
    e164: &str,
    customer_name: Option<&str>,
    operator_profile_id: &str,
) -> RepoResult<(Value, bool)> {
    let existing: Option<Value> = sqlx::query_scalar(
        r#"SELECT jsonb_build_object('id', id, 'status', status::text,
             'assignedToUserId', "assignedToUserId")
           FROM "InboxConversation"
           WHERE tenant_id = $1::uuid AND "connectionId" = $2
             AND "externalThreadId" = $3 LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(connection_id)
    .bind(digits)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if let Some(mut row) = existing {
        let id = row["id"].as_str().unwrap_or_default().to_string();
        let sql = format!(
            r#"UPDATE "InboxConversation" SET
                 status = CASE WHEN status = 'RESOLVED' THEN 'OPEN'
                   ELSE status END,
                 "resolvedAt" = CASE WHEN status = 'RESOLVED' THEN NULL
                   ELSE "resolvedAt" END,
                 "assignedToUserId" = COALESCE("assignedToUserId", $3),
                 "updatedAt" = {NOW}
               WHERE tenant_id = $1::uuid AND id = $2
               RETURNING jsonb_build_object('id', id, 'status', status,
                 'assignedToUserId', "assignedToUserId")"#
        );
        let was_resolved = row["status"].as_str() == Some("RESOLVED");
        row = sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(tenant_id)
            .bind(&id)
            .bind(operator_profile_id)
            .fetch_one(&mut *conn)
            .await
            .map_err(db_err)?;
        if was_resolved {
            crate::inbox::bridge::record_conversation_event(
                conn,
                tenant_id,
                &id,
                "reopened",
                Some(operator_profile_id),
            )
            .await?;
            crate::inbox::bridge::record_conversation_event(
                conn,
                tenant_id,
                &id,
                "session_started",
                Some(operator_profile_id),
            )
            .await?;
        }
        return Ok((row, false));
    }
    let id = uuid::Uuid::new_v4().to_string();
    let sql = format!(
        r#"INSERT INTO "InboxConversation"
             (tenant_id, id, "connectionId", channel, "externalThreadId",
              "customerName", "customerPhone", status, "assignedToUserId",
              "unreadCount", "createdAt", "updatedAt")
           VALUES ($1::uuid,$2,$3,'WHATSAPP',$4,$5,$6,'OPEN',$7,0,{NOW},{NOW})
           RETURNING jsonb_build_object('id', id, 'status', status,
             'assignedToUserId', "assignedToUserId")"#
    );
    let row: Value = sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(&id)
        .bind(connection_id)
        .bind(digits)
        .bind(customer_name)
        .bind(e164)
        .bind(operator_profile_id)
        .fetch_one(conn)
        .await
        .map_err(db_err)?;
    Ok((row, true))
}
