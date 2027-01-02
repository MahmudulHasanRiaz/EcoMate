//! Inbox SQL only (PLAN §2): parameterized, explicit `tenant_id`
//! predicates on top of RLS, column shapes from Node
//! `inbox-drizzle.repository.ts` (main `69d487c`). Credential
//! columns are never selected. Timestamps render as Node Date JSON
//! (ISO-8601 UTC millis, `Z`).

use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use sqlx::PgConnection;

/// Repo error = Node-shaped HTTP error.
pub type RepoResult<T> = Result<T, HttpError>;

pub(super) fn db_err(e: sqlx::Error) -> HttpError {
    tracing::error!(error = %e, "inbox query failed");
    HttpError::internal()
}

pub(super) const TS: &str = "'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'";

/// Conversation row JSON incl. connection/entity + tags (Node
/// `mapConversationRow` + `attachTags` shape; service view adds
/// waiting/priority on top).
pub(super) fn conversation_json(website_fields: bool) -> String {
    // Phase 7 source-website tag. Flag off = byte-identical
    // legacy row (pre-DDL safe).
    let website_chunk = if website_fields {
        "'websiteId', c.website_id, \
         'websiteNameSnapshot', c.website_name_snapshot, "
    } else {
        ""
    };
    format!(
        r#"jsonb_build_object(
          'tenantId', c.tenant_id, 'id', c.id, {website_chunk}
          'connectionId', c."connectionId", 'channel', c.channel,
          'externalThreadId', c."externalThreadId",
          'customerId', c."customerId", 'customerName', c."customerName",
          'customerPhone', c."customerPhone",
          'customerProfilePictureUrl',
            to_jsonb(c)->>'customerProfilePictureUrl',
          'customerProfilePictureUpdatedAt',
            to_jsonb(c)->>'customerProfilePictureUpdatedAt',
          'status', c.status,
          -- Canonical assignee identity is the tenant profile id.
          -- Legacy rows stored the central Better Auth id (app
          -- swipe-assign before the profile-id fix): the join in
          -- CONV_FROM matches either, and the wire always carries
          -- the profile id + name/email/photo, so Mine, the row
          -- avatar and the picker can never disagree again
          -- (Boss 2026-12-30: Mine showed '?', photo rows were
          -- missing from Mine).
          'assignedToUserId', COALESCE(asg.id, c."assignedToUserId"),
          'assigneeName', CASE WHEN asg.id IS NULL THEN NULL ELSE
            NULLIF(trim(concat_ws(' ', asg."firstName", asg."lastName")), '')
            END,
          'assigneeEmail', asg.email,
          'assigneeImageUrl', asg_emp."profilePictureUrl",
          'lastInboundAt', to_char((
            SELECT max(m."createdAt") FROM "InboxMessage" m
             WHERE m.tenant_id = c.tenant_id
               AND m."conversationId" = c.id
               AND m.direction = 'INBOUND'
          ) AT TIME ZONE 'UTC', {TS}),
          'waitingSinceAt', to_char((
            SELECT min(m."createdAt") FROM "InboxMessage" m
             WHERE m.tenant_id = c.tenant_id
               AND m."conversationId" = c.id
               AND m.direction = 'INBOUND'
               AND COALESCE(to_jsonb(m)->>'actor_kind','customer') = 'customer'
               AND m.status::text <> 'FAILED'
               AND m."deletedAt" IS NULL
               AND NOT EXISTS (SELECT 1 FROM "InboxMessage" o
                                WHERE o.tenant_id = c.tenant_id
                                  AND o."conversationId" = m."conversationId"
                                  AND o.direction = 'OUTBOUND'
                                  AND (to_jsonb(o)->>'actor_kind' = 'human_agent'
                                       OR (to_jsonb(o)->>'actor_kind' IS NULL
                                           AND o."senderUserId" IS NOT NULL))
                                  AND o.status::text <> 'FAILED'
                                  AND o."deletedAt" IS NULL
                                  AND (o."createdAt", o.id) > (m."createdAt", m.id))
          ) AT TIME ZONE 'UTC', {TS}),
          'unreadCount', c."unreadCount",
          'lastMessageAt', to_char(c."lastMessageAt" AT TIME ZONE 'UTC', {TS}),
          'lastMessagePreview', c."lastMessagePreview",
          'firstResponseAt', to_char(c."firstResponseAt" AT TIME ZONE 'UTC', {TS}),
          'resolvedAt', to_char(c."resolvedAt" AT TIME ZONE 'UTC', {TS}),
          'customerReadThroughAt', to_char(c."customerReadThroughAt" AT TIME ZONE 'UTC', {TS}),
          'staffReadThroughAt', to_char(c."staffReadThroughAt" AT TIME ZONE 'UTC', {TS}),
          'createdAt', to_char(c."createdAt" AT TIME ZONE 'UTC', {TS}),
          'updatedAt', to_char(c."updatedAt" AT TIME ZONE 'UTC', {TS}),
          'connection', CASE WHEN conn.id IS NULL THEN NULL ELSE
            jsonb_build_object(
              'id', conn.id, 'channel', conn.channel,
              'displayName', conn."displayName",
              'externalAccountId', conn."externalAccountId",
              'status', conn.status,
              'salesChannelEntityId', conn."salesChannelEntityId",
              'salesChannelEntity', CASE WHEN ent.id IS NULL THEN NULL ELSE
                jsonb_build_object('id', ent.id, 'name', ent.name,
                  'platform', ent.platform, 'username', ent.username,
                  'phone', ent.phone) END)
            END,
          'tags', COALESCE((SELECT jsonb_agg(jsonb_build_object(
              'tenantId', t.tenant_id, 'id', t.id, 'name', t.name,
              'color', t.color,
              'createdAt', to_char(t."createdAt" AT TIME ZONE 'UTC', {TS}),
              'updatedAt', to_char(t."updatedAt" AT TIME ZONE 'UTC', {TS}))
              ORDER BY ct."tagId")
            FROM "InboxConversationTag" ct
            JOIN "InboxTag" t ON t.tenant_id = c.tenant_id AND t.id = ct."tagId"
            WHERE ct.tenant_id = c.tenant_id AND ct."conversationId" = c.id),
            '[]'::jsonb)
        )"#
    )
}

