//! Lead claim-lock SQL legs (wave 9 lane C). Evidence: repo
//! port spec (claimedById/claimedAt/claimExpiresAt, 90s TTL,
//! conditional UPDATE) + dto claim rules. Node leads sources
//! were GitHub-429 rate-limited this lane — table name "Lead"
//! and response shape provisional, verify at golden pass.
//! Remaining lead/ad-dispatch legs honest 501 in handlers.

use serde_json::Value;
use sqlx::PgConnection;

use crate::error::ApiError;
use crate::rowjson::{date_expr, fetch_json_one, wall_now};

fn claim_obj() -> String {
    format!(
        "jsonb_build_object('claimedById', \"claimedById\", \
         'claimedAt', {}, 'claimExpiresAt', {})",
        date_expr("\"claimedAt\""),
        date_expr("\"claimExpiresAt\"")
    )
}

fn some(s: &str) -> Option<String> {
    Some(s.to_string())
}

/// Node claimStatus shape: expired claim masked to nulls;
/// pending Notify requests only for the holder.
pub async fn claim_status(
    conn: &mut PgConnection,
    id: &str,
    actor_id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT jsonb_build_object('claimedById', l.\"claimedById\", \
         'holderName', cb.name, 'claimedAt', {}, 'claimExpiresAt', {}) \
         FROM \"Lead\" l LEFT JOIN \"PlatformUser\" cb ON cb.id = l.\"claimedById\" \
         WHERE l.id::text = $1::text LIMIT 1",
        date_expr("l.\"claimedAt\""),
        date_expr("l.\"claimExpiresAt\"")
    );
    let Some(mut row) = fetch_json_one(conn, &sql, &[some(id)]).await? else {
        return Ok(None);
    };
    let now = format!("{}Z", wall_now());
    let active = row["claimedById"].is_string()
        && row["claimExpiresAt"]
            .as_str()
            .is_some_and(|e| e > now.as_str());
    let is_holder = active && row["claimedById"].as_str() == Some(actor_id);
    let mut pending = Vec::new();
    if is_holder {
        let req_sql = format!(
            "SELECT jsonb_build_object('id', r.id, 'requestedById', r.\"requestedById\", \
             'requestedByName', COALESCE(u.name, 'Another operator'), 'createdAt', {}) \
             FROM \"LeadClaimRequest\" r \
             LEFT JOIN \"PlatformUser\" u ON u.id = r.\"requestedById\" \
             WHERE r.\"leadId\"::text = $1::text AND r.\"holderId\"::text = $2::text \
             AND r.\"acknowledgedAt\" IS NULL ORDER BY r.\"createdAt\" ASC, r.id ASC",
            date_expr("r.\"createdAt\"")
        );
        pending = fetch_json(conn, &req_sql, &[some(id), some(actor_id)]).await?;
    }
    if !active {
        row["claimedById"] = Value::Null;
        row["holderName"] = Value::Null;
        row["claimedAt"] = Value::Null;
        row["claimExpiresAt"] = Value::Null;
    }
    row["isHolder"] = Value::Bool(is_holder);
    row["pendingRequests"] = Value::Array(pending);
    Ok(Some(row))
}

/// Conditional claim: unclaimed, expired, or already caller.
pub async fn claim(
    conn: &mut PgConnection,
    id: &str,
    caller: &str,
) -> Result<Option<Value>, ApiError> {
    let now = wall_now();
    let sql = format!(
        "UPDATE \"Lead\" SET \"claimedById\" = $3, \"claimedAt\" = $2::timestamp, \
         \"claimExpiresAt\" = $2::timestamp + interval '90 seconds' \
         WHERE id::text = $1::text AND (\"claimedById\" IS NULL \
         OR \"claimExpiresAt\" <= $2::timestamp OR \"claimedById\" = $3) \
         RETURNING {}",
        claim_obj()
    );
    fetch_json_one(conn, &sql, &[some(id), some(&now), some(caller)]).await
}

