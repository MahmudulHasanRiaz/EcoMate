//! Collect helpers: address fingerprint (Node
//! customer-address.util) + customerSummary aggregates.

use ecomate_domain::orders::phone_variants;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::PgConnection;

use super::handlers::ApiErr;
use super::handlers_collect::{R, q1, s};
use super::repo;

/// Node addressFingerprint (customer-address.util): normalize
/// parts (Bengali digits, aliases, noise words), sha256 join.
fn normalize_part(value: &str) -> String {
    let folded: String = value
        .chars()
        .map(|c| match c {
            '০'..='৯' => char::from_digit(c as u32 - '০' as u32, 10).unwrap_or(c),
            _ => c,
        })
        .collect();
    let mut v = folded.to_lowercase();
    v = v.replace('&', " and ");
    for (phrase, repl) in [
        ("post code", "postcode"),
        ("postal code", "postcode"),
        ("zip code", "postcode"),
        ("house hold", "house"),
        ("flat no", "house"),
        ("apartment no", "house"),
    ] {
        v = v.replace(phrase, repl);
    }
    let cleaned: String = v
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c.is_whitespace() {
                c
            } else {
                ' '
            }
        })
        .collect();
    cleaned
        .split_whitespace()
        .map(|t| match t {
            "rd" | "road" => "road",
            "str" | "street" => "street",
            "ave" | "avenue" => "avenue",
            "blvd" | "boulevard" => "boulevard",
            "upazila" | "upazila_new" | "thana" => "thana",
            "ps" | "postcode" | "post" | "postal" | "zip" | "zipcode" => "postcode",
            "house" | "flat" | "apartment" | "apt" | "bhawan" => "house",
            other => other,
        })
        .filter(|t| !matches!(*t, "the" | "of" | "at"))
        .collect::<Vec<_>>()
        .join(" ")
}
pub(super) fn address_fingerprint(name: &str, phone: &str, line: &str) -> String {
    let canonical = [
        normalize_part(name),
        normalize_part(phone),
        normalize_part(line),
        String::new(),
        String::new(),
        String::new(),
        String::new(),
        "bangladesh".to_string(),
    ]
    .join("|");
    Sha256::digest(canonical.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Node customerSummary shape (profile + order aggregates).
pub(super) async fn customer_summary(
    conn: &mut PgConnection,
    tid: &str,
    profile: &Value,
) -> R<Value> {
    let pid = s(profile, "id").unwrap_or_default();
    let phone = s(profile, "phone").unwrap_or_default();
    let variants = phone_variants(&phone);
    let grouped: Vec<(String, i64, Option<String>)> = sqlx::query_as(
        "SELECT o.\"statusId\", count(*)::bigint, \
         (SELECT st.name FROM \"OrderStatus\" st WHERE st.tenant_id = $1::uuid \
          AND st.id = o.\"statusId\") \
         FROM \"Order\" o WHERE o.tenant_id = $1::uuid AND (o.\"customerId\" = $2 \
          OR o.\"customerPhone\" = ANY($3::text[]) OR o.\"guestPhone\" = ANY($3::text[]) \
          OR o.\"secondaryPhone\" = ANY($3::text[])) GROUP BY o.\"statusId\"",
    )
    .bind(tid)
    .bind(&pid)
    .bind(&variants)
    .fetch_all(&mut *conn)
    .await
    .map_err(|e| ApiErr(repo::db_err(e)))?;
    let mut by_status = serde_json::Map::new();
    let mut total_orders = 0i64;
    for (_, count, name) in &grouped {
        let key = name.clone().unwrap_or_else(|| "Unknown".into());
        let cur = by_status.get(&key).and_then(Value::as_i64).unwrap_or(0);
        by_status.insert(key, json!(cur + count));
        total_orders += count;
    }
    let sum_of = |names: &[&str]| -> i64 {
        names
            .iter()
            .map(|n| by_status.get(*n).and_then(Value::as_i64).unwrap_or(0))
            .sum()
    };
    let delivered = sum_of(&["Delivered"]);
    let returned = sum_of(&["Returned", "Cancelled", "Damaged"]);
    let ratio = |n: i64| -> Value {
        if total_orders > 0 {
            json!(((n as f64 / total_orders as f64) * 10000.0).round() / 10000.0)
        } else {
            Value::Null
        }
    };
    let recent: Vec<Value> = {
        let rows = sqlx::query(
            "SELECT jsonb_build_object('id',o.id,'displayId',o.\"displayId\",\
             'total',o.total::text,'paymentStatus',o.\"paymentStatus\"::text,\
             'status',COALESCE(st.name,'Unknown'),'createdAt',o.\"createdAt\",\
             'shippingAddress',o.\"shippingAddress\",\
             'dispatches',COALESCE((SELECT jsonb_agg(jsonb_build_object(\
               'id',d.id,'courier',d.courier::text,'trackingCode',d.\"trackingCode\",\
               'trackingUrl',d.\"trackingUrl\",'status',d.status::text,\
               'courierStatus',d.\"courierStatus\",'createdAt',d.\"createdAt\") \
               ORDER BY d.\"createdAt\" DESC, d.id DESC) \
               FROM \"Dispatch\" d WHERE d.tenant_id = $1::uuid \
               AND d.\"orderId\" = o.id),'[]'::jsonb)) AS j \
             FROM \"Order\" o LEFT JOIN \"OrderStatus\" st \
             ON st.tenant_id = $1::uuid AND st.id = o.\"statusId\" \
             WHERE o.tenant_id = $1::uuid AND (o.\"customerId\" = $2 \
              OR o.\"customerPhone\" = ANY($3::text[]) \
              OR o.\"guestPhone\" = ANY($3::text[]) \
              OR o.\"secondaryPhone\" = ANY($3::text[])) \
             ORDER BY o.\"createdAt\" DESC, o.id DESC LIMIT 10",
        )
        .bind(tid)
        .bind(&pid)
        .bind(&variants)
        .fetch_all(&mut *conn)
        .await
        .map_err(|e| ApiErr(repo::db_err(e)))?;
        use sqlx::Row;
        rows.iter().map(|r| r.get::<Value, _>("j")).collect()
    };
    let address_row = q1(
        conn,
        "SELECT jsonb_build_object('addressLine',a.\"addressLine\",'area',a.area,\
         'thana',a.thana,'district',a.district) AS j FROM \"CustomerAddress\" a \
         WHERE a.tenant_id = $1::uuid AND a.\"customerProfileId\" = $2 \
         ORDER BY a.\"isDefault\" DESC, a.\"createdAt\" DESC, a.id DESC LIMIT 1",
        &[Some(tid.into()), Some(pid.clone())],
    )
    .await?;
    let format_addr = |parts: Vec<Option<String>>| -> Value {
        let joined = parts
            .into_iter()
            .flatten()
            .filter(|p| !p.is_empty())
            .collect::<Vec<_>>()
            .join(", ");
        if joined.is_empty() {
            Value::Null
        } else {
            json!(joined)
        }
    };
    let address = match &address_row {
        Some(a) => format_addr(vec![
            s(a, "addressLine"),
            s(a, "area"),
            s(a, "thana"),
            s(a, "district"),
        ]),
        None => {
            let ship = recent
                .first()
                .map(|r| r["shippingAddress"].clone())
                .unwrap_or(Value::Null);
            format_addr(vec![
                s(&ship, "address").or_else(|| s(&ship, "addressLine")),
                s(&ship, "area"),
                s(&ship, "thana"),
                s(&ship, "district"),
                s(&ship, "city"),
            ])
        }
    };
    let spent: Option<(Option<String>, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT sum(o.total)::text, min(o.\"createdAt\")::text, max(o.\"createdAt\")::text \
         FROM \"Order\" o WHERE o.tenant_id = $1::uuid AND (o.\"customerId\" = $2 \
          OR o.\"customerPhone\" = ANY($3::text[]) OR o.\"guestPhone\" = ANY($3::text[]) \
          OR o.\"secondaryPhone\" = ANY($3::text[]))",
    )
    .bind(tid)
    .bind(&pid)
    .bind(&variants)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|e| ApiErr(repo::db_err(e)))?;
    let range: Option<(Option<String>, Option<String>, i64)> = sqlx::query_as(
        "SELECT min(c.\"createdAt\")::text, max(c.\"createdAt\")::text, count(*)::bigint \
         FROM \"InboxConversation\" c WHERE c.tenant_id = $1::uuid AND c.\"customerId\" = $2",
    )
    .bind(tid)
    .bind(&pid)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|e| ApiErr(repo::db_err(e)))?;
    let (total_spent, first_order, last_order) = spent.unwrap_or((None, None, None));
    let (first_seen, last_seen, total_convs) = range.unwrap_or((None, None, 0));
    let recent_out: Vec<Value> = recent
        .iter()
        .map(|r| {
            json!({
                "id": r["id"], "displayId": r["displayId"], "total": r["total"],
                "paymentStatus": r["paymentStatus"], "status": r["status"],
                "createdAt": r["createdAt"],
                "dispatches": r["dispatches"],
            })
        })
        .collect();
    // Linked phones + saved shipping addresses (multiple names /
    // phones / addresses the checkout picker offers). Default
    // first, then newest.
    let phones: Vec<Value> = {
        let rows = sqlx::query(
            "SELECT jsonb_build_object('phone',ph.phone,'source',ph.source) AS j \
             FROM \"CustomerPhone\" ph WHERE ph.tenant_id = $1::uuid \
             AND ph.\"customerProfileId\" = $2 \
             ORDER BY (ph.source = 'primary') DESC, ph.\"createdAt\" ASC",
        )
        .bind(tid)
        .bind(&pid)
        .fetch_all(&mut *conn)
        .await
        .map_err(|e| ApiErr(repo::db_err(e)))?;
        use sqlx::Row;
        rows.iter().map(|r| r.get::<Value, _>("j")).collect()
    };
    let addresses: Vec<Value> = {
        let rows = sqlx::query(
            "SELECT jsonb_build_object('id',a.id,'fullName',a.\"fullName\",\
             'phone',a.phone,'addressLine',a.\"addressLine\",'area',a.area,\
             'thana',a.thana,'district',a.district,'isDefault',a.\"isDefault\") AS j \
             FROM \"CustomerAddress\" a WHERE a.tenant_id = $1::uuid \
             AND a.\"customerProfileId\" = $2 AND a.type::text = 'SHIPPING' \
             ORDER BY a.\"isDefault\" DESC, a.\"updatedAt\" DESC, a.id DESC LIMIT 20",
        )
        .bind(tid)
        .bind(&pid)
        .fetch_all(&mut *conn)
        .await
        .map_err(|e| ApiErr(repo::db_err(e)))?;
        use sqlx::Row;
        rows.iter().map(|r| r.get::<Value, _>("j")).collect()
    };
    // Distinct names this customer has ordered / received under:
    // profile name first, then address-book recipient names.
    let mut names: Vec<Value> = vec![];
    let mut push_name = |raw: Option<&str>| {
        if let Some(n) = raw.map(str::trim).filter(|n| !n.is_empty())
            && !names.iter().any(|v| v.as_str() == Some(n))
        {
            names.push(json!(n));
        }
    };
    push_name(s(profile, "name").as_deref());
    for a in &addresses {
        push_name(a["fullName"].as_str());
    }
    // Success ratio = delivered / (delivered + returned-cancelled-
    // failed): pending orders must not drag it down. Null when no
    // order has reached a final outcome yet.
    let success_ratio = if delivered + returned > 0 {
        json!(((delivered as f64 / (delivered + returned) as f64) * 10000.0).round() / 10000.0)
    } else {
        Value::Null
    };
    Ok(json!({
        "matched": true,
        "customer": profile,
        "totalOrders": total_orders,
        "byStatus": Value::Object(by_status),
        "delivered": delivered,
        "deliveredRatio": ratio(delivered),
        "returnedCancelledFailed": returned,
        "returnedCancelledFailedRatio": ratio(returned),
        "successRatio": success_ratio,
        "phones": phones,
        "addresses": addresses,
        "names": names,
        "recentOrders": recent_out,
        "email": profile["email"],
        "dateOfBirth": profile["dateOfBirth"],
        "company": profile["company"],
        "address": address,
        "firstOrderAt": first_order,
        "lastOrderAt": last_order,
        "totalSpent": total_spent.unwrap_or_else(|| "0".into()),
        "firstSeenAt": first_seen,
        "lastSeenAt": last_seen,
        "totalConversations": total_convs,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprint_aliases_match() {
        let a = address_fingerprint("Abdul Karim", "+8801712345678", "House 5, Rd 7");
        let b = address_fingerprint("abdul karim", "+8801712345678", "house 5 road 7");
        assert_eq!(a, b);
        let c = address_fingerprint("Abdul Karim", "+8801712345678", "House 6, Rd 7");
        assert_ne!(a, c);
    }
}