pub(super) const CONV_FROM: &str = r#"FROM "InboxConversation" c
  LEFT JOIN "InboxChannelConnection" conn
    ON conn.tenant_id = c.tenant_id AND conn.id = c."connectionId"
  LEFT JOIN "SalesChannelEntity" ent
    ON ent.tenant_id = c.tenant_id AND ent.id = conn."salesChannelEntityId"
  LEFT JOIN LATERAL (
    SELECT u.id, u."firstName", u."lastName", u.email, u."betterAuthUserId"
      FROM "User" u
     WHERE u.tenant_id = c.tenant_id
       AND c."assignedToUserId" IS NOT NULL
       AND (u.id = c."assignedToUserId"
            OR u."betterAuthUserId" = c."assignedToUserId")
     ORDER BY (u.id = c."assignedToUserId") DESC
     LIMIT 1
  ) asg ON true
  LEFT JOIN LATERAL (
    SELECT e."profilePictureUrl"
      FROM "Employee" e
     WHERE e.tenant_id = c.tenant_id
       AND asg."betterAuthUserId" IS NOT NULL
       AND e."betterAuthUserId" = asg."betterAuthUserId"
       AND e."profilePictureUrl" IS NOT NULL
     LIMIT 1
  ) asg_emp ON true"#;

/// Message row JSON (Node `mapMessageRow` shape).
pub(super) fn message_json() -> String {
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

/// Overview aggregates (Node repository.overview queries, plus
/// the channel-micro filter: counts only cover entitled
/// channels, so an unentitled channel's conversations never leak
/// into totals/queues/byConnection. Empty entitled set = all
/// zero, never an unfiltered count).
pub async fn overview(
    conn: &mut PgConnection,
    tenant_id: &str,
    current_user_id: Option<&str>,
    entitled_channels: &[String],
) -> RepoResult<Value> {
    let by_status: Vec<(String, i64)> = sqlx::query_as(
        r#"SELECT status::text, count(*)::bigint FROM "InboxConversation"
           WHERE tenant_id = $1::uuid AND channel::text = ANY($2::text[])
             AND EXISTS (SELECT 1 FROM "InboxChannelConnection" cc
                    WHERE cc.tenant_id = $1::uuid
                      AND cc.channel::text = "InboxConversation".channel::text
                      AND cc.status::text = 'CONNECTED')
           GROUP BY status ORDER BY status"#,
    )
    .bind(tenant_id)
    .bind(entitled_channels)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let by_channel: Vec<(String, i64)> = sqlx::query_as(
        r#"SELECT channel::text, count(*)::bigint FROM "InboxConversation"
           WHERE tenant_id = $1::uuid AND channel::text = ANY($2::text[])
             AND EXISTS (SELECT 1 FROM "InboxChannelConnection" cc
                    WHERE cc.tenant_id = $1::uuid
                      AND cc.channel::text = "InboxConversation".channel::text
                      AND cc.status::text = 'CONNECTED')
           GROUP BY channel ORDER BY channel"#,
    )
    .bind(tenant_id)
    .bind(entitled_channels)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let by_connection: Vec<(Option<String>, i64, Option<i64>)> = sqlx::query_as(
        r#"SELECT "connectionId", count(*)::bigint, sum("unreadCount")::bigint
           FROM "InboxConversation"
           WHERE tenant_id = $1::uuid AND channel::text = ANY($2::text[])
             AND EXISTS (SELECT 1 FROM "InboxChannelConnection" cc
                    WHERE cc.tenant_id = $1::uuid
                      AND cc.channel::text = "InboxConversation".channel::text
                      AND cc.status::text = 'CONNECTED')
           GROUP BY "connectionId" ORDER BY "connectionId" ASC NULLS LAST"#,
    )
    .bind(tenant_id)
    .bind(entitled_channels)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let counts: (Option<i64>, i64, i64, i64, i64) = sqlx::query_as(
        r#"SELECT sum("unreadCount")::bigint,
             count(*) FILTER (WHERE status::text IN ('OPEN','PENDING')
               AND EXISTS (SELECT 1 FROM "InboxMessage" m
                            WHERE m.tenant_id = $1::uuid
                              AND m."conversationId" = "InboxConversation".id
                              AND m.direction = 'INBOUND'
                              AND COALESCE(to_jsonb(m)->>'actor_kind','customer') = 'customer'
                              AND m.status::text <> 'FAILED'
                              AND m."deletedAt" IS NULL
                              AND NOT EXISTS (SELECT 1 FROM "InboxMessage" o
                                               WHERE o.tenant_id = $1::uuid
                                                 AND o."conversationId" = m."conversationId"
                                                 AND o.direction = 'OUTBOUND'
                                                 AND (to_jsonb(o)->>'actor_kind' = 'human_agent'
                                                      OR (to_jsonb(o)->>'actor_kind' IS NULL
                                                          AND o."senderUserId" IS NOT NULL))
                                                 AND o.status::text <> 'FAILED'
                                                 AND o."deletedAt" IS NULL
                                                 AND (o."createdAt", o.id) > (m."createdAt", m.id))))::bigint,
             count(*) FILTER (WHERE status::text IN ('OPEN','PENDING') AND "assignedToUserId" IS NULL)::bigint,
             count(*) FILTER (WHERE "unreadCount" > 0)::bigint,
             count(*) FILTER (WHERE $2::text IS NOT NULL
                                AND status::text IN ('OPEN','PENDING')
                                AND EXISTS (SELECT 1 FROM "User" u
                                     WHERE u.tenant_id = $1::uuid
                                       AND (u.id = "InboxConversation"."assignedToUserId"
                                            OR u."betterAuthUserId" = "InboxConversation"."assignedToUserId")
                                       AND (u.id = $2 OR u."betterAuthUserId" = $2)))::bigint
           FROM "InboxConversation"
           WHERE tenant_id = $1::uuid AND channel::text = ANY($3::text[])
             AND EXISTS (SELECT 1 FROM "InboxChannelConnection" cc
                    WHERE cc.tenant_id = $1::uuid
                      AND cc.channel::text = "InboxConversation".channel::text
                      AND cc.status::text = 'CONNECTED')"#,
    )
    .bind(tenant_id)
    .bind(current_user_id)
    .bind(entitled_channels)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;

    let mut status_map = json!({"OPEN": 0, "PENDING": 0, "RESOLVED": 0});
    for (s, n) in &by_status {
        status_map[s] = json!(n);
    }
    let mut channel_map = json!({
        "MESSENGER": 0, "INSTAGRAM": 0, "WHATSAPP": 0, "TIKTOK": 0, "WEBSITE": 0
    });
    for (c, n) in &by_channel {
        if channel_map.get(c).is_some() {
            channel_map[c] = json!(n);
        }
    }
    let total: i64 = by_status.iter().map(|(_, n)| n).sum();
    let (unread_total, awaiting, unassigned, unread_convs, mine) = counts;
    // Phase 7: per-EcoMate-Website chat counts (flag on only;
    // badge totals above are unchanged either way). Same
    // entitled/connected scope as every other overview count.
    let by_website: Vec<Value> = if crate::website_commerce::enabled() {
        type ByWebsiteRow = (Option<uuid::Uuid>, Option<String>, i64, Option<i64>);
        let rows: Vec<ByWebsiteRow> = sqlx::query_as(
            r#"SELECT website_id,
                     (array_agg(website_name_snapshot
                        ORDER BY "updatedAt" DESC)
                        FILTER (WHERE website_name_snapshot IS NOT NULL))[1],
                     count(*)::bigint, sum("unreadCount")::bigint
                   FROM "InboxConversation"
                   WHERE tenant_id = $1::uuid
                     AND channel::text = 'WEBSITE'
                     AND channel::text = ANY($2::text[])
                     AND EXISTS (SELECT 1 FROM "InboxChannelConnection" cc
                            WHERE cc.tenant_id = $1::uuid
                              AND cc.channel::text =
                                  "InboxConversation".channel::text
                              AND cc.status::text = 'CONNECTED')
                   GROUP BY website_id
                   ORDER BY count(*) DESC, website_id NULLS LAST"#,
        )
        .bind(tenant_id)
        .bind(entitled_channels)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        rows.into_iter()
            .map(|(id, name, n, u)| {
                json!({"websiteId": id, "websiteName": name,
                       "total": n, "unreadTotal": u.unwrap_or(0)})
            })
            .collect()
    } else {
        Vec::new()
    };
    Ok(json!({
        "total": total,
        "byStatus": status_map,
        "byChannel": channel_map,
        "byConnection": by_connection.iter().map(|(id, n, u)| json!({
            "connectionId": id, "total": n, "unreadTotal": u.unwrap_or(0)
        })).collect::<Vec<_>>(),
        "byWebsite": by_website,
        "unreadTotal": unread_total.unwrap_or(0),
        "awaitingReply": awaiting,
        "unassigned": unassigned,
        "queues": {
            "all": total, "unread": unread_convs, "unassigned": unassigned,
            "mine": mine, "waiting": awaiting,
            "open": status_map["OPEN"], "pending": status_map["PENDING"],
            "resolved": status_map["RESOLVED"]
        }
    }))
}

/// Safe connection rows (never credential columns) + entity summary.
pub async fn list_connections(conn: &mut PgConnection, tenant_id: &str) -> RepoResult<Vec<Value>> {
    let sql = format!(
        r#"SELECT jsonb_build_object(
             'id', conn.id, 'channel', conn.channel, 'status', conn.status,
             'externalAccountId', conn."externalAccountId",
             'displayName', conn."displayName", 'lastError', conn."lastError",
             'connectedAt', to_char(conn."connectedAt" AT TIME ZONE 'UTC', {TS}),
             'salesChannelEntityId', conn."salesChannelEntityId",
             'salesChannelEntity', CASE WHEN ent.id IS NULL THEN NULL ELSE
               jsonb_build_object('id', ent.id, 'name', ent.name,
                 'username', ent.username, 'phone', ent.phone) END)
           FROM "InboxChannelConnection" conn
           LEFT JOIN "SalesChannelEntity" ent
             ON ent.tenant_id = conn.tenant_id AND ent.id = conn."salesChannelEntityId"
           WHERE conn.tenant_id = $1::uuid ORDER BY conn."createdAt" ASC, conn.id ASC"#
    );
    let rows: Vec<Value> = sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .fetch_all(conn)
        .await
        .map_err(db_err)?;
    Ok(rows)
}

