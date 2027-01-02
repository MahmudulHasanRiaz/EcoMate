//! Conversation list + entity reads (split from repo.rs, same
//! Node column shapes; see repo.rs header).

use serde_json::{Value, json};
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
    /// Waiting = customer awaiting a human reply (overview
    /// `queues.waiting` definition, Boss 2027-01-01: count 1
    /// but list empty when this meant unread-only).
    pub waiting: bool,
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
    let waiting_pred = if plan.waiting {
        "AND EXISTS (SELECT 1 FROM \"InboxMessage\" m \
                      WHERE m.tenant_id = $1::uuid \
                        AND m.\"conversationId\" = c.id \
                        AND m.direction = 'INBOUND' \
                        AND COALESCE(to_jsonb(m)->>'actor_kind','customer') = 'customer' \
                        AND m.status::text <> 'FAILED' \
                        AND m.\"deletedAt\" IS NULL \
                        AND NOT EXISTS (SELECT 1 FROM \"InboxMessage\" o \
                                         WHERE o.tenant_id = $1::uuid \
                                           AND o.\"conversationId\" = m.\"conversationId\" \
                                           AND o.direction = 'OUTBOUND' \
                                           AND (to_jsonb(o)->>'actor_kind' = 'human_agent' \
                                                OR (to_jsonb(o)->>'actor_kind' IS NULL \
                                                    AND o.\"senderUserId\" IS NOT NULL)) \
                                           AND o.status::text <> 'FAILED' \
                                           AND o.\"deletedAt\" IS NULL \
                                           AND (o.\"createdAt\", o.id) > (m.\"createdAt\", m.id)))"
    } else {
        ""
    };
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
             AND ($8::text IS NULL OR c."assignedToUserId" = $8
                  OR asg.id = $8 OR asg."betterAuthUserId" = $8)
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
                  OR (length(regexp_replace($16, '[^0-9]', '', 'g')) >= 4
                      AND regexp_replace(COALESCE(c."customerPhone",''), '[^0-9]', '', 'g')
                          LIKE '%' || regexp_replace($16, '[^0-9]', '', 'g') || '%')
                  OR c."lastMessagePreview" ILIKE $16 ESCAPE '\'
                  OR c."externalThreadId" LIKE $16 ESCAPE '\'
                  OR conn."displayName" ILIKE $16 ESCAPE '\'
                  OR ent.name ILIKE $16 ESCAPE '\'
                  OR ent.username ILIKE $16 ESCAPE '\'
                  -- Advanced customer search (Boss 2027-01-01): match
                  -- the CUSTOMER (name/email/any phone) or ANY linked
                  -- account (platform id/name/phone), return ALL of
                  -- that customer's conversations, not just the hit.
                  OR EXISTS (SELECT 1 FROM "CustomerProfile" p
                       WHERE p.tenant_id = $1::uuid AND p.id = c."customerId"
                         AND (p.name ILIKE $16 ESCAPE '\'
                           OR p.email ILIKE $16 ESCAPE '\'
                           OR p.phone LIKE $16 ESCAPE '\'
                           OR (length(regexp_replace($16, '[^0-9]', '', 'g')) >= 4
                               AND regexp_replace(COALESCE(p.phone,''), '[^0-9]', '', 'g')
                                   LIKE '%' || regexp_replace($16, '[^0-9]', '', 'g') || '%')
                           OR EXISTS (SELECT 1 FROM "CustomerPhone" ph
                                WHERE ph.tenant_id = $1::uuid
                                  AND ph."customerProfileId" = p.id
                                  AND (ph.phone LIKE $16 ESCAPE '\'
                                    OR (length(regexp_replace($16, '[^0-9]', '', 'g')) >= 4
                                        AND regexp_replace(ph.phone, '[^0-9]', '', 'g')
                                            LIKE '%' || regexp_replace($16, '[^0-9]', '', 'g') || '%')))))
                  OR EXISTS (SELECT 1 FROM "InboxConversation" sib
                       WHERE sib.tenant_id = $1::uuid
                         AND c."customerId" IS NOT NULL
                         AND sib."customerId" = c."customerId"
                         AND (sib."customerName" ILIKE $16 ESCAPE '\'
                           OR sib."customerPhone" LIKE $16 ESCAPE '\'
                           OR sib."externalThreadId" LIKE $16 ESCAPE '\')))
             AND ($21::text[] IS NULL OR c.channel::text = ANY($21))
             {waiting_pred}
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
        waiting: plan.waiting,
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

/// Existing QUEUED row may be re-enqueued only once it is old
/// enough that the first enqueue plausibly never landed. The
/// socket+HTTP race second leg arrives milliseconds after the
/// first insert; re-enqueueing then created a second provider
/// job for the same voice note (recipient got it twice). A
/// genuine retry/heal after 60s (or the 90s stuck sweep) still
/// re-enqueues, and the worker claim makes duplicates harmless.
pub fn queued_reenqueue_due(existing: &Value) -> bool {
    // Age from the last queueing (insert or FAILED retry),
    // not the original createdAt: a just-retried row must not
    // be re-enqueued again by the racing second leg.
    if let Some(queued_at) = existing["metadata"]["queuedAt"].as_i64() {
        return time::OffsetDateTime::now_utc().unix_timestamp() - queued_at >= 60;
    }
    let Some(created) = existing["createdAt"].as_str() else {
        return true;
    };
    let Ok(at) =
        time::OffsetDateTime::parse(created, &time::format_description::well_known::Rfc3339)
    else {
        return true;
    };
    time::OffsetDateTime::now_utc().unix_timestamp() - at.unix_timestamp() >= 60
}

/// Deterministic enqueue generation for one queueing of a
/// message: the queuedAt stamp (insert / FAILED retry). The
/// BullMQ job id carries it, so duplicate enqueues of the same
/// queueing dedupe while a genuine retry (new stamp) is a new
/// job even though the failed job is retained.
pub fn queued_generation(existing: &Value) -> String {
    existing["metadata"]["queuedAt"]
        .as_i64()
        .map(|at| at.to_string())
        .unwrap_or_else(|| "0".to_string())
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
    // Replacement attachment (FAILED voice re-normalized
    // before requeue): stamped atomically with the QUEUED
    // reset so the worker can never resend the refused bytes.
    replacement_attachment: Option<&Value>,
) -> RepoResult<Option<Value>> {
    sqlx::query(
        r#"UPDATE "InboxMessage"
           SET status = 'QUEUED', "lastError" = NULL, attempts = 0,
               metadata = (COALESCE(metadata, '{}'::jsonb)
                 - 'sendClaimToken' - 'sendClaimAt')
                 || jsonb_build_object(
                      'queuedAt', extract(epoch FROM now())::bigint)
                 || CASE WHEN $4::jsonb IS NULL THEN '{}'::jsonb
                         ELSE jsonb_build_object('attachment', $4::jsonb)
                    END,
               "updatedAt" = now()
           WHERE tenant_id = $1::uuid AND "conversationId" = $2
             AND id = $3 AND direction = 'OUTBOUND'
             AND status = 'FAILED'"#,
    )
    .bind(tenant_id)
    .bind(conversation_id)
    .bind(message_id)
    .bind(replacement_attachment)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    message_by_id(conn, tenant_id, conversation_id, message_id).await
}

/// Re-stamp queuedAt on a due QUEUED re-enqueue: a new queueing
/// generation, so the deterministic job id differs from the
/// (possibly retained completed/failed) original job and the
/// sweep age restarts from this attempt. Returns refreshed row.
pub async fn restamp_queued(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    message_id: &str,
) -> RepoResult<Option<Value>> {
    sqlx::query(
        r#"UPDATE "InboxMessage"
           SET metadata = COALESCE(metadata, '{}'::jsonb)
                 || jsonb_build_object(
                      'queuedAt', extract(epoch FROM now())::bigint),
               "updatedAt" = now()
           WHERE tenant_id = $1::uuid AND "conversationId" = $2
             AND id = $3 AND direction = 'OUTBOUND'
             AND status = 'QUEUED'"#,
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

/// Shared CTEs for the staff-performance report (Boss 2026-12-30).
/// Binds: $1 tenant, $2 entitled channels, $3 from-date, $4 to-date
/// (Dhaka calendar days; bounds converted to wall-UTC here, the
/// storage convention). Attribution is by the ACTUAL actor: first
/// reply credits the first outbound message's sender, resolved
/// credits `resolvedByUserId` (schema-guarded read; historical
/// rows fall back to the current assignee). Entitled-channel
/// filter matches overview, so unentitled channels never inflate
/// the report. Every leg is tenant-scoped.
/// Human-only message predicate (P0 audit): a staff reply is an
/// OUTBOUND row with a sender whose actor_kind is human_agent
/// (NULL = pre-migration legacy row, sender presence is the
/// evidence). Bot/ai/system_auto_reply/unknown echoes never
/// anchor FRT/waiting/handling. Customer inbound likewise
/// excludes self/bot rows stamped non-customer. actor_kind is
/// read via to_jsonb so code deploys safely before the DDL.
#[allow(dead_code)]
const HUMAN_OUT: &str = "(m.direction = 'OUTBOUND' \
    AND m.\"senderUserId\" IS NOT NULL \
    AND COALESCE(to_jsonb(m)->>'actor_kind', 'human_agent') = 'human_agent')";
#[allow(dead_code)]
const CUSTOMER_IN: &str = "(m.direction = 'INBOUND' \
    AND COALESCE(to_jsonb(m)->>'actor_kind', 'customer') = 'customer')";

/// Resolved-history source when the append-only event log
/// exists: every `resolved` event counts in its own range,
/// reopen/re-resolve never erases earlier resolutions.
/// Handling anchors at the first human outbound of that
/// resolution session (after the previous resolved event).
/// Timestamps are naive TIMESTAMP(3) wall-UTC throughout —
/// exact type-match with existing columns, no TIMESTAMPTZ
/// cast drift (audit timestamp note).
const RESOLVED_EVENTS_CTE: &str = r#"
  resolved_events AS (
    SELECT ev.conversation_id AS cid, ev.at AS resolved_at,
           COALESCE(res.id, ev.actor_user_id) AS resolver,
           lag(ev.at) OVER (PARTITION BY ev.conversation_id
                            ORDER BY ev.at, ev.id) AS prev_resolved_at
      FROM "InboxConversationEvent" ev
      JOIN conv ON conv.id = ev.conversation_id
      LEFT JOIN LATERAL (
        SELECT u.id FROM "User" u
         WHERE u.tenant_id = ev.tenant_id
           AND ev.actor_user_id IS NOT NULL
           AND (u.id = ev.actor_user_id
                OR u."betterAuthUserId" = ev.actor_user_id)
         ORDER BY (u.id = ev.actor_user_id) DESC LIMIT 1
      ) res ON true
     WHERE ev.tenant_id = $1::uuid AND ev.kind = 'resolved'
  ),
  resolved_in_range AS (
    SELECT re.cid, re.resolver, re.resolved_at,
           CASE WHEN fh.at IS NOT NULL
                THEN __DUR_FH_RESOLVED__
           END AS handling_seconds,
           fi.at AS session_first_inbound_at
      FROM resolved_events re
      CROSS JOIN bounds
      LEFT JOIN LATERAL (
        SELECT min(m.at) AS at FROM msgs m
         WHERE m.cid = re.cid AND m.direction = 'OUTBOUND'
           AND m.at <= re.resolved_at
           AND (re.prev_resolved_at IS NULL OR m.at > re.prev_resolved_at)
      ) fh ON true
      LEFT JOIN LATERAL (
        SELECT min(m.at) AS at FROM msgs m
         WHERE m.cid = re.cid AND m.direction = 'INBOUND'
           AND m.at <= re.resolved_at
           AND (re.prev_resolved_at IS NULL OR m.at > re.prev_resolved_at)
      ) fi ON true
     WHERE re.resolved_at >= bounds.start_at
       AND re.resolved_at < bounds.end_at
  )"#;

/// Pre-event-log fallback (deploy-before-DDL): current-state
/// resolution only, same human-only handling anchor.
const RESOLVED_FALLBACK_CTE: &str = r#"
  resolved_in_range AS (
    SELECT conv.id AS cid, conv.resolver,
           conv.resolved_at AS resolved_at,
           CASE WHEN fh.at IS NOT NULL AND fh.at <= conv.resolved_at
                THEN __DUR_FH_CONV_RESOLVED__
           END AS handling_seconds,
           fi.at AS session_first_inbound_at
      FROM conv
      CROSS JOIN bounds
      LEFT JOIN LATERAL (
        SELECT min(m.at) AS at FROM msgs m
         WHERE m.cid = conv.id AND m.direction = 'OUTBOUND'
      ) fh ON true
      LEFT JOIN LATERAL (
        SELECT min(m.at) AS at FROM msgs m
         WHERE m.cid = conv.id AND m.direction = 'INBOUND'
      ) fi ON true
     WHERE conv.resolved_at >= bounds.start_at
       AND conv.resolved_at < bounds.end_at
  )"#;

/// Duration expression between two wall-UTC naive timestamps:
/// business seconds under the tenant schedule when the P1
/// function exists, wall-clock before the DDL lands (deploy
/// order safe, same pattern as the event log).
fn dur_expr(biz: bool, start: &str, end: &str) -> String {
    if biz {
        format!("inbox_business_seconds({start}, {end}, __CFG__::jsonb)")
    } else {
        format!("GREATEST(extract(epoch FROM ({end} - {start}))::float8, 0)")
    }
}

fn staff_perf_ctes(event_log: bool, biz: bool, cfg_param: &str) -> String {
    let raw = format!(
        "{STAFF_PERF_CTES},{}",
        if event_log {
            RESOLVED_EVENTS_CTE
        } else {
            RESOLVED_FALLBACK_CTE
        }
    );
    raw.replace(
        "__DUR_EPISODE__",
        &dur_expr(
            biz,
            "min(at) FILTER (WHERE direction = 'INBOUND')",
            "min(at) FILTER (WHERE direction = 'OUTBOUND')",
        ),
    )
    .replace(
        "__DUR_WAITING__",
        &dur_expr(biz, "w.first_inbound_at", "(now() AT TIME ZONE 'UTC')"),
    )
    .replace(
        "__DUR_FH_RESOLVED__",
        &dur_expr(biz, "fh.at", "re.resolved_at"),
    )
    .replace(
        "__DUR_FH_CONV_RESOLVED__",
        &dur_expr(biz, "fh.at", "conv.resolved_at"),
    )
    .replace("__CFG__", cfg_param)
}

async fn biz_fn_exists(conn: &mut PgConnection) -> RepoResult<bool> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'inbox_business_seconds')",
    )
    .fetch_one(conn)
    .await
    .map_err(db_err)
}

/// Effective per-tenant analytics config (defaults when the
/// tenant never saved one). Unknown timezone names fall back
/// to Asia/Dhaka here so SQL AT TIME ZONE can never error.
pub async fn analytics_config(conn: &mut PgConnection, tenant_id: &str) -> RepoResult<Value> {
    let stored: Option<String> = sqlx::query_scalar(
        r#"SELECT value FROM "SystemSetting"
            WHERE tenant_id = $1::uuid AND key = $2"#,
    )
    .bind(tenant_id)
    .bind(ecomate_domain::inbox::ANALYTICS_CONFIG_KEY)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let mut cfg = ecomate_domain::inbox::analytics_config_or_default(stored.as_deref());
    let tz = cfg["timezone"].as_str().unwrap_or("Asia/Dhaka").to_string();
    let known: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = $1)")
            .bind(&tz)
            .fetch_one(conn)
            .await
            .map_err(db_err)?;
    if !known {
        cfg["timezone"] = json!("Asia/Dhaka");
    }
    Ok(cfg)
}

