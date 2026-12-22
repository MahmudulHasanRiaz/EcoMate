//! Media SQL (wave 13; Node media-drizzle.repository spec).
use super::dto::ApiError;
use ecomate_core::error::HttpError;
pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "media query failed");
    ApiError(HttpError::internal())
}
pub(super) const MEDIA_JSON: &str = r#"jsonb_build_object(
 'tenantId',m.tenant_id,'id',m.id,'filename',m.filename,'url',m.url,
 'mimeType',m."mimeType",'size',m.size,'hash',m.hash,'alt',m.alt,
 'width',m.width,'height',m.height,'sourceUrl',m."sourceUrl",
 'uploadedBy',m."uploadedBy",'processingStatus',m."processingStatus",
 'processingError',m."processingError",'derivativeManifest',m."derivativeManifest",
 'blurUrl',m."blurUrl",'folder',m.folder,'createdAt',m."createdAt",'updatedAt',m."updatedAt")"#;
pub(super) const BUILTIN: [&str; 3] = ["products", "branding", "inbox"];