/// Upsert the WEBSITE connection toggle (Node exact conflict key
/// `(tenant_id, channel, "externalAccountId")`, external id 'website').
pub async fn upsert_website_connection(
    conn: &mut PgConnection,
    tenant_id: &str,
    status: &str,
) -> RepoResult<Value> {
    let id = uuid::Uuid::new_v4().to_string();
    let row: Value = sqlx::query_scalar(
        r#"INSERT INTO "InboxChannelConnection" AS conn
             (tenant_id, id, channel, status, "externalAccountId",
              "displayName", "connectedAt", "createdAt", "updatedAt")
           VALUES ($1, $2, 'WEBSITE', $3, 'website', 'Website chat',
             CASE WHEN $3 = 'CONNECTED' THEN (now() AT TIME ZONE 'UTC') END,
             (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))
           ON CONFLICT (tenant_id, channel, "externalAccountId")
           DO UPDATE SET status = $3, "displayName" = 'Website chat',
             "lastError" = NULL,
             "connectedAt" = CASE WHEN $3 = 'CONNECTED'
               THEN (now() AT TIME ZONE 'UTC') ELSE NULL END,
             "updatedAt" = (now() AT TIME ZONE 'UTC')
           RETURNING jsonb_build_object('id', conn.id, 'channel', conn.channel,
             'status', conn.status,
             'externalAccountId', conn."externalAccountId",
             'displayName', conn."displayName", 'lastError', conn."lastError",
             'connectedAt', to_char(conn."connectedAt" AT TIME ZONE 'UTC',
               'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'salesChannelEntityId', conn."salesChannelEntityId",
             'salesChannelEntity', NULL)"#,
    )
    .bind(tenant_id)
    .bind(&id)
    .bind(status)
    .fetch_one(conn)
    .await
    .map_err(db_err)?;
    Ok(row)
}

/// Conversation guard row: (id, channel, connectionId, preview).
pub async fn conversation_guard(
    conn: &mut PgConnection,
    tenant_id: &str,
    id: &str,
) -> RepoResult<Option<(String, String, Option<String>, Option<String>)>> {
    sqlx::query_as(
        r#"SELECT id, channel, "connectionId", "lastMessagePreview"
           FROM "InboxConversation" WHERE tenant_id = $1::uuid AND id = $2"#,
    )
    .bind(tenant_id)
    .bind(id)
    .fetch_optional(conn)
    .await
    .map_err(db_err)
}

/// One conversation JSON by id.
pub async fn conversation_by_id(
    conn: &mut PgConnection,
    tenant_id: &str,
    id: &str,
) -> RepoResult<Option<Value>> {
    let sql = format!(
        "SELECT {} {} WHERE c.tenant_id = $1::uuid AND c.id = $2",
        conversation_json(crate::website_commerce::enabled()),
        CONV_FROM
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(db_err)
}

/// Thread messages newest-first page (cursor = message id boundary
/// by (createdAt,id), matching resume semantics; Node listMessages
/// cursor is channels-service owned — see coverage doc).
pub async fn thread_messages(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    limit: i64,
    before_id: Option<&str>,
) -> RepoResult<Vec<Value>> {
    let sql = format!(
        r#"SELECT {} FROM "InboxMessage" m
           WHERE m.tenant_id = $1::uuid AND m."conversationId" = $2
             AND ($3::text IS NULL OR (m."createdAt", m.id) <
               (SELECT "createdAt", id FROM "InboxMessage"
                WHERE tenant_id = $1::uuid AND id = $3))
           ORDER BY m."createdAt" DESC, m.id DESC LIMIT $4"#,
        message_json()
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(conversation_id)
        .bind(before_id)
        .bind(limit)
        .fetch_all(conn)
        .await
        .map_err(db_err)
}

/// Message count for a conversation.
pub async fn message_count(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
) -> RepoResult<i64> {
    sqlx::query_scalar(
        r#"SELECT count(*)::bigint FROM "InboxMessage"
           WHERE tenant_id = $1::uuid AND "conversationId" = $2"#,
    )
    .bind(tenant_id)
    .bind(conversation_id)
    .fetch_one(conn)
    .await
    .map_err(db_err)
}

/// Reactions for a message id set, grouped by caller.
pub async fn reactions_for(
    conn: &mut PgConnection,
    tenant_id: &str,
    message_ids: &[String],
) -> RepoResult<Vec<Value>> {
    if message_ids.is_empty() {
        return Ok(Vec::new());
    }
    sqlx::query_scalar(
        r#"SELECT jsonb_build_object('messageId', r."messageId",
             'emoji', r.emoji, 'actorType', r."actorType",
             'actorKey', r."actorKey", 'actorUserId', r."actorUserId")
           FROM "InboxMessageReaction" r
           WHERE r.tenant_id = $1::uuid AND r."messageId" = ANY($2::text[])
           ORDER BY r."createdAt" ASC"#,
    )
    .bind(tenant_id)
    .bind(message_ids)
    .fetch_all(conn)
    .await
    .map_err(db_err)
}

/// Staff display names by user id (attachSenderNames leg).
pub async fn staff_names(
    conn: &mut PgConnection,
    tenant_id: &str,
    user_ids: &[String],
) -> RepoResult<Vec<(String, String, String)>> {
    if user_ids.is_empty() {
        return Ok(Vec::new());
    }
    // Match profile id OR legacy central id; echo the caller's id
    // so name maps keyed by sender/assignee id always hit.
    sqlx::query_as(
        r#"SELECT x, u."firstName", u."lastName"
             FROM unnest($2::text[]) AS x
             JOIN "User" u ON u.tenant_id = $1::uuid
              AND (u.id = x OR u."betterAuthUserId" = x)"#,
    )
    .bind(tenant_id)
    .bind(user_ids)
    .fetch_all(conn)
    .await
    .map_err(db_err)
}

/// Clean catalog ids (Node/Go CleanCatalogIDs): trim, drop empties,
/// dedupe keeping first occurrence, cap 20.
pub fn clean_catalog_ids(ids: &[String]) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for id in ids {
        let id = id.trim();
        if id.is_empty() || !seen.insert(id.to_string()) {
            continue;
        }
        out.push(id.to_string());
        if out.len() == 20 {
            break;
        }
    }
    out
}

/// Catalog snapshot stored as metadata.catalog (Node
/// resolveCatalogProducts / Go ResolveCatalog parity): active
/// products only, input order preserved, name / price
/// (salePrice ?? effectivePrice ?? basePrice) / first image /
/// /product/<slug> URL / active variants capped 20 (salePrice ??
/// price ?? product salePrice ?? basePrice, names "Red / L").
/// Errors mirror Node BadRequest texts verbatim.
pub async fn resolve_catalog_snapshot(
    conn: &mut PgConnection,
    tenant_id: &str,
    product_ids: &[String],
) -> RepoResult<Value> {
    let ids = clean_catalog_ids(product_ids);
    if ids.is_empty() {
        return Err(HttpError::bad_request("catalogProductIds is empty"));
    }
    let rows: Vec<(String, Value)> = sqlx::query_as(
        r#"SELECT p.id, jsonb_build_object(
             'productId', p.id,
             'variantId', v0."variantId",
             'variantName', v0."variantName",
             'name', p.name,
             'price', COALESCE(p."salePrice", p."effectivePrice",
                               p."basePrice", 0)::float8,
             'imageUrl', CASE
               WHEN jsonb_typeof(p.images->0) = 'string'
                 THEN NULLIF(p.images->>0, '')
               WHEN jsonb_typeof(p.images->0) = 'object'
                 THEN NULLIF(p.images->0->>'url', '')
               ELSE NULL END,
             'url', '/product/' || p.slug,
             'variants', v0.variants)
           FROM "Product" p
           LEFT JOIN LATERAL (
             SELECT (array_agg(v.id ORDER BY v."sortOrder"))[1] AS "variantId",
                    (array_agg(v.vname ORDER BY v."sortOrder"))[1] AS "variantName",
                    COALESCE(jsonb_agg(jsonb_build_object(
                      'variantId', v.id, 'variantName', v.vname,
                      'price', COALESCE(v."salePrice", v.price,
                                        p."salePrice", p."basePrice", 0)::float8)
                      ORDER BY v."sortOrder"), 'null'::jsonb) AS variants
             FROM (
               SELECT pv.id, pv.price, pv."salePrice", pv."sortOrder",
                      COALESCE(string_agg(av.value, ' / ')
                        FILTER (WHERE av.value <> ''), '') AS vname
               FROM "ProductVariant" pv
               LEFT JOIN "ProductVariantAttributeValue" pvav
                 ON pvav.tenant_id = pv.tenant_id
                AND pvav."variantId" = pv.id
               LEFT JOIN "AttributeValue" av
                 ON av.tenant_id = pvav.tenant_id
                AND av.id = pvav."attributeValueId"
               WHERE pv.tenant_id = $1::uuid AND pv."productId" = p.id
                 AND pv."isActive" = true
               GROUP BY pv.id, pv.price, pv."salePrice", pv."sortOrder"
               ORDER BY pv."sortOrder" ASC LIMIT 20
             ) v
           ) v0 ON true
           WHERE p.tenant_id = $1::uuid AND p.id = ANY($2::text[])
             AND p."isActive" = true"#,
    )
    .bind(tenant_id)
    .bind(&ids)
    .fetch_all(conn)
    .await
    .map_err(db_err)?;
    let by_id: std::collections::HashMap<String, Value> = rows.into_iter().collect();
    let products: Vec<Value> = ids.iter().filter_map(|id| by_id.get(id).cloned()).collect();
    if products.is_empty() {
        return Err(HttpError::bad_request("No active products found"));
    }
    Ok(json!({ "products": products }))
}

