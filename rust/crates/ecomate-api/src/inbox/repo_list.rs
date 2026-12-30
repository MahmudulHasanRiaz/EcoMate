//! Conversation list + entity reads (split from repo.rs, same
//! Node column shapes; see repo.rs header).

use serde_json::Value;
use sqlx::PgConnection;

use super::repo::{CONV_FROM, RepoResult, TS, conversation_json, db_err, message_json};

/// List-filter plan (validated in handlers, Node ConversationListPlan).
#[derive(Debug, Default)]
pub struct ListPlan {
    /// Channel filter.
    pub channel: Option<String>,
    /// Entitled channels only (micro gate); None = unconstrained.
    pub channels_in: Option<Vec<String>>,
    /// Entity filter (via connection).
    pub entity_id: Option<String>,
    /// Connection filter.
    pub connection_id: Option<String>,
    /// Single status.
    pub status: Option<String>,
    /// Status set (queue-derived).
    pub status_in: Option<Vec<String>>,
    /// Assignee: outer None = unconstrained, inner None = unassigned.
    pub assigned: Option<Option<String>>,
    /// Unread gt0 (Some true) / zero (Some false).
    pub unread: Option<bool>,
    /// Tag id filter.
    pub tag_id: Option<String>,
    /// Tag name filter (ILIKE exact, escaped).
    pub tag_name: Option<String>,
    /// Activity from ISO (inclusive).
    pub activity_from: Option<String>,
    /// Activity to ISO (exclusive).
    pub activity_to: Option<String>,
    /// matched/unmatched customer.
    pub customer_state: Option<String>,
    /// has_orders/no_orders.
    pub order_state: Option<String>,
    /// Search needle (already %-wrapped + escaped by caller).
    pub search_pattern: Option<String>,
    /// ORDER BY fragment from the allowlist (never user input).
    pub order_sql: &'static str,
    /// Cursor predicate fragment from the allowlist.
    pub cursor_sql: &'static str,
    /// Cursor timestamp ISO.
    pub cursor_at: Option<String>,
    /// Cursor id.
    pub cursor_id: Option<String>,
    /// Cursor unread count.
    pub cursor_unread: Option<i64>,
    /// Phase 7 source EcoMate Website (flag-gated by handler).
    pub website_id: Option<String>,
}

