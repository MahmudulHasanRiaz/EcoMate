//! Settings SQL legs (wave 13). Node drizzle repos are the spec:
//! SystemSetting, UserSettings, SmtpConfig, auth_settings,
//! BlockSettings, LandingPage, CmsPage, ProductFeedConfig.
//! Secret values never selected on presence reads; tenant_id
//! binds carry `::uuid` casts.
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "settings query failed");
    ApiError(HttpError::internal())
}

pub(super) async fn upsert_setting(
    conn: &mut PgConnection,
    t: Uuid,
    key: &str,
    value: &str,
) -> Result<(), ApiError> {
    sqlx::query(
        r#"INSERT INTO "SystemSetting" (tenant_id, key, value, "updatedAt")
           VALUES ($1::uuid, $2, $3, now())
           ON CONFLICT (tenant_id, key) DO UPDATE SET value = $3, "updatedAt" = now()"#,
    )
    .bind(t)
    .bind(key)
    .bind(value)
    .execute(conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// Naive timestamp columns hold UTC (Prisma-era contract). Emitting
/// them bare made browsers parse the UTC wall time as local and label
/// it GMT+6. to_char on the naive value + literal Z is session-TZ
/// independent (to_char on timestamptz would render in session TZ).
pub(super) const LANDING_JSON: &str = r#"jsonb_build_object(
 'tenantId',lp.tenant_id,'id',lp.id,'title',lp.title,'slug',lp.slug,
 'pageType',lp."pageType",'templateId',lp."templateId",'sections',lp.sections,
 'customHtml',lp."customHtml",'customCss',lp."customCss",'customJs',lp."customJs",
 'productIds',lp."productIds",'comboIds',lp."comboIds",'trackingJson',lp."trackingJson",
 'isActive',lp."isActive",'isDraft',lp."isDraft",
 'publishedAt',to_char(lp."publishedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'createdAt',to_char(lp."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'updatedAt',to_char(lp."updatedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;
pub(super) const LANDING_PUBLIC_JSON: &str = r#"jsonb_build_object(
 'id',lp.id,'title',lp.title,'slug',lp.slug,
 'pageType',lp."pageType",'templateId',lp."templateId",'sections',lp.sections,
 'customHtml',lp."customHtml",'customCss',lp."customCss",'customJs',lp."customJs",
 'productIds',lp."productIds",'comboIds',lp."comboIds",'trackingJson',lp."trackingJson",
 'isActive',lp."isActive",'isDraft',lp."isDraft",
 'publishedAt',to_char(lp."publishedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'createdAt',to_char(lp."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'updatedAt',to_char(lp."updatedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;
/// Landing row JSON; Phase 7 websiteId merged only when the
/// flag is on (dark = byte-identical legacy, pre-DDL safe).
pub(super) fn landing_json(public: bool) -> String {
    let base = if public {
        LANDING_PUBLIC_JSON
    } else {
        LANDING_JSON
    };
    if crate::website_commerce::enabled() {
        format!("({base} || jsonb_build_object('websiteId', lp.website_id))")
    } else {
        base.to_string()
    }
}
pub(super) const CMS_JSON: &str = r#"jsonb_build_object(
 'tenantId',c.tenant_id,'id',c.id,'slug',c.slug,'title',c.title,'content',c.content,
 'isActive',c."isActive",'showInFooter',c."showInFooter",'sortOrder',c."sortOrder",
 'type',c.type,'templateKey',c."templateKey",'config',c.config,
 'metaDescription',c."metaDescription",'ogImage',c."ogImage",
 'effectiveDate',c."effectiveDate",'version',c.version,
 'createdAt',to_char(c."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'updatedAt',to_char(c."updatedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;
pub(super) const FEED_JSON: &str = r#"jsonb_build_object(
 'id',id,'tenantId',tenant_id,'platform',platform,'secureToken',"secureToken",
 'isActive',"isActive",'excludeOutOfStock',"excludeOutOfStock",
 'minPriceFilter',"minPriceFilter"::text,'googleProductCategory',"googleProductCategory",
 'lastFetchedAt',to_char("lastFetchedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'createdAt',to_char("createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'updatedAt',to_char("updatedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

/// Node BlockSettings DEFAULT_SETTINGS verbatim.
pub(super) fn block_defaults() -> Value {
    json!({
      "phoneOrderRestriction": {"maxOrders":3,"timeWindowMinutes":60,"blockDurationMinutes":1440},
      "ipOrderRestriction": {"maxOrders":10,"timeWindowMinutes":60,"blockDurationMinutes":1440},
      "autoBlock": {"failedLoginThreshold":5,"failedLoginWindowMinutes":10,
        "autoFullBlockIp":true,"autoOrderBlockIp":true,"autoOrderBlockPhone":true},
      "wordpressCompanion": {
        "orderRestriction": {"enabled":false,"mode":"global","maxOrders":1,
          "timeWindowMinutes":1440,"message":"","supportPhone":""},
        "incompleteCapture": {"enabled":true},
        "phoneValidation": {"enabled":true},
        "codCeiling": {"enabled":false,"maxAmount":0}},
      "blockMessages": {
        "orderBlockPhone": {"title":"Order Blocked","message":"Your phone number has been temporarily blocked. Please contact support for assistance.","ctaLabel":"Call Support","ctaAction":"tel:01700000000"},
        "orderBlockIp": {"title":"Order Restricted","message":"Orders from your IP address are temporarily restricted.","ctaLabel":"Need Help?","ctaAction":"tel:01700000000"},
        "fullBlockIp": {"title":"Access Denied","message":"Your IP address has been blocked. Please contact support.","ctaAction":"tel:01700000000","ctaLabel":"Contact Support"}}
    })
}

/// Node deepMerge: objects merge recursively, else replace.
pub(super) fn deep_merge(target: Value, source: &Value) -> Value {
    match (target, source) {
        (Value::Object(mut t), Value::Object(s)) => {
            for (k, v) in s {
                let merged = match t.remove(k) {
                    Some(e) => deep_merge(e, v),
                    None => v.clone(),
                };
                t.insert(k.clone(), merged);
            }
            Value::Object(t)
        }
        (_, s) => s.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn page_json_timestamps_carry_utc_zone() {
        for j in [LANDING_JSON, LANDING_PUBLIC_JSON, CMS_JSON, FEED_JSON] {
            assert!(j.contains("SS.MS\"Z\""), "{j}");
            assert!(!j.contains("'updatedAt',lp.\"updatedAt\")"), "{j}");
            assert!(!j.contains("'updatedAt',c.\"updatedAt\")"), "{j}");
        }
    }
    #[test]
    fn deep_merge_defaults_under_stored() {
        let out = deep_merge(
            block_defaults(),
            &json!({"autoBlock":{"failedLoginThreshold":9}}),
        );
        assert_eq!(out["autoBlock"]["failedLoginThreshold"], 9);
        assert_eq!(out["autoBlock"]["autoFullBlockIp"], true);
        assert_eq!(out["phoneOrderRestriction"]["maxOrders"], 3);
    }
}
