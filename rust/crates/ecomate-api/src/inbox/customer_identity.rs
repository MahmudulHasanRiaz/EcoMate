//! Customer identity: ONE customer, MANY platform accounts.
//!
//! Model (Boss 2026-12-31): a customer may hold several accounts
//! on the same platform (two Messenger PSIDs, two Instagram
//! handles, two WhatsApp numbers) and across platforms. Every
//! account keeps its OWN conversation — conversations are never
//! merged. The link is `InboxConversation."customerId"` ->
//! `CustomerProfile.id`: many conversations, one profile.
//!
//! Opening the profile preview from ANY linked account returns
//! the same organized payload: the canonical profile, the order
//! report, and every linked account/conversation. Link/unlink
//! only moves that one conversation's `customerId`; unlinking
//! never deletes the profile, its orders, or other accounts.
//!
//! An unlinked conversation whose phone matches a profile is
//! shown that profile as a suggestion (`matchedBy: "phone"`,
//! `linked: false`) so staff confirm with one link action
//! instead of seeing a different, emptier profile per account.

use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, TxOptions, with_tenant};
use ecomate_domain::inbox::Channel;
use ecomate_domain::orders::{normalize_phone, phone_variants};
use serde_json::{Value, json};
use sqlx::PgConnection;

use super::customer_profile::customer_avatar_seed;
use super::handlers::{
    ApiErr, InboxState, assert_channel, entitled_channel_values, err_response, tenant_uuid,
};
use super::repo;
use crate::tenant_middleware::TenantContext;

type R<T> = Result<T, ApiErr>;

fn bad(m: &str) -> ApiErr {
    ApiErr(HttpError::bad_request(m.to_string()))
}
fn not_found(m: &str) -> ApiErr {
    ApiErr(HttpError::not_found(m.to_string()))
}
fn s(v: &Value, k: &str) -> Option<String> {
    v[k].as_str()
        .map(str::trim)
        .filter(|x| !x.is_empty())
        .map(str::to_string)
}

const PROFILE_J: &str = "jsonb_build_object('id',p.id,'name',p.name,'phone',p.phone,\
 'email',p.email,'dateOfBirth',p.\"dateOfBirth\"::text,'company',p.company)";

async fn q1(conn: &mut PgConnection, sql: &str, binds: &[Option<String>]) -> R<Option<Value>> {
    let mut query = sqlx::query(sqlx::AssertSqlSafe(sql));
    for b in binds {
        query = query.bind(b.clone());
    }
    let row = query
        .fetch_optional(&mut *conn)
        .await
        .map_err(|e| ApiErr(repo::db_err(e)))?;
    Ok(row.map(|r| {
        use sqlx::Row;
        r.get::<Value, _>("j")
    }))
}

async fn qall(conn: &mut PgConnection, sql: &str, binds: &[Option<String>]) -> R<Vec<Value>> {
    let mut query = sqlx::query(sqlx::AssertSqlSafe(sql));
    for b in binds {
        query = query.bind(b.clone());
    }
    let rows = query
        .fetch_all(&mut *conn)
        .await
        .map_err(|e| ApiErr(repo::db_err(e)))?;
    Ok(rows
        .iter()
        .map(|r| {
            use sqlx::Row;
            r.get::<Value, _>("j")
        })
        .collect())
}

async fn exec(conn: &mut PgConnection, sql: &str, binds: &[Option<String>]) -> R<u64> {
    let mut query = sqlx::query(sqlx::AssertSqlSafe(sql));
    for b in binds {
        query = query.bind(b.clone());
    }
    let res = query
        .execute(&mut *conn)
        .await
        .map_err(|e| ApiErr(repo::db_err(e)))?;
    Ok(res.rows_affected())
}

async fn profile_by_id(conn: &mut PgConnection, tid: &str, id: &str) -> R<Option<Value>> {
    let sql = format!(
        "SELECT {PROFILE_J} AS j FROM \"CustomerProfile\" p \
         WHERE p.tenant_id = $1::uuid AND p.id = $2 LIMIT 1"
    );
    q1(conn, &sql, &[Some(tid.into()), Some(id.into())]).await
}

