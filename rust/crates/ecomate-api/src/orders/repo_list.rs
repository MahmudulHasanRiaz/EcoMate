//! GET /api/orders list leg (Node findAll): WHERE builder,
//! full list-row JSON, transformOrder legs, meta/statusCounts.
//! Split from repo.rs (600-line module rule).

use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use sqlx::PgConnection;

use super::dto::OrdersListPlan;

fn escape_like(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

/// Node listWhere (orders-drizzle.repository.ts): $1 = tenant id,
/// filter values bound from $2 as text. `include_status=false`
/// drops the statusId predicate (statusCounts stats leg).
pub(super) fn list_where(plan: &OrdersListPlan, include_status: bool) -> (String, Vec<String>) {
    let mut params: Vec<String> = Vec::new();
    let bind = |params: &mut Vec<String>, v: &str| {
        params.push(v.to_string());
        format!("${}", params.len() + 1)
    };
    let mut w = vec!["o.tenant_id = $1::uuid".to_string()];
    match plan.trashed {
        "only" => w.push("o.\"trashedAt\" IS NOT NULL".into()),
        "live" => w.push("o.\"trashedAt\" IS NULL".into()),
        _ => {}
    }
    match &plan.kind {
        Some(k) => {
            let p = bind(&mut params, k);
            w.push(format!("o.kind = {p}::\"OrderKind\""));
        }
        None => w.push("o.kind <> 'RETURN'::\"OrderKind\"".into()),
    }
    if let Some(scope) = &plan.exchange_scope {
        let p = bind(&mut params, scope);
        w.push(format!("o.\"exchangeScope\" = {p}"));
    }
    if let Some(search) = &plan.search {
        let q = search.trim();
        if !q.is_empty() {
            let p = bind(&mut params, &format!("%{}%", escape_like(q)));
            let like = |col: &str| format!("{col} ILIKE {p} ESCAPE '\\'");
            let mut ors = vec![
                like("o.\"displayId\""),
                like("o.\"courierConsignmentId\""),
                like("o.\"courierTrackingCode\""),
                like("o.\"guestName\""),
                like("o.\"customerFirstName\""),
                like("o.\"customerLastName\""),
                format!(
                    "EXISTS (SELECT 1 FROM \"CustomerProfile\" c \
                     WHERE c.tenant_id = $1::uuid AND c.id = o.\"customerId\" \
                     AND {})",
                    like("c.name")
                ),
                format!(
                    "EXISTS (SELECT 1 FROM \"OrderItem\" i \
                     LEFT JOIN \"ProductVariant\" v \
                       ON v.tenant_id = $1::uuid AND v.id = i.\"variantId\" \
                     LEFT JOIN \"Product\" pr \
                       ON pr.tenant_id = $1::uuid AND pr.id = i.\"productId\" \
                     WHERE i.tenant_id = $1::uuid AND i.\"orderId\" = o.id \
                     AND ({} OR {}))",
                    like("v.sku"),
                    like("pr.sku")
                ),
            ];
            let digits: String = q.chars().filter(|c| c.is_ascii_digit()).collect();
            if digits.len() >= 3 {
                let core = digits.strip_prefix('0').unwrap_or(&digits);
                let dp = bind(&mut params, &format!("%{}%", escape_like(core)));
                ors.push(format!("o.\"guestPhone\" LIKE {dp} ESCAPE '\\'"));
                ors.push(format!("o.\"customerPhone\" LIKE {dp} ESCAPE '\\'"));
            }
            w.push(format!("({})", ors.join(" OR ")));
        }
    }
    if include_status && let Some(s) = &plan.status_id {
        let p = bind(&mut params, s);
        w.push(format!("o.\"statusId\" = {p}"));
    }
    if let Some(s) = &plan.payment_status {
        let p = bind(&mut params, s);
        w.push(format!("o.\"paymentStatus\" = {p}::\"PaymentStatus\""));
    }
    if let Some(s) = &plan.courier {
        let p = bind(&mut params, s);
        w.push(format!("o.\"courierService\" = {p}::\"CourierService\""));
    }
    match &plan.store_id {
        Some(None) => w.push("o.\"storeId\" IS NULL".into()),
        Some(Some(s)) => {
            let p = bind(&mut params, s);
            w.push(format!("o.\"storeId\" = {p}"));
        }
        None => {}
    }
    if plan.canonical_channels {
        if let Some(s) = &plan.sales_channel_type
            && (s == "ONLINE" || s == "OFFLINE")
        {
            let p = bind(&mut params, s);
            w.push(format!(
                "o.\"salesChannelType\" = {p}::\"SalesChannelType\""
            ));
        }
        if let Some(s) = &plan.showroom_id {
            let p = bind(&mut params, s);
            w.push(format!("o.\"showroomId\" = {p}"));
        }
        if let Some(s) = &plan.marketing_channel {
            let p = bind(&mut params, s);
            w.push(format!(
                "o.\"marketingChannel\" = {p}::\"MarketingChannel\""
            ));
        }
    } else {
        // P8-preview approximations (flag off = live behaviour).
        match plan.sales_channel_type.as_deref() {
            Some("ONLINE") => w.push("o.\"salesChannel\" = 'WEBSITE'::\"SalesChannel\"".into()),
            Some("OFFLINE") => w.push("o.\"salesChannel\" <> 'WEBSITE'::\"SalesChannel\"".into()),
            _ => {}
        }
        if let Some(s) = &plan.marketing_channel {
            let p = bind(&mut params, s);
            w.push(format!("o.\"sourcePlatform\" = {p}"));
        }
    }
    match &plan.assigned_to_id {
        Some(None) => w.push("o.\"assignedToId\" IS NULL".into()),
        Some(Some(s)) => {
            let p = bind(&mut params, s);
            w.push(format!("o.\"assignedToId\" = {p}"));
        }
        None => {}
    }
    if let Some(s) = &plan.date_from {
        let p = bind(&mut params, s);
        w.push(format!("o.\"createdAt\" >= {p}::timestamptz"));
    }
    // Phase 7 source-website filter (plan carries it only
    // when the flag is on; dark SQL never names the column).
    if let Some(id) = &plan.website_id {
        let p = bind(&mut params, &id.to_string());
        w.push(format!("o.website_id = {p}::uuid"));
    }
    if let Some(s) = &plan.date_to {
        let p = bind(&mut params, s);
        w.push(format!("o.\"createdAt\" <= {p}::timestamptz"));
    }
    (w.join(" AND "), params)
}

const TS: &str = "'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'";

/// List row JSON (Node ORDER_SPEC scalars + status/assignee/
/// items/payments/dispatches/editLock/counts legs). Split into
/// two merged objects: Postgres caps function arguments at 100,
/// and 64 key/value pairs in one call is 128 arguments — the
/// query fails at plan time ("cannot pass more than 100
/// arguments to a function") for every tenant.
pub(super) fn list_row_json(website_fields: bool) -> String {
    // Phase 7: source-website identity for list badge +
    // invoice/packing snapshot. Flag off = byte-identical
    // legacy row (pre-DDL safe); flag on adds a third merged
    // chunk (arg-cap safe).
    let website_chunk = if website_fields {
        " || jsonb_build_object(\
          'websiteId', o.website_id, \
          'websiteNameSnapshot', o.website_name_snapshot, \
          'websiteLogoSnapshot', o.website_logo_snapshot)"
    } else {
        ""
    };
    format!(
        r#"(jsonb_build_object(
          'id', o.id, 'displayId', o."displayId",
          'kind', o.kind::text, 'exchangeScope', o."exchangeScope",
          'returnOfOrderId', o."returnOfOrderId",
          'exchangeOfOrderId', o."exchangeOfOrderId",
          'returnedAt', to_char(o."returnedAt" AT TIME ZONE 'UTC', {TS}),
          'stockRestored', o."stockRestored",
          'customerId', o."customerId", 'statusId', o."statusId",
          'status', CASE WHEN st.id IS NULL THEN NULL ELSE
            jsonb_build_object('id', st.id, 'name', st.name,
              'color', st.color, 'isInitial', st."isInitial",
              'isFinal', st."isFinal", 'sortOrder', st."sortOrder",
              'nextStatuses', COALESCE(st."nextStatuses", '[]'::jsonb)) END,
          'subtotal', o.subtotal::text,
          'shippingCharge', o."shippingCharge"::text,
          'discount', o.discount::text, 'discountType', o."discountType",
          'autoDiscount', o."autoDiscount"::text,
          'autoDiscountBreakdown', o."autoDiscountBreakdown",
          'total', o.total::text,
          'shippingAddress', o."shippingAddress",
          'billingAddress', o."billingAddress",
          'customerNotes', o."customerNotes",
          'officeNotes', o."officeNotes",
          'courierService', o."courierService"::text,
          'courierConsignmentId', o."courierConsignmentId",
          'courierTrackingCode', o."courierTrackingCode",
          'courierStatus', o."courierStatus",
          'assignedToId', o."assignedToId",
          'assignedAt', to_char(o."assignedAt" AT TIME ZONE 'UTC', {TS}),
          'assignee', CASE WHEN u.id IS NULL THEN NULL ELSE
            jsonb_build_object('id', u.id, 'firstName', u."firstName",
              'lastName', u."lastName") END,
          'timeline', o.timeline,
          'createdAt', to_char(o."createdAt" AT TIME ZONE 'UTC', {TS}),
          'updatedAt', to_char(o."updatedAt" AT TIME ZONE 'UTC', {TS}),
          'guestName', o."guestName", 'guestPhone', o."guestPhone",
          'secondaryPhone', o."secondaryPhone",
          'customerEmail', o."customerEmail",
          'customerPhone', o."customerPhone",
          'customerFirstName', o."customerFirstName",
          'customerLastName', o."customerLastName",
          'customerCity', o."customerCity",
          'customerState', o."customerState",
          'customerZip', o."customerZip",
          'customerCountry', o."customerCountry"
          ) || jsonb_build_object(
          'paymentOptionType', o."paymentOptionType"::text,
          'paymentStatus', o."paymentStatus"::text,
          'partialAmount', o."partialAmount"::text,
          'viewToken', o."viewToken",
          'shippingCost', o."shippingCost"::text,
          'shippingCostSource', o."shippingCostSource",
          'trashedAt', to_char(o."trashedAt" AT TIME ZONE 'UTC', {TS}),
          'source', o.source::text,
          'salesChannel', o."salesChannel"::text,
          'sourcePlatform', o."sourcePlatform",
          'storeId', o."storeId", 'externalOrderId', o."externalOrderId",
          'showroomId', o."showroomId",
          'salesChannelType', o."salesChannelType"::text,
          'marketingChannel', o."marketingChannel"::text,
          'activeReturnCount', (SELECT count(*) FROM "Return" r
            WHERE r.tenant_id = $1::uuid AND r."orderId" = o.id
              AND r.status <> 'CLOSED'::"ReturnStatus"),
          'activeExchangeCount', (SELECT count(*) FROM "Order" xo
            WHERE xo.tenant_id = $1::uuid
              AND xo."exchangeOfOrderId" = o.id
              AND xo."trashedAt" IS NULL),
          'editLock', CASE WHEN el.id IS NULL THEN NULL ELSE
            jsonb_build_object('orderId', el."orderId",
              'userId', el."userId",
              'userName', CASE WHEN lu.id IS NULL THEN NULL ELSE
                NULLIF(trim(coalesce(lu."firstName",'') || ' ' ||
                  coalesce(lu."lastName",'')), '') END,
              'acquiredAt', to_char(el."acquiredAt" AT TIME ZONE 'UTC', {TS}),
              'expiresAt', to_char(el."expiresAt" AT TIME ZONE 'UTC', {TS}))
            END,
          'items', COALESCE((SELECT jsonb_agg(jsonb_build_object(
              'id', i.id, 'orderId', i."orderId",
              'productId', i."productId", 'variantId', i."variantId",
              'comboId', i."comboId", 'quantity', i.quantity,
              'price', i.price::text, 'isManual', i."isManual",
              'manualName', i."manualName",
              'skuSnapshot', i."skuSnapshot",
              'customization', i.customization,
              'addonAmount', i."addonAmount"::text,
              'product', CASE WHEN p.id IS NULL THEN NULL ELSE
                jsonb_build_object('id', p.id, 'name', p.name,
                  'slug', p.slug, 'sku', p.sku, 'images', p.images) END,
              'variant', CASE WHEN v.id IS NULL THEN NULL ELSE
                jsonb_build_object('id', v.id, 'sku', v.sku,
                  'attributeValues', COALESCE((SELECT jsonb_agg(
                      jsonb_build_object('attributeValue',
                        CASE WHEN av.id IS NULL THEN NULL ELSE
                          jsonb_build_object('id', av.id, 'value', av.value)
                        END)
                      ORDER BY av."attributeId", av."sortOrder", pvav.id)
                    FROM "ProductVariantAttributeValue" pvav
                    LEFT JOIN "AttributeValue" av
                      ON av.id = pvav."attributeValueId"
                     AND av.tenant_id = v.tenant_id
                    WHERE pvav.tenant_id = v.tenant_id
                      AND pvav."variantId" = v.id), '[]'::jsonb)) END)
              ORDER BY i."createdAt", i.id)
            FROM "OrderItem" i
            LEFT JOIN "Product" p
              ON p.tenant_id = i.tenant_id AND p.id = i."productId"
            LEFT JOIN "ProductVariant" v
              ON v.tenant_id = i.tenant_id AND v.id = i."variantId"
            WHERE i.tenant_id = o.tenant_id AND i."orderId" = o.id),
            '[]'::jsonb),
          'payments', COALESCE((SELECT jsonb_agg(jsonb_build_object(
              'id', pay.id, 'orderId', pay."orderId",
              'gatewayCode', pay."gatewayCode",
              'amount', pay.amount::text, 'status', pay.status::text,
              'transactionId', pay."transactionId",
              'recordedBy', pay."recordedBy",
              'recordedAt', to_char(pay."recordedAt" AT TIME ZONE 'UTC', {TS}),
              'createdAt', to_char(pay."createdAt" AT TIME ZONE 'UTC', {TS}))
              ORDER BY pay."createdAt", pay.id)
            FROM "Payment" pay
            WHERE pay.tenant_id = o.tenant_id AND pay."orderId" = o.id),
            '[]'::jsonb),
          'dispatches', COALESCE((SELECT jsonb_agg(jsonb_build_object(
              'id', d.id, 'orderId', d."orderId",
              'courier', d.courier::text,
              'consignmentId', d."consignmentId",
              'trackingCode', d."trackingCode",
              'trackingUrl', d."trackingUrl",
              'status', d.status::text, 'notes', d.notes,
              'productMapping', d."productMapping",
              'createdAt', to_char(d."createdAt" AT TIME ZONE 'UTC', {TS}),
              'updatedAt', to_char(d."updatedAt" AT TIME ZONE 'UTC', {TS}))
              ORDER BY d."createdAt" DESC, d.id DESC)
            FROM "Dispatch" d
            WHERE d.tenant_id = o.tenant_id AND d."orderId" = o.id),
            '[]'::jsonb)
        ){website_chunk})"#
    )
}

