//! Wave24 staff-partial-return, bulk dispatch, staff list.

use std::collections::HashMap;
use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, State};
use axum::response::Response;
use ecomate_core::error::HttpError;
use serde_json::{Value, json};

use super::handlers_write::{actor, push_timeline, render, run, stamp};
use super::logic;
use super::repo;
use super::repo_write::{self as rw, WResult};
use crate::guard::AuthUser;
use crate::orders::{OrderActor, OrdersState};
use crate::tenant_middleware::TenantContext;

// ── POST /api/orders/{id}/staff-partial-return ──────────────────────

pub async fn staff_partial_return(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    a: Option<Extension<OrderActor>>,
    u: Option<Extension<AuthUser>>,
    Json(body): Json<Value>,
) -> Response {
    let act = actor(&a, &u);
    let path = format!("/api/orders/{id}/staff-partial-return");
    run(&state, &ctx, 201, &path, move |conn, tid| {
        Box::pin(async move {
            let o = logic::req_obj(&body)?.clone();
            let reason = logic::opt_string(&o, "reason")?;
            if reason.as_deref().map(|r| r.chars().count()).unwrap_or(0) > 500 {
                return Err(HttpError::bad_request(
                    "reason must be shorter than or equal to 500 characters",
                )
                .into());
            }
            let instant = logic::opt_bool(&o, "instantDelivery")?.unwrap_or(false);
            let items_v = o.get("items").cloned().unwrap_or(Value::Null);

            let row = rw::order_row(conn, &tid, &id).await?;
            let row = match row {
                Some(r) if !r.trashed => r,
                _ => return Err(HttpError::not_found("Order not found").into()),
            };
            if row.kind.as_deref() == Some("RETURN") {
                return Err(HttpError::bad_request(
                    "A partial return cannot be created from a Return Order.",
                )
                .into());
            }
            let status = row.status.clone().unwrap_or_default();
            if status != "Shipping" && status != "Partial" {
                let cur = if status.is_empty() { "unknown" } else { &status };
                return Err(HttpError::bad_request(format!(
                    "A partial return can only be created from an order in Shipping or Partial status (current: {cur})."
                ))
                .into());
            }
            if let Some(arr) = items_v.as_array()
                && arr.iter().any(logic::is_manual)
            {
                return Err(HttpError::bad_request(
                    "Manual items cannot be returned or exchanged.",
                )
                .into());
            }
            let items = rw::order_items(conn, &tid, &id).await?;
            let ordered = rw::ordered_map(&items);
            let lines = logic::validate_staff_partial(&items_v, &ordered)?;
            // Customized / manual original-line guards.
            for (pid, vid, _) in &lines {
                for it in &items {
                    let same = it.product_id.as_deref() == Some(pid.as_str())
                        && &it.variant_id == vid;
                    if same && logic::has_customization(it.customization.as_ref()) {
                        let name = it.product_name.clone().unwrap_or_else(|| pid.clone());
                        return Err(HttpError::bad_request(format!(
                            "\"{name}\" is a customized product and cannot be returned or exchanged."
                        ))
                        .into());
                    }
                }
            }
            // Eligibility: active FULL blocks; per-line left.
            let active = rw::active_returns(conn, &tid, &id).await?;
            if let Some(full) = active.iter().find(|r| r.typ == "FULL") {
                return Err(HttpError::bad_request(format!(
                    "Order already has an active return {}; close or cancel it first.",
                    full.display_id
                ))
                .into());
            }
            let mut returned: HashMap<String, i64> = HashMap::new();
            for r in &active {
                if let Some(arr) = r.items.as_array() {
                    for li in arr {
                        if let Some(pid) = li.get("productId").and_then(Value::as_str) {
                            let vid = li
                                .get("variantId")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            let q = li.get("quantity").and_then(Value::as_i64).unwrap_or(0);
                            *returned.entry(format!("{pid}::{vid}")).or_insert(0) += q;
                        }
                    }
                }
            }
            let total_ordered: i64 = ordered.values().sum();
            let total_returned: i64 = returned.values().sum();
            if total_ordered - total_returned <= 0 {
                return Err(HttpError::bad_request("Nothing left to return.").into());
            }
            for (pid, vid, qty) in &lines {
                let key = format!("{}::{}", pid, vid.clone().unwrap_or_default());
                let left = ordered.get(&key).copied().unwrap_or(0)
                    - returned.get(&key).copied().unwrap_or(0);
                if *qty > left {
                    let name = items
                        .iter()
                        .find(|i| i.product_id.as_deref() == Some(pid.as_str()))
                        .and_then(|i| i.product_name.clone())
                        .unwrap_or_else(|| pid.clone());
                    return Err(HttpError::bad_request(format!(
                        "Only {} left to return for {name}.",
                        left.max(0)
                    ))
                    .into());
                }
            }
            // Duplicate guard: same PARTIAL item set within 60s.
            let canon = |ls: &[(String, Option<String>, i64)]| {
                let mut v: Vec<String> = ls
                    .iter()
                    .map(|(p, v, q)| format!("{}::{}::{}", p, v.clone().unwrap_or_default(), q))
                    .collect();
                v.sort();
                v
            };
            let mine = canon(&lines);
            for r in &active {
                if r.typ == "PARTIAL" && r.created_recent {
                    let other: Vec<(String, Option<String>, i64)> = r
                        .items
                        .as_array()
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|li| {
                                    Some((
                                        li.get("productId")?.as_str()?.to_string(),
                                        li.get("variantId")
                                            .and_then(Value::as_str)
                                            .map(|s| s.to_string()),
                                        li.get("quantity")?.as_i64()?,
                                    ))
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    if canon(&other) == mine {
                        return Err(HttpError::conflict(format!(
                            "Duplicate return request — {} with the same items was created less than a minute ago.",
                            r.display_id
                        ))
                        .into());
                    }
                }
            }
            // Status-transition legs are seam-blocked before write.
            if instant || status == "Shipping" {
                let target = if instant { "Delivered" } else { "Partial" };
                if repo::status_by_name(conn, &tid, target).await?.is_none() {
                    return Err(HttpError::bad_request(
                        "Order status configuration is incomplete",
                    )
                    .into());
                }
                return Err(logic::seam(
                    "order-status transition side effects (stock verify/delivered effects, staff-event, SMS, journal, lifecycle, referral)",
                )
                .into());
            }
            let items_json = json!(lines
                .iter()
                .map(|(p, v, q)| json!({"productId":p,"variantId":v,"quantity":q}))
                .collect::<Vec<_>>());
            let reason_trim = reason
                .as_deref()
                .map(|r| r.trim().to_string())
                .filter(|r| !r.is_empty());
            let ret =
                rw::insert_return(conn, &tid, &id, &items_json, reason_trim.as_deref()).await?;
            let display = ret
                .get("displayId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let mut e = json!({"status":"Partial","oldStatus":"Partial",
                "timestamp":logic::now_iso(),
                "note":format!(
                  "Staff partial return {display} created — order stays Partial; dispatch unchanged.")});
            stamp(&mut e, &act.email);
            let timeline = push_timeline(&row.timeline, e);
            let order =
                rw::rewrite_order(conn, &tid, &id, &timeline, None).await?;
            Ok(json!({"return": ret, "order": order}))
        })
    })
    .await
}