async fn event_log_exists(conn: &mut PgConnection) -> RepoResult<bool> {
    sqlx::query_scalar("SELECT to_regclass('\"InboxConversationEvent\"') IS NOT NULL")
        .fetch_one(conn)
        .await
        .map_err(db_err)
}

const STAFF_PERF_CTES: &str = r#"
  bounds AS (
    SELECT (($3::date::timestamp
              AT TIME ZONE (__CFG__::jsonb->>'timezone'))
             AT TIME ZONE 'UTC') AS start_at,
           ((($4::date + 1)::timestamp
              AT TIME ZONE (__CFG__::jsonb->>'timezone'))
             AT TIME ZONE 'UTC') AS end_at
  ),
  conv AS (
    SELECT c.id, c.channel::text AS channel, c.status::text AS status,
           COALESCE(asg.id, c."assignedToUserId") AS assignee,
           c."customerName" AS customer_name,
           c."createdAt" AS created_at, c."resolvedAt" AS resolved_at,
           c."lastMessageAt" AS last_message_at,
           COALESCE(res.id, to_jsonb(c)->>'resolvedByUserId',
                    asg.id, c."assignedToUserId") AS resolver
      FROM "InboxConversation" c
      LEFT JOIN LATERAL (
        SELECT u.id FROM "User" u
         WHERE u.tenant_id = c.tenant_id
           AND c."assignedToUserId" IS NOT NULL
           AND (u.id = c."assignedToUserId"
                OR u."betterAuthUserId" = c."assignedToUserId")
         ORDER BY (u.id = c."assignedToUserId") DESC LIMIT 1
      ) asg ON true
      LEFT JOIN LATERAL (
        SELECT u.id FROM "User" u
         WHERE u.tenant_id = c.tenant_id
           AND to_jsonb(c)->>'resolvedByUserId' IS NOT NULL
           AND (u.id = to_jsonb(c)->>'resolvedByUserId'
                OR u."betterAuthUserId" = to_jsonb(c)->>'resolvedByUserId')
         ORDER BY (u.id = to_jsonb(c)->>'resolvedByUserId') DESC LIMIT 1
      ) res ON true
     WHERE c.tenant_id = $1::uuid AND c.channel::text = ANY($2::text[])
  ),
  msgs AS (
    SELECT m."conversationId" AS cid, m.direction::text AS direction,
           COALESCE((to_jsonb(m)->>'providerAt')::timestamp,
                    m."createdAt") AS at, m.id AS mid,
           COALESCE(snd.id, m."senderUserId") AS sender,
           lag(m.direction::text) OVER w AS prev_dir,
           lag(COALESCE((to_jsonb(m)->>'providerAt')::timestamp,
                        m."createdAt")) OVER w AS prev_at
      FROM "InboxMessage" m JOIN conv ON conv.id = m."conversationId"
      LEFT JOIN LATERAL (
        SELECT u.id FROM "User" u
         WHERE u.tenant_id = m.tenant_id
           AND m."senderUserId" IS NOT NULL
           AND (u.id = m."senderUserId"
                OR u."betterAuthUserId" = m."senderUserId")
         ORDER BY (u.id = m."senderUserId") DESC LIMIT 1
      ) snd ON true
     WHERE m.tenant_id = $1::uuid
       AND m.status::text <> 'FAILED' AND m."deletedAt" IS NULL
       AND ((m.direction = 'INBOUND'
             AND COALESCE(to_jsonb(m)->>'actor_kind', 'customer') = 'customer')
            OR (m.direction = 'OUTBOUND'
                AND (to_jsonb(m)->>'actor_kind' = 'human_agent'
                     OR (to_jsonb(m)->>'actor_kind' IS NULL
                         AND m."senderUserId" IS NOT NULL))))
    WINDOW w AS (PARTITION BY m."conversationId"
                 ORDER BY COALESCE((to_jsonb(m)->>'providerAt')::timestamp,
                                   m."createdAt"), m.id)
  ),
  episodes AS (
    SELECT cid, direction, at, sender, mid,
           sum(CASE WHEN direction = 'INBOUND'
                     AND prev_dir IS DISTINCT FROM 'INBOUND'
                    THEN 1 ELSE 0 END)
             OVER (PARTITION BY cid ORDER BY at, mid) AS island,
           -- Session boundary: a gap longer than the tenant
           -- idle timeout starts a new session, so a 30-day
           -- reopen gets its own first-reply sample instead
           -- of anchoring to the thread origin.
           sum(CASE WHEN direction = 'INBOUND'
                     AND prev_at IS NOT NULL
                     AND at - prev_at >
                         ((__CFG__::jsonb->>'idleTimeoutHours')::float8
                          * interval '1 hour')
                    THEN 1 ELSE 0 END)
             OVER (PARTITION BY cid ORDER BY at, mid) AS session
      FROM msgs
  ),
  reply_episodes_all AS (
    SELECT cid,
           (array_agg(sender ORDER BY at, mid)
              FILTER (WHERE direction = 'OUTBOUND'))[1] AS sender,
           min(at) FILTER (WHERE direction = 'OUTBOUND') AS reply_at,
           min(at) FILTER (WHERE direction = 'INBOUND') AS inbound_at,
           __DUR_EPISODE__ AS seconds,
           session
      FROM episodes GROUP BY cid, island, session
     HAVING island > 0
        AND min(at) FILTER (WHERE direction = 'INBOUND') IS NOT NULL
        AND min(at) FILTER (WHERE direction = 'OUTBOUND') IS NOT NULL
  ),
  reply_episodes AS (
    SELECT * FROM reply_episodes_all, bounds
     WHERE reply_at >= bounds.start_at AND reply_at < bounds.end_at
  ),
  first_reply_all AS (
    SELECT cid, sender, seconds, reply_at FROM (
      SELECT *, row_number() OVER (PARTITION BY cid, session
                                   ORDER BY reply_at) AS rn
        FROM reply_episodes_all
    ) ranked WHERE rn = 1
  ),
  first_reply AS (
    SELECT fr.cid, fr.sender, fr.seconds
      FROM first_reply_all fr, bounds
     WHERE fr.reply_at >= bounds.start_at
       AND fr.reply_at < bounds.end_at
  ),
  first_in AS (
    SELECT cid, min(at) AS at FROM msgs
     WHERE direction = 'INBOUND' GROUP BY cid
  ),
  waiting AS (
    SELECT conv.id AS cid, conv.assignee,
           __DUR_WAITING__ AS age_seconds
      FROM conv
      JOIN (
        SELECT cid, min(at) FILTER (WHERE direction = 'INBOUND')
                 AS first_inbound_at
          FROM episodes
         WHERE (cid, island) IN (
                 SELECT cid, max(island) FROM episodes GROUP BY cid)
         GROUP BY cid
        HAVING min(at) FILTER (WHERE direction = 'INBOUND') IS NOT NULL
           AND min(at) FILTER (WHERE direction = 'OUTBOUND') IS NULL
      ) w ON w.cid = conv.id
     WHERE conv.status IN ('OPEN', 'PENDING')
  )"#;