/// Heartbeat: extend own live claim by 90s.
pub async fn heartbeat(
    conn: &mut PgConnection,
    id: &str,
    caller: &str,
) -> Result<Option<Value>, ApiError> {
    let now = wall_now();
    let sql = format!(
        "UPDATE \"Lead\" SET \"claimExpiresAt\" = $2::timestamp + interval '90 seconds' \
         WHERE id::text = $1::text AND \"claimedById\" = $3 RETURNING {}",
        claim_obj()
    );
    fetch_json_one(conn, &sql, &[some(id), some(&now), some(caller)]).await
}

/// Release own claim.
pub async fn release(
    conn: &mut PgConnection,
    id: &str,
    caller: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "UPDATE \"Lead\" SET \"claimedById\" = NULL, \"claimedAt\" = NULL, \
         \"claimExpiresAt\" = NULL WHERE id::text = $1::text AND \"claimedById\" = $2 \
         RETURNING {}",
        claim_obj()
    );
    fetch_json_one(conn, &sql, &[some(id), some(caller)]).await
}

/// Force-open: clear any claim.
pub async fn force_open(conn: &mut PgConnection, id: &str) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "UPDATE \"Lead\" SET \"claimedById\" = NULL, \"claimedAt\" = NULL, \
         \"claimExpiresAt\" = NULL WHERE id::text = $1::text RETURNING {}",
        claim_obj()
    );
    fetch_json_one(conn, &sql, &[some(id)]).await
}

// ---- Wave 11: reads + triage mutations + public create ----
// Evidence: Node leads.controller.ts + dto/* + leads.drizzle.ts
// (read path) + assignment/controller specs, main 69d487c.
// leads.service.ts itself was GitHub-429 this lane; mutation
// messages/shapes from specs where pinned, else provisional.

use serde_json::json;

use super::dto::{LEAD_STATUSES, like_pattern};
use crate::rowjson::{Kind, cols_json, fetch_count, fetch_json, new_id, obj_json};

const LEAD_COLS: &[(&str, Kind)] = &[
    ("id", Kind::V),
    ("name", Kind::V),
    ("contact", Kind::V),
    ("contactType", Kind::V),
    ("message", Kind::V),
    ("monthlyOrders", Kind::V),
    ("source", Kind::V),
    ("status", Kind::V),
    ("consentGiven", Kind::V),
    ("consentText", Kind::V),
    ("utmSource", Kind::V),
    ("utmCampaign", Kind::V),
    ("assignedToId", Kind::V),
    ("claimedById", Kind::V),
    ("claimedAt", Kind::D),
    ("claimExpiresAt", Kind::D),
    ("followUpAt", Kind::D),
    ("internalNotes", Kind::V),
    ("convertedTenantId", Kind::V),
    ("ip", Kind::V),
    ("userAgent", Kind::V),
    ("fbp", Kind::V),
    ("fbc", Kind::V),
    ("eventId", Kind::V),
    ("ttclid", Kind::V),
    ("tiktokEventId", Kind::V),
    ("createdAt", Kind::D),
    ("updatedAt", Kind::D),
];

fn detail_obj() -> String {
    format!(
        "jsonb_build_object({}, 'convertedTenant', {}, 'assignedTo', {}, 'claimedBy', {})",
        cols_json("l.", LEAD_COLS),
        crate::rowjson::joined_json(
            "t.",
            &[("id", Kind::V), ("name", Kind::V), ("slug", Kind::V)]
        ),
        crate::rowjson::joined_json(
            "u.",
            &[("id", Kind::V), ("name", Kind::V), ("email", Kind::V)]
        ),
        crate::rowjson::joined_json("cb.", &[("id", Kind::V), ("name", Kind::V)]),
    )
}

const DETAIL_JOINS: &str = "LEFT JOIN \"Tenant\" t ON t.id = l.\"convertedTenantId\" \
    LEFT JOIN \"PlatformUser\" u ON u.id = l.\"assignedToId\" \
    LEFT JOIN \"PlatformUser\" cb ON cb.id = l.\"claimedById\"";

