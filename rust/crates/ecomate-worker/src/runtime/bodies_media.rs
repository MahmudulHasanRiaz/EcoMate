//! Wave28 media body: derivative pipeline (small 400w / large
//! 1200w WebP + 20w blur JPEG) over ObjectStorage get/put,
//! manifest {small,large} URLs, READY/FAILED settling.
//! AVIF derivatives not generated (no encoder in tree; named
//! gap — backfill-avif will requeue). Recover sweep: stuck
//! UPLOADED/PROCESSING rows per tenant, processed inline.

use std::io::Cursor;
use std::sync::Arc;

use ecomate_db::DbPool;
use ecomate_integrations::seams::storage::{ObjectStorage, S3Config, local_root_from_env};
use serde_json::{Value, json};
use uuid::Uuid;

use super::bodies_common::{TenantSweep, db_retry, tenant_tx, tenant_uuid};
use super::processors::{BoxFuture, ProcessError};
use super::processors_more::MediaProcessor;
use crate::queues::MediaJob;

pub struct DbMediaProcessor {
    pub db: Arc<DbPool>,
    pub sweep: TenantSweep,
}

const STORAGE_KEYS: [&str; 5] = [
    "storage_provider",
    "storage_r2_endpoint",
    "storage_r2_access_key",
    "storage_r2_secret_key",
    "storage_r2_bucket",
];

fn derivative_key(original: &str, name: &str) -> String {
    // tenants/{t}/{category}/{leaf} -> tenants/{t}/derivatives/{stem}-{name}.webp
    let (dir, leaf) = original.rsplit_once('/').unwrap_or(("", original));
    let stem = leaf.rsplit_once('.').map(|(s, _)| s).unwrap_or(leaf);
    let parent = dir.rsplit_once('/').map(|(p, _)| p).unwrap_or(dir);
    if parent.is_empty() {
        format!("derivatives/{stem}-{name}.webp")
    } else {
        format!("{parent}/derivatives/{stem}-{name}.webp")
    }
}

fn file_url(key: &str) -> String {
    format!("/api/files?key={}", key.replace('/', "%2F"))
}

/// Decode + resize + encode. Returns (small, large, blur,
/// width, height). CPU work: caller spawn_blocking.
#[allow(clippy::type_complexity)]
fn make_derivatives(bytes: &[u8]) -> Result<(Vec<u8>, Vec<u8>, Vec<u8>, u32, u32), String> {
    let img = image::load_from_memory(bytes).map_err(|e| format!("image decode failed: {e}"))?;
    let (w, h) = (img.width(), img.height());
    let encode_webp = |im: &image::DynamicImage| -> Result<Vec<u8>, String> {
        let mut buf = Cursor::new(Vec::new());
        im.write_to(&mut buf, image::ImageFormat::WebP)
            .map_err(|e| format!("webp encode failed: {e}"))?;
        Ok(buf.into_inner())
    };
    let small = encode_webp(&img.thumbnail(400, 400))?;
    let large = encode_webp(&img.thumbnail(1200, 1200))?;
    let blur_img = img.thumbnail(20, 20).blur(2.0);
    let mut blur_buf = Cursor::new(Vec::new());
    blur_img
        .to_rgb8()
        .write_to(&mut blur_buf, image::ImageFormat::Jpeg)
        .map_err(|e| format!("blur encode failed: {e}"))?;
    Ok((small, large, blur_buf.into_inner(), w, h))
}

impl DbMediaProcessor {
    async fn storage(&self, tenant: Uuid) -> Result<ObjectStorage, ProcessError> {
        let rows: Vec<(String, String)> = tenant_tx(&self.db, tenant, |conn| {
            Box::pin(async move {
                sqlx::query_as(
                    r#"SELECT key, value FROM "SystemSetting"
                       WHERE tenant_id = $1::uuid AND key = ANY($2)"#,
                )
                .bind(tenant)
                .bind(
                    STORAGE_KEYS
                        .iter()
                        .map(|k| k.to_string())
                        .collect::<Vec<_>>(),
                )
                .fetch_all(&mut *conn)
                .await
                .map_err(db_retry)
            })
        })
        .await?;
        let map: std::collections::HashMap<String, String> = rows.into_iter().collect();
        let provider = map.get("storage_provider").map(String::as_str);
        if provider == Some("r2") || provider == Some("s3") {
            let get = |k: &str| map.get(k).cloned().unwrap_or_default();
            ObjectStorage::s3(S3Config {
                endpoint: get("storage_r2_endpoint"),
                bucket: get("storage_r2_bucket"),
                access_key: get("storage_r2_access_key"),
                secret_key: get("storage_r2_secret_key"),
            })
            .map_err(ProcessError::Retryable)
        } else {
            Ok(ObjectStorage::local(local_root_from_env()))
        }
    }