/// Customer order summary for the thread detail (admin
/// CustomerPanelData contract): matched by linked customerId,
/// else by phone digits on Order."customerPhone"/"guestPhone".
/// Null when the conversation has neither identity; zeroed
/// summary (not null) when identity exists but no orders.
/// Delivered/returned read the tenant OrderStatus name
/// (deliver/return/cancel/fail substrings, case-insensitive);
/// RETURN-kind and trashed orders are excluded from totals.
pub async fn customer_summary(
    conn: &mut PgConnection,
    tenant_id: &str,
    customer_id: Option<&str>,
    customer_phone: Option<&str>,
) -> RepoResult<Value> {
    let digits: String = customer_phone
        .unwrap_or_default()
        .chars()
        .filter(|c| c.is_ascii_digit())
        .collect();
    // BD numbers: compare on the last 10 digits (01XXXXXXXXX core)
    // so +880 / 880 / 0 prefixes all match.
    let phone_core: Option<String> = if digits.len() >= 10 {
        Some(digits[digits.len() - 10..].to_string())
    } else {
        None
    };
    if customer_id.is_none() && phone_core.is_none() {
        return Ok(Value::Null);
    }
    let sql = format!(
        r#"WITH matched AS (
             SELECT o.id, o."displayId", o.total::float8 AS total,
                    o."createdAt", COALESCE(st.name, '') AS status_name
             FROM "Order" o
             LEFT JOIN "OrderStatus" st
               ON st.tenant_id = o.tenant_id AND st.id = o."statusId"
             WHERE o.tenant_id = $1::uuid
               AND o."trashedAt" IS NULL
               AND o.kind <> 'RETURN'::"OrderKind"
               AND (($2::text IS NOT NULL AND o."customerId" = $2)
                 OR ($3::text IS NOT NULL AND (
                      right(regexp_replace(COALESCE(o."customerPhone", ''),
                            '[^0-9]', '', 'g'), 10) = $3
                   OR right(regexp_replace(COALESCE(o."guestPhone", ''),
                            '[^0-9]', '', 'g'), 10) = $3)))
           )
           SELECT jsonb_build_object(
             'totalOrders', (SELECT count(*) FROM matched),
             'deliveredOrders', (SELECT count(*) FROM matched
               WHERE status_name ILIKE '%deliver%'),
             'returnedCancelledFailed', (SELECT count(*) FROM matched
               WHERE status_name ILIKE '%return%'
                  OR status_name ILIKE '%cancel%'
                  OR status_name ILIKE '%fail%'),
             'totalSpent', (SELECT COALESCE(sum(total), 0) FROM matched
               WHERE status_name NOT ILIKE '%cancel%'
                 AND status_name NOT ILIKE '%fail%'),
             'firstOrderAt', (SELECT to_char(min("createdAt")
               AT TIME ZONE 'UTC', {TS}) FROM matched),
             'lastOrderAt', (SELECT to_char(max("createdAt")
               AT TIME ZONE 'UTC', {TS}) FROM matched),
             'recentOrders', COALESCE((SELECT jsonb_agg(r ORDER BY "createdAt" DESC)
               FROM (SELECT jsonb_build_object(
                       'id', id, 'displayId', "displayId",
                       'status', NULLIF(status_name, ''),
                       'total', total,
                       'createdAt', to_char("createdAt"
                         AT TIME ZONE 'UTC', {TS})) AS r,
                     "createdAt"
                     FROM matched ORDER BY "createdAt" DESC LIMIT 5) s),
               '[]'::jsonb))"#
    );
    let row: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(customer_id)
        .bind(phone_core.as_deref())
        .fetch_one(conn)
        .await
        .map_err(db_err)?;
    Ok(row.0)
}

