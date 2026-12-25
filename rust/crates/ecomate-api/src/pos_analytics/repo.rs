//! POS-analytics SQL (Node pos-analytics-drizzle.repository.ts).
//! Money ::text; timestamps wall-clock UTC ms-Z. One orders
//! query with payments/refunds/items json aggregates (Node
//! chunked 500 by id ASC; here single read, same filters —
//! createdAt <= range end, reporting-day filter in handlers).
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "pos_analytics query failed");
    ApiError(HttpError::internal())
}

pub(super) struct SessionRow {
    pub status: String,
    pub showroom_id: Option<String>,
    pub showroom_type: Option<String>,
    pub showroom_name: Option<String>,
    pub showroom_slug: Option<String>,
}

pub(super) async fn get_session(
    conn: &mut PgConnection,
    t: Uuid,
    session_id: &str,
) -> Result<Option<SessionRow>, ApiError> {
    #[allow(clippy::type_complexity)]
    let r: Option<(
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    )> = sqlx::query_as(
        r#"SELECT s.status::text, w.id, w.type::text, w.name, w.slug
           FROM "PosSession" s
           LEFT JOIN "Warehouse" w ON w.id=s."showroomId"
             AND w.tenant_id=$1::uuid
           WHERE s.tenant_id=$1::uuid AND s.id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(session_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(r.map(
        |(status, showroom_id, showroom_type, showroom_name, showroom_slug)| SessionRow {
            status,
            showroom_id,
            showroom_type,
            showroom_name,
            showroom_slug,
        },
    ))
}

pub(super) async fn fetch_orders(
    conn: &mut PgConnection,
    t: Uuid,
    showroom_id: &str,
    mine_cashier_id: Option<&str>,
    range_end_iso: &str,
) -> Result<Vec<Value>, ApiError> {
    let rows: Vec<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object(
             'id',o.id,'displayId',o."displayId",'kind',o.kind::text,
             'source',o.source::text,
             'paymentStatus',o."paymentStatus"::text,
             'trashedAt',CASE WHEN o."trashedAt" IS NULL THEN NULL
               ELSE to_char(o."trashedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
             'total',o.total::text,'discount',o.discount::text,
             'guestName',o."guestName",'guestPhone',o."guestPhone",
             'createdAt',to_char(o."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'statusName',st.name,
             'customerName',cu.name,'customerPhone',cu.phone,
             'cashierId',ps."cashierId",
             'cashierFirstName',ca."firstName",
             'cashierLastName',ca."lastName",
             'payments',COALESCE((
               SELECT jsonb_agg(jsonb_build_object(
                        'status',p.status::text,'amount',p.amount::text,
                        'gatewayCode',p."gatewayCode",
                        'verifiedAt',CASE WHEN p."verifiedAt" IS NULL
                          THEN NULL ELSE to_char(p."verifiedAt",
                            'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
                        'createdAt',to_char(p."createdAt",
                            'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
                      ORDER BY p.id ASC)
               FROM "Payment" p
               WHERE p.tenant_id=$1::uuid AND p."orderId"=o.id
             ),'[]'::jsonb),
             'refunds',COALESCE((
               SELECT jsonb_agg(jsonb_build_object(
                        'amount',r.amount::text,'status',r.status,
                        'processedAt',CASE WHEN r."processedAt" IS NULL
                          THEN NULL ELSE to_char(r."processedAt",
                            'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END)
                      ORDER BY r.id ASC)
               FROM "Refund" r
               WHERE r.tenant_id=$1::uuid AND r."orderId"=o.id
             ),'[]'::jsonb),
             'items',COALESCE((
               SELECT jsonb_agg(jsonb_build_object(
                        'quantity',i.quantity,'price',i.price::text,
                        'productName',pr.name,
                        'variantSku',v.sku,
                        'variantProductName',vp.name,
                        'comboName',cb.name)
                      ORDER BY i.id ASC)
               FROM "OrderItem" i
               LEFT JOIN "Product" pr ON pr.id=i."productId"
                 AND pr.tenant_id=$1::uuid
               LEFT JOIN "ProductVariant" v ON v.id=i."variantId"
                 AND v.tenant_id=$1::uuid
               LEFT JOIN "Product" vp ON vp.id=v."productId"
                 AND vp.tenant_id=$1::uuid
               LEFT JOIN "Combo" cb ON cb.id=i."comboId"
                 AND cb.tenant_id=$1::uuid
               WHERE i.tenant_id=$1::uuid AND i."orderId"=o.id
             ),'[]'::jsonb)) AS j
           FROM "Order" o
           JOIN "PosSession" ps ON ps.id=o."posSessionId"
             AND ps.tenant_id=$1::uuid
           LEFT JOIN "OrderStatus" st ON st.id=o."statusId"
             AND st.tenant_id=$1::uuid
           LEFT JOIN "CustomerProfile" cu ON cu.id=o."customerId"
             AND cu.tenant_id=$1::uuid
           LEFT JOIN "User" ca ON ca.id=ps."cashierId"
             AND ca.tenant_id=$1::uuid
           WHERE o.tenant_id=$1::uuid AND o."trashedAt" IS NULL
             AND o.source::text='POS' AND o.kind::text='SALE'
             AND o."paymentStatus"::text='PAID'
             AND o."createdAt" <= ($4::timestamptz AT TIME ZONE 'UTC')
             AND ps."showroomId"=$2
             AND ($3::text IS NULL OR ps."cashierId"=$3)
           ORDER BY o.id ASC"#,
    )
    .bind(t)
    .bind(showroom_id)
    .bind(mine_cashier_id)
    .bind(range_end_iso)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}