/// Phone -> profile via linked numbers first, then the profile's
/// own phone (collect resolve order). `CustomerPhone` keys the
/// profile as `customerProfileId`.
async fn profile_by_phone(
    conn: &mut PgConnection,
    tid: &str,
    phone: Option<&str>,
) -> R<Option<Value>> {
    let Some(phone) = phone else { return Ok(None) };
    let variants = phone_variants(phone);
    if variants.is_empty() {
        return Ok(None);
    }
    let linked = format!(
        "SELECT {PROFILE_J} AS j FROM \"CustomerPhone\" cp \
         JOIN \"CustomerProfile\" p ON p.tenant_id = cp.tenant_id \
          AND p.id = cp.\"customerProfileId\" \
         WHERE cp.tenant_id = $1::uuid AND cp.phone = ANY($2::text[]) \
         ORDER BY cp.id ASC LIMIT 1"
    );
    let row = sqlx::query(sqlx::AssertSqlSafe(linked.as_str()))
        .bind(tid)
        .bind(&variants)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|e| ApiErr(repo::db_err(e)))?;
    if let Some(r) = row {
        use sqlx::Row;
        return Ok(Some(r.get::<Value, _>("j")));
    }
    let own = format!(
        "SELECT {PROFILE_J} AS j FROM \"CustomerProfile\" p \
         WHERE p.tenant_id = $1::uuid AND p.phone = ANY($2::text[]) \
         ORDER BY p.id ASC LIMIT 1"
    );
    let row = sqlx::query(sqlx::AssertSqlSafe(own.as_str()))
        .bind(tid)
        .bind(&variants)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|e| ApiErr(repo::db_err(e)))?;
    Ok(row.map(|r| {
        use sqlx::Row;
        r.get::<Value, _>("j")
    }))
}

async fn conversation_row(conn: &mut PgConnection, tid: &str, id: &str) -> R<Option<Value>> {
    q1(
        conn,
        "SELECT jsonb_build_object('id',c.id,'channel',c.channel::text,\
         'connectionId',c.\"connectionId\",'externalThreadId',c.\"externalThreadId\",\
         'customerId',c.\"customerId\",'customerName',c.\"customerName\",\
         'customerPhone',c.\"customerPhone\") AS j \
         FROM \"InboxConversation\" c \
         WHERE c.tenant_id = $1::uuid AND c.id = $2 LIMIT 1",
        &[Some(tid.into()), Some(id.into())],
    )
    .await
}

/// Every account of the customer: one row per conversation, same
/// platform duplicates preserved, current conversation always
/// included (flagged) even before it is linked. Accounts on
/// channels the tenant is not entitled to never surface.
async fn accounts(
    conn: &mut PgConnection,
    tid: &str,
    profile_id: Option<&str>,
    current_id: &str,
    entitled: &[String],
) -> R<Vec<Value>> {
    let sql = format!(
        "SELECT jsonb_build_object(\
           'conversationId',c.id,'channel',c.channel::text,\
           'connectionId',c.\"connectionId\",\
           'externalThreadId',c.\"externalThreadId\",\
           'customerId',c.\"customerId\",\
           'customerName',c.\"customerName\",\
           'customerPhone',c.\"customerPhone\",\
           'profilePictureUrl',to_jsonb(c)->>'customerProfilePictureUrl',\
           'status',c.status::text,'unreadCount',c.\"unreadCount\",\
           'lastMessageAt',to_char(c.\"lastMessageAt\" AT TIME ZONE 'UTC', {}),\
           'createdAt',to_char(c.\"createdAt\" AT TIME ZONE 'UTC', {}),\
           'accountName',conn.\"displayName\",\
           'entityName',ent.name,'entityUsername',ent.username,\
           'entityPhone',ent.phone) AS j \
         FROM \"InboxConversation\" c \
         LEFT JOIN \"InboxChannelConnection\" conn \
           ON conn.tenant_id = c.tenant_id AND conn.id = c.\"connectionId\" \
         LEFT JOIN \"SalesChannelEntity\" ent \
           ON ent.tenant_id = c.tenant_id AND ent.id = conn.\"salesChannelEntityId\" \
         WHERE c.tenant_id = $1::uuid \
           AND (($2::text IS NOT NULL AND c.\"customerId\" = $2) OR c.id = $3) \
           AND (c.id = $3 OR c.channel::text = ANY($4::text[])) \
         ORDER BY c.channel::text ASC, c.\"lastMessageAt\" DESC NULLS LAST, c.id ASC",
        repo::TS,
        repo::TS
    );
    let rows = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tid)
        .bind(profile_id)
        .bind(current_id)
        .bind(entitled)
        .fetch_all(&mut *conn)
        .await
        .map_err(|e| ApiErr(repo::db_err(e)))?;
    Ok(rows
        .iter()
        .map(|r| {
            use sqlx::Row;
            let mut v = r.get::<Value, _>("j");
            let conv_id = s(&v, "conversationId").unwrap_or_default();
            v["isCurrent"] = json!(conv_id == current_id);
            v["linked"] =
                json!(profile_id.is_some() && s(&v, "customerId").as_deref() == profile_id);
            // Same generated avatar as the list/thread for this
            // account (seed prefers the linked customer, so all
            // linked accounts share one avatar).
            let mut seed_row = v.clone();
            seed_row["id"] = json!(conv_id);
            v["avatarSeed"] = json!(customer_avatar_seed(&seed_row));
            v
        })
        .collect())
}

