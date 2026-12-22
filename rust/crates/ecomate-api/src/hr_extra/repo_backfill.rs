//! Order-staff-event backfill SQL (see repo.rs header).
use super::dto::*;
use super::repo::db_err;
use serde_json::{Value, json};
use sqlx::PgConnection;
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

fn gs<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

// ── Backfill ─────────────────────────────────────────────────

pub(super) async fn backfill(conn: &mut PgConnection, t: Uuid) -> Result<Value, ApiError> {
    let page_size = 500i64;
    let orders: Vec<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object('id',o.id,'timeline',o.timeline,
             'createdAt',to_char(o."createdAt",'YYYY-MM-DD HH24:MI:SS.MS')) AS j
           FROM "Order" o WHERE o.tenant_id=$1::uuid
             AND o.timeline <> '"[]"'::jsonb
           ORDER BY o.id ASC LIMIT $2"#,
    )
    .bind(t)
    .bind(page_size)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let orders: Vec<Value> = orders.into_iter().map(|r| r.0).collect();
    if orders.is_empty() {
        return Ok(json!({"scanned":0,"inserted":0,"lastOrderId":null,"hasMore":false}));
    }
    let order_ids: Vec<String> = orders
        .iter()
        .filter_map(|o| gs(o, "id").map(str::to_string))
        .collect();
    let existing: Vec<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object('orderId',e."orderId",'userId',e."userId",
             'action',e.action,'toStatus',e."toStatus") AS j
           FROM "OrderStaffEvent" e WHERE e.tenant_id=$1::uuid
             AND e."orderId"=ANY($2::text[])"#,
    )
    .bind(t)
    .bind(&order_ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let mut seen: HashSet<String> = existing
        .iter()
        .map(|(e,)| {
            format!(
                "{}|{}|{}|{}",
                gs(e, "orderId").unwrap_or(""),
                gs(e, "userId").unwrap_or(""),
                gs(e, "action").unwrap_or(""),
                gs(e, "toStatus").unwrap_or("")
            )
        })
        .collect();

    // Actor -> employee resolution (email / central id / employee id).
    let mut actors: Vec<String> = Vec::new();
    for o in &orders {
        if let Some(tl) = o.get("timeline").and_then(Value::as_array) {
            for entry in tl {
                if let Some(a) = entry.get("performedBy") {
                    let s = js_string(a);
                    if !s.is_empty() && !actors.contains(&s) {
                        actors.push(s);
                    }
                }
            }
        }
    }
    let mut by_actor: HashMap<String, String> = HashMap::new();
    if !actors.is_empty() {
        let by_central: Vec<(Value,)> = sqlx::query_as(
            r#"SELECT jsonb_build_object('id',e.id,
                 'betterAuthUserId',e."betterAuthUserId") AS j
               FROM "Employee" e WHERE e.tenant_id=$1::uuid
                 AND e."betterAuthUserId"=ANY($2::text[])"#,
        )
        .bind(t)
        .bind(&actors)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        let mut central_to_emp: HashMap<String, String> = HashMap::new();
        for (e,) in &by_central {
            if let (Some(c), Some(id)) = (gs(e, "betterAuthUserId"), gs(e, "id")) {
                central_to_emp.insert(c.to_string(), id.to_string());
                by_actor.insert(c.to_string(), id.to_string());
            }
        }
        let by_email: Vec<(Value,)> = sqlx::query_as(
            r#"SELECT jsonb_build_object('email',u.email,
                 'betterAuthUserId',u."betterAuthUserId") AS j
               FROM "User" u WHERE u.tenant_id=$1::uuid
                 AND u.email=ANY($2::text[])"#,
        )
        .bind(t)
        .bind(&actors)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        for (p,) in &by_email {
            if let (Some(email), Some(c)) = (gs(p, "email"), gs(p, "betterAuthUserId"))
                && let Some(emp) = central_to_emp.get(c)
            {
                by_actor.insert(email.to_string(), emp.clone());
            }
        }
        let by_id: Vec<(String,)> = sqlx::query_as(
            r#"SELECT e.id FROM "Employee" e WHERE e.tenant_id=$1::uuid
                 AND e.id=ANY($2::text[])"#,
        )
        .bind(t)
        .bind(&actors)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        for (id,) in by_id {
            by_actor.insert(id.clone(), id);
        }
    }

    let mut inserted = 0i64;
    for o in &orders {
        let oid = gs(o, "id").unwrap_or("");
        let created_wall = gs(o, "createdAt").unwrap_or("").to_string();
        let Some(tl) = o.get("timeline").and_then(Value::as_array) else {
            continue;
        };
        for entry in tl {
            let Some(actor_v) = entry.get("performedBy") else {
                continue;
            };
            if actor_v.is_null() || actor_v == &json!(false) || actor_v == &json!(0) {
                continue;
            }
            let actor = js_string(actor_v);
            if actor.is_empty() || NON_STAFF_ACTORS.contains(&actor.as_str()) {
                continue;
            }
            let status = entry.get("status").and_then(Value::as_str);
            let action = action_for_status(status);
            let key = format!("{oid}|{actor}|{action}|{}", status.unwrap_or(""));
            if !seen.insert(key) {
                continue;
            }
            let wall = entry
                .get("timestamp")
                .and_then(ts_wall)
                .unwrap_or_else(|| created_wall.clone());
            sqlx::query(
                r#"INSERT INTO "OrderStaffEvent"
                   (tenant_id,id,"orderId","employeeId","userId",action,
                    "fromStatus","toStatus",note,metadata,"createdAt")
                   VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,'{}'::jsonb,
                           $10::timestamp)"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(oid)
            .bind(by_actor.get(&actor))
            .bind(&actor)
            .bind(action)
            .bind(entry.get("oldStatus").and_then(Value::as_str))
            .bind(status)
            .bind(entry.get("note").and_then(Value::as_str))
            .bind(&wall)
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
            inserted += 1;
        }
    }
    let scanned = orders.len() as i64;
    Ok(json!({
        "scanned": scanned,
        "inserted": inserted,
        "lastOrderId": orders.last().and_then(|o| gs(o, "id")),
        "hasMore": scanned == page_size,
    }))
}

/// JS String(value) for timeline actor shapes.
fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => String::new(),
    }
}

/// Entry timestamp -> wall-clock text; None when unparseable.
fn ts_wall(v: &Value) -> Option<String> {
    let dt = match v {
        Value::String(s) => {
            time::OffsetDateTime::parse(s, &time::format_description::well_known::Rfc3339).ok()?
        }
        Value::Number(n) => {
            let ms = n.as_f64()? as i64;
            time::OffsetDateTime::from_unix_timestamp_nanos((ms as i128) * 1_000_000).ok()?
        }
        _ => return None,
    };
    Some(format!(
        "{} {:02}:{:02}:{:02}.{:03}",
        fmt_date(dt.date()),
        dt.hour(),
        dt.minute(),
        dt.second(),
        dt.millisecond()
    ))
}
