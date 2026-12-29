//! Order-create idempotency (Boss 2026-12-30, double-order fix).
//!
//! `POST /api/orders` previously ignored any client key: a
//! checkout retry, refresh, second tab or network retry created
//! a second order; only a frontend submitting guard stood in
//! the way. POS already had the pattern (`pos/sale.rs`:
//! advisory lock + replay on `Order."idempotencyKey"`); this is
//! the same mechanism for the native create path shared by
//! storefront, landing, manual/admin, inbox and API clients.
//!
//! Semantics:
//! - Key present (body `idempotencyKey` or `Idempotency-Key`
//!   header): tenant-scoped. The first submit creates the
//!   order; every later submit with the same key — sequential
//!   or concurrent — returns that same order, never a second
//!   one. Concurrent submits serialise on a transaction
//!   advisory lock, so the loser waits for the winner's commit
//!   and then replays it. The partial unique index from
//!   migration `20261230010000_order_idempotency_unique` is the
//!   database backstop.
//! - Key absent/empty: legacy behaviour, unchanged. Old
//!   clients, POS (its own endpoint), imports and exchanges
//!   are unaffected.
//! - A trashed order does not replay (POS parity): the key is
//!   free again, matching the partial unique index predicate.
//! - Same key with a different payload returns the original
//!   order. Clients mint one key per checkout attempt and
//!   reuse it only for retries of that attempt, so a payload
//!   change under one key means the first submit already
//!   landed and must win.

use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};

use super::create_write::persist;

/// Normalise a client-supplied key: trimmed, empty = absent
/// (legacy path), over-long or control characters = 400 so a
/// garbage key never silently disables dedupe.
pub(super) fn normalize_key(raw: Option<&str>) -> Result<Option<String>, HttpError> {
    let Some(key) = raw.map(str::trim).filter(|k| !k.is_empty()) else {
        return Ok(None);
    };
    if key.len() > 128 || key.chars().any(char::is_control) {
        return Err(HttpError::bad_request("Invalid idempotency key"));
    }
    Ok(Some(key.to_string()))
}

/// Replay lookup: the existing order for (tenant, key) in the
/// exact create-response shape, or None. Read-only; safe to run
/// before validation so a retry after a lost response returns
/// the order even if stock/coupon/blocked state has since
/// changed. The key is a client-minted capability (uuid per
/// checkout attempt), like the order viewToken it returns.
pub(super) async fn find_replay(
    conn: &mut PgConnection,
    tid: &str,
    key: &str,
) -> Result<Option<Value>, HttpError> {
    let row = sqlx::query(
        "SELECT o.id, o.\"displayId\", o.\"statusId\", o.subtotal::text AS subtotal, \
         o.\"shippingCharge\"::text AS shipping, o.discount::text AS discount, \
         o.\"discountType\", o.\"autoDiscount\"::text AS auto, o.total::text AS total, \
         o.\"paymentStatus\"::text AS ps, o.\"customerId\", o.\"guestName\", \
         o.\"guestPhone\", o.\"viewToken\" \
         FROM \"Order\" o WHERE o.tenant_id = $1::uuid \
           AND o.\"idempotencyKey\" = $2 AND o.\"trashedAt\" IS NULL LIMIT 1",
    )
    .bind(tid)
    .bind(key)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|_| HttpError::internal())?;
    let Some(row) = row else {
        return Ok(None);
    };
    let order_id: String = row.try_get("id").map_err(|_| HttpError::internal())?;
    let items = sqlx::query(
        "SELECT oi.id, oi.\"productId\", oi.\"variantId\", oi.\"comboId\", \
         oi.quantity::bigint AS quantity, oi.price::text AS price \
         FROM \"OrderItem\" oi WHERE oi.tenant_id = $1::uuid \
           AND oi.\"orderId\" = $2 ORDER BY oi.\"createdAt\" ASC, oi.id ASC",
    )
    .bind(tid)
    .bind(&order_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(|_| HttpError::internal())?;
    let items_json: Vec<Value> = items
        .iter()
        .map(|item| {
            let price = item
                .try_get::<String, _>("price")
                .ok()
                .and_then(|p| p.parse::<rust_decimal::Decimal>().ok())
                .map(persist);
            json!({
                "id": item.try_get::<String, _>("id").ok(),
                "productId": item.try_get::<Option<String>, _>("productId").ok().flatten(),
                "variantId": item.try_get::<Option<String>, _>("variantId").ok().flatten(),
                "comboId": item.try_get::<Option<String>, _>("comboId").ok().flatten(),
                "quantity": item.try_get::<i64, _>("quantity").ok(),
                "price": price,
            })
        })
        .collect();
    Ok(Some(json!({
        "id": order_id,
        "displayId": row.try_get::<String, _>("displayId").ok(),
        "statusId": row.try_get::<Option<String>, _>("statusId").ok().flatten(),
        "subtotal": row.try_get::<String, _>("subtotal").ok(),
        "shippingCharge": row.try_get::<String, _>("shipping").ok(),
        "discount": row.try_get::<String, _>("discount").ok(),
        "discountType": row.try_get::<Option<String>, _>("discountType").ok().flatten(),
        "autoDiscount": row.try_get::<String, _>("auto").ok(),
        "total": row.try_get::<String, _>("total").ok(),
        "paymentStatus": row.try_get::<Option<String>, _>("ps").ok().flatten(),
        "customerId": row.try_get::<Option<String>, _>("customerId").ok().flatten(),
        "guestName": row.try_get::<Option<String>, _>("guestName").ok().flatten(),
        "guestPhone": row.try_get::<Option<String>, _>("guestPhone").ok().flatten(),
        "viewToken": row.try_get::<Option<String>, _>("viewToken").ok().flatten(),
        "items": items_json,
        "idempotentReplay": true,
    })))
}

/// Take the per-(tenant, key) transaction advisory lock, then
/// replay-lookup. Must run inside the create transaction before
/// any write: a concurrent submit with the same key blocks here
/// until the winner commits, then sees and returns its order
/// instead of inserting a second one.
///
/// The lock name is deliberately the POS one
/// (`pos-sale-idem:{tenant}:{key}`): POS and native create share
/// the `Order."idempotencyKey"` namespace, so the same key on
/// both surfaces must serialise against each other too.
pub(super) async fn lock_and_find_replay(
    conn: &mut PgConnection,
    tid: &str,
    key: &str,
) -> Result<Option<Value>, HttpError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(format!("pos-sale-idem:{tid}:{key}"))
        .execute(&mut *conn)
        .await
        .map_err(|_| HttpError::internal())?;
    find_replay(conn, tid, key).await
}

#[cfg(test)]
mod tests {
    use super::normalize_key;

    #[test]
    #[allow(clippy::expect_used)]
    fn key_normalisation_contract() {
        assert_eq!(normalize_key(None).expect("none"), None);
        assert_eq!(normalize_key(Some("")).expect("empty"), None);
        assert_eq!(normalize_key(Some("   ")).expect("blank"), None);
        assert_eq!(
            normalize_key(Some("  abc-123  ")).expect("trim"),
            Some("abc-123".to_string())
        );
        assert!(normalize_key(Some(&"x".repeat(129))).is_err());
        assert!(normalize_key(Some("a\nb")).is_err());
    }
}