/// presentLead masking: an expired claim reads as unclaimed.
fn mask_expired_claim(row: &mut Value) {
    let now = format!("{}Z", wall_now());
    let expired = row["claimExpiresAt"]
        .as_str()
        .is_none_or(|exp| exp <= now.as_str());
    if expired {
        row["claimedById"] = Value::Null;
        row["claimedAt"] = Value::Null;
        row["claimExpiresAt"] = Value::Null;
        if row.get("claimedBy").is_some() {
            row["claimedBy"] = Value::Null;
        }
    }
}

/// buildWhere parity: invalid status ignored; search trimmed
/// ILIKE name/contact/message escaped; overdue = followUpAt<now
/// AND status NOT IN terminal unless a valid status was given.
fn build_where(
    status: Option<&str>,
    search: Option<&str>,
    overdue: Option<&str>,
) -> (String, Vec<Option<String>>) {
    let mut binds: Vec<Option<String>> = Vec::new();
    let mut where_: Vec<String> = Vec::new();
    let valid_status = status.filter(|s| LEAD_STATUSES.contains(s));
    if let Some(s) = valid_status {
        binds.push(some(s));
        where_.push(format!("l.status = ${}::\"LeadStatus\"", binds.len()));
    }
    if let Some(term) = search.map(str::trim).filter(|t| !t.is_empty()) {
        binds.push(some(&like_pattern(term)));
        let n = binds.len();
        where_.push(format!(
            "(l.name ILIKE ${n} ESCAPE '\\' OR l.contact ILIKE ${n} ESCAPE '\\' \
             OR l.message ILIKE ${n} ESCAPE '\\')"
        ));
    }
    if overdue == Some("true") {
        binds.push(some(&wall_now()));
        where_.push(format!("l.\"followUpAt\" < ${}::timestamp", binds.len()));
        if valid_status.is_none() {
            let mut parts = Vec::new();
            for s in ["WON", "CLOSED", "LOST"] {
                binds.push(some(s));
                parts.push(format!("${}::\"LeadStatus\"", binds.len()));
            }
            where_.push(format!("l.status NOT IN ({})", parts.join(", ")));
        }
    }
    let sql = if where_.is_empty() {
        String::new()
    } else {
        format!("WHERE {} ", where_.join(" AND "))
    };
    (sql, binds)
}

pub async fn list(
    conn: &mut PgConnection,
    page: i64,
    limit: i64,
    status: Option<&str>,
    search: Option<&str>,
    overdue: Option<&str>,
) -> Result<Value, ApiError> {
    let (where_sql, mut binds) = build_where(status, search, overdue);
    let count_sql = format!("SELECT count(*)::text FROM \"Lead\" l {where_sql}");
    let total = fetch_count(conn, count_sql.trim_end(), &binds).await?;
    binds.push(some(&limit.to_string()));
    binds.push(some(&((page - 1) * limit).to_string()));
    let sql = format!(
        "SELECT {} FROM \"Lead\" l {DETAIL_JOINS} {where_sql}\
         ORDER BY l.\"createdAt\" DESC, l.id DESC LIMIT ${}::bigint OFFSET ${}::bigint",
        detail_obj(),
        binds.len() - 1,
        binds.len()
    );
    let mut rows = fetch_json(conn, &sql, &binds).await?;
    for row in &mut rows {
        mask_expired_claim(row);
    }
    Ok(json!({"data": rows, "total": total, "page": page, "limit": limit}))
}

pub async fn detail(conn: &mut PgConnection, id: &str) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT {} FROM \"Lead\" l {DETAIL_JOINS} WHERE l.id::text = $1::text LIMIT 1",
        detail_obj()
    );
    let mut row = fetch_json_one(conn, &sql, &[some(id)]).await?;
    if let Some(r) = &mut row {
        mask_expired_claim(r);
    }
    Ok(row)
}

