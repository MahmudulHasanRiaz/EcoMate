//! Inbox writes (split from repo.rs). One tx per handler call via
//! `with_tenant`; message create + conversation preview update are
//! atomic here (Node claim-outbox whole-op), enqueue after commit.

use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;

use super::repo::{RepoResult, TS, db_err};

const NOW: &str = "(now() AT TIME ZONE 'UTC')";
/// True once the resolvedByUserId migration has landed. Writes
/// stay schema-guarded (customer-profile precedent) so code may
/// deploy before the DDL without breaking resolve/reopen.
pub(crate) async fn resolved_by_column_exists(conn: &mut PgConnection) -> RepoResult<bool> {
    sqlx::query_scalar(
        r#"SELECT EXISTS (
             SELECT 1 FROM pg_attribute
              WHERE attrelid = '"InboxConversation"'::regclass
                AND attname = 'resolvedByUserId'
                AND NOT attisdropped
           )"#,
    )
    .fetch_one(conn)
    .await
    .map_err(db_err)
}


/// True once the actor_kind migration has landed (schema-guarded
/// writes, deploy-before-DDL safe).
pub async fn actor_kind_column_exists(conn: &mut PgConnection) -> RepoResult<bool> {
    sqlx::query_scalar(
        r#"SELECT EXISTS (
             SELECT 1 FROM pg_attribute
              WHERE attrelid = '"InboxMessage"'::regclass
                AND attname = 'actor_kind' AND NOT attisdropped
           )"#,
    )
    .fetch_one(conn)
    .await
    .map_err(db_err)
}