/// Active tenant profiles for the assign picker. A profile row
/// alone is NOT staff: storefront customers and auto-created
/// profiles of other orgs' people also live in "User". Callers
/// MUST pass rows through `merge_staff_candidates` with the
/// central org membership map (orders staff/list precedent) so
/// only this tenant's staff ever surface.
pub async fn staff_candidates(
    conn: &mut PgConnection,
    tenant_id: &str,
    member_central_ids: &[String],
) -> RepoResult<Vec<Value>> {
    if member_central_ids.is_empty() {
        return Ok(Vec::new());
    }
    let rows: Vec<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object(
             'id', u.id,
             'name', trim(concat_ws(' ', u."firstName", u."lastName")),
             'email', u.email,
             'image', (SELECT e."profilePictureUrl" FROM "Employee" e
                        WHERE e.tenant_id = u.tenant_id
                          AND u."betterAuthUserId" IS NOT NULL
                          AND e."betterAuthUserId" = u."betterAuthUserId"
                          AND e."profilePictureUrl" IS NOT NULL
                        LIMIT 1),
             'betterAuthUserId', u."betterAuthUserId")
           FROM "User" u
           WHERE u.tenant_id = $1::uuid
             AND u.status = 'active'::"UserStatus"
             -- Membership filter in SQL, BEFORE the LIMIT: the
             -- old LIMIT 200 over every profile (customers
             -- included) could crowd real staff out of the
             -- picker entirely in a large tenant.
             AND u."betterAuthUserId" = ANY($2::text[])
           ORDER BY u."firstName" ASC, u."lastName" ASC
           LIMIT 200"#,
    )
    .bind(tenant_id)
    .bind(member_central_ids)
    .fetch_all(conn)
    .await
    .map_err(db_err)?;
    Ok(rows.into_iter().map(|(v,)| v).collect())
}

