//! Plan-change + quote SQL legs (wave 8 lane C). Node evidence:
//! main 69d487c plan-change-requests.drizzle.ts reads +
//! billing.drizzle.ts quote reads + billing.writes.drizzle.ts
//! quote send/decline + service toView/toConsoleView/trial
//! mapping. Apply/approve-payment/create/quote-create/accept
//! are money legs — honest 501 in handlers.

use serde_json::{Value, json};
use sqlx::PgConnection;

use crate::error::ApiError;
use crate::rowjson::{Col, Kind, fetch_json, fetch_json_one, money_f64, num, obj_json, wall_now};
use ecomate_core::error::HttpError;

use Kind::{D, M, V};

const QUOTE: &[Col] = &[
    ("id", V),
    ("tenantId", V),
    ("planId", V),
    ("planVersionId", V),
    ("pricing", V),
    ("status", V),
    ("validUntil", D),
    ("note", V),
    ("createdById", V),
    ("sentAt", D),
    ("decidedAt", D),
    ("declineReason", V),
    ("createdAt", D),
    ("updatedAt", D),
];

type Binds = Vec<Option<String>>;

fn some(s: &str) -> Option<String> {
    Some(s.to_string())
}

/// Quote by id or None.
pub async fn get_quote(conn: &mut PgConnection, id: &str) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT {} FROM \"Quote\" WHERE id = $1 LIMIT 1",
        obj_json("", QUOTE)
    );
    fetch_json_one(conn, &sql, &[some(id)]).await
}

/// Quotes for one tenant, newest first.
pub async fn list_quotes_for_tenant(
    conn: &mut PgConnection,
    tenant_id: &str,
) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        "SELECT {} FROM \"Quote\" WHERE \"tenantId\"::text = $1::text \
         ORDER BY \"createdAt\" DESC, id DESC LIMIT 200",
        obj_json("", QUOTE)
    );
    fetch_json(conn, &sql, &[some(tenant_id)]).await
}

/// Quotes for console, optional status.
pub async fn list_quotes_for_console(
    conn: &mut PgConnection,
    status: Option<&str>,
) -> Result<Vec<Value>, ApiError> {
    let (sql, binds): (String, Binds) = match status {
        Some(s) => (
            format!(
                "SELECT {} FROM \"Quote\" WHERE status = $1 \
                 ORDER BY \"createdAt\" DESC, id DESC LIMIT 200",
                obj_json("", QUOTE)
            ),
            vec![some(s)],
        ),
        None => (
            format!(
                "SELECT {} FROM \"Quote\" ORDER BY \"createdAt\" DESC, id DESC LIMIT 200",
                obj_json("", QUOTE)
            ),
            Vec::new(),
        ),
    };
    fetch_json(conn, &sql, &binds).await
}

/// POST quotes/{id}/send — DRAFT -> SENT claim.
pub async fn send_quote(conn: &mut PgConnection, id: &str) -> Result<Value, ApiError> {
    let existing = get_quote(conn, id).await?;
    let Some(existing) = existing else {
        return Err(ApiError::not_found("Quote"));
    };
    if existing["status"].as_str() != Some("DRAFT") {
        return Err(ApiError(HttpError::conflict(
            "Only a draft quote can be sent",
        )));
    }
    let now = wall_now();
    let sql = format!(
        "UPDATE \"Quote\" SET status = 'SENT', \"sentAt\" = $1::timestamp, \
         \"updatedAt\" = $1::timestamp WHERE id = $2 AND status = 'DRAFT' RETURNING {}",
        obj_json("", QUOTE)
    );
    match fetch_json_one(conn, &sql, &[some(&now), some(id)]).await? {
        Some(row) => Ok(row),
        None => Err(ApiError(HttpError::conflict(
            "Only a draft quote can be sent",
        ))),
    }
}