/// The organized customer payload, identical from any linked
/// account. Order report keys keep the existing customerSummary
/// shape so web/Flutter panels read one contract.
pub(super) async fn identity_payload(
    conn: &mut PgConnection,
    tid: &str,
    conversation_id: &str,
    entitled: &[String],
) -> R<Value> {
    let conv = conversation_row(conn, tid, conversation_id)
        .await?
        .ok_or_else(|| not_found("Conversation not found"))?;
    let linked_id = s(&conv, "customerId");
    let (profile, matched_by) = match &linked_id {
        Some(id) => (profile_by_id(conn, tid, id).await?, Some("linked")),
        None => (
            profile_by_phone(conn, tid, s(&conv, "customerPhone").as_deref()).await?,
            Some("phone"),
        ),
    };
    let (profile, matched_by) = if profile.is_none() {
        (None, None)
    } else {
        (profile, matched_by)
    };
    let profile_id = profile.as_ref().and_then(|p| s(p, "id"));
    let linked = matched_by == Some("linked") && profile_id.is_some();

    // Report follows the CUSTOMER, not this account: orders by
    // profile id or any of its phones, whichever account opened.
    let report_phone = profile
        .as_ref()
        .and_then(|p| s(p, "phone"))
        .or_else(|| s(&conv, "customerPhone"));
    // Rich report (byStatus/phones/addresses/names/successRatio)
    // when a profile is known; phone-only order summary otherwise.
    let summary = match &profile {
        Some(p) => super::collect_summary::customer_summary(conn, tid, p).await?,
        None => repo::customer_summary(conn, tid, None, report_phone.as_deref())
            .await
            .map_err(ApiErr)?,
    };

    let account_rows =
        accounts(conn, tid, profile_id.as_deref(), conversation_id, entitled).await?;
    let first_seen = account_rows.iter().filter_map(|a| s(a, "createdAt")).min();
    let last_seen = account_rows
        .iter()
        .filter_map(|a| s(a, "lastMessageAt"))
        .max();

    let customer = match &profile {
        Some(p) => {
            let pid = profile_id.clone().unwrap_or_default();
            let phones = qall(
                conn,
                "SELECT jsonb_build_object('phone',ph.phone,'source',ph.source) AS j \
                 FROM \"CustomerPhone\" ph \
                 WHERE ph.tenant_id = $1::uuid AND ph.\"customerProfileId\" = $2 \
                 ORDER BY ph.\"createdAt\" ASC, ph.id ASC",
                &[Some(tid.into()), Some(pid.clone())],
            )
            .await?;
            let address = q1(
                conn,
                "SELECT jsonb_build_object('addressLine',a.\"addressLine\",\
                 'area',a.area,'thana',a.thana,'district',a.district) AS j \
                 FROM \"CustomerAddress\" a \
                 WHERE a.tenant_id = $1::uuid AND a.\"customerProfileId\" = $2 \
                 ORDER BY a.\"isDefault\" DESC, a.\"createdAt\" DESC, a.id DESC LIMIT 1",
                &[Some(tid.into()), Some(pid)],
            )
            .await?;
            let address_text = address.as_ref().and_then(|a| {
                let joined = ["addressLine", "area", "thana", "district"]
                    .into_iter()
                    .filter_map(|k| s(a, k))
                    .collect::<Vec<_>>()
                    .join(", ");
                (!joined.is_empty()).then_some(joined)
            });
            let mut phone_list: Vec<Value> = Vec::new();
            if let Some(own) = s(p, "phone") {
                phone_list.push(json!(own));
            }
            for row in &phones {
                if let Some(ph) = s(row, "phone")
                    && !phone_list.iter().any(|v| v.as_str() == Some(ph.as_str()))
                {
                    phone_list.push(json!(ph));
                }
            }
            json!({
                "id": p["id"], "name": p["name"], "phone": p["phone"],
                "email": p["email"], "dateOfBirth": p["dateOfBirth"],
                "company": p["company"], "address": address_text,
                "phones": phone_list,
            })
        }
        None => Value::Null,
    };

    let mut out = if summary.is_object() {
        summary
    } else {
        json!({
            "totalOrders": 0, "deliveredOrders": 0,
            "returnedCancelledFailed": 0, "totalSpent": 0,
            "firstOrderAt": Value::Null, "lastOrderAt": Value::Null,
            "recentOrders": [],
        })
    };
    if out.get("deliveredOrders").is_none() {
        out["deliveredOrders"] = out["delivered"].clone();
    }
    if let Some(spent) = out["totalSpent"]
        .as_str()
        .and_then(|v| v.parse::<f64>().ok())
    {
        out["totalSpent"] = json!(spent);
    }
    out["customerId"] = json!(profile_id);
    out["customer"] = customer;
    out["linked"] = json!(linked);
    out["matchedBy"] = json!(matched_by);
    out["totalConversations"] = json!(account_rows.len());
    out["firstSeenAt"] = json!(first_seen);
    out["lastSeenAt"] = json!(last_seen);
    out["accounts"] = json!(account_rows);
    Ok(out)
}