/// Keep only profiles holding a staff membership in THIS tenant
/// (central org role map keyed by betterAuthUserId). Customers,
/// console operators and other tenants' staff have no membership
/// here and never surface. Strips the internal central id.
pub fn merge_staff_candidates(
    profiles: Vec<Value>,
    role_by_central_id: &std::collections::HashMap<String, String>,
) -> Vec<Value> {
    profiles
        .into_iter()
        .filter_map(|mut p| {
            let ba = p.get("betterAuthUserId").and_then(Value::as_str)?;
            let org_role = role_by_central_id.get(ba)?;
            crate::guard::map_org_role(org_role)?;
            if let Some(o) = p.as_object_mut() {
                o.remove("betterAuthUserId");
            }
            Some(p)
        })
        .collect()
}

/// Assignee must be staff of THIS tenant: active profile here
/// AND central org membership here. Customers / console /
/// other-tenant profiles are not assignable.
pub async fn assignee_is_staff(
    conn: &mut PgConnection,
    tenant_id: &str,
    user_id: &str,
    role_by_central_id: &std::collections::HashMap<String, String>,
) -> RepoResult<bool> {
    // Accept profile id or central id; canonicalise first.
    let Some(profile_id) = resolve_assignee_id(conn, tenant_id, user_id).await? else {
        return Ok(false);
    };
    let Some(ba) = user_central_id(conn, tenant_id, &profile_id).await? else {
        return Ok(false);
    };
    Ok(role_by_central_id
        .get(&ba)
        .and_then(|r| crate::guard::map_org_role(r))
        .is_some())
}