    async fn process_one(&self, tenant: Uuid, media_id: &str) -> Result<Value, ProcessError> {
        let mid = media_id.to_string();
        let row: Option<(String, String, String)> = tenant_tx(&self.db, tenant, |conn| {
            Box::pin(async move {
                sqlx::query_as(
                    r#"SELECT filename, "mimeType",
                              COALESCE("processingStatus", 'UPLOADED')
                       FROM "Media"
                       WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1"#,
                )
                .bind(tenant)
                .bind(&mid)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_retry)
            })
        })
        .await?;
        let Some((filename, mime, status)) = row else {
            return Ok(json!({"ok": true, "skipped": "missing"}));
        };
        if status == "READY" {
            return Ok(json!({"ok": true, "skipped": "ready"}));
        }
        let settle = |status: &'static str,
                      manifest: Option<Value>,
                      blur: Option<String>,
                      dims: Option<(u32, u32)>,
                      error: Option<String>| {
            let db = Arc::clone(&self.db);
            let mid = media_id.to_string();
            async move {
                tenant_tx(&db, tenant, |conn| {
                    Box::pin(async move {
                        sqlx::query(
                            r#"UPDATE "Media"
                               SET "processingStatus" = $3,
                                   "derivativeManifest" = COALESCE($4::jsonb, "derivativeManifest"),
                                   "blurUrl" = COALESCE($5, "blurUrl"),
                                   width = COALESCE($6, width),
                                   height = COALESCE($7, height),
                                   "processingError" = $8,
                                   "updatedAt" = now()
                               WHERE tenant_id = $1::uuid AND id = $2"#,
                        )
                        .bind(tenant)
                        .bind(&mid)
                        .bind(status)
                        .bind(&manifest)
                        .bind(&blur)
                        .bind(dims.map(|d| d.0 as i64))
                        .bind(dims.map(|d| d.1 as i64))
                        .bind(&error)
                        .execute(&mut *conn)
                        .await
                        .map_err(db_retry)?;
                        Ok::<(), ProcessError>(())
                    })
                })
                .await
            }
        };
        if !mime.starts_with("image/") || mime == "image/svg+xml" {
            settle("READY", Some(json!({})), None, None, None).await?;
            return Ok(json!({"ok": true, "ready": true, "derivatives": false}));
        }
        settle("PROCESSING", None, None, None, None).await?;
        let storage = self.storage(tenant).await?;
        let bytes = match storage.get(&filename).await {
            Ok(b) => b,
            Err(e) => {
                settle("FAILED", None, None, None, Some(e.clone())).await?;
                return Err(ProcessError::Unrecoverable(format!(
                    "media_original_missing: {e}"
                )));
            }
        };
        let made = tokio::task::spawn_blocking(move || make_derivatives(&bytes))
            .await
            .map_err(|e| ProcessError::Retryable(format!("media_cpu_pool: {e}")))?;
        let (small, large, blur, w, h) = match made {
            Ok(v) => v,
            Err(e) => {
                settle("FAILED", None, None, None, Some(e.clone())).await?;
                return Err(ProcessError::Unrecoverable(format!(
                    "media_derivative_failed: {e}"
                )));
            }
        };
        let small_key = derivative_key(&filename, "small");
        let large_key = derivative_key(&filename, "large");
        let blur_key = derivative_key(&filename, "blur").replace(".webp", ".jpg");
        storage
            .put(&small_key, small, "image/webp")
            .await
            .map_err(ProcessError::Retryable)?;
        storage
            .put(&large_key, large, "image/webp")
            .await
            .map_err(ProcessError::Retryable)?;
        storage
            .put(&blur_key, blur, "image/jpeg")
            .await
            .map_err(ProcessError::Retryable)?;
        let manifest = json!({
            "small": file_url(&small_key),
            "large": file_url(&large_key),
        });
        settle(
            "READY",
            Some(manifest),
            Some(file_url(&blur_key)),
            Some((w, h)),
            None,
        )
        .await?;
        Ok(json!({"ok": true, "ready": true, "width": w, "height": h}))
    }
}

impl MediaProcessor for DbMediaProcessor {
    fn process_media<'a>(
        &'a self,
        job: &'a MediaJob,
    ) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async move {
            let tenant = tenant_uuid(&job.tenant_id)?;
            self.process_one(tenant, &job.media_id).await
        })
    }

    fn recover<'a>(&'a self) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async move {
            let tenants = self.sweep.tenants("worker-sweep-media", None).await?;
            let mut recovered = 0usize;
            for tenant in &tenants {
                let tenant = *tenant;
                let ids: Vec<(String,)> = tenant_tx(&self.db, tenant, |conn| {
                    Box::pin(async move {
                        sqlx::query_as(
                            r#"SELECT id FROM "Media"
                               WHERE tenant_id = $1::uuid
                                 AND COALESCE("processingStatus", 'UPLOADED')
                                     IN ('UPLOADED', 'PROCESSING')
                                 AND "updatedAt" < now() - interval '5 minutes'
                               ORDER BY id ASC LIMIT 200"#,
                        )
                        .bind(tenant)
                        .fetch_all(&mut *conn)
                        .await
                        .map_err(db_retry)
                    })
                })
                .await
                .unwrap_or_default();
                for (id,) in ids {
                    // Per-row failure must not fail the sweep.
                    match self.process_one(tenant, &id).await {
                        Ok(_) => recovered += 1,
                        Err(e) => tracing::warn!(media_id = %id,
                            error = %e.message(), "media recover row failed"),
                    }
                }
            }
            Ok(json!({"ok": true, "recovered": recovered}))
        })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn derivative_key_shape() {
        assert_eq!(
            derivative_key("tenants/t1/products/photo.png", "small"),
            "tenants/t1/derivatives/photo-small.webp"
        );
    }

    #[test]
    fn derivatives_from_png() {
        let img = image::DynamicImage::new_rgb8(800, 600);
        let mut buf = Cursor::new(Vec::new());
        img.write_to(&mut buf, image::ImageFormat::Png).unwrap();
        let (small, large, blur, w, h) = make_derivatives(&buf.into_inner()).unwrap();
        assert_eq!((w, h), (800, 600));
        assert!(!small.is_empty() && !large.is_empty() && !blur.is_empty());
    }
}
