//! SQL/storage port spec (legs pending, SETTINGS-COVERAGE.md):
//! Media rows tenant-predicated + RLS GUC, folder column
//! authoritative for browsing, physical key write-time only
//! (tenants/<tenantId>/<category>/...). Derivatives/backfill/
//! reprocess are worker jobs. Upload ingest: magic bytes +
//! 15MB + storage_mb limit before persist. Resize: WebP q80
//! default, ETag sha256 base64url, Cache-Control public
//! max-age=3600 must-revalidate, 304 on If-None-Match.