/// Canonical tenant profile id for an assignee reference that may
/// be a profile id (web/picker) or a central Better Auth id (old
/// app swipe-assign). None = no active profile in this tenant.
pub async fn resolve_assignee_id(
    conn: &mut PgConnection,
    tenant_id: &str,
    user_id: &str,
) -> RepoResult<Option<String>> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT id FROM "User"
           WHERE tenant_id = $1::uuid
             AND status = 'active'::"UserStatus"
             AND (id = $2 OR "betterAuthUserId" = $2)
           ORDER BY (id = $2) DESC LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(user_id)
    .fetch_optional(conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|(id,)| id))
}

/// Central id of a tenant profile (assignee membership check).
pub async fn user_central_id(
    conn: &mut PgConnection,
    tenant_id: &str,
    user_id: &str,
) -> RepoResult<Option<String>> {
    let row: Option<(Option<String>,)> = sqlx::query_as(
        r#"SELECT "betterAuthUserId" FROM "User"
           WHERE tenant_id = $1::uuid AND id = $2
             AND status = 'active'::"UserStatus" LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(user_id)
    .fetch_optional(conn)
    .await
    .map_err(db_err)?;
    Ok(row.and_then(|(v,)| v))
}

#[cfg(test)]
mod seam_tests {
    use super::{clean_catalog_ids, merge_staff_candidates};
    use serde_json::json;
    use std::collections::HashMap;

    #[test]
    fn staff_candidates_only_this_tenant_members() {
        // Regression: picker listed every User profile in the
        // tenant — storefront customers, the console Super Admin
        // and other tenants' staff (auto-created profiles).
        let profiles = vec![
            json!({"id":"own","name":"Owner","email":"o@x","betterAuthUserId":"ba-own"}),
            json!({"id":"staff","name":"Staff","email":"s@x","betterAuthUserId":"ba-staff"}),
            json!({"id":"cust","name":"Customer","email":"c@x","betterAuthUserId":"ba-cust"}),
            json!({"id":"console","name":"Super Admin","email":"a@x","betterAuthUserId":"ba-console"}),
            json!({"id":"other","name":"Other Tenant","email":"t@x","betterAuthUserId":"ba-other"}),
            json!({"id":"noba","name":"No Central","email":"n@x","betterAuthUserId":null}),
        ];
        let roles: HashMap<String, String> = [
            ("ba-own".into(), "owner".into()),
            ("ba-staff".into(), "employee".into()),
            ("ba-cust".into(), "customer".into()),
        ]
        .into_iter()
        .collect();
        let out = merge_staff_candidates(profiles, &roles);
        let ids: Vec<&str> = out.iter().filter_map(|p| p["id"].as_str()).collect();
        assert_eq!(ids, ["own", "staff"]);
        assert!(out.iter().all(|p| p.get("betterAuthUserId").is_none()));
    }

    #[test]
    fn catalog_ids_trim_dedupe_cap() {
        let ids: Vec<String> = (0..25)
            .map(|i| format!(" p{} ", i % 22))
            .chain(["".into(), "  ".into()])
            .collect();
        let cleaned = clean_catalog_ids(&ids);
        assert_eq!(cleaned.len(), 20);
        assert_eq!(cleaned[0], "p0");
        assert_eq!(cleaned[19], "p19");
    }

    #[test]
    fn customer_summary_orders_by_subquery_column_not_jsonb_field() {
        // Live 500 root: r is the jsonb column of subquery s, not
        // a table alias, so r."createdAt" is invalid in Postgres
        // (missing FROM-clause entry for table "r"). The subquery
        // exposes "createdAt" as its own column (hr precedent).
        let src = include_str!("repo.rs");
        let bad = ["jsonb_agg(r ORDER BY r.", "\"createdAt\""].concat();
        let good = ["jsonb_agg(r ORDER BY ", "\"createdAt\" DESC)"].concat();
        assert!(!src.contains(&bad));
        assert_eq!(src.matches(&good).count(), 1);
    }

    #[tokio::test]
    #[ignore = "needs throwaway Postgres (rust-ci service)"]
    #[allow(clippy::expect_used)]
    async fn pg_inbox_customer_summary_recent_orders() {
        use sqlx::Connection;
        let url = std::env::var("ECOMATE_MIGRATE_TEST_DATABASE_URL")
            .expect("ECOMATE_MIGRATE_TEST_DATABASE_URL must point at a throwaway Postgres");
        let mut conn = sqlx::PgConnection::connect(&url).await.expect("connect");
        // Minimal temp schema shadowing the real tables: the
        // conversation-detail customer_summary leg must run
        // against real Postgres, not just parse.
        for stmt in [
            "CREATE TYPE pg_temp.\"OrderKind\" AS ENUM ('SALE', 'RETURN')",
            "CREATE TEMP TABLE \"OrderStatus\" (tenant_id uuid, id text, name text)",
            "CREATE TEMP TABLE \"Order\" (tenant_id uuid, id text, \"displayId\" text, \
             total numeric, \"createdAt\" timestamp, \"statusId\" text, \
             \"trashedAt\" timestamp, kind \"OrderKind\", \"customerId\" text, \
             \"customerPhone\" text, \"guestPhone\" text)",
            "INSERT INTO \"OrderStatus\" VALUES \
             ('11111111-1111-1111-1111-111111111111', 'st1', 'Delivered')",
            "INSERT INTO \"Order\" VALUES \
             ('11111111-1111-1111-1111-111111111111', 'o1', '1001', 500, \
              '2026-12-20 10:00:00', 'st1', NULL, 'SALE', 'cust1', NULL, NULL), \
             ('11111111-1111-1111-1111-111111111111', 'o2', '1002', 700, \
              '2026-12-25 10:00:00', 'st1', NULL, 'SALE', 'cust1', NULL, NULL)",
        ] {
            sqlx::query(stmt).execute(&mut conn).await.expect("setup");
        }
        let out = super::customer_summary(
            &mut conn,
            "11111111-1111-1111-1111-111111111111",
            Some("cust1"),
            None,
        )
        .await
        .expect("customer_summary must not 500 on real Postgres");
        assert_eq!(out["totalOrders"], 2);
        assert_eq!(out["recentOrders"][0]["id"], "o2");
        assert_eq!(out["recentOrders"][1]["id"], "o1");
    }
}