// ── POST /api/orders/bulk/dispatch ──────────────────────────────────

pub async fn bulk_dispatch(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Json(body): Json<Value>,
) -> Response {
    let _ = (&state, &ctx);
    let path = "/api/orders/bulk/dispatch";
    let result: WResult<Value> = (|| {
        let o = logic::req_obj(&body)?;
        match o.get("ids") {
            Some(Value::Array(a)) if a.iter().all(|v| v.is_string()) => {}
            _ => {
                return Err(HttpError::bad_request("each value in ids must be a string").into());
            }
        }
        match o.get("courier") {
            Some(Value::String(_)) => {}
            _ => return Err(HttpError::bad_request("courier must be a string").into()),
        }
        Err(logic::seam("CourierManagerService.dispatch provider booking").into())
    })();
    render(result, 201, path)
}

// ── GET /api/orders/staff/list ──────────────────────────────────────

type StaffProfile = (String, Option<String>, Option<String>, Option<String>);

/// Node getStaff merge: active profiles holding a staff org
/// membership; unknown org roles / non-members never surface.
pub(super) fn merge_staff(
    profiles: &[StaffProfile],
    role_by_central_id: &HashMap<String, String>,
) -> Vec<Value> {
    profiles
        .iter()
        .filter_map(|(id, first, last, better_auth_id)| {
            let org_role = better_auth_id
                .as_deref()
                .and_then(|ba| role_by_central_id.get(ba))?;
            let role = crate::guard::map_org_role(org_role)?;
            Some(json!({
                "id": id,
                "firstName": first,
                "lastName": last,
                "role": role.as_str(),
            }))
        })
        .collect()
}