pub async fn assignees(conn: &mut PgConnection) -> Result<Value, ApiError> {
    let sql = format!(
        "SELECT jsonb_agg(x ORDER BY x->>'name', x->>'id') FROM (\
         SELECT {} AS x FROM \"PlatformUser\" \
         WHERE status = 'ACTIVE' AND role IN \
         ($1::\"PlatformUserRole\", $2::\"PlatformUserRole\", $3::\"PlatformUserRole\")) s",
        obj_json(
            "",
            &[
                ("id", Kind::V),
                ("name", Kind::V),
                ("email", Kind::V),
                ("role", Kind::V)
            ]
        )
    );
    let rows = fetch_json(
        conn,
        &format!("SELECT {sql}"),
        &[some("SUPERADMIN"), some("BILLING"), some("SUPPORT")],
    )
    .await?;
    Ok(rows
        .into_iter()
        .next()
        .filter(|v| !v.is_null())
        .unwrap_or_else(|| json!([])))
}

/// Export rows (no joins), cap+1 truncated probe (Node cap 10000
/// provisional — service 429; drizzle spec pins cap 10000 usage).
pub async fn export_rows(
    conn: &mut PgConnection,
    status: Option<&str>,
    search: Option<&str>,
    overdue: Option<&str>,
) -> Result<Vec<Value>, ApiError> {
    let (where_sql, mut binds) = build_where(status, search, overdue);
    binds.push(some("10001"));
    let sql = format!(
        "SELECT {} FROM \"Lead\" l {where_sql}\
         ORDER BY l.\"createdAt\" DESC, l.id DESC LIMIT ${}::bigint",
        obj_json("l.", LEAD_COLS),
        binds.len()
    );
    fetch_json(conn, &sql, &binds).await
}

/// Claim guard for triage mutations: active claim by another
/// operator = 409 (controller contract). Returns lead existence.
pub async fn assert_mutable(
    conn: &mut PgConnection,
    id: &str,
    caller: &str,
) -> Result<bool, ApiError> {
    let sql = "SELECT jsonb_build_object('claimedById', \"claimedById\", \
        'claimExpiresAt', \"claimExpiresAt\"::text) FROM \"Lead\" WHERE id::text = $1::text";
    let Some(row) = fetch_json_one(conn, sql, &[some(id)]).await? else {
        return Ok(false);
    };
    let holder = row["claimedById"].as_str();
    let expires = row["claimExpiresAt"].as_str().unwrap_or("");
    let active = holder.is_some() && expires > wall_now().as_str();
    if active && holder != Some(caller) {
        return Err(ApiError(ecomate_core::error::HttpError::conflict(
            "Lead is claimed by another operator",
        )));
    }
    Ok(true)
}

async fn update_detail(
    conn: &mut PgConnection,
    id: &str,
    set_sql: &str,
    binds: &[Option<String>],
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "UPDATE \"Lead\" SET {set_sql}, \"updatedAt\" = ${}::timestamp WHERE id::text = $1::text",
        binds.len() + 2
    );
    let mut all: Vec<Option<String>> = vec![some(id)];
    all.extend(binds.iter().cloned());
    all.push(some(&wall_now()));
    let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
    for b in &all {
        q = q.bind(b.as_deref());
    }
    let done = q
        .execute(&mut *conn)
        .await
        .map_err(crate::rowjson::db_err)?;
    if done.rows_affected() == 0 {
        return Ok(None);
    }
    detail(conn, id).await
}

pub async fn update_status(
    conn: &mut PgConnection,
    id: &str,
    status: &str,
) -> Result<Option<Value>, ApiError> {
    update_detail(conn, id, "status = $2::\"LeadStatus\"", &[some(status)]).await
}

pub async fn assign(
    conn: &mut PgConnection,
    id: &str,
    assigned_to: Option<&str>,
) -> Result<Option<Value>, ApiError> {
    update_detail(
        conn,
        id,
        "\"assignedToId\"::text = $2::text",
        &[assigned_to.map(str::to_string)],
    )
    .await
}