/// Staff performance report for a Dhaka date range: team totals +
/// one row per staff (names added by the handler via staff_names).
/// Median, never average, is the headline time.
pub async fn staff_performance(
    conn: &mut PgConnection,
    tenant_id: &str,
    entitled_channels: &[String],
    from_date: &str,
    to_date: &str,
) -> RepoResult<(Value, Vec<Value>, Value)> {
    let cfg = analytics_config(&mut *conn, tenant_id).await?;
    let cfg_text = cfg.to_string();
    let ctes = staff_perf_ctes(
        event_log_exists(&mut *conn).await?,
        biz_fn_exists(&mut *conn).await?,
        "$5",
    );
    let team_sql = format!(
        r#"WITH {ctes}
           SELECT jsonb_build_object(
             'handled', (SELECT count(DISTINCT m."conversationId")::bigint
                FROM "InboxMessage" m JOIN conv ON conv.id = m."conversationId"
                CROSS JOIN bounds
               WHERE m.tenant_id = $1::uuid AND m.direction = 'OUTBOUND'
                 AND m."senderUserId" IS NOT NULL
                 AND m.status::text <> 'FAILED' AND m."deletedAt" IS NULL
                 AND COALESCE(to_jsonb(m)->>'actor_kind', 'human_agent')
                     = 'human_agent'
                 AND m."createdAt" >= bounds.start_at
                 AND m."createdAt" < bounds.end_at),
             'replies', (SELECT count(*)::bigint
                FROM "InboxMessage" m JOIN conv ON conv.id = m."conversationId"
                CROSS JOIN bounds
               WHERE m.tenant_id = $1::uuid AND m.direction = 'OUTBOUND'
                 AND m."senderUserId" IS NOT NULL
                 AND m.status::text <> 'FAILED' AND m."deletedAt" IS NULL
                 AND COALESCE(to_jsonb(m)->>'actor_kind', 'human_agent')
                     = 'human_agent'
                 AND m."createdAt" >= bounds.start_at
                 AND m."createdAt" < bounds.end_at),
             'resolved', (SELECT count(*)::bigint FROM resolved_in_range),
             'medianFirstReplySeconds', (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY seconds)
                FROM first_reply),
             'medianHandlingSeconds', (SELECT percentile_cont(0.5) WITHIN GROUP
                       (ORDER BY handling_seconds)
                FROM resolved_in_range WHERE handling_seconds IS NOT NULL),
             'waitingNow', (SELECT count(*)::bigint FROM waiting),
             'longestWaitingSeconds', (SELECT max(age_seconds) FROM waiting),
             'waitingUnassigned', (SELECT count(*)::bigint FROM waiting WHERE assignee IS NULL),
             'avgReplySeconds', (SELECT avg(seconds)::float8 FROM reply_episodes),
             'fastestReplySeconds', (SELECT min(seconds) FROM reply_episodes),
             'slowestReplySeconds', (SELECT max(seconds) FROM reply_episodes),
             'replySamples', (SELECT count(*)::bigint FROM reply_episodes),
             'p90FirstReplySeconds', (SELECT percentile_cont(0.9) WITHIN GROUP (ORDER BY seconds)
                FROM first_reply),
             'medianReplySeconds', (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY seconds)
                FROM reply_episodes),
             'slaBreachPct', (SELECT CASE WHEN count(*) > 0 THEN
                       100.0 * count(*) FILTER (
                         WHERE seconds >
                           ($5::jsonb->>'slaFirstReplyMinutes')::float8 * 60)
                       / count(*) END::float8
                FROM first_reply),
             'resolutionSlaBreachPct', (SELECT CASE WHEN count(*) > 0 THEN
                       100.0 * count(*) FILTER (
                         WHERE handling_seconds >
                           ($5::jsonb->>'slaResolutionMinutes')::float8 * 60)
                       / count(*) END::float8
                FROM resolved_in_range
               WHERE handling_seconds IS NOT NULL),
             'waitingSlaBreach', (SELECT count(*)::bigint FROM waiting
               WHERE age_seconds >
                     ($5::jsonb->>'slaFirstReplyMinutes')::float8 * 60),
             'firstReplySamples', (SELECT count(*)::bigint FROM first_reply),
             'p90ReplySeconds', (SELECT percentile_cont(0.9)
                       WITHIN GROUP (ORDER BY seconds) FROM reply_episodes),
             'medianWaitingSeconds', (SELECT percentile_cont(0.5)
                       WITHIN GROUP (ORDER BY age_seconds) FROM waiting),
             'p90WaitingSeconds', (SELECT percentile_cont(0.9)
                       WITHIN GROUP (ORDER BY age_seconds) FROM waiting))"#
    );
    let team: Value = sqlx::query_scalar(sqlx::AssertSqlSafe(team_sql.as_str()))
        .bind(tenant_id)
        .bind(entitled_channels)
        .bind(from_date)
        .bind(to_date)
        .bind(&cfg_text)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;

    let staff_sql = format!(
        r#"WITH {ctes},
           activity AS (
             SELECT COALESCE(snd.id, m."senderUserId") AS uid,
                    count(DISTINCT m."conversationId")::bigint AS handled,
                    count(*)::bigint AS replies
               FROM "InboxMessage" m JOIN conv ON conv.id = m."conversationId"
               LEFT JOIN LATERAL (
                 SELECT u.id FROM "User" u
                  WHERE u.tenant_id = m.tenant_id
                    AND (u.id = m."senderUserId"
                         OR u."betterAuthUserId" = m."senderUserId")
                  ORDER BY (u.id = m."senderUserId") DESC LIMIT 1
               ) snd ON true
               CROSS JOIN bounds
              WHERE m.tenant_id = $1::uuid AND m.direction = 'OUTBOUND'
                AND m."senderUserId" IS NOT NULL
                AND m.status::text <> 'FAILED' AND m."deletedAt" IS NULL
                AND COALESCE(to_jsonb(m)->>'actor_kind', 'human_agent')
                    = 'human_agent'
                AND m."createdAt" >= bounds.start_at
                AND m."createdAt" < bounds.end_at
              GROUP BY COALESCE(snd.id, m."senderUserId")
           ),
           reply_agg AS (
             SELECT sender AS uid,
                    percentile_cont(0.5) WITHIN GROUP (ORDER BY seconds)
                      AS median_seconds,
                    percentile_cont(0.9) WITHIN GROUP (ORDER BY seconds)
                      AS p90_seconds,
                    avg(seconds)::float8 AS avg_seconds,
                    CASE WHEN count(*) > 0 THEN
                      100.0 * count(*) FILTER (
                        WHERE seconds >
                          ($5::jsonb->>'slaFirstReplyMinutes')::float8 * 60)
                      / count(*) END::float8 AS sla_breach_pct,
                    count(*)::bigint AS samples
               FROM first_reply WHERE sender IS NOT NULL
              GROUP BY sender
           ),
           episode_agg AS (
             SELECT sender AS uid,
                    percentile_cont(0.5) WITHIN GROUP (ORDER BY seconds)
                      AS median_seconds,
                    percentile_cont(0.9) WITHIN GROUP (ORDER BY seconds)
                      AS p90_seconds,
                    avg(seconds)::float8 AS avg_seconds,
                    min(seconds) AS fastest_seconds,
                    max(seconds) AS slowest_seconds,
                    count(*)::bigint AS samples
               FROM reply_episodes WHERE sender IS NOT NULL
              GROUP BY sender
           ),
           resolved_agg AS (
             SELECT resolver AS uid, count(*)::bigint AS resolved,
                    percentile_cont(0.5) WITHIN GROUP
                      (ORDER BY handling_seconds) AS median_handling
               FROM resolved_in_range WHERE resolver IS NOT NULL
              GROUP BY resolver
           ),
           waiting_agg AS (
             SELECT assignee AS uid, count(*)::bigint AS waiting_now,
                    percentile_cont(0.5) WITHIN GROUP
                      (ORDER BY age_seconds) AS median_waiting,
                    percentile_cont(0.9) WITHIN GROUP
                      (ORDER BY age_seconds) AS p90_waiting
               FROM waiting WHERE assignee IS NOT NULL
              GROUP BY assignee
           ),
           legacy AS (
             SELECT assignee AS uid, count(*)::bigint AS assigned,
                    count(*) FILTER (WHERE status = 'OPEN')::bigint AS open,
                    count(*) FILTER (WHERE status = 'PENDING')::bigint
                      AS pending
               FROM conv WHERE assignee IS NOT NULL
              GROUP BY assignee
           ),
           ids AS (
             SELECT uid FROM activity
             UNION SELECT uid FROM reply_agg
             UNION SELECT uid FROM episode_agg
             UNION SELECT uid FROM resolved_agg
             UNION SELECT uid FROM waiting_agg
             -- Legacy assigned/open/pending-only staff still
             -- get a row; without this their counts vanished.
             UNION SELECT uid FROM legacy
           )
           SELECT jsonb_build_object(
                  'userId', ids.uid,
                  'handled', COALESCE(a.handled, 0),
                  'replies', COALESCE(a.replies, 0),
                  'resolved', COALESCE(r.resolved, 0),
                  'medianFirstReplySeconds', ra.median_seconds,
                  'medianHandlingSeconds', r.median_handling,
                  'avgFirstResponseMinutes',
                    CASE WHEN ra.avg_seconds IS NOT NULL
                         THEN round((ra.avg_seconds / 6.0)::numeric) / 10.0
                    END,
                  'firstResponseSampleSize', COALESCE(ra.samples, 0),
                  'waitingNow', COALESCE(w.waiting_now, 0),
                  'assigned', COALESCE(l.assigned, 0),
                  'open', COALESCE(l.open, 0),
                  'pending', COALESCE(l.pending, 0),
                  'avgReplySeconds', ea.avg_seconds,
                  'fastestReplySeconds', ea.fastest_seconds,
                  'slowestReplySeconds', ea.slowest_seconds,
                  'replySamples', COALESCE(ea.samples, 0),
                  'slaBreachPct', ra.sla_breach_pct,
                  'p90FirstReplySeconds', ra.p90_seconds,
                  'medianReplySeconds', ea.median_seconds,
                  'p90ReplySeconds', ea.p90_seconds,
                  'medianWaitingSeconds', w.median_waiting,
                  'p90WaitingSeconds', w.p90_waiting)
             FROM ids
             LEFT JOIN activity a ON a.uid = ids.uid
             LEFT JOIN reply_agg ra ON ra.uid = ids.uid
             LEFT JOIN resolved_agg r ON r.uid = ids.uid
             LEFT JOIN waiting_agg w ON w.uid = ids.uid
             LEFT JOIN legacy l ON l.uid = ids.uid
             LEFT JOIN episode_agg ea ON ea.uid = ids.uid
            ORDER BY COALESCE(r.resolved, 0) DESC,
                     COALESCE(a.handled, 0) DESC, ids.uid ASC"#
    );
    let staff: Vec<Value> = sqlx::query_scalar(sqlx::AssertSqlSafe(staff_sql.as_str()))
        .bind(tenant_id)
        .bind(entitled_channels)
        .bind(from_date)
        .bind(to_date)
        .bind(&cfg_text)
        .fetch_all(conn)
        .await
        .map_err(db_err)?;

    Ok((team, staff, cfg))
}