/// Escape LIKE wildcards (Node `escapeLikePattern`).
pub fn escape_like(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

/// Keyset conversation list (limit+1 rows) + total without cursor.
/// Channel truth (cycle-16): conversations of a channel with no
/// CONNECTED connection are hidden (WhatsApp 0 connected yet a
/// conversation + template flow showed).
/// Enum columns compare via ::text: `channel = $2::text` has no
/// operator for enum types and 500'd the console inbox list
/// (cycle-11); ::text is a no-op if the column is already text.
pub async fn list_conversations(
    conn: &mut PgConnection,
    tenant_id: &str,
    plan: &ListPlan,
    limit: i64,
) -> RepoResult<(Vec<Value>, i64)> {
    let assigned_value: Option<&str> = plan.assigned.as_ref().and_then(|a| a.as_deref());
    let assigned_null = matches!(plan.assigned, Some(None));
    // Phase 7: predicate text exists only with a filter
    // (flag on), so dark SQL never names website_id. The
    // $22 is bound only when referenced (Postgres rejects
    // surplus bind parameters).
    let website_pred = if plan.website_id.is_some() {
        "AND c.website_id = $22::uuid"
    } else {
        ""
    };
    let sql = format!(
        r#"SELECT {conv} AS j, count(*) OVER () AS total {from}
           WHERE c.tenant_id = $1::uuid
             AND ($2::text IS NULL OR c.channel::text = $2)
             AND ($3::text IS NULL OR EXISTS (SELECT 1 FROM "InboxChannelConnection" x
                    WHERE x.tenant_id = $1::uuid AND x.id = c."connectionId"
                      AND x."salesChannelEntityId" = $3))
             AND ($4::text IS NULL OR c."connectionId" = $4)
             AND ($5::text IS NULL OR c.status::text = $5)
             AND ($6::text[] IS NULL OR c.status::text = ANY($6))
             AND (NOT $7::bool OR c."assignedToUserId" IS NULL)
             AND ($8::text IS NULL OR c."assignedToUserId" = $8)
             AND ($9::bool IS NULL OR ($9 AND c."unreadCount" > 0)
                  OR (NOT $9 AND c."unreadCount" = 0))
             AND ($10::text IS NULL OR EXISTS (SELECT 1 FROM "InboxConversationTag" ct
                    WHERE ct.tenant_id = $1::uuid AND ct."conversationId" = c.id
                      AND ct."tagId" = $10))
             AND ($11::text IS NULL OR EXISTS (SELECT 1 FROM "InboxConversationTag" ct
                    JOIN "InboxTag" t ON t.tenant_id = $1::uuid AND t.id = ct."tagId"
                    WHERE ct.tenant_id = $1::uuid AND ct."conversationId" = c.id
                      AND t.name ILIKE $11 ESCAPE '\'))
             AND ($12::text IS NULL OR c."lastMessageAt" >=
                    ($12::timestamptz AT TIME ZONE 'UTC'))
             AND ($13::text IS NULL OR c."lastMessageAt" <
                    ($13::timestamptz AT TIME ZONE 'UTC'))
             AND ($14::text IS NULL OR ($14 = 'matched' AND c."customerId" IS NOT NULL)
                  OR ($14 = 'unmatched' AND c."customerId" IS NULL))
             AND ($15::text IS NULL
                  OR ($15 = 'has_orders' AND EXISTS (SELECT 1 FROM "Order" o
                        WHERE o.tenant_id = $1::uuid AND o."customerId" = c."customerId"))
                  OR ($15 = 'no_orders' AND (c."customerId" IS NULL OR NOT EXISTS
                        (SELECT 1 FROM "Order" o WHERE o.tenant_id = $1::uuid
                           AND o."customerId" = c."customerId"))))
             AND ($16::text IS NULL
                  OR c."customerName" ILIKE $16 ESCAPE '\'
                  OR c."customerPhone" LIKE $16 ESCAPE '\'
                  OR c."lastMessagePreview" ILIKE $16 ESCAPE '\'
                  OR c."externalThreadId" LIKE $16 ESCAPE '\'
                  OR conn."displayName" ILIKE $16 ESCAPE '\'
                  OR ent.name ILIKE $16 ESCAPE '\')
             AND ($21::text[] IS NULL OR c.channel::text = ANY($21))
             {website_pred}
             AND EXISTS (SELECT 1 FROM "InboxChannelConnection" cc
                    WHERE cc.tenant_id = $1::uuid
                      AND cc.channel::text = c.channel::text
                      AND cc.status::text = 'CONNECTED')
             {cursor}
           ORDER BY {order} LIMIT $20"#,
        conv = conversation_json(crate::website_commerce::enabled()),
        from = CONV_FROM,
        cursor = plan.cursor_sql,
        order = plan.order_sql,
    );
    // Total must ignore the cursor (Node count query); window count
    // above includes it, so count separately with cursor params null.
    let mut q = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(plan.channel.as_deref())
        .bind(plan.entity_id.as_deref())
        .bind(plan.connection_id.as_deref())
        .bind(plan.status.as_deref())
        .bind(plan.status_in.as_deref())
        .bind(assigned_null)
        .bind(assigned_value)
        .bind(plan.unread)
        .bind(plan.tag_id.as_deref())
        .bind(plan.tag_name.as_deref())
        .bind(plan.activity_from.as_deref())
        .bind(plan.activity_to.as_deref())
        .bind(plan.customer_state.as_deref())
        .bind(plan.order_state.as_deref())
        .bind(plan.search_pattern.as_deref())
        .bind(plan.cursor_at.as_deref())
        .bind(plan.cursor_id.as_deref())
        .bind(plan.cursor_unread)
        .bind(limit + 1)
        .bind(plan.channels_in.as_deref());
    if let Some(id) = plan
        .website_id
        .as_deref()
        .and_then(|s| uuid::Uuid::parse_str(s).ok())
    {
        q = q.bind(id);
    }
    let rows: Vec<(Value, i64)> = q.fetch_all(&mut *conn).await.map_err(db_err)?;
    let total = if plan.cursor_at.is_none() {
        rows.first().map(|r| r.1).unwrap_or(0)
    } else {
        count_conversations(conn, tenant_id, plan).await?
    };
    Ok((rows.into_iter().map(|r| r.0).collect(), total))
}

async fn count_conversations(
    conn: &mut PgConnection,
    tenant_id: &str,
    plan: &ListPlan,
) -> RepoResult<i64> {
    // Reuse the list query shape with no cursor and LIMIT 1 via a
    // cloned plan would recurse; count with the same predicates is
    // duplicated in Node too. Kept minimal: total from window count
    // of an unbounded-cursor recount.
    let mut recount = ListPlan {
        channel: plan.channel.clone(),
        channels_in: plan.channels_in.clone(),
        entity_id: plan.entity_id.clone(),
        connection_id: plan.connection_id.clone(),
        status: plan.status.clone(),
        status_in: plan.status_in.clone(),
        assigned: plan.assigned.clone(),
        unread: plan.unread,
        tag_id: plan.tag_id.clone(),
        tag_name: plan.tag_name.clone(),
        activity_from: plan.activity_from.clone(),
        activity_to: plan.activity_to.clone(),
        customer_state: plan.customer_state.clone(),
        order_state: plan.order_state.clone(),
        search_pattern: plan.search_pattern.clone(),
        order_sql: plan.order_sql,
        cursor_sql: "",
        cursor_at: None,
        cursor_id: None,
        cursor_unread: None,
        website_id: plan.website_id.clone(),
    };
    recount.order_sql = "c.id ASC";
    let (_, total) = Box::pin(list_conversations(conn, tenant_id, &recount, 0)).await?;
    Ok(total)
}

/// Entity validation read (id/channel/platform).
pub async fn entity_for_list(
    conn: &mut PgConnection,
    tenant_id: &str,
    entity_id: &str,
) -> RepoResult<Option<(String, String, Option<String>)>> {
    sqlx::query_as(
        r#"SELECT id, channel::text, platform::text FROM "SalesChannelEntity"
           WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(entity_id)
    .fetch_optional(conn)
    .await
    .map_err(db_err)
}

/// Connection validation read (id/channel/status).
pub async fn connection_row(
    conn: &mut PgConnection,
    tenant_id: &str,
    connection_id: &str,
) -> RepoResult<Option<(String, String, String)>> {
    sqlx::query_as(
        r#"SELECT id, channel::text, status::text FROM "InboxChannelConnection"
           WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(connection_id)
    .fetch_optional(conn)
    .await
    .map_err(db_err)
}

/// Website chat enabled: WEBSITE connection CONNECTED (feature legs
/// are guard-chain owned; Node websiteChatEnabled also checks
/// storefront entitlement — seam noted in coverage doc).
pub async fn website_enabled(conn: &mut PgConnection, tenant_id: &str) -> RepoResult<bool> {
    let row: Option<String> = sqlx::query_scalar(
        r#"SELECT status::text FROM "InboxChannelConnection"
           WHERE tenant_id = $1::uuid AND channel = 'WEBSITE'
             AND "externalAccountId" = 'website' LIMIT 1"#,
    )
    .bind(tenant_id)
    .fetch_optional(conn)
    .await
    .map_err(db_err)?;
    Ok(row.as_deref() == Some("CONNECTED"))
}

/// Existing message by client idempotency key (metadata lookup).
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

/// Serialise concurrent sends carrying the same clientMessageId
/// (the app races socket + HTTP with one idempotency key). The
/// check-then-insert in both send paths had no lock and no
/// unique index, so both legs could insert: duplicate bubbles,
/// duplicate provider sends. Advisory xact lock releases on
/// commit/rollback; the second leg then sees the first row.
pub async fn lock_client_message(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    client_message_id: &str,
) -> RepoResult<()> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(format!(
            "inbox-send:{tenant_id}:{conversation_id}:{client_message_id}"
        ))
        .execute(conn)
        .await
        .map_err(db_err)?;
    Ok(())
}

/// Tap-to-retry on a FAILED outbound row: reset it to QUEUED so
/// the caller re-enqueues a real provider attempt. Returning
/// the FAILED row unchanged (old behaviour) made retry a no-op
/// that could never deliver. Returns the refreshed row.
pub async fn requeue_failed_message(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    message_id: &str,
) -> RepoResult<Option<Value>> {
    sqlx::query(
        r#"UPDATE "InboxMessage"
           SET status = 'QUEUED', "lastError" = NULL, attempts = 0,
               "updatedAt" = now()
           WHERE tenant_id = $1::uuid AND "conversationId" = $2
             AND id = $3 AND direction = 'OUTBOUND'
             AND status = 'FAILED'"#,
    )
    .bind(tenant_id)
    .bind(conversation_id)
    .bind(message_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    message_by_id(conn, tenant_id, conversation_id, message_id).await
}

/// One message row JSON in a conversation.
pub async fn message_by_id(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    message_id: &str,
) -> RepoResult<Option<Value>> {
    let sql = format!(
        r#"SELECT {} FROM "InboxMessage" m
           WHERE m.tenant_id = $1::uuid AND m."conversationId" = $2 AND m.id = $3"#,
        message_json()
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(conversation_id)
        .bind(message_id)
        .fetch_optional(conn)
        .await
        .map_err(db_err)
}

/// Tags list (Node listTags order: name asc assumed — verify).
pub async fn list_tags(conn: &mut PgConnection, tenant_id: &str) -> RepoResult<Vec<Value>> {
    let sql = format!(
        r#"SELECT jsonb_build_object('tenantId', tenant_id, 'id', id,
             'name', name, 'color', color,
             'createdAt', to_char("createdAt" AT TIME ZONE 'UTC', {TS}),
             'updatedAt', to_char("updatedAt" AT TIME ZONE 'UTC', {TS}))
           FROM "InboxTag" WHERE tenant_id = $1::uuid ORDER BY name ASC"#
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .fetch_all(conn)
        .await
        .map_err(db_err)
}

/// Saved replies; channel filter = that channel + all-channel rows.
pub async fn list_saved_replies(
    conn: &mut PgConnection,
    tenant_id: &str,
    channel: Option<&str>,
) -> RepoResult<Vec<Value>> {
    let sql = format!(
        r#"SELECT jsonb_build_object('tenantId', tenant_id, 'id', id,
             'title', title, 'body', body, 'channel', channel,
             'isActive', "isActive", 'createdByUserId', "createdByUserId",
             'createdAt', to_char("createdAt" AT TIME ZONE 'UTC', {TS}),
             'updatedAt', to_char("updatedAt" AT TIME ZONE 'UTC', {TS}))
           FROM "InboxSavedReply"
           WHERE tenant_id = $1::uuid
             AND ($2::text IS NULL OR channel = $2 OR channel IS NULL)
           ORDER BY "createdAt" ASC, id ASC"#
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(channel)
        .fetch_all(conn)
        .await
        .map_err(db_err)
}

/// Auto-reply rules list.
pub async fn list_auto_reply_rules(
    conn: &mut PgConnection,
    tenant_id: &str,
) -> RepoResult<Vec<Value>> {
    let sql = format!(
        r#"SELECT jsonb_build_object('tenantId', tenant_id, 'id', id,
             'name', name, 'triggerKeywords', "triggerKeywords",
             'replyBody', "replyBody", 'channel', channel,
             'isEnabled', "isEnabled",
             'createdAt', to_char("createdAt" AT TIME ZONE 'UTC', {TS}),
             'updatedAt', to_char("updatedAt" AT TIME ZONE 'UTC', {TS}))
           FROM "InboxAutoReplyRule" WHERE tenant_id = $1::uuid
           ORDER BY "createdAt" ASC, id ASC"#
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .fetch_all(conn)
        .await
        .map_err(db_err)
}

/// Staff performance rows: (assignee,status,count) + first-response.
pub async fn staff_performance(
    conn: &mut PgConnection,
    tenant_id: &str,
) -> RepoResult<(Vec<(String, String, i64)>, Vec<(String, i64, Option<f64>)>)> {
    let counts: Vec<(String, String, i64)> = sqlx::query_as(
        r#"SELECT "assignedToUserId", status, count(*)::bigint
           FROM "InboxConversation"
           WHERE tenant_id = $1::uuid AND "assignedToUserId" IS NOT NULL
           GROUP BY "assignedToUserId", status"#,
    )
    .bind(tenant_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let responded: Vec<(String, i64, Option<f64>)> = sqlx::query_as(
        r#"SELECT "assignedToUserId", count(*)::bigint,
             (avg(extract(epoch FROM ("firstResponseAt" - "createdAt"))) * 1000)::float8
           FROM "InboxConversation"
           WHERE tenant_id = $1::uuid AND "assignedToUserId" IS NOT NULL
             AND "firstResponseAt" IS NOT NULL
           GROUP BY "assignedToUserId""#,
    )
    .bind(tenant_id)
    .fetch_all(conn)
    .await
    .map_err(db_err)?;
    Ok((counts, responded))
}

/// Messaging entities list (channel filter via platform map).
pub async fn list_entities(
    conn: &mut PgConnection,
    tenant_id: &str,
    platform: Option<&str>,
) -> RepoResult<Vec<Value>> {
    let sql = format!(
        r#"SELECT jsonb_build_object('tenantId', tenant_id, 'id', id,
             'channel', channel, 'platform', platform, 'name', name,
             'username', username, 'link', link, 'phone', phone,
             'address', address, 'note', note, 'logoUrl', "logoUrl",
             'icon', icon, 'isActive', "isActive", 'sortOrder', "sortOrder",
             'createdAt', to_char("createdAt" AT TIME ZONE 'UTC', {TS}),
             'updatedAt', to_char("updatedAt" AT TIME ZONE 'UTC', {TS}))
           FROM "SalesChannelEntity"
           WHERE tenant_id = $1::uuid AND channel = 'MESSAGING'
             AND ($2::text IS NULL OR platform = $2)
           ORDER BY "sortOrder" ASC, "createdAt" ASC"#
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(platform)
        .fetch_all(conn)
        .await
        .map_err(db_err)
}

/// Resume replay (Node `messagesAfter`): messages strictly after
/// the cursor (message id boundary by (createdAt,id)), oldest
/// first. `public_only` excludes internal notes (visitor leg).
/// No cursor = from the start of the conversation.
pub async fn messages_after(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    cursor: Option<&str>,
    public_only: bool,
    limit: i64,
) -> RepoResult<Vec<Value>> {
    let sql = format!(
        r#"SELECT {} FROM "InboxMessage" m
           WHERE m.tenant_id = $1::uuid AND m."conversationId" = $2
             AND (NOT $5 OR m.direction <> 'INTERNAL_NOTE')
             AND ($3::text IS NULL OR (m."createdAt", m.id) >
               (SELECT "createdAt", id FROM "InboxMessage"
                WHERE tenant_id = $1::uuid AND id = $3))
           ORDER BY m."createdAt" ASC, m.id ASC LIMIT $4"#,
        message_json()
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(conversation_id)
        .bind(cursor)
        .bind(limit)
        .bind(public_only)
        .fetch_all(conn)
        .await
        .map_err(db_err)
}