/// Assignee validity: ACTIVE + triage role (spec-pinned).
pub async fn operator_state(
    conn: &mut PgConnection,
    id: &str,
) -> Result<Option<(String, String)>, ApiError> {
    let sql = "SELECT jsonb_build_object('status', status, 'role', role) \
               FROM \"PlatformUser\" WHERE id::text = $1::text";
    Ok(fetch_json_one(conn, sql, &[some(id)]).await?.map(|v| {
        (
            v["status"].as_str().unwrap_or_default().to_string(),
            v["role"].as_str().unwrap_or_default().to_string(),
        )
    }))
}

pub async fn update_follow_up(
    conn: &mut PgConnection,
    id: &str,
    follow_up_at: Option<&str>,
) -> Result<Option<Value>, ApiError> {
    update_detail(
        conn,
        id,
        "\"followUpAt\" = $2::timestamp",
        &[follow_up_at.map(str::to_string)],
    )
    .await
}

pub async fn update_notes(
    conn: &mut PgConnection,
    id: &str,
    notes: Option<&str>,
) -> Result<Option<Value>, ApiError> {
    update_detail(
        conn,
        id,
        "\"internalNotes\" = $2",
        &[notes.map(str::to_string)],
    )
    .await
}

/// Convert: link tenant + status WON (tenant must exist).
pub async fn convert(
    conn: &mut PgConnection,
    id: &str,
    tenant_id: &str,
) -> Result<Option<Value>, ApiError> {
    let tenant = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('id', id) FROM \"Tenant\" WHERE id::text = $1::text",
        &[some(tenant_id)],
    )
    .await?;
    if tenant.is_none() {
        return Err(ApiError(ecomate_core::error::HttpError::not_found(
            "Tenant not found",
        )));
    }
    update_detail(
        conn,
        id,
        "\"convertedTenantId\"::text = $2::text, status = 'WON'::\"LeadStatus\"",
        &[some(tenant_id)],
    )
    .await
}

/// Notify holder (claim-request): insert LeadClaimRequest when a
/// live claim is held by someone else. Shape provisional.
pub async fn request_claim(
    conn: &mut PgConnection,
    id: &str,
    caller: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = "SELECT jsonb_build_object('claimedById', \"claimedById\", \
        'claimExpiresAt', \"claimExpiresAt\"::text) FROM \"Lead\" WHERE id::text = $1::text";
    let Some(row) = fetch_json_one(conn, sql, &[some(id)]).await? else {
        return Ok(None);
    };
    let holder = row["claimedById"].as_str().map(str::to_string);
    let expires = row["claimExpiresAt"].as_str().unwrap_or("");
    if holder.as_deref() == Some(caller) || expires <= wall_now().as_str() {
        return Err(ApiError(ecomate_core::error::HttpError::conflict(
            "Lead is not claimed by another operator",
        )));
    }
    let Some(holder) = holder else {
        return Err(ApiError(ecomate_core::error::HttpError::conflict(
            "Lead is not claimed by another operator",
        )));
    };
    let req_id = new_id();
    let insert = "INSERT INTO \"LeadClaimRequest\" \
        (id, \"leadId\", \"holderId\", \"requestedById\", \"createdAt\") \
        VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::timestamp)";
    let mut q = sqlx::query(sqlx::AssertSqlSafe(insert));
    for b in [req_id.as_str(), id, holder.as_str(), caller] {
        q = q.bind(b);
    }
    q.bind(wall_now())
        .execute(conn)
        .await
        .map_err(crate::rowjson::db_err)?;
    Ok(Some(
        json!({"id": req_id, "leadId": id, "holderId": holder}),
    ))
}