/// POST quotes/{id}/decline — SENT/DRAFT -> DECLINED claim.
pub async fn decline_quote(
    conn: &mut PgConnection,
    id: &str,
    reason: &str,
) -> Result<Value, ApiError> {
    let existing = get_quote(conn, id).await?;
    let Some(existing) = existing else {
        return Err(ApiError::not_found("Quote"));
    };
    if !matches!(existing["status"].as_str(), Some("SENT" | "DRAFT")) {
        return Err(ApiError(HttpError::conflict(
            "This quote has already been decided",
        )));
    }
    let now = wall_now();
    let sql = format!(
        "UPDATE \"Quote\" SET status = 'DECLINED', \"declineReason\" = $1, \
         \"decidedAt\" = $2::timestamp, \"updatedAt\" = $2::timestamp \
         WHERE id = $3 AND status IN ('SENT', 'DRAFT') RETURNING {}",
        obj_json("", QUOTE)
    );
    match fetch_json_one(conn, &sql, &[some(reason.trim()), some(&now), some(id)]).await? {
        Some(row) => Ok(row),
        None => Err(ApiError(HttpError::conflict(
            "This quote has already been decided",
        ))),
    }
}

const REQUEST_OBJ: &str = "jsonb_build_object(\
    'id', r.id, 'tenantId', r.\"tenantId\", 'targetPlanId', r.\"targetPlanId\", \
    'targetPlanVersionId', r.\"targetPlanVersionId\", 'targetPlanName', tp.name, \
    'status', r.status, 'note', r.note, 'rejectionReason', r.\"rejectionReason\", \
    'paymentStatus', r.\"paymentStatus\", 'paymentProofId', r.\"paymentProofId\", \
    'couponCode', r.\"couponCode\", 'couponDiscount', NULL, \
    'requestedAddOnIds', CASE WHEN r.\"addOnChoiceMade\" \
      THEN coalesce(to_jsonb(r.\"requestedAddOnIds\"), '[]'::jsonb) ELSE NULL END, \
    '_requestedAddOnIdsRaw', coalesce(to_jsonb(r.\"requestedAddOnIds\"), '[]'::jsonb), \
    '_addOnChoiceMade', r.\"addOnChoiceMade\", \
    'requestedBy', r.\"requestedBy\", \
    'createdAt', to_char(r.\"createdAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
    'decidedAt', to_char(r.\"decidedAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))";

fn strip_internal(row: &mut Value) {
    if let Some(obj) = row.as_object_mut() {
        obj.remove("_requestedAddOnIdsRaw");
        obj.remove("_addOnChoiceMade");
    }
}

/// Internal listMine: tenant's requests, newest first.
pub async fn list_requests_for_tenant(
    conn: &mut PgConnection,
    tenant_id: &str,
) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        "SELECT {REQUEST_OBJ} FROM \"PlanChangeRequest\" r \
         JOIN \"Plan\" tp ON tp.id = r.\"targetPlanId\" \
         WHERE r.\"tenantId\"::text = $1::text ORDER BY r.\"createdAt\" DESC, r.id DESC LIMIT 200"
    );
    let mut rows = fetch_json(conn, &sql, &[some(tenant_id)]).await?;
    for row in &mut rows {
        strip_internal(row);
    }
    Ok(rows)
}

/// Internal getOne: tenant-scoped detail or None.
pub async fn request_for_tenant(
    conn: &mut PgConnection,
    tenant_id: &str,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT {REQUEST_OBJ} FROM \"PlanChangeRequest\" r \
         JOIN \"Plan\" tp ON tp.id = r.\"targetPlanId\" \
         WHERE r.id = $1 AND r.\"tenantId\"::text = $2::text LIMIT 1"
    );
    let mut row = fetch_json_one(conn, &sql, &[some(id), some(tenant_id)]).await?;
    if let Some(row) = row.as_mut() {
        strip_internal(row);
    }
    Ok(row)
}

/// Console list with tenant context + requested add-ons resolved.
pub async fn list_requests_for_console(
    conn: &mut PgConnection,
    status: Option<&str>,
) -> Result<Vec<Value>, ApiError> {
    console_rows(conn, status, None).await
}