/// Stamp actor_kind on a just-inserted message (same tx).
/// Kinds: customer | human_agent | bot | ai |
/// system_auto_reply | system | unknown (legacy/no evidence —
/// never invent human/bot where evidence is absent).
pub async fn stamp_actor_kind(
    conn: &mut PgConnection,
    tenant_id: &str,
    message_id: &str,
    actor_kind: &str,
) -> RepoResult<()> {
    if !actor_kind_column_exists(&mut *conn).await? {
        return Ok(());
    }
    sqlx::query(
        r#"UPDATE "InboxMessage" SET actor_kind = $3
            WHERE tenant_id = $1::uuid AND id = $2"#,
    )
    .bind(tenant_id)
    .bind(message_id)
    .bind(actor_kind)
    .execute(conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// Append-only conversation event (resolved/reopened/assigned/
/// handover). History is never updated or deleted; reopening
/// adds a row instead of erasing the prior resolution.
/// `at` is naive TIMESTAMP(3) wall-UTC, exact type-match with
/// existing inbox columns (no TIMESTAMPTZ cast drift).
/// Schema-guarded: no-op before the DDL lands.
pub async fn record_conversation_event(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    kind: &str,
    actor_user_id: Option<&str>,
) -> RepoResult<()> {
    let exists: bool = sqlx::query_scalar(
        "SELECT to_regclass('\"InboxConversationEvent\"') IS NOT NULL",
    )
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    if !exists {
        return Ok(());
    }
    let sql = format!(
        r#"INSERT INTO "InboxConversationEvent"
             (tenant_id, id, conversation_id, kind, actor_user_id, at)
           VALUES ($1::uuid, $2, $3, $4, $5, {NOW})"#
    );
    sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(uuid::Uuid::new_v4().to_string())
        .bind(conversation_id)
        .bind(kind)
        .bind(actor_user_id)
        .execute(conn)
        .await
        .map_err(db_err)?;
    Ok(())
}

/// Update conversation legs; returns updated row count.
#[allow(clippy::too_many_arguments)]
pub async fn update_conversation(
    conn: &mut PgConnection,
    tenant_id: &str,
    id: &str,
    assigned: Option<Option<&str>>,
    status: Option<&str>,
    mark_read: bool,
    actor_user_id: Option<&str>,
) -> RepoResult<u64> {
    // Canonical assignee: profile id, even when an old app sent
    // the central Better Auth id (swipe-assign identity split).
    // Resolve failure is an error, never a raw-id fallback:
    // storing an unresolvable (central/foreign) id splits the
    // assignee identity the picker/Mine/report key on.
    let assigned_owned: Option<Option<String>> = match assigned {
        Some(Some(uid)) => Some(Some(
            super::repo::resolve_assignee_id(conn, tenant_id, uid)
                .await?
                .ok_or_else(|| HttpError::not_found("Assignee not found"))?,
        )),
        Some(None) => Some(None),
        None => None,
    };
    let assigned = assigned_owned.as_ref().map(|a| a.as_deref());
    let prev_status: Option<String> = sqlx::query_scalar(
        r#"SELECT status::text FROM "InboxConversation"
            WHERE tenant_id = $1::uuid AND id = $2"#,
    )
    .bind(tenant_id)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    // Resolver attribution (staff performance): stamp the actor on
    // RESOLVED, clear on reopen — only once the column exists.
    let stamp_resolver = status.is_some() && resolved_by_column_exists(&mut *conn).await?;
    let resolved_by = if stamp_resolver {
        r#""resolvedByUserId" = CASE WHEN $5 = 'RESOLVED' THEN $7
                                 WHEN $5 IS NOT NULL THEN NULL
                                 ELSE "resolvedByUserId" END,"#
    } else {
        ""
    };
    let sql = format!(
        r#"UPDATE "InboxConversation" SET
             "assignedToUserId" = CASE WHEN $3::bool THEN $4 ELSE "assignedToUserId" END,
             status = COALESCE($5, status),
             {resolved_by}
             "resolvedAt" = CASE WHEN $5 = 'RESOLVED'
                                   AND status::text <> 'RESOLVED' THEN {NOW}
                                 WHEN $5 IS NOT NULL
                                   AND $5 <> 'RESOLVED' THEN NULL
                                 ELSE "resolvedAt" END,
             "unreadCount" = CASE WHEN $6 THEN 0 ELSE "unreadCount" END,
             "staffReadThroughAt" = CASE WHEN $6 THEN {NOW}
                                         ELSE "staffReadThroughAt" END,
             "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND id = $2"#
    );
    let query = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .bind(assigned.is_some())
        .bind(assigned.flatten())
        .bind(status)
        .bind(mark_read);
    // $7 exists in the SQL only when stamping (unused params have
    // no inferable type pre-DDL).
    let query = if stamp_resolver {
        query.bind(actor_user_id)
    } else {
        query
    };
    let res = query.execute(&mut *conn).await.map_err(db_err)?;
    if res.rows_affected() > 0 {
        let prev = prev_status.as_deref().unwrap_or("");
        match status {
            Some("RESOLVED") if prev != "RESOLVED" => {
                record_conversation_event(
                    conn, tenant_id, id, "resolved", actor_user_id,
                )
                .await?;
            }
            Some(s) if s != "RESOLVED" && prev == "RESOLVED" => {
                record_conversation_event(
                    conn, tenant_id, id, "reopened", actor_user_id,
                )
                .await?;
            }
            _ => {}
        }
        if assigned.is_some() {
            record_conversation_event(
                conn,
                tenant_id,
                id,
                "assigned",
                assigned.flatten().or(actor_user_id),
            )
            .await?;
        }
    }
    Ok(res.rows_affected())
}

/// Bulk assign/status/markRead over deduped ids (cap checked in domain).
#[allow(clippy::too_many_arguments)]
pub async fn bulk_update(
    conn: &mut PgConnection,
    tenant_id: &str,
    ids: &[String],
    action: &str,
    assigned: Option<Option<&str>>,
    status: Option<&str>,
    actor_user_id: Option<&str>,
) -> RepoResult<u64> {
    // Resolve failure is an error, never a raw-id fallback:
    // storing an unresolvable (central/foreign) id splits the
    // assignee identity the picker/Mine/report key on.
    let assigned_owned: Option<Option<String>> = match (action, assigned) {
        ("assign", Some(Some(uid))) => Some(Some(
            super::repo::resolve_assignee_id(conn, tenant_id, uid)
                .await?
                .ok_or_else(|| HttpError::not_found("Assignee not found"))?,
        )),
        ("assign", Some(None)) => Some(None),
        _ => None,
    };
    let assigned = assigned_owned.as_ref().map(|a| a.as_deref());
    let stamp_resolver = action == "status" && resolved_by_column_exists(&mut *conn).await?;
    let resolved_by = if stamp_resolver {
        r#""resolvedByUserId" = CASE WHEN $5 = 'RESOLVED' THEN $6
                                 ELSE NULL END,"#
    } else {
        ""
    };
    let sql = format!(
        r#"UPDATE "InboxConversation" SET
             "assignedToUserId" = CASE WHEN $3 = 'assign' THEN $4
                                       ELSE "assignedToUserId" END,
             status = CASE WHEN $3 = 'status' THEN $5 ELSE status END,
             {resolved_by}
             "resolvedAt" = CASE WHEN $3 = 'status' AND $5 = 'RESOLVED'
                                   AND status::text <> 'RESOLVED' THEN {NOW}
                                 WHEN $3 = 'status' AND $5 <> 'RESOLVED'
                                   THEN NULL
                                 ELSE "resolvedAt" END,
             "unreadCount" = CASE WHEN $3 = 'markRead' THEN 0
                                  ELSE "unreadCount" END,
             "staffReadThroughAt" = CASE WHEN $3 = 'markRead' THEN {NOW}
                                         ELSE "staffReadThroughAt" END,
             "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND id = ANY($2::text[])"#
    );
    let query = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(ids)
        .bind(action)
        .bind(assigned.flatten())
        .bind(status);
    let query = if stamp_resolver {
        query.bind(actor_user_id)
    } else {
        query
    };
    // Capture pre-transition states so events record real
    // transitions only (re-resolve of RESOLVED is a no-op).
    let prev: Vec<(String, String)> = if action == "status" || action == "assign" {
        sqlx::query_as(
            r#"SELECT id, status::text FROM "InboxConversation"
                WHERE tenant_id = $1::uuid AND id = ANY($2::text[])"#,
        )
        .bind(tenant_id)
        .bind(ids)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?
    } else {
        Vec::new()
    };
    let res = query.execute(&mut *conn).await.map_err(db_err)?;
    if res.rows_affected() > 0 {
        for (cid, prev_status) in &prev {
            match (action, status) {
                ("status", Some("RESOLVED")) if prev_status != "RESOLVED" => {
                    record_conversation_event(
                        conn, tenant_id, cid, "resolved", actor_user_id,
                    )
                    .await?;
                }
                ("status", Some(s)) if s != "RESOLVED" && prev_status == "RESOLVED" => {
                    record_conversation_event(
                        conn, tenant_id, cid, "reopened", actor_user_id,
                    )
                    .await?;
                }
                ("assign", _) => {
                    record_conversation_event(
                        conn,
                        tenant_id,
                        cid,
                        "assigned",
                        assigned.flatten().or(actor_user_id),
                    )
                    .await?;
                }
                _ => {}
            }
        }
    }
    Ok(res.rows_affected())
}

/// Quote snapshot lookup: (body, direction, sender label) or error
/// kind. Public replies may never quote an internal note (Node
/// resolveQuote; exact messages unverified — coverage doc).
pub async fn resolve_quote(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    reply_to: &str,
    public_message: bool,
) -> RepoResult<Option<(String, String, String)>> {
    let row: Option<(String, String, Option<String>)> = sqlx::query_as(
        r#"SELECT body, direction, "senderUserId" FROM "InboxMessage"
           WHERE tenant_id = $1::uuid AND "conversationId" = $2 AND id = $3"#,
    )
    .bind(tenant_id)
    .bind(conversation_id)
    .bind(reply_to)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some((body, direction, sender)) = row else {
        return Ok(None);
    };
    if public_message && direction == "INTERNAL_NOTE" {
        return Ok(None);
    }
    let label = if direction == "INBOUND" {
        "Customer".to_string()
    } else {
        match sender {
            Some(uid) => {
                let names = super::repo::staff_names(conn, tenant_id, &[uid]).await?;
                names
                    .first()
                    .map(|(_, f, l)| format!("{f} {l}").trim().to_string())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "Staff".to_string())
            }
            None => "Staff".to_string(),
        }
    };
    Ok(Some((body, direction, label)))
}

/// Insert staff message + conversation preview/first-response leg.
/// Returns the message row JSON.
#[allow(clippy::too_many_arguments)]
pub async fn insert_message(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    direction: &str,
    body: &str,
    sender_user_id: Option<&str>,
    status: &str,
    reply_to: Option<&str>,
    quote: Option<&(String, String, String)>,
    metadata: Option<&Value>,
    preview: &str,
) -> RepoResult<Value> {
    let id = uuid::Uuid::new_v4().to_string();
    // Queueing stamp (epoch seconds): sweep/re-enqueue age and
    // the deterministic job generation key on this, so a
    // FAILED retry of an old message is a fresh queue entry.
    let metadata_owned: Option<Value> = if status == "QUEUED" {
        let mut m = metadata.cloned().unwrap_or_else(|| serde_json::json!({}));
        if let Some(obj) = m.as_object_mut() {
            let queued_at = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            obj.insert("queuedAt".to_string(), serde_json::json!(queued_at));
        }
        Some(m)
    } else {
        metadata.cloned()
    };
    let sql = format!(
        r#"INSERT INTO "InboxMessage"
             (tenant_id, id, "conversationId", direction, body,
              "senderUserId", "replyToMessageId", "quotedBody",
              "quotedDirection", "quotedSenderLabel", status, attempts,
              metadata, "mediaStatus", "createdAt", "updatedAt")
           VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 0,
                   $12::jsonb, 'ACTIVE', {NOW}, {NOW})
           RETURNING id"#
    );
    sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(&id)
        .bind(conversation_id)
        .bind(direction)
        .bind(body)
        .bind(sender_user_id)
        .bind(reply_to)
        .bind(quote.map(|q| q.0.as_str()))
        .bind(quote.map(|q| q.1.as_str()))
        .bind(quote.map(|q| q.2.as_str()))
        .bind(status)
        .bind(metadata_owned.as_ref().map(|m| m.to_string()))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    // Actor taxonomy stamp: staff sender = human_agent,
    // inbound = customer, sender-less outbound = unknown
    // (auto-reply metadata is the only system evidence).
    let actor_kind = match direction {
        "INBOUND" => "customer",
        "INTERNAL_NOTE" => {
            if sender_user_id.is_some() { "human_agent" } else { "system" }
        }
        _ if sender_user_id.is_some() => "human_agent",
        _ if metadata
            .and_then(|m| m.get("autoReplyRuleId"))
            .is_some_and(|v| !v.is_null()) =>
        {
            "system_auto_reply"
        }
        _ => "unknown",
    };
    stamp_actor_kind(conn, tenant_id, &id, actor_kind).await?;
    // Conversation leg: preview + lastMessageAt always; first
    // response stamped once on first HUMAN outbound only.
    let sql = format!(
        r#"UPDATE "InboxConversation" SET
             "lastMessagePreview" = $3, "lastMessageAt" = {NOW},
             "firstResponseAt" = CASE
               WHEN $4 = 'OUTBOUND' AND $5::bool
                    AND "firstResponseAt" IS NULL THEN {NOW}
               ELSE "firstResponseAt" END,
             "unreadCount" = CASE WHEN $4 = 'INBOUND'
               THEN "unreadCount" + 1 ELSE "unreadCount" END,
             "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND id = $2"#
    );
    sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(conversation_id)
        .bind(preview)
        .bind(direction)
        .bind(actor_kind == "human_agent")
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    super::repo_list::message_by_id(conn, tenant_id, conversation_id, &id)
        .await?
        .ok_or_else(ecomate_core::error::HttpError::internal)
}