/// Public create insert. Captcha/rate-limit/mail/ad-dispatch
/// legs are NOT ported (service 429) — named gap in coverage.
#[allow(clippy::too_many_arguments)]
pub async fn create_public(
    conn: &mut PgConnection,
    fields: &[(String, Option<String>)],
    contact_type: &str,
    consent_given: bool,
    ip: Option<&str>,
    user_agent: Option<&str>,
) -> Result<Value, ApiError> {
    let id = new_id();
    let now = wall_now();
    let get = |name: &str| {
        fields
            .iter()
            .find(|(k, _)| k == name)
            .and_then(|(_, v)| v.clone())
    };
    let sql = "INSERT INTO \"Lead\" (id, name, contact, \"contactType\", message, \
        \"monthlyOrders\", \"consentGiven\", \"consentText\", \"utmSource\", \"utmCampaign\", \
        ip, \"userAgent\", fbp, fbc, \"eventId\", ttclid, \"tiktokEventId\", \
        \"createdAt\", \"updatedAt\") VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, \
        $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::timestamp, $18::timestamp)";
    let mut q = sqlx::query(sqlx::AssertSqlSafe(sql));
    q = q
        .bind(&id)
        .bind(get("name"))
        .bind(get("contact"))
        .bind(contact_type)
        .bind(get("message"))
        .bind(get("monthlyOrders"))
        .bind(consent_given)
        .bind(get("consentText"))
        .bind(get("utmSource"))
        .bind(get("utmCampaign"))
        .bind(ip)
        .bind(user_agent)
        .bind(get("fbp"))
        .bind(get("fbc"))
        .bind(get("eventId"))
        .bind(get("ttclid"))
        .bind(get("tiktokEventId"))
        .bind(&now);
    q.execute(conn).await.map_err(crate::rowjson::db_err)?;
    Ok(json!({"id": id}))
}

// ---- Ad dispatch (Node ad-dispatch.drizzle + writes.drizzle) ----

fn dispatch_obj() -> String {
    format!(
        "jsonb_build_object('id', id, 'leadId', \"leadId\", \
         'platform', platform, 'eventName', \"eventName\", \
         'status', status, 'attempts', attempts, \
         'lastError', \"lastError\", 'nextRetryAt', {}, \
         'sentAt', {}, 'createdAt', {}, 'updatedAt', {})",
        date_expr("\"nextRetryAt\""),
        date_expr("\"sentAt\""),
        date_expr("\"createdAt\""),
        date_expr("\"updatedAt\"")
    )
}

/// Dispatch rows for a lead, oldest first; None = lead missing
/// (Node listDispatchesForLead).
pub async fn dispatches_for_lead(
    conn: &mut PgConnection,
    lead_id: &str,
) -> Result<Option<Vec<Value>>, ApiError> {
    let lead = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('id', id) FROM \"Lead\" WHERE id::text = $1::text LIMIT 1",
        &[some(lead_id)],
    )
    .await?;
    if lead.is_none() {
        return Ok(None);
    }
    let sql = format!(
        "SELECT {} FROM \"AdDispatch\" WHERE \"leadId\"::text = $1::text \
         ORDER BY \"createdAt\" ASC, id ASC",
        dispatch_obj()
    );
    Ok(Some(fetch_json(conn, &sql, &[some(lead_id)]).await?))
}

/// Operator retry: only terminal `failed` -> pending, fresh
/// ladder, conditional UPDATE (Node retryDispatch; 404/409
/// messages exact).
pub async fn retry_dispatch(conn: &mut PgConnection, id: &str) -> Result<Value, ApiError> {
    use ecomate_core::error::HttpError;
    let found_sql = format!(
        "SELECT {} FROM \"AdDispatch\" WHERE id::text = $1::text LIMIT 1",
        dispatch_obj()
    );
    let Some(row) = fetch_json_one(conn, &found_sql, &[some(id)]).await? else {
        return Err(ApiError(HttpError::not_found("Dispatch not found")));
    };
    if row["status"].as_str() != Some("failed") {
        return Err(ApiError(HttpError::conflict(format!(
            "Only a failed dispatch can be retried (current status: {})",
            row["status"].as_str().unwrap_or_default()
        ))));
    }
    let update_sql = format!(
        "UPDATE \"AdDispatch\" SET status = 'pending', attempts = 0, \
         \"lastError\" = NULL, \"nextRetryAt\" = NULL, \
         \"updatedAt\" = $2::timestamp \
         WHERE id::text = $1::text AND status = 'failed' RETURNING {}",
        dispatch_obj()
    );
    if let Some(updated) = fetch_json_one(conn, &update_sql, &[some(id), some(&wall_now())]).await?
    {
        return Ok(updated);
    }
    // Lost a concurrent transition: report the fresh state.
    let fresh = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('status', status::text) FROM \"AdDispatch\" \
         WHERE id::text = $1::text LIMIT 1",
        &[some(id)],
    )
    .await?;
    match fresh {
        None => Err(ApiError(HttpError::not_found("Dispatch not found"))),
        Some(f) => Err(ApiError(HttpError::conflict(format!(
            "Only a failed dispatch can be retried (current status: {})",
            f["status"].as_str().unwrap_or_default()
        )))),
    }
}