pub async fn staff_list(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
) -> Response {
    let path = "/api/orders/staff/list";
    // Node getStaff: centralAuth unconfigured = 503, exact message.
    if std::env::var("INTERNAL_SERVICE_SECRET")
        .map(|v| v.is_empty())
        .unwrap_or(true)
    {
        return render(
            Err(HttpError::new(503, "Central auth client is not configured").into()),
            200,
            path,
        );
    }
    // Org id = tenant id (guard/users precedent;
    // Node resolveTenantIdForOrg).
    let roles = match crate::users::member_roles(&ctx.tenant_id).await {
        Ok(r) => r,
        Err(e) => {
            let http = if e.0.status == 501 {
                HttpError::new(503, "Central auth client is not configured")
            } else {
                e.0
            };
            return render(Err(http.into()), 200, path);
        }
    };
    run(&state, &ctx, 200, path, move |conn, tid| {
        Box::pin(async move {
            // Node staffProfiles SQL verbatim.
            let profiles: Vec<StaffProfile> = sqlx::query_as(
                "SELECT u.id, u.\"firstName\", u.\"lastName\", \
                        u.\"betterAuthUserId\" \
                 FROM \"User\" u \
                 WHERE u.tenant_id = $1::uuid \
                   AND u.status = 'active'::\"UserStatus\" \
                 ORDER BY u.\"firstName\" ASC NULLS LAST, u.id ASC",
            )
            .bind(&tid)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok(Value::Array(merge_staff(&profiles, &roles)))
        })
    })
    .await
}

#[cfg(test)]
mod staff_tests {
    use super::merge_staff;
    use std::collections::HashMap;

    #[test]
    fn staff_merge_keeps_only_known_org_members() {
        let profiles = vec![
            (
                "p1".into(),
                Some("A".into()),
                Some("B".into()),
                Some("ba1".into()),
            ),
            ("p2".into(), Some("C".into()), None, Some("ba2".into())),
            ("p3".into(), Some("D".into()), None, None),
            ("p4".into(), Some("E".into()), None, Some("ba4".into())),
        ];
        let roles: HashMap<String, String> = [
            ("ba1".into(), "owner".into()),
            ("ba2".into(), "customer".into()),
            ("ba4".into(), "employee".into()),
        ]
        .into_iter()
        .collect();
        let out = merge_staff(&profiles, &roles);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0]["id"], "p1");
        assert_eq!(out[0]["role"], "superadmin");
        assert_eq!(out[0]["firstName"], "A");
        assert_eq!(out[1]["id"], "p4");
        assert_eq!(out[1]["role"], "employee");
        assert!(out[1]["lastName"].is_null());
    }
}