/// Link decision when joining two conversations into one customer.
/// Both already linked to DIFFERENT customers is a conflict:
/// merging two customers (orders/phones/addresses) is never a
/// silent side effect of linking accounts.
#[derive(Debug, PartialEq, Eq)]
enum LinkDecision {
    /// Both already the same customer: nothing to write.
    AlreadySame,
    /// Adopt the existing profile for the unlinked side(s).
    Adopt(String),
    /// Neither linked: create one profile, link both.
    Create,
    /// Different customers: refuse.
    Conflict,
}

fn link_decision(current: Option<&str>, target: Option<&str>) -> LinkDecision {
    match (current, target) {
        (Some(a), Some(b)) if a == b => LinkDecision::AlreadySame,
        (Some(_), Some(_)) => LinkDecision::Conflict,
        (Some(a), None) => LinkDecision::Adopt(a.to_string()),
        (None, Some(b)) => LinkDecision::Adopt(b.to_string()),
        (None, None) => LinkDecision::Create,
    }
}

async fn set_customer(
    conn: &mut PgConnection,
    tid: &str,
    conversation_id: &str,
    customer_id: Option<&str>,
) -> R<()> {
    exec(
        conn,
        "UPDATE \"InboxConversation\" SET \"customerId\" = $3, \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2",
        &[
            Some(tid.into()),
            Some(conversation_id.into()),
            customer_id.map(str::to_string),
        ],
    )
    .await?;
    Ok(())
}

/// Create (or reuse by phone) a profile for a conversation that
/// has none yet — e.g. a Messenger-only customer with no phone.
async fn create_profile(
    conn: &mut PgConnection,
    tid: &str,
    name: Option<&str>,
    phone: Option<&str>,
) -> R<String> {
    let normalized = phone.and_then(normalize_phone);
    if let Some(existing) = profile_by_phone(conn, tid, normalized.as_deref()).await?
        && let Some(id) = s(&existing, "id")
    {
        return Ok(id);
    }
    let id = uuid::Uuid::new_v4().to_string();
    let display_name = name
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .unwrap_or("Customer");
    exec(
        conn,
        "INSERT INTO \"CustomerProfile\" (tenant_id, id, phone, name, \
         \"createdAt\", \"updatedAt\") VALUES ($1::uuid, $2, $3, $4, \
         (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))",
        &[
            Some(tid.into()),
            Some(id.clone()),
            normalized.clone(),
            Some(display_name.to_string()),
        ],
    )
    .await?;
    if let Some(phone) = normalized {
        exec(
            conn,
            "INSERT INTO \"CustomerPhone\" (tenant_id, id, \
             \"customerProfileId\", phone, source, \"createdAt\") \
             VALUES ($1::uuid, $2, $3, $4, 'primary', \
             (now() AT TIME ZONE 'UTC'))",
            &[
                Some(tid.into()),
                Some(uuid::Uuid::new_v4().to_string()),
                Some(id.clone()),
                Some(phone),
            ],
        )
        .await?;
    }
    Ok(id)
}