/// Due pending rows, oldest first (Node dueDispatchRows).
pub async fn due_dispatches(
    conn: &mut PgConnection,
    now_wall: &str,
    limit: i64,
) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        "SELECT {} FROM \"AdDispatch\" WHERE status = 'pending' \
         AND (\"nextRetryAt\" IS NULL OR \"nextRetryAt\" <= $1::timestamp) \
         ORDER BY \"createdAt\" ASC, id ASC LIMIT $2::bigint",
        dispatch_obj()
    );
    fetch_json(conn, &sql, &[some(now_wall), some(&limit.to_string())]).await
}

/// Lead payload for one attempt (consumed columns only).
pub async fn dispatch_lead(
    conn: &mut PgConnection,
    lead_id: &str,
) -> Result<Option<Value>, ApiError> {
    fetch_json_one(
        conn,
        "SELECT jsonb_build_object('id', id, 'name', name, \
         'contact', contact, 'contactType', \"contactType\", \
         'fbp', fbp, 'fbc', fbc, 'eventId', \"eventId\", \
         'ttclid', ttclid, 'tiktokEventId', \"tiktokEventId\", \
         'ip', ip, 'userAgent', \"userAgent\", 'createdAt', \
         to_char(\"createdAt\" AT TIME ZONE 'UTC', \
           'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) \
         FROM \"Lead\" WHERE id::text = $1::text LIMIT 1",
        &[some(lead_id)],
    )
    .await
}

/// Outcome write after the external send: CAS on still-pending
/// and expected attempts (Node dispatchOutcomeRow). False = a
/// concurrent transition won; caller keeps its outcome bucket.
#[allow(clippy::too_many_arguments)]
pub async fn dispatch_outcome(
    conn: &mut PgConnection,
    id: &str,
    expected_attempts: i64,
    status: &str,
    attempts: i64,
    last_error: Option<&str>,
    next_retry_at: Option<&str>,
    sent_at: Option<&str>,
    now_wall: &str,
) -> Result<bool, ApiError> {
    let row = fetch_json_one(
        conn,
        "UPDATE \"AdDispatch\" SET status = $3, attempts = $4::integer, \
         \"lastError\" = $5, \"nextRetryAt\" = $6::timestamp, \
         \"sentAt\" = COALESCE($7::timestamp, \"sentAt\"), \
         \"updatedAt\" = $8::timestamp \
         WHERE id::text = $1::text AND status = 'pending' \
         AND attempts = $2::integer \
         RETURNING jsonb_build_object('id', id)",
        &[
            some(id),
            some(&expected_attempts.to_string()),
            some(status),
            some(&attempts.to_string()),
            last_error.map(str::to_string),
            next_retry_at.map(str::to_string),
            sent_at.map(str::to_string),
            some(now_wall),
        ],
    )
    .await?;
    Ok(row.is_some())
}

/// ad_tracking setting value (secret-bearing; decrypted by
/// caller in memory only, never returned/logged).
pub async fn ad_tracking_value(conn: &mut PgConnection) -> Result<Value, ApiError> {
    let row = fetch_json_one(
        conn,
        "SELECT value FROM \"PlatformSetting\" WHERE key = 'ad_tracking' LIMIT 1",
        &[],
    )
    .await?;
    Ok(match row {
        Some(Value::String(s)) => serde_json::from_str(&s).unwrap_or(Value::Null),
        Some(v) => v,
        None => Value::Null,
    })
}
