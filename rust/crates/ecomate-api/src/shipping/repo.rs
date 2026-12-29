//! Shipping SQL (Node shipping-drizzle.repository.ts, main 69d487c).
//! Amount DECIMAL(10,2): trim_scale ::text = Prisma.Decimal JSON.
//! Bridge notify (notifyBridgeConfigChanged) not ported: no seam in
//! tenant-api state; named in coverage doc.
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "shipping query failed");
    ApiError(HttpError::internal())
}

pub(super) const OPTION_JSON: &str = r#"jsonb_build_object(
 'tenantId',o.tenant_id,'id',o.id,'name',o.name,
 'amount',trim_scale(o.amount)::text,'isActive',o."isActive",
 'sortOrder',o."sortOrder",
 'createdAt',to_char(o."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'updatedAt',to_char(o."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

pub(super) const ZONE_JSON: &str = r#"jsonb_build_object(
 'tenantId',z.tenant_id,'id',z.id,'label',z.label,'type',z.type,
 'amount',CASE WHEN z.amount IS NULL THEN NULL ELSE trim_scale(z.amount)::text END,
 'districts',z.districts,'isActive',z."isActive",
 'createdAt',to_char(z."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'updatedAt',to_char(z."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

pub(super) async fn option_one(
    conn: &mut PgConnection,
    t: Uuid,
    id: Uuid,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {OPTION_JSON} AS j FROM "ShippingOption" o
           WHERE o.tenant_id=$1::uuid AND o.id=$2"#
    );
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}

/// District-overlap probe, Node message verbatim.
pub(super) async fn check_overlap(
    conn: &mut PgConnection,
    t: Uuid,
    districts: &[String],
    exclude: Option<Uuid>,
) -> Result<(), ApiError> {
    if districts.is_empty() {
        return Ok(());
    }
    let rows: Vec<(Uuid, Option<String>, Value)> = sqlx::query_as(
        r#"SELECT z.id, z.label, z.districts FROM "ShippingZoneGroup" z
           WHERE z.tenant_id=$1::uuid AND ($2::uuid IS NULL OR z.id <> $2)"#,
    )
    .bind(t)
    .bind(exclude)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    for (id, label, existing) in rows {
        let have: Vec<String> = serde_json::from_value(existing).unwrap_or_default();
        let overlap: Vec<&String> = districts.iter().filter(|d| have.contains(d)).collect();
        if !overlap.is_empty() {
            let joined = overlap
                .iter()
                .map(|s| s.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            let name = label
                .filter(|l| !l.is_empty())
                .unwrap_or_else(|| id.to_string());
            return Err(ApiError::conflict(format!(
                "Districts [{joined}] already assigned to zone \"{name}\""
            )));
        }
    }
    Ok(())
}

/// One scope's effective delivery scalars (General, or one
/// website after its Class C overrides are applied).
#[derive(Debug, Clone, Default)]
pub(crate) struct DeliveryScope {
    pub mode: Option<String>,
    pub charge: Option<String>,
    pub district_charges: Option<String>,
}

/// Delivery-rate state for last-rate guards (Boss 2026-12-30):
/// General scope, per-website effective scopes (only when the
/// website-commerce flag is on — overrides are inert while dark
/// and `WebsiteSetting` may not exist pre-DDL), and the
/// tenant-wide option/zone counts.
#[derive(Debug, Clone, Default)]
pub(crate) struct DeliveryState {
    pub general: DeliveryScope,
    /// (website, effective scope, keys the website itself overrides)
    pub websites: Vec<(Uuid, DeliveryScope, Vec<String>)>,
    pub active_options: i64,
    pub active_custom_zones: i64,
}

impl DeliveryState {
    /// Every scope a tenant-wide change can affect.
    pub(crate) fn scopes(&self) -> impl Iterator<Item = &DeliveryScope> {
        std::iter::once(&self.general).chain(self.websites.iter().map(|(_, s, _)| s))
    }
}

/// Serialise delivery-rate writes per tenant so two concurrent
/// deletes cannot both pass the last-rate count check.
pub(crate) async fn lock_delivery_rate(conn: &mut PgConnection, t: Uuid) -> Result<(), HttpError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('delivery-rate:' || $1, 0))")
        .bind(t.to_string())
        .execute(&mut *conn)
        .await
        .map_err(|_| HttpError::internal())?;
    Ok(())
}

pub(crate) async fn delivery_state(
    conn: &mut PgConnection,
    t: Uuid,
    include_website_overrides: bool,
) -> Result<DeliveryState, HttpError> {
    let internal = |_: sqlx::Error| HttpError::internal();
    let rows: Vec<(String, String)> = sqlx::query_as(
        r#"SELECT key, value FROM "SystemSetting"
           WHERE tenant_id = $1::uuid
             AND key IN ('shipping_mode','delivery_charge','district_charges')"#,
    )
    .bind(t)
    .fetch_all(&mut *conn)
    .await
    .map_err(internal)?;
    let mut general = DeliveryScope::default();
    for (key, value) in rows {
        match key.as_str() {
            "shipping_mode" => general.mode = Some(value),
            "delivery_charge" => general.charge = Some(value),
            "district_charges" => general.district_charges = Some(value),
            _ => {}
        }
    }
    let (active_options, active_custom_zones): (i64, i64) = sqlx::query_as(
        r#"SELECT
             (SELECT count(*) FROM "ShippingOption"
               WHERE tenant_id = $1::uuid AND "isActive" = true),
             (SELECT count(*) FROM "ShippingZoneGroup"
               WHERE tenant_id = $1::uuid AND "isActive" = true
                 AND type = 'custom_amount' AND amount IS NOT NULL)"#,
    )
    .bind(t)
    .fetch_one(&mut *conn)
    .await
    .map_err(internal)?;
    let mut websites: Vec<(Uuid, DeliveryScope, Vec<String>)> = Vec::new();
    if include_website_overrides {
        let rows: Vec<(Uuid, String, String)> = sqlx::query_as(
            r#"SELECT website_id, key, value FROM "WebsiteSetting"
               WHERE tenant_id = $1::uuid
                 AND key IN ('shipping_mode','delivery_charge','district_charges')
               ORDER BY website_id"#,
        )
        .bind(t)
        .fetch_all(&mut *conn)
        .await
        .map_err(internal)?;
        for (website_id, key, value) in rows {
            if !websites.iter().any(|(id, _, _)| *id == website_id) {
                websites.push((website_id, general.clone(), Vec::new()));
            }
            let Some((_, scope, overridden)) =
                websites.iter_mut().find(|(id, _, _)| *id == website_id)
            else {
                continue;
            };
            overridden.push(key.clone());
            match key.as_str() {
                "shipping_mode" => scope.mode = Some(value),
                "delivery_charge" => scope.charge = Some(value),
                "district_charges" => scope.district_charges = Some(value),
                _ => {}
            }
        }
    }
    Ok(DeliveryState {
        general,
        websites,
        active_options,
        active_custom_zones,
    })
}