/// Ingest/collect auto-link: a conversation that carries a phone
/// belonging to a known customer joins that customer. Only fills
/// an empty link — a staff-made link is never overwritten.
pub(crate) async fn auto_link_by_phone(
    conn: &mut PgConnection,
    tid: &str,
    conversation_id: &str,
    phone: Option<&str>,
) -> Result<(), HttpError> {
    let stored;
    let phone = match phone {
        Some(p) if !p.trim().is_empty() => Some(p),
        _ => {
            stored = conversation_row(conn, tid, conversation_id)
                .await
                .map_err(|ApiErr(e)| e)?
                .and_then(|c| s(&c, "customerPhone"));
            stored.as_deref()
        }
    };
    let Some(profile) = profile_by_phone(conn, tid, phone)
        .await
        .map_err(|ApiErr(e)| e)?
    else {
        return Ok(());
    };
    let Some(pid) = s(&profile, "id") else {
        return Ok(());
    };
    exec(
        conn,
        "UPDATE \"InboxConversation\" SET \"customerId\" = $3, \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2 AND \"customerId\" IS NULL",
        &[Some(tid.into()), Some(conversation_id.into()), Some(pid)],
    )
    .await
    .map_err(|ApiErr(e)| e)?;
    Ok(())
}

fn publish_updated(state: &InboxState, tid: &str, conversation_id: &str) {
    state.publish(json!({
        "type": "inbox.updated",
        "tenantId": tid,
        "conversationId": conversation_id,
    }));
}

async fn assert_conversation_channel(
    state: &Arc<InboxState>,
    ctx: &TenantContext,
    tid: uuid::Uuid,
    id: &str,
) -> Result<(), HttpError> {
    let tenant_id = tid.to_string();
    let conv_id = id.to_string();
    let opts = TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    };
    let row = with_tenant(&state.db, tid, opts, |conn| {
        Box::pin(async move { conversation_row(conn, &tenant_id, &conv_id).await })
    })
    .await
    .map_err(|ApiErr(e)| e)?;
    let conv = row.ok_or_else(|| HttpError::not_found("Conversation not found"))?;
    if let Some(channel) = s(&conv, "channel").and_then(|c| Channel::parse(&c).ok()) {
        assert_channel(ctx, channel)?;
    }
    Ok(())
}