/// Node transformOrder legs the list needs: snapshot customer,
/// normalized shippingAddress, timeline array, editLock expiry,
/// badge flags, trackingUrl from first dispatch (stored only —
/// provider URL building is not fabricated here).
pub(super) fn transform_list_row(mut row: Value, now_iso: &str) -> Value {
    let Some(o) = row.as_object_mut() else {
        return row;
    };
    let s = |o: &serde_json::Map<String, Value>, k: &str| {
        o.get(k)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    let (first, last) = (s(o, "customerFirstName"), s(o, "customerLastName"));
    let full = [first.as_str(), last.as_str()]
        .into_iter()
        .filter(|v| !v.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let name = if full.is_empty() {
        s(o, "guestName")
    } else {
        full
    };
    let phone = {
        let p = s(o, "customerPhone");
        if p.is_empty() { s(o, "guestPhone") } else { p }
    };
    let email = s(o, "customerEmail");
    let customer = if name.is_empty() && phone.is_empty() && email.is_empty() {
        Value::Null
    } else {
        json!({
            "id": o.get("customerId").cloned().unwrap_or(Value::Null),
            "name": name, "email": email, "phone": phone,
            "firstName": first, "lastName": last, "phoneNumber": phone,
        })
    };
    o.insert("customer".into(), customer);
    if let Some(sa) = o.get("shippingAddress").cloned()
        && let Some(mut addr) = sa.as_object().cloned()
    {
        let get = |addr: &serde_json::Map<String, Value>, k: &str| {
            addr.get(k)
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .map(str::to_string)
        };
        let address = get(&addr, "address")
            .or_else(|| get(&addr, "addressLine"))
            .unwrap_or_default();
        let city = get(&addr, "city")
            .or_else(|| get(&addr, "thana"))
            .unwrap_or_default();
        let zone = get(&addr, "zone")
            .or_else(|| get(&addr, "district"))
            .unwrap_or_default();
        addr.insert("address".into(), json!(address));
        addr.insert("city".into(), json!(city));
        addr.insert("zone".into(), json!(zone));
        o.insert("shippingAddress".into(), Value::Object(addr));
    }
    if !o.get("timeline").map(Value::is_array).unwrap_or(false) {
        o.insert("timeline".into(), json!([]));
    }
    let lock_live = o
        .get("editLock")
        .and_then(|l| l.get("expiresAt"))
        .and_then(Value::as_str)
        .map(|exp| exp > now_iso)
        .unwrap_or(false);
    if !lock_live {
        o.insert("editLock".into(), Value::Null);
    }
    for (count, flag) in [
        ("activeReturnCount", "hasActiveReturn"),
        ("activeExchangeCount", "hasActiveExchange"),
    ] {
        let n = o.get(count).and_then(Value::as_i64).unwrap_or(0);
        o.insert(flag.into(), json!(n > 0));
    }
    let tracking = o
        .get("dispatches")
        .and_then(Value::as_array)
        .and_then(|d| d.first())
        .and_then(|d| d.get("trackingUrl"))
        .cloned()
        .unwrap_or(Value::Null);
    o.insert("trackingUrl".into(), tracking);
    row
}

/// GET /api/orders — Node findAll: {data, meta{total,page,
/// perPage,totalPages,statusCounts}}.
pub async fn list_orders_page(
    conn: &mut PgConnection,
    tenant_id: &str,
    plan: &OrdersListPlan,
) -> Result<Value, HttpError> {
    let db_err = |e: sqlx::Error| {
        tracing::error!(error = %e, "orders list query failed");
        HttpError::internal()
    };
    let (where_sql, params) = list_where(plan, true);
    let dir = if plan.sort_asc { "ASC" } else { "DESC" };
    let nulls = if plan.sort_asc {
        "NULLS LAST"
    } else {
        "NULLS FIRST"
    };
    let limit_ph = format!("${}", params.len() + 2);
    let offset_ph = format!("${}", params.len() + 3);
    let sql = format!(
        "SELECT {} AS j FROM \"Order\" o \
         LEFT JOIN \"OrderStatus\" st \
           ON st.tenant_id = $1::uuid AND st.id = o.\"statusId\" \
         LEFT JOIN \"User\" u \
           ON u.tenant_id = $1::uuid AND u.id = o.\"assignedToId\" \
         LEFT JOIN \"OrderEditLock\" el \
           ON el.tenant_id = $1::uuid AND el.\"orderId\" = o.id \
         LEFT JOIN \"User\" lu \
           ON lu.tenant_id = $1::uuid AND lu.id = el.\"userId\" \
         WHERE {where_sql} \
         ORDER BY o.\"{}\" {dir} {nulls}, o.id ASC \
         LIMIT {limit_ph} OFFSET {offset_ph}",
        list_row_json(plan.website_fields),
        plan.sort_field,
    );
    let mut q = sqlx::query_scalar::<_, Value>(sqlx::AssertSqlSafe(sql.as_str())).bind(tenant_id);
    for p in &params {
        q = q.bind(p);
    }
    let rows: Vec<Value> = q
        .bind(plan.per_page)
        .bind((plan.page - 1) * plan.per_page)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;

    let mut q = sqlx::query_scalar::<_, i64>(sqlx::AssertSqlSafe(format!(
        "SELECT count(*) FROM \"Order\" o WHERE {where_sql}"
    )))
    .bind(tenant_id);
    for p in &params {
        q = q.bind(p);
    }
    let total: i64 = q.fetch_one(&mut *conn).await.map_err(db_err)?;

    let (stats_where, stats_params) = list_where(plan, false);
    let mut q = sqlx::query_as::<_, (Option<String>, i64)>(sqlx::AssertSqlSafe(format!(
        "SELECT o.\"statusId\", count(*) FROM \"Order\" o \
             WHERE {stats_where} GROUP BY o.\"statusId\""
    )))
    .bind(tenant_id);
    for p in &stats_params {
        q = q.bind(p);
    }
    let stats = q.fetch_all(&mut *conn).await.map_err(db_err)?;
    let mut status_counts = serde_json::Map::new();
    for (status_id, n) in stats {
        if let Some(id) = status_id {
            status_counts.insert(id, json!(n));
        }
    }
    let now_iso = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default();
    let data: Vec<Value> = rows
        .into_iter()
        .map(|r| transform_list_row(r, &now_iso))
        .collect();
    Ok(json!({
        "data": data,
        "meta": {
            "total": total,
            "page": plan.page,
            "perPage": plan.per_page,
            "totalPages": (total + plan.per_page - 1) / plan.per_page,
            "statusCounts": Value::Object(status_counts),
        },
    }))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::{list_row_json, list_where, transform_list_row};
    use crate::orders::dto::{OrdersListPlan, OrdersListQuery};
    use serde_json::json;

    fn plan(q: OrdersListQuery) -> OrdersListPlan {
        q.plan().expect("plan")
    }

    #[test]
    fn list_plan_node_clamps_and_defaults() {
        // Admin page default request shape.
        let p = plan(OrdersListQuery {
            page: Some("1".into()),
            per_page: Some("20".into()),
            sort: Some("createdAt".into()),
            order: Some("desc".into()),
            ..Default::default()
        });
        assert_eq!((p.page, p.per_page, p.trashed), (1, 20, "live"));
        assert_eq!(p.sort_field, "createdAt");
        assert!(!p.sort_asc);
        // Node: page/perPage 0 or NaN -> 1/10; perPage cap 1000.
        let p = plan(OrdersListQuery {
            page: Some("0".into()),
            per_page: Some("5000".into()),
            sort: Some("bogus".into()),
            ..Default::default()
        });
        assert_eq!((p.page, p.per_page), (1, 1000));
        assert_eq!(p.sort_field, "createdAt");
        let p = plan(OrdersListQuery::default());
        assert_eq!((p.page, p.per_page), (1, 10));
    }
    #[test]
    fn list_plan_type_filter_validation_exact() {
        let err = OrdersListQuery {
            typ: Some("FULL".into()),
            ..Default::default()
        }
        .plan()
        .unwrap_err();
        assert_eq!(err, "The 'type' filter only applies with kind=EXCHANGE.");
        let err = OrdersListQuery {
            kind: Some("EXCHANGE".into()),
            typ: Some("X".into()),
            ..Default::default()
        }
        .plan()
        .unwrap_err();
        assert_eq!(err, "Invalid exchange type filter: X. Use FULL or PARTIAL.");
    }
    #[test]
    fn list_where_defaults_exclude_trashed_and_returns() {
        let (sql, params) = list_where(&plan(OrdersListQuery::default()), true);
        assert!(sql.contains("o.\"trashedAt\" IS NULL"), "{sql}");
        assert!(sql.contains("o.kind <> 'RETURN'::\"OrderKind\""), "{sql}");
        assert!(params.is_empty(), "{params:?}");
    }
    #[test]
    fn list_where_filters_bind_and_stats_drop_status() {
        let p = plan(OrdersListQuery {
            status_id: Some("s1".into()),
            assigned_to_id: Some("unassigned".into()),
            trashed_only: Some("true".into()),
            include_trashed: Some("true".into()),
            search: Some("ORD-1".into()),
            ..Default::default()
        });
        let (sql, params) = list_where(&p, true);
        assert!(sql.contains("o.\"trashedAt\" IS NOT NULL"), "{sql}");
        assert!(sql.contains("o.\"statusId\" = $"), "{sql}");
        assert!(sql.contains("o.\"assignedToId\" IS NULL"), "{sql}");
        assert!(params.iter().any(|v| v == "s1"), "{params:?}");
        assert!(params.iter().any(|v| v == "%ORD-1%"), "{params:?}");
        let (stats, stats_params) = list_where(&p, false);
        assert!(!stats.contains("\"statusId\" ="), "{stats}");
        assert!(!stats_params.iter().any(|v| v == "s1"), "{stats_params:?}");
    }
    #[test]
    fn list_row_json_merges_chunks_under_arg_cap() {
        // 64 pairs in one call = 128 arguments, over Postgres'
        // 100-argument function cap: the list 500'd at plan
        // time for every tenant (2026-12-26). Two merged
        // objects, every key still present exactly once.
        // 12 calls total: 2 top-level chunks + status/assignee/
        // editLock/items/product/variant/attributeValues/
        // attributeValue/payments/dispatches nested objects,
        // each well under 50 pairs (100 arguments).
        let sql = list_row_json(false);
        assert_eq!(sql.matches("jsonb_build_object(").count(), 12, "{sql}");
        assert!(sql.contains(") || jsonb_build_object("), "{sql}");
        for key in [
            "'assignee'",
            "'paymentOptionType'",
            "'activeReturnCount'",
            "'editLock'",
            "'items'",
            "'dispatches'",
        ] {
            assert_eq!(sql.matches(key).count(), 1, "{key}: {sql}");
        }
    }
    #[test]
    fn website_row_fields_and_filter_are_flag_gated() {
        // Dark row: no Phase 1/7 column named.
        let dark = list_row_json(false);
        assert!(!dark.contains("website_id"), "{dark}");
        assert!(!dark.contains("websiteLogoSnapshot"), "{dark}");
        // Flag on: identity + snapshots present exactly once.
        let live = list_row_json(true);
        for key in [
            "'websiteId'",
            "'websiteNameSnapshot'",
            "'websiteLogoSnapshot'",
        ] {
            assert_eq!(live.matches(key).count(), 1, "{key}");
        }
        // Filter predicate binds the uuid (plan built manually:
        // env flag is process-global, plan() gating is unit-
        // tested in website_commerce::parse_website_filter).
        let mut p = plan(OrdersListQuery::default());
        let id = uuid::Uuid::new_v4();
        p.website_id = Some(id);
        let (sql, params) = list_where(&p, true);
        assert!(sql.contains("o.website_id = $"), "{sql}");
        assert!(params.iter().any(|v| v == &id.to_string()), "{params:?}");
        let (sql, _) = list_where(&plan(OrdersListQuery::default()), true);
        assert!(!sql.contains("website_id"), "{sql}");
    }
    #[test]
    fn transform_snapshot_customer_and_expired_lock() {
        let row = json!({
            "customerId": "c1", "customerFirstName": "A", "customerLastName": "B",
            "customerPhone": null, "guestPhone": "01700000000",
            "customerEmail": "a@x.com", "guestName": "Guest",
            "shippingAddress": {"addressLine": "Road 1", "thana": "T", "district": "D"},
            "timeline": null,
            "editLock": {"orderId": "o1", "userId": "u1",
                "expiresAt": "2020-01-01T00:00:00.000Z"},
            "activeReturnCount": 1, "activeExchangeCount": 0,
            "dispatches": [{"trackingUrl": "https://t.example/1"}],
        });
        let out = transform_list_row(row, "2026-12-26T00:00:00.000Z");
        assert_eq!(out["customer"]["name"], "A B");
        assert_eq!(out["customer"]["phone"], "01700000000");
        assert_eq!(out["shippingAddress"]["address"], "Road 1");
        assert_eq!(out["shippingAddress"]["city"], "T");
        assert_eq!(out["shippingAddress"]["zone"], "D");
        assert_eq!(out["timeline"], json!([]));
        assert!(out["editLock"].is_null());
        assert_eq!(out["hasActiveReturn"], true);
        assert_eq!(out["hasActiveExchange"], false);
        assert_eq!(out["trackingUrl"], "https://t.example/1");
    }
}