async fn console_rows(
    conn: &mut PgConnection,
    status: Option<&str>,
    only_id: Option<&str>,
) -> Result<Vec<Value>, ApiError> {
    let mut binds: Binds = Vec::new();
    let mut wheres: Vec<String> = Vec::new();
    if let Some(s) = status {
        binds.push(some(s));
        wheres.push(format!(
            "r.status = ${}::\"PlanChangeRequestStatus\"",
            binds.len()
        ));
    }
    if let Some(id) = only_id {
        binds.push(some(id));
        wheres.push(format!("r.id = ${}", binds.len()));
    }
    let where_sql = if wheres.is_empty() {
        String::new()
    } else {
        format!("WHERE {} ", wheres.join(" AND "))
    };
    let sql = format!(
        "SELECT ({REQUEST_OBJ} || jsonb_build_object('tenant', \
         jsonb_build_object('id', t.id, 'name', t.name, 'slug', t.slug, \
           'currentPlanName', cp.name))) \
         FROM \"PlanChangeRequest\" r \
         JOIN \"Plan\" tp ON tp.id = r.\"targetPlanId\" \
         JOIN \"Tenant\" t ON t.id = r.\"tenantId\" \
         LEFT JOIN \"PlanVersion\" pv ON pv.id = t.\"planVersionId\" \
         LEFT JOIN \"Plan\" cp ON cp.id = pv.\"planId\" \
         {where_sql}ORDER BY r.\"createdAt\" DESC, r.id DESC LIMIT 200"
    );
    let mut rows = fetch_json(conn, &sql, &binds).await?;
    // Resolve requested add-ons in one batch (Node same-tx).
    let mut wanted: Vec<String> = Vec::new();
    for row in &rows {
        if row["_addOnChoiceMade"].as_bool() == Some(true)
            && let Some(ids) = row["_requestedAddOnIdsRaw"].as_array()
        {
            for id in ids {
                if let Some(id) = id.as_str()
                    && !wanted.iter().any(|w| w == id)
                {
                    wanted.push(id.to_string());
                }
            }
        }
    }
    let mut add_ons: Vec<Value> = Vec::new();
    if !wanted.is_empty() {
        let placeholders = (1..=wanted.len())
            .map(|i| format!("${i}"))
            .collect::<Vec<_>>()
            .join(", ");
        let add_on_cols: &[Col] = &[("id", V), ("name", V), ("price", M), ("currency", V)];
        let sql = format!(
            "SELECT {} FROM \"AddOn\" WHERE id IN ({placeholders}) ORDER BY id ASC",
            obj_json("", add_on_cols)
        );
        let binds: Binds = wanted.iter().map(|i| some(i)).collect();
        add_ons = fetch_json(conn, &sql, &binds).await?;
        for add_on in &mut add_ons {
            let price = money_f64(&add_on["price"]);
            if let Some(obj) = add_on.as_object_mut() {
                obj.insert("price".into(), num(price));
            }
        }
    }
    for row in &mut rows {
        let resolved: Vec<Value> = if row["_addOnChoiceMade"].as_bool() == Some(true) {
            row["_requestedAddOnIdsRaw"]
                .as_array()
                .map(|ids| {
                    ids.iter()
                        .filter_map(|id| {
                            add_ons
                                .iter()
                                .find(|a| a["id"].as_str() == id.as_str())
                                .cloned()
                        })
                        .collect()
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        strip_internal(row);
        if let Some(obj) = row.as_object_mut() {
            obj.insert("requestedAddOns".into(), Value::Array(resolved));
        }
    }
    Ok(rows)
}

/// POST plan-change-requests/{id}/reject — PENDING claim,
/// returns console view row.
pub async fn reject_request(
    conn: &mut PgConnection,
    id: &str,
    reason: &str,
    decided_by: Option<&str>,
) -> Result<Value, ApiError> {
    let existing = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('status', status) FROM \"PlanChangeRequest\" \
         WHERE id = $1 LIMIT 1",
        &[some(id)],
    )
    .await?;
    let Some(existing) = existing else {
        return Err(ApiError::not_found("Plan change request"));
    };
    if existing["status"].as_str() != Some("PENDING") {
        return Err(ApiError(HttpError::conflict(
            "This plan change request has already been decided",
        )));
    }
    let now = wall_now();
    let claimed = fetch_json_one(
        conn,
        "UPDATE \"PlanChangeRequest\" SET status = 'REJECTED'::\"PlanChangeRequestStatus\", \
         \"rejectionReason\" = $1, \"decidedBy\" = $2, \"decidedAt\" = $3::timestamp, \
         \"updatedAt\" = $3::timestamp \
         WHERE id = $4 AND status = 'PENDING'::\"PlanChangeRequestStatus\" \
         RETURNING to_jsonb(id)",
        &[
            some(reason),
            decided_by.map(str::to_string),
            some(&now),
            some(id),
        ],
    )
    .await?;
    if claimed.is_none() {
        return Err(ApiError(HttpError::conflict(
            "This plan change request has already been decided",
        )));
    }
    // Console re-read (single row, same shaping as list).
    let rows = console_rows(conn, None, Some(id)).await?;
    rows.into_iter()
        .next()
        .ok_or_else(|| ApiError::not_found("Plan change request"))
}

/// Internal trial-review view or None (tenant missing).
pub async fn trial_review(
    conn: &mut PgConnection,
    tenant_id: &str,
) -> Result<Option<Value>, ApiError> {
    let tenant = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('id', t.id, 'name', t.name, \
         'graceEndsAt', to_char(t.\"graceEndsAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
         'subId', s.id, 'subStatus', s.status, \
         'trialEndsAt', to_char(s.\"trialEndsAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
         'planName', p.name, 'planSlug', p.slug) \
         FROM \"Tenant\" t \
         LEFT JOIN \"Subscription\" s ON s.\"tenantId\" = t.id \
         LEFT JOIN \"PlanVersion\" pv ON pv.id = t.\"planVersionId\" \
         LEFT JOIN \"Plan\" p ON p.id = pv.\"planId\" \
         WHERE t.id = $1 LIMIT 1",
        &[some(tenant_id)],
    )
    .await?;
    let Some(tenant) = tenant else {
        return Ok(None);
    };
    let pending = fetch_json_one(
        conn,
        "SELECT to_jsonb(id) FROM \"PlanChangeRequest\" \
         WHERE \"tenantId\"::text = $1::text AND status = 'PENDING'::\"PlanChangeRequestStatus\" LIMIT 1",
        &[some(tenant_id)],
    )
    .await?;
    let mut trial_add_ons: Vec<Value> = Vec::new();
    if let Some(sub_id) = tenant["subId"].as_str() {
        trial_add_ons = fetch_json(
            conn,
            "SELECT jsonb_build_object('id', ao.id, 'slug', ao.slug, 'name', ao.name, \
             'price', ao.price::text, 'currency', ao.currency, \
             'confirmed', sa.\"confirmedAt\" IS NOT NULL) \
             FROM \"SubscriptionAddOn\" sa JOIN \"AddOn\" ao ON ao.id = sa.\"addOnId\" \
             WHERE sa.\"subscriptionId\" = $1 AND sa.\"trialGranted\" = true \
             AND sa.\"endedAt\" IS NULL ORDER BY ao.\"sortOrder\" ASC, ao.id ASC",
            &[some(sub_id)],
        )
        .await?;
        for add_on in &mut trial_add_ons {
            let price = money_f64(&add_on["price"]);
            if let Some(obj) = add_on.as_object_mut() {
                obj.insert("price".into(), num(price));
            }
        }
    }
    let plan_slug = tenant["planSlug"].clone();
    Ok(Some(json!({
        "tenantId": tenant["id"],
        "tenantName": tenant["name"],
        "subscriptionStatus": tenant["subStatus"],
        "planName": tenant["planName"],
        "planSlug": plan_slug,
        "isTrialPlan": plan_slug.as_str() == Some("trial"),
        "trialEndsAt": tenant["trialEndsAt"],
        "graceEndsAt": tenant["graceEndsAt"],
        "trialAddOns": trial_add_ons,
        "hasPendingRequest": pending.is_some(),
    })))
}