/// GET /api/inbox/conversations/{id}/customer
pub async fn get_customer(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
) -> Response {
    let path = "/api/inbox/conversations/customer";
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    if let Err(e) = assert_conversation_channel(&state, &ctx, tid, &id).await {
        return err_response(&e, path);
    }
    let tenant_id = tid.to_string();
    let entitled = entitled_channel_values(&ctx);
    let opts = TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    };
    let result = with_tenant(&state.db, tid, opts, |conn| {
        Box::pin(async move { identity_payload(conn, &tenant_id, &id, &entitled).await })
    })
    .await;
    match result {
        Ok(v) => Json(v).into_response(),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

/// New-customer form contract: explicit name + valid BD phone.
/// Returns (name, normalized phone).
fn validate_new_customer(body: &Value) -> R<(String, String)> {
    let name = s(body, "name").ok_or_else(|| bad("Customer name is required"))?;
    let phone =
        s(body, "phone").ok_or_else(|| bad("Customer phone number is required"))?;
    let normalized =
        normalize_phone(&phone).ok_or_else(|| bad("Not a valid BD mobile number"))?;
    Ok((name, normalized))
}

/// POST /api/inbox/conversations/{id}/customer/link
/// Body, exactly one mode:
///   {customerId}      link to an existing customer
///   {conversationId}  same person as that account (creates the
///                     customer when neither side has one)
///   {create: true, name?, phone?}  new customer from this account
/// Returns the identity payload (same shape as GET).
pub async fn link_customer(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let path = "/api/inbox/conversations/customer/link";
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    if let Err(e) = assert_conversation_channel(&state, &ctx, tid, &id).await {
        return err_response(&e, path);
    }
    let tenant_id = tid.to_string();
    let entitled = entitled_channel_values(&ctx);
    let conv_id = id.clone();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            let conv = conversation_row(conn, &tenant_id, &conv_id)
                .await?
                .ok_or_else(|| not_found("Conversation not found"))?;
            let current = s(&conv, "customerId");
            let mut touched: Vec<String> = vec![conv_id.clone()];
            if let Some(customer_id) = s(&body, "customerId") {
                if profile_by_id(conn, &tenant_id, &customer_id).await?.is_none() {
                    return Err(not_found("Customer not found"));
                }
                set_customer(conn, &tenant_id, &conv_id, Some(&customer_id)).await?;
            } else if let Some(other_id) = s(&body, "conversationId") {
                if other_id == conv_id {
                    return Err(bad("That is this same conversation"));
                }
                let other = conversation_row(conn, &tenant_id, &other_id)
                    .await?
                    .ok_or_else(|| not_found("Conversation not found"))?;
                match link_decision(current.as_deref(), s(&other, "customerId").as_deref()) {
                    LinkDecision::AlreadySame => {}
                    LinkDecision::Conflict => {
                        return Err(ApiErr(HttpError::conflict(
                            "Both accounts already belong to different customers. Unlink one first, then link.",
                        )));
                    }
                    LinkDecision::Adopt(pid) => {
                        set_customer(conn, &tenant_id, &conv_id, Some(&pid)).await?;
                        set_customer(conn, &tenant_id, &other_id, Some(&pid)).await?;
                        touched.push(other_id);
                    }
                    LinkDecision::Create => {
                        let name = s(&conv, "customerName")
                            .or_else(|| s(&other, "customerName"));
                        let phone = s(&conv, "customerPhone")
                            .or_else(|| s(&other, "customerPhone"));
                        let pid = create_profile(
                            conn,
                            &tenant_id,
                            name.as_deref(),
                            phone.as_deref(),
                        )
                        .await?;
                        set_customer(conn, &tenant_id, &conv_id, Some(&pid)).await?;
                        set_customer(conn, &tenant_id, &other_id, Some(&pid)).await?;
                        touched.push(other_id);
                    }
                }
            } else if body["create"].as_bool() == Some(true) {
                if current.is_some() {
                    return Err(ApiErr(HttpError::conflict(
                        "This account is already linked to a customer. Unlink it first.",
                    )));
                }
                // Boss 2027-01-01: new customer is a REAL customer-list
                // record — name (form, defaulted from the account)
                // and a valid phone are mandatory. No silent dummy
                // profile, and an existing phone is never silently
                // reused (that looked like linking an old profile).
                let (name, normalized) = validate_new_customer(&body)?;
                if profile_by_phone(conn, &tenant_id, Some(&normalized))
                    .await?
                    .is_some()
                {
                    return Err(ApiErr(HttpError::conflict(
                        "A customer with this phone number already exists. Link this account to that customer instead.",
                    )));
                }
                let name = Some(name);
                let phone = Some(normalized.clone());
                let pid =
                    create_profile(conn, &tenant_id, name.as_deref(), phone.as_deref())
                        .await?;
                set_customer(conn, &tenant_id, &conv_id, Some(&pid)).await?;
            } else {
                return Err(bad(
                    "Provide customerId, conversationId, or create: true",
                ));
            }
            let payload =
                identity_payload(conn, &tenant_id, &conv_id, &entitled).await?;
            Ok::<_, ApiErr>((payload, touched))
        })
    })
    .await;
    match result {
        Ok((payload, touched)) => {
            for conv in touched {
                publish_updated(&state, &tid.to_string(), &conv);
            }
            Json(payload).into_response()
        }
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

/// DELETE /api/inbox/conversations/{id}/customer/link
/// Unlinks THIS account only; profile, orders and the customer's
/// other accounts/conversations are untouched.
pub async fn unlink_customer(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
) -> Response {
    let path = "/api/inbox/conversations/customer/link";
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    if let Err(e) = assert_conversation_channel(&state, &ctx, tid, &id).await {
        return err_response(&e, path);
    }
    let tenant_id = tid.to_string();
    let entitled = entitled_channel_values(&ctx);
    let conv_id = id.clone();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            if conversation_row(conn, &tenant_id, &conv_id)
                .await?
                .is_none()
            {
                return Err(not_found("Conversation not found"));
            }
            set_customer(conn, &tenant_id, &conv_id, None).await?;
            identity_payload(conn, &tenant_id, &conv_id, &entitled).await
        })
    })
    .await;
    match result {
        Ok(payload) => {
            publish_updated(&state, &tid.to_string(), &id);
            Json(payload).into_response()
        }
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

fn escape_like(q: &str) -> String {
    q.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

/// GET /api/inbox/customer-search?q=&excludeConversationId=
/// Link picker: existing customers AND other accounts (same
/// platform included) matching name/phone/account id.
pub async fn customer_search(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let path = "/api/inbox/customer-search";
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let query = q.get("q").map(|v| v.trim().to_string()).unwrap_or_default();
    if query.chars().count() < 2 {
        return Json(json!({ "customers": [], "conversations": [] })).into_response();
    }
    let exclude = q
        .get("excludeConversationId")
        .cloned()
        .filter(|v| !v.is_empty());
    let tenant_id = tid.to_string();
    let entitled = entitled_channel_values(&ctx);
    let opts = TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    };
    let result = with_tenant(&state.db, tid, opts, |conn| {
        Box::pin(async move {
            let pattern = format!("%{}%", escape_like(&query));
            let customers = qall(
                conn,
                "SELECT jsonb_build_object('id',p.id,'name',p.name,\
                 'phone',p.phone,'email',p.email,\
                 'totalConversations',(SELECT count(*) FROM \"InboxConversation\" c \
                   WHERE c.tenant_id = p.tenant_id AND c.\"customerId\" = p.id),\
                 'accounts',COALESCE((SELECT jsonb_agg(jsonb_build_object(\
                     'conversationId',c2.id,'channel',c2.channel::text,\
                     'externalThreadId',c2.\"externalThreadId\",\
                     'customerName',c2.\"customerName\",\
                     'customerPhone',c2.\"customerPhone\",\
                     'status',c2.status::text) ORDER BY c2.\"lastMessageAt\" DESC NULLS LAST) \
                   FROM \"InboxConversation\" c2 \
                   WHERE c2.tenant_id = p.tenant_id AND c2.\"customerId\" = p.id\
                     ), '[]'::jsonb)) AS j \
                 FROM \"CustomerProfile\" p \
                 WHERE p.tenant_id = $1::uuid \
                   AND (p.name ILIKE $2 OR p.phone ILIKE $2 OR p.email ILIKE $2 \
                     OR (length(regexp_replace($2, '[^0-9]', '', 'g')) >= 4 \
                         AND regexp_replace(COALESCE(p.phone,''), '[^0-9]', '', 'g') \
                             LIKE '%' || regexp_replace($2, '[^0-9]', '', 'g') || '%') \
                     OR EXISTS (SELECT 1 FROM \"CustomerPhone\" ph \
                          WHERE ph.tenant_id = p.tenant_id \
                            AND ph.\"customerProfileId\" = p.id \
                            AND (ph.phone ILIKE $2 \
                                OR (length(regexp_replace($2, '[^0-9]', '', 'g')) >= 4 \
                                    AND regexp_replace(ph.phone, '[^0-9]', '', 'g') \
                                        LIKE '%' || regexp_replace($2, '[^0-9]', '', 'g') || '%')))) \
                 ORDER BY p.name ASC NULLS LAST, p.id ASC LIMIT 20",
                &[Some(tenant_id.clone()), Some(pattern.clone())],
            )
            .await?;
            let conv_sql = format!(
                "SELECT jsonb_build_object(\
                   'conversationId',c.id,'channel',c.channel::text,\
                   'connectionId',c.\"connectionId\",\
                   'externalThreadId',c.\"externalThreadId\",\
                   'customerId',c.\"customerId\",\
                   'customerName',c.\"customerName\",\
                   'customerPhone',c.\"customerPhone\",\
                   'profilePictureUrl',to_jsonb(c)->>'customerProfilePictureUrl',\
                   'status',c.status::text,\
                   'lastMessageAt',to_char(c.\"lastMessageAt\" AT TIME ZONE 'UTC', {}),\
                   'accountName',conn.\"displayName\",\
                   'entityName',ent.name,'entityUsername',ent.username) AS j \
                 FROM \"InboxConversation\" c \
                 LEFT JOIN \"InboxChannelConnection\" conn \
                   ON conn.tenant_id = c.tenant_id AND conn.id = c.\"connectionId\" \
                 LEFT JOIN \"SalesChannelEntity\" ent \
                   ON ent.tenant_id = c.tenant_id \
                    AND ent.id = conn.\"salesChannelEntityId\" \
                 WHERE c.tenant_id = $1::uuid \
                   AND c.channel::text = ANY($3::text[]) \
                   AND ($4::text IS NULL OR c.id <> $4) \
                   AND (c.\"customerName\" ILIKE $2 OR c.\"customerPhone\" ILIKE $2 \
                     OR c.\"externalThreadId\" ILIKE $2 \
                     OR ent.username ILIKE $2 \
                     OR (length(regexp_replace($2, '[^0-9]', '', 'g')) >= 4 \
                         AND regexp_replace(COALESCE(c.\"customerPhone\",''), '[^0-9]', '', 'g') \
                             LIKE '%' || regexp_replace($2, '[^0-9]', '', 'g') || '%')) \
                 ORDER BY c.\"lastMessageAt\" DESC NULLS LAST, c.id ASC LIMIT 20",
                repo::TS
            );
            let rows = sqlx::query(sqlx::AssertSqlSafe(conv_sql.as_str()))
                .bind(&tenant_id)
                .bind(&pattern)
                .bind(&entitled)
                .bind(&exclude)
                .fetch_all(&mut *conn)
                .await
                .map_err(|e| ApiErr(repo::db_err(e)))?;
            let conversations: Vec<Value> = rows
                .iter()
                .map(|r| {
                    use sqlx::Row;
                    r.get::<Value, _>("j")
                })
                .collect();
            Ok::<_, ApiErr>(json!({
                "customers": customers,
                "conversations": conversations,
            }))
        })
    })
    .await;
    match result {
        Ok(v) => Json(v).into_response(),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn link_decision_matrix() {
        // Same platform, two accounts, neither linked yet.
        assert_eq!(link_decision(None, None), LinkDecision::Create);
        // One side already a customer: the other account joins it.
        assert_eq!(
            link_decision(None, Some("cust-1")),
            LinkDecision::Adopt("cust-1".into())
        );
        assert_eq!(
            link_decision(Some("cust-1"), None),
            LinkDecision::Adopt("cust-1".into())
        );
        assert_eq!(
            link_decision(Some("cust-1"), Some("cust-1")),
            LinkDecision::AlreadySame
        );
        // Two different customers never merge silently.
        assert_eq!(
            link_decision(Some("cust-1"), Some("cust-2")),
            LinkDecision::Conflict
        );
    }

    #[test]
    fn new_customer_requires_name_and_valid_phone() {
        // Dummy create (no form fields) is refused.
        assert!(validate_new_customer(&json!({"create": true})).is_err());
        assert!(
            validate_new_customer(&json!({"create": true, "name": "Rahim"})).is_err()
        );
        assert!(validate_new_customer(
            &json!({"create": true, "name": "Rahim", "phone": "123"})
        )
        .is_err());
        let (name, phone) = validate_new_customer(
            &json!({"create": true, "name": " Rahim ", "phone": "01712345678"}),
        )
        .unwrap();
        assert_eq!(name, "Rahim");
        assert!(phone.ends_with("1712345678"));
    }

    #[test]
    fn search_pattern_escapes_like_wildcards() {
        assert_eq!(escape_like("017%_\\"), "017\\%\\_\\\\");
        assert_eq!(escape_like("Rahim"), "Rahim");
    }
}