/// Provider-reaction target rows: (message, conversation,
/// connection) as raw row JSON. The handler needs the message's
/// `externalMessageId` (Meta `mid` / WhatsApp wamid), the
/// conversation's `externalThreadId` (PSID/IGSID/phone) and the
/// connection's `externalAccountId` + encrypted token to call the
/// provider — none of which the staff wire shapes expose. Read
/// inside the tenant transaction so one tenant's token can never
/// react in another tenant's thread. Connection is `Null` when
/// the conversation has none (website/internal).
pub async fn reaction_target(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    message_id: &str,
) -> RepoResult<Option<(Value, Value, Value)>> {
    let row: Option<(Value, Value, Value)> = sqlx::query_as(
        r#"SELECT to_jsonb(m), to_jsonb(c), to_jsonb(conn)
           FROM "InboxMessage" m
           JOIN "InboxConversation" c
             ON c.tenant_id = $1::uuid AND c.id = m."conversationId"
           LEFT JOIN "InboxChannelConnection" conn
             ON conn.tenant_id = $1::uuid AND conn.id = c."connectionId"
           WHERE m.tenant_id = $1::uuid AND m."conversationId" = $2
             AND m.id = $3 LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(conversation_id)
    .bind(message_id)
    .fetch_optional(conn)
    .await
    .map_err(db_err)?;
    Ok(row)
}

/// Record/remove staff reaction (unique tenant+message+actorKey).
pub async fn record_reaction(
    conn: &mut PgConnection,
    tenant_id: &str,
    message_id: &str,
    actor_key: &str,
    emoji: &str,
) -> RepoResult<()> {
    if emoji.is_empty() {
        sqlx::query(
            r#"DELETE FROM "InboxMessageReaction"
               WHERE tenant_id = $1::uuid AND "messageId" = $2 AND "actorKey" = $3"#,
        )
        .bind(tenant_id)
        .bind(message_id)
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
           VALUES ($1::uuid, $2, $3, $4, 'STAFF', $5, $5, {NOW}, {NOW})
           ON CONFLICT (tenant_id, "messageId", "actorKey")
           DO UPDATE SET emoji = $4, "updatedAt" = {NOW}"#
    );
    sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(&id)
        .bind(message_id)
        .bind(emoji)
        .bind(actor_key)
        .execute(conn)
        .await
        .map_err(db_err)?;
    Ok(())
}

/// Edit (body+editedAt) or soft-delete (body='', deletedAt) a message
/// and refresh conversation preview when it was the latest.
pub async fn mutate_message(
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
    // Preview refresh only when this message is still the latest.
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
    super::repo_list::message_by_id(conn, tenant_id, conversation_id, message_id)
        .await?
        .ok_or_else(ecomate_core::error::HttpError::internal)
}

/// Media moderation: stamp attachment.status in metadata.
pub async fn set_media_status(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    message_id: &str,
    status: &str,
) -> RepoResult<Value> {
    let sql = format!(
        r#"UPDATE "InboxMessage" SET
             metadata = jsonb_set(metadata, '{{attachment,status}}',
                                  to_jsonb($4::text)),
             "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND "conversationId" = $2 AND id = $3"#
    );
    sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(conversation_id)
        .bind(message_id)
        .bind(status)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    super::repo_list::message_by_id(conn, tenant_id, conversation_id, message_id)
        .await?
        .ok_or_else(ecomate_core::error::HttpError::internal)
}

/// Add tag (upsert by tenant+name, link idempotent). Node exact SQL.
pub async fn add_conversation_tag(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    name: &str,
    color: Option<&str>,
) -> RepoResult<Value> {
    let tag_id = uuid::Uuid::new_v4().to_string();
    let sql = format!(
        r#"INSERT INTO "InboxTag" AS t
             (tenant_id, id, name, color, "createdAt", "updatedAt")
           VALUES ($1, $2, $3, COALESCE($4, '#6B7280'), {NOW}, {NOW})
           ON CONFLICT (tenant_id, name) DO UPDATE
             SET color = COALESCE($4, t.color), "updatedAt" = {NOW}
           RETURNING jsonb_build_object('tenantId', t.tenant_id, 'id', t.id,
             'name', t.name, 'color', t.color,
             'createdAt', to_char(t."createdAt" AT TIME ZONE 'UTC', {TS}),
             'updatedAt', to_char(t."updatedAt" AT TIME ZONE 'UTC', {TS}))"#
    );
    let tag: Value = sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(&tag_id)
        .bind(name)
        .bind(color)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
    let real_id = tag["id"].as_str().unwrap_or_default().to_string();
    let sql = format!(
        r#"INSERT INTO "InboxConversationTag"
             (tenant_id, "conversationId", "tagId", "createdAt")
           VALUES ($1::uuid, $2, $3, {NOW})
           ON CONFLICT ("conversationId", "tagId") DO NOTHING"#
    );
    sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(conversation_id)
        .bind(&real_id)
        .execute(conn)
        .await
        .map_err(db_err)?;
    Ok(tag)
}

/// Remove tag link; returns removed count.
pub async fn remove_conversation_tag(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    tag_id: &str,
) -> RepoResult<u64> {
    let res = sqlx::query(
        r#"DELETE FROM "InboxConversationTag"
           WHERE tenant_id = $1::uuid AND "conversationId" = $2 AND "tagId" = $3"#,
    )
    .bind(tenant_id)
    .bind(conversation_id)
    .bind(tag_id)
    .execute(conn)
    .await
    .map_err(db_err)?;
    Ok(res.rows_affected())
}

/// Audit log insert (best-effort at caller, Node shape).
pub async fn audit(
    conn: &mut PgConnection,
    tenant_id: &str,
    action: &str,
    channel: Option<&str>,
    entity_id: Option<&str>,
    actor_user_id: Option<&str>,
) -> RepoResult<()> {
    let id = uuid::Uuid::new_v4().to_string();
    let sql = format!(
        r#"INSERT INTO "InboxAuditLog"
             (tenant_id, id, action, channel, "entityId", "actorUserId",
              metadata, "createdAt")
           VALUES ($1::uuid, $2, $3, $4, $5, $6, NULL, {NOW})"#
    );
    sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(&id)
        .bind(action)
        .bind(channel)
        .bind(entity_id)
        .bind(actor_user_id)
        .execute(conn)
        .await
        .map_err(db_err)?;
    Ok(())
}

/// Visitor read leg (Node `customerReadThroughAt` stamp); returns
/// updated row count (0 = conversation not in tenant).
pub async fn mark_customer_read(
    conn: &mut PgConnection,
    tenant_id: &str,
    id: &str,
) -> RepoResult<u64> {
    let sql = format!(
        r#"UPDATE "InboxConversation" SET
             "customerReadThroughAt" = {NOW}, "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND id = $2"#
    );
    let res = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .execute(conn)
        .await
        .map_err(db_err)?;
    Ok(res.rows_affected())
}