/// Per-conversation drilldown for one staff member in range:
/// handled (human outbound in range) ∪ resolved by them in
/// range (event log) ∪ currently waiting on them (first
/// unreplied inbound definition, same as report). Keyset
/// cursor on (sort_at, id) desc; fetches limit+1 rows.
#[allow(clippy::too_many_arguments)]
pub async fn staff_conversations(
    conn: &mut PgConnection,
    tenant_id: &str,
    entitled_channels: &[String],
    from_date: &str,
    to_date: &str,
    user_id: &str,
    cursor_at: Option<&str>,
    cursor_id: Option<&str>,
    limit: i64,
) -> RepoResult<Vec<Value>> {
    let cfg = analytics_config(&mut *conn, tenant_id).await?;
    let cfg_text = cfg.to_string();
    let biz = biz_fn_exists(&mut *conn).await?;
    let ctes = staff_perf_ctes(event_log_exists(&mut *conn).await?, biz, "$9");
    let resolve_dur = dur_expr(
        biz,
        "COALESCE(lr.session_first_inbound_at, conv.created_at)",
        "lr.resolved_at",
    )
    .replace("__CFG__", "$9");
    let open_dur = dur_expr(
        biz,
        "COALESCE(fi.at, conv.created_at)",
        "(now() AT TIME ZONE 'UTC')",
    )
    .replace("__CFG__", "$9");
    let sql = format!(
        r#"WITH {ctes},
           latest_resolved AS (
             SELECT DISTINCT ON (cid) cid, handling_seconds,
                    resolved_at, session_first_inbound_at
               FROM resolved_in_range
              ORDER BY cid, resolved_at DESC
           )
           SELECT jsonb_build_object(
             'id', conv.id, 'customerName', conv.customer_name,
             'channel', conv.channel, 'status', conv.status,
             'firstReplySeconds', fr.seconds,
             'firstReplyMine', COALESCE(fr.sender = $5, false),
             'handlingSeconds', lr.handling_seconds,
             'resolveSeconds', CASE
               WHEN lr.resolved_at IS NOT NULL THEN {resolve_dur}
             END,
             'waitingSeconds', w.age_seconds,
             'openSeconds', CASE
               WHEN conv.status IN ('OPEN', 'PENDING') THEN {open_dur}
             END,
             'avgReplySeconds', (SELECT avg(seconds)::float8
               FROM reply_episodes re
              WHERE re.cid = conv.id AND re.sender = $5),
             'fastestReplySeconds', (SELECT min(seconds)
               FROM reply_episodes re
              WHERE re.cid = conv.id AND re.sender = $5),
             'slowestReplySeconds', (SELECT max(seconds)
               FROM reply_episodes re
              WHERE re.cid = conv.id AND re.sender = $5),
             'replySamples', (SELECT count(*)::bigint
               FROM reply_episodes re
              WHERE re.cid = conv.id AND re.sender = $5),
             'lastMessageAt', to_char(conv.last_message_at
                                AT TIME ZONE 'UTC', {TS}),
             'cursorAt', to_char(COALESCE(conv.last_message_at,
                                   conv.created_at),
                                 'YYYY-MM-DD HH24:MI:SS.MS')
           )
             FROM conv
             LEFT JOIN (SELECT DISTINCT ON (cid) cid, seconds, sender
                          FROM first_reply_all
                         ORDER BY cid, reply_at ASC) fr
               ON fr.cid = conv.id
             LEFT JOIN first_in fi ON fi.cid = conv.id
             LEFT JOIN waiting w ON w.cid = conv.id
             LEFT JOIN latest_resolved lr ON lr.cid = conv.id
             CROSS JOIN bounds
            WHERE (
                    EXISTS (SELECT 1 FROM "InboxMessage" m
                             WHERE m.tenant_id = $1::uuid
                               AND m."conversationId" = conv.id
                               AND m.direction = 'OUTBOUND'
                               AND m.status::text <> 'FAILED'
                               AND m."deletedAt" IS NULL
                               AND COALESCE(to_jsonb(m)->>'actor_kind',
                                            'human_agent') = 'human_agent'
                               AND (m."senderUserId" = $5
                                    OR m."senderUserId" = (
                                      SELECT u."betterAuthUserId"
                                        FROM "User" u
                                       WHERE u.tenant_id = $1::uuid
                                         AND u.id = $5 LIMIT 1))
                               AND m."createdAt" >= bounds.start_at
                               AND m."createdAt" < bounds.end_at)
                    OR EXISTS (SELECT 1 FROM resolved_in_range rr
                                WHERE rr.cid = conv.id
                                  AND rr.resolver = $5)
                    OR (conv.assignee = $5 AND w.cid IS NOT NULL)
                  )
              AND ($6::timestamp IS NULL
                   OR (COALESCE(conv.last_message_at, conv.created_at),
                       conv.id) < ($6::timestamp, $7::text))
            ORDER BY COALESCE(conv.last_message_at, conv.created_at) DESC,
                     conv.id DESC
            LIMIT $8"#
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(entitled_channels)
        .bind(from_date)
        .bind(to_date)
        .bind(user_id)
        .bind(cursor_at)
        .bind(cursor_id)
        .bind(limit)
        .bind(&cfg_text)
        .fetch_all(conn)
        .await
        .map_err(db_err)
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

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod staff_perf_pg_tests {
    /// Real-Postgres proof (rust-ci service): human-only FRT/ART
    /// anchors (bot/echo/proactive/failed never poison), waiting
    /// from first unreplied inbound (burst + bot-clear traces),
    /// append-only resolved-event history (reopen/re-resolve),
    /// sender/resolver attribution, tenant + channel isolation.
    /// Timestamps are naive TIMESTAMP wall-UTC (storage
    /// convention); bounds are Dhaka days converted in SQL.
    #[tokio::test]
    #[ignore = "needs throwaway Postgres (rust-ci service)"]
    async fn pg_staff_performance_attribution() {
        use sqlx::Connection;
        let url = std::env::var("ECOMATE_MIGRATE_TEST_DATABASE_URL")
            .expect("ECOMATE_MIGRATE_TEST_DATABASE_URL must point at a throwaway Postgres");
        let mut conn = sqlx::PgConnection::connect(&url).await.expect("connect");
        for stmt in [
            r#"CREATE TEMP TABLE "InboxConversation" (
                 tenant_id uuid, id text, channel text, status text,
                 "assignedToUserId" text, "customerName" text,
                 "createdAt" timestamp, "resolvedAt" timestamp,
                 "lastMessageAt" timestamp, "resolvedByUserId" text)"#,
            r#"CREATE TEMP TABLE "InboxMessage" (
                 tenant_id uuid, id text, "conversationId" text,
                 direction text, "senderUserId" text,
                 "createdAt" timestamp, status text,
                 "deletedAt" timestamp, actor_kind text)"#,
            r#"CREATE TEMP TABLE "SystemSetting" (
                 tenant_id uuid, key text, value text)"#,
            r#"CREATE TEMP TABLE "User" (
                 tenant_id uuid, id text, "betterAuthUserId" text)"#,
            r#"CREATE TEMP TABLE "InboxConversationEvent" (
                 tenant_id uuid, id text, conversation_id text,
                 kind text, actor_user_id text, at timestamp)"#,
            // c1 resolved by B (A first reply, reassigned to B);
            // c2 open A; c3 waiting B; c4 unentitled; c5 other tenant;
            // c6 bot-first; c7 proactive-first; c8 failed-first;
            // c9 echo(unknown)-first; c10 waiting burst + bot;
            // c11 resolved -> reopened -> resolved again.
            r#"INSERT INTO "InboxConversation" VALUES
               ('11111111-1111-1111-1111-111111111111','c1','MESSENGER','RESOLVED','user-b','Cust1',
                '2026-12-28 04:00:00','2026-12-28 06:10:00','2026-12-28 06:10:00','user-b'),
               ('11111111-1111-1111-1111-111111111111','c2','MESSENGER','OPEN','user-a','Cust2',
                '2026-12-28 04:00:00',NULL,'2026-12-28 04:20:00',NULL),
               ('11111111-1111-1111-1111-111111111111','c3','MESSENGER','OPEN','user-b','Cust3',
                '2026-12-28 04:00:00',NULL,now() AT TIME ZONE 'UTC',NULL),
               ('11111111-1111-1111-1111-111111111111','c4','WHATSAPP','RESOLVED','user-a','Cust4',
                '2026-12-28 04:00:00','2026-12-28 05:00:00','2026-12-28 05:00:00','user-a'),
               ('22222222-2222-2222-2222-222222222222','c5','MESSENGER','RESOLVED','user-a','Cust5',
                '2026-12-28 04:00:00','2026-12-28 05:00:00','2026-12-28 05:00:00','user-a'),
               ('11111111-1111-1111-1111-111111111111','c6','MESSENGER','OPEN','user-a','Cust6',
                '2026-12-28 04:00:00',NULL,'2026-12-28 04:30:00',NULL),
               ('11111111-1111-1111-1111-111111111111','c7','MESSENGER','OPEN','user-a','Cust7',
                '2026-12-28 03:00:00',NULL,'2026-12-28 04:10:00',NULL),
               ('11111111-1111-1111-1111-111111111111','c8','MESSENGER','OPEN','user-a','Cust8',
                '2026-12-28 04:00:00',NULL,'2026-12-28 04:40:00',NULL),
               ('11111111-1111-1111-1111-111111111111','c9','MESSENGER','OPEN','user-b','Cust9',
                '2026-12-28 04:00:00',NULL,'2026-12-28 05:00:00',NULL),
               ('11111111-1111-1111-1111-111111111111','c10','MESSENGER','OPEN','user-b','Cust10',
                '2026-12-28 04:00:00',NULL,now() AT TIME ZONE 'UTC',NULL),
               ('11111111-1111-1111-1111-111111111111','c11','MESSENGER','RESOLVED','user-b','Cust11',
                '2026-12-28 04:00:00','2026-12-29 06:00:00','2026-12-29 06:00:00','user-b'),
               -- c12 overnight: inbound 23:00 Dhaka, reply 09:30
               -- next morning = 30 business minutes, not 10.5h.
               ('11111111-1111-1111-1111-111111111111','c12','MESSENGER','OPEN','user-a','Cust12',
                '2026-12-28 17:00:00',NULL,'2026-12-29 03:30:00',NULL),
               ('11111111-1111-1111-1111-111111111111','c13','MESSENGER','RESOLVED','user-a','Cust13',
                '2026-12-31 04:00:00','2026-12-31 05:00:00','2026-12-31 04:30:00','user-a'),
               ('11111111-1111-1111-1111-111111111111','c14','MESSENGER','RESOLVED','user-a','Cust14',
                '2026-12-31 04:00:00','2026-12-31 05:00:00','2026-12-31 04:10:00','user-a')"#,
            r#"INSERT INTO "InboxMessage"
                 (tenant_id,id,"conversationId",direction,"senderUserId",
                  "createdAt",status,"deletedAt",actor_kind) VALUES
               ('11111111-1111-1111-1111-111111111111','m1','c1','INBOUND',NULL,'2026-12-28 04:00:00','SENT',NULL,'customer'),
               ('11111111-1111-1111-1111-111111111111','m2','c1','OUTBOUND','user-a','2026-12-28 04:10:00','SENT',NULL,'human_agent'),
               ('11111111-1111-1111-1111-111111111111','m3','c1','OUTBOUND','user-b','2026-12-28 06:00:00','SENT',NULL,'human_agent'),
               ('11111111-1111-1111-1111-111111111111','m4','c2','INBOUND',NULL,'2026-12-28 04:00:00','SENT',NULL,'customer'),
               ('11111111-1111-1111-1111-111111111111','m5','c2','OUTBOUND','user-a','2026-12-28 04:20:00','SENT',NULL,'human_agent'),
               ('11111111-1111-1111-1111-111111111111','m6','c3','INBOUND',NULL,now() AT TIME ZONE 'UTC','SENT',NULL,'customer'),
               ('11111111-1111-1111-1111-111111111111','m7','c4','INBOUND',NULL,'2026-12-28 04:00:00','SENT',NULL,'customer'),
               ('11111111-1111-1111-1111-111111111111','m8','c4','OUTBOUND','user-a','2026-12-28 04:01:00','SENT',NULL,'human_agent'),
               ('22222222-2222-2222-2222-222222222222','m9','c5','INBOUND',NULL,'2026-12-28 04:00:00','SENT',NULL,'customer'),
               ('22222222-2222-2222-2222-222222222222','m10','c5','OUTBOUND','user-a','2026-12-28 04:01:00','SENT',NULL,'human_agent'),
               ('11111111-1111-1111-1111-111111111111','m11','c6','INBOUND',NULL,'2026-12-28 04:00:00','SENT',NULL,'customer'),
               ('11111111-1111-1111-1111-111111111111','m12','c6','OUTBOUND',NULL,'2026-12-28 04:01:00','SENT',NULL,'system_auto_reply'),
               ('11111111-1111-1111-1111-111111111111','m13','c6','OUTBOUND','user-a','2026-12-28 04:30:00','SENT',NULL,'human_agent'),
               ('11111111-1111-1111-1111-111111111111','m14','c7','OUTBOUND','user-a','2026-12-28 03:00:00','SENT',NULL,'human_agent'),
               ('11111111-1111-1111-1111-111111111111','m15','c7','INBOUND',NULL,'2026-12-28 04:00:00','SENT',NULL,'customer'),
               ('11111111-1111-1111-1111-111111111111','m16','c7','OUTBOUND','user-a','2026-12-28 04:10:00','SENT',NULL,'human_agent'),
               ('11111111-1111-1111-1111-111111111111','m17','c8','INBOUND',NULL,'2026-12-28 04:00:00','SENT',NULL,'customer'),
               ('11111111-1111-1111-1111-111111111111','m18','c8','OUTBOUND','user-a','2026-12-28 04:05:00','FAILED',NULL,'human_agent'),
               ('11111111-1111-1111-1111-111111111111','m19','c8','OUTBOUND','user-a','2026-12-28 04:40:00','SENT',NULL,'human_agent'),
               ('11111111-1111-1111-1111-111111111111','m20','c9','INBOUND',NULL,'2026-12-28 04:00:00','SENT',NULL,'customer'),
               ('11111111-1111-1111-1111-111111111111','m21','c9','OUTBOUND',NULL,'2026-12-28 04:10:00','SENT',NULL,'unknown'),
               ('11111111-1111-1111-1111-111111111111','m22','c9','OUTBOUND','user-b','2026-12-28 05:00:00','SENT',NULL,'human_agent'),
               ('11111111-1111-1111-1111-111111111111','m23','c10','INBOUND',NULL,(now() AT TIME ZONE 'UTC') - interval '3600 seconds','SENT',NULL,'customer'),
               ('11111111-1111-1111-1111-111111111111','m24','c10','INBOUND',NULL,(now() AT TIME ZONE 'UTC') - interval '60 seconds','SENT',NULL,'customer'),
               ('11111111-1111-1111-1111-111111111111','m25','c10','OUTBOUND',NULL,(now() AT TIME ZONE 'UTC') - interval '30 seconds','SENT',NULL,'bot'),
               ('11111111-1111-1111-1111-111111111111','m26','c11','INBOUND',NULL,'2026-12-28 04:00:00','SENT',NULL,'customer'),
               ('11111111-1111-1111-1111-111111111111','m27','c11','OUTBOUND','user-a','2026-12-28 04:10:00','SENT',NULL,'human_agent'),
               ('11111111-1111-1111-1111-111111111111','m28','c11','INBOUND',NULL,'2026-12-29 04:00:00','SENT',NULL,'customer'),
               ('11111111-1111-1111-1111-111111111111','m29','c11','OUTBOUND','user-b','2026-12-29 04:20:00','SENT',NULL,'human_agent'),
               ('11111111-1111-1111-1111-111111111111','m30','c12','INBOUND',NULL,'2026-12-28 17:00:00','SENT',NULL,'customer'),
               ('11111111-1111-1111-1111-111111111111','m31','c12','OUTBOUND','user-a','2026-12-29 03:30:00','SENT',NULL,'human_agent'),
               ('11111111-1111-1111-1111-111111111111','m32','c13','INBOUND',NULL,'2026-12-31 04:00:00','SENT',NULL,'customer'),
               ('11111111-1111-1111-1111-111111111111','m33','c13','OUTBOUND',NULL,'2026-12-31 04:01:00','SENT',NULL,'ai'),
               ('11111111-1111-1111-1111-111111111111','m34','c13','OUTBOUND','user-a','2026-12-31 04:30:00','SENT',NULL,'human_agent'),
               ('11111111-1111-1111-1111-111111111111','m35','c14','INBOUND',NULL,'2026-12-31 04:00:00','SENT',NULL,'customer'),
               ('11111111-1111-1111-1111-111111111111','m36','c14','OUTBOUND','user-a','2026-12-31 04:10:00','SENT',NULL,'human_agent'),
               ('11111111-1111-1111-1111-111111111111','m37','c14','INBOUND',NULL,'2026-12-31 04:15:00','SENT',NULL,'customer')"#,
            r#"INSERT INTO "InboxConversationEvent" VALUES
               ('11111111-1111-1111-1111-111111111111','e1','c1','resolved','user-b','2026-12-28 06:10:00'),
               ('11111111-1111-1111-1111-111111111111','e2','c11','resolved','user-a','2026-12-28 05:00:00'),
               ('11111111-1111-1111-1111-111111111111','e3','c11','reopened',NULL,'2026-12-29 04:00:00'),
               ('11111111-1111-1111-1111-111111111111','e4','c11','resolved','user-b','2026-12-29 06:00:00'),
               ('11111111-1111-1111-1111-111111111111','e5','c13','resolved','user-a','2026-12-31 05:00:00'),
               ('11111111-1111-1111-1111-111111111111','e6','c14','resolved','user-a','2026-12-31 05:00:00')"#,
        ] {
            sqlx::query(stmt).execute(&mut conn).await.expect("setup");
        }
        // P1 business-seconds function from the migration
        // itself (single source; overnight trace below).
        // raw_sql: the file is multi-statement.
        sqlx::raw_sql(include_str!(
            "../../../ecomate-migrate/migrations/backend/20270101090000_inbox_analytics_p1/migration.sql"
        ))
        .execute(&mut conn)
        .await
        .expect("p1 migration");
        let entitled = vec!["MESSENGER".to_string()];
        let (team, staff, config) = super::staff_performance(
            &mut conn,
            "11111111-1111-1111-1111-111111111111",
            &entitled,
            "2026-12-24",
            "2026-12-30",
        )
        .await
        .expect("staff_performance must not 500 on real Postgres");
        // Human-only anchors: bot/echo/proactive/failed traces all
        // keep their human FRT sample (median 20m, see seed math);
        // resolved events count 3 (c11 twice, history preserved);
        // waiting = c3 + c10 (bot does not clear, burst anchors
        // at first inbound ~3600s).
        assert_eq!(config["timezone"], "Asia/Dhaka");
        assert_eq!(team["handled"], 8);
        assert_eq!(team["replies"], 11);
        assert_eq!(team["resolved"], 3);
        assert_eq!(team["medianFirstReplySeconds"], 1200.0);
        assert_eq!(team["medianHandlingSeconds"], 6000.0);
        assert_eq!(team["waitingNow"], 2);
        assert!(team["longestWaitingSeconds"].as_f64().unwrap() >= 0.0);
        assert_eq!(team["waitingUnassigned"], 0);
        // Overnight c12 counts 1800 business seconds.
        assert!(
            (team["avgReplySeconds"].as_f64().unwrap() - 13800.0 / 9.0).abs() < 0.01,
            "team={team}"
        );
        assert_eq!(team["fastestReplySeconds"], 600.0);
        assert_eq!(team["slowestReplySeconds"], 3600.0);
        assert_eq!(team["replySamples"], 9);
        assert_eq!(team["p90FirstReplySeconds"], 2640.0);
        assert_eq!(team["medianReplySeconds"], 1200.0);
        assert_eq!(team["slaBreachPct"], 0.0);
        let a = staff.iter().find(|r| r["userId"] == "user-a").unwrap();
        let b = staff.iter().find(|r| r["userId"] == "user-b").unwrap();
        assert_eq!(a["handled"], 7);
        assert_eq!(a["replies"], 8);
        assert_eq!(a["resolved"], 1);
        assert_eq!(a["medianFirstReplySeconds"], 1200.0);
        assert_eq!(b["handled"], 3);
        assert_eq!(b["resolved"], 2);
        assert_eq!(b["medianFirstReplySeconds"], 2400.0);
        assert_eq!(b["waitingNow"], 2);

        // Drilldown for A: handled/resolved conversations only,
        // newest first; c11 first-reply is the original human
        // reply, handling is the latest resolution session.
        let rows = super::staff_conversations(
            &mut conn,
            "11111111-1111-1111-1111-111111111111",
            &entitled,
            "2026-12-24",
            "2026-12-30",
            "user-a",
            None,
            None,
            51,
        )
        .await
        .expect("drilldown");
        let ids: Vec<&str> = rows.iter().filter_map(|r| r["id"].as_str()).collect();
        assert_eq!(ids, ["c11", "c12", "c1", "c8", "c6", "c2", "c7"]);
        assert_eq!(rows[0]["firstReplySeconds"], 600.0);
        assert_eq!(rows[0]["firstReplyMine"], true);
        assert_eq!(rows[0]["handlingSeconds"], 6000.0);

        // Range from Dhaka 2026-12-29: only c11's second session
        // reply + resolution fall inside; the Dec-28 resolution
        // event stays in its own range (history not erased).
        let (team2, _, _) = super::staff_performance(
            &mut conn,
            "11111111-1111-1111-1111-111111111111",
            &entitled,
            "2026-12-29",
            "2026-12-30",
        )
        .await
        .expect("range");
        assert_eq!(team2["handled"], 2);
        assert_eq!(team2["resolved"], 1);

        // Pre-AI traces Dec-31: ai reply (04:01) must not anchor
        // Human FRT (human 04:30 => 1800s); customer closing
        // message after human reply creates no ART sample.
        let (team3, _, _) = super::staff_performance(
            &mut conn,
            "11111111-1111-1111-1111-111111111111",
            &entitled,
            "2026-12-31",
            "2026-12-31",
        )
        .await
        .expect("ai/closing range");
        assert_eq!(team3["handled"], 2);
        assert_eq!(team3["replies"], 2);
        assert_eq!(team3["medianFirstReplySeconds"], 1200.0);
        assert_eq!(team3["slowestReplySeconds"], 1800.0);
        assert_eq!(team3["replySamples"], 2);
    }
}
