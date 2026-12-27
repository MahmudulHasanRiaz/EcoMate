//! Tenant export jobs (Node export-progress.registry.ts +
//! TenantLifecycleService.runExport). In-memory registry, file
//! streamed chunk-by-chunk from the tenant backend. Encryption
//! seam: Node encrypts with AES-256-GCM when APP_ENCRYPTION_KEY
//! is configured; that cipher is not in this crate's deps, so a
//! configured key fails BEFORE writing with a named 501 instead
//! of silently storing plaintext PII. Unconfigured = Node's
//! plaintext + warning behaviour.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use uuid::Uuid;

use super::external::backend_post;
use super::pure::{iso_ms, now_ms};
use super::repo_delete::export_rows;
use super::repo_lifecycle::tenant_not_found;
use crate::audit::record::AuditEvent;
use crate::error::ApiError;
use crate::operator::OperatorContext;
use crate::state::PlatformState;
use ecomate_core::error::HttpError;

#[derive(Clone)]
pub struct ExportProgress {
    pub job_id: Uuid,
    pub tenant_id: Uuid,
    pub status: String,
    pub tables_done: i64,
    pub tables_total: i64,
    pub rows_written: i64,
    pub total_rows: Option<i64>,
    pub current_table: Option<String>,
    pub started_at_ms: i64,
    pub finished_at_ms: Option<i64>,
    pub filename: Option<String>,
    pub size_bytes: Option<i64>,
    pub encrypted: bool,
    pub error: Option<String>,
    pub path: Option<PathBuf>,
}

impl ExportProgress {
    pub fn to_json(&self) -> Value {
        json!({
            "jobId": self.job_id,
            "tenantId": self.tenant_id,
            "status": self.status,
            "tablesDone": self.tables_done,
            "tablesTotal": self.tables_total,
            "rowsWritten": self.rows_written,
            "totalRows": self.total_rows,
            "currentTable": self.current_table,
            "startedAt": iso_ms(self.started_at_ms),
            "finishedAt": self.finished_at_ms.map(iso_ms),
            "filename": self.filename,
            "sizeBytes": self.size_bytes,
            "encrypted": self.encrypted,
            "error": self.error,
        })
    }
}

pub struct ExportResult {
    pub path: PathBuf,
    pub filename: String,
    pub size_bytes: i64,
    pub encrypted: bool,
}

fn registry() -> &'static Mutex<HashMap<Uuid, ExportProgress>> {
    static REGISTRY: OnceLock<Mutex<HashMap<Uuid, ExportProgress>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn prune(jobs: &mut HashMap<Uuid, ExportProgress>) {
    let cutoff = now_ms() - 60 * 60_000;
    jobs.retain(|_, job| job.status == "running" || job.finished_at_ms.is_none_or(|f| f >= cutoff));
}

/// Start a job entry; returns job id.
pub fn start(tenant_id: Uuid) -> Uuid {
    let job_id = Uuid::new_v4();
    if let Ok(mut jobs) = registry().lock() {
        prune(&mut jobs);
        jobs.insert(
            job_id,
            ExportProgress {
                job_id,
                tenant_id,
                status: "running".to_string(),
                tables_done: 0,
                tables_total: 0,
                rows_written: 0,
                total_rows: None,
                current_table: None,
                started_at_ms: now_ms(),
                finished_at_ms: None,
                filename: None,
                size_bytes: None,
                encrypted: false,
                error: None,
                path: None,
            },
        );
    }
    job_id
}

pub fn running_for(tenant_id: Uuid) -> Option<ExportProgress> {
    registry().lock().ok().and_then(|jobs| {
        jobs.values()
            .find(|j| j.tenant_id == tenant_id && j.status == "running")
            .cloned()
    })
}

pub fn get(job_id: Uuid) -> Option<ExportProgress> {
    registry()
        .lock()
        .ok()
        .and_then(|jobs| jobs.get(&job_id).cloned())
}

fn update<F: FnOnce(&mut ExportProgress)>(job_id: Uuid, f: F) {
    if let Ok(mut jobs) = registry().lock()
        && let Some(job) = jobs.get_mut(&job_id)
    {
        f(job);
    }
}

pub fn complete(job_id: Uuid, result: &ExportResult) {
    update(job_id, |job| {
        job.status = "done".to_string();
        job.finished_at_ms = Some(now_ms());
        job.current_table = None;
        job.filename = Some(result.filename.clone());
        job.size_bytes = Some(result.size_bytes);
        job.encrypted = result.encrypted;
        job.path = Some(result.path.clone());
    });
}

pub fn fail(job_id: Uuid, error: &str) {
    let message = error.to_string();
    update(job_id, |job| {
        job.status = "failed".to_string();
        job.finished_at_ms = Some(now_ms());
        job.current_table = None;
        job.error = Some(message);
    });
}

fn export_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("TENANT_EXPORT_DIR")
        && !dir.is_empty()
    {
        return PathBuf::from(dir);
    }
    let base = std::env::var("APP_DATA_DIR").unwrap_or_else(|_| ".".to_string());
    PathBuf::from(base).join("tenant-exports")
}

/// True when a usable APP_ENCRYPTION_KEY / LICENSE_ENCRYPTION_KEY
/// is configured (Node EncryptionService.isConfigured).
fn encryption_configured() -> bool {
    let raw = std::env::var("APP_ENCRYPTION_KEY")
        .or_else(|_| std::env::var("LICENSE_ENCRYPTION_KEY"))
        .unwrap_or_default();
    let hex = raw.trim();
    hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit())
}

fn bad_gateway(msg: String) -> ApiError {
    ApiError(HttpError::new(502, msg))
}

/// Run one export to file (Node runExport). Platform rows via a
/// system read tx; tenant tables chunked from the backend.
pub async fn run_export(
    state: &PlatformState,
    job_id: Option<Uuid>,
    tenant_id: Uuid,
) -> Result<ExportResult, ApiError> {
    if encryption_configured() {
        return Err(ApiError::not_ported(
            "Tenant export encryption (APP_ENCRYPTION_KEY AES-256-GCM leg)",
        ));
    }
    let tenant = state
        .system_read("tenants.export", |conn| {
            Box::pin(async move { export_rows(conn, tenant_id).await })
        })
        .await?
        .ok_or_else(tenant_not_found)?;
    let slug = tenant
        .get("slug")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let body = json!({"tenantId": tenant_id, "slug": slug});
    let manifest = backend_post(
        "/internal/provisioning/export/manifest",
        &body,
        Duration::from_millis(30_000),
        "INTERNAL_SERVICE_SECRET is not configured; tenant export is unavailable",
        "Tenant data export failed",
    )
    .await?;
    let table_order: Vec<String> = manifest
        .get("tableOrder")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let total_rows = manifest.get("totalRows").and_then(Value::as_i64);
    if let Some(job_id) = job_id {
        update(job_id, |job| {
            job.tables_total = table_order.len() as i64;
            job.total_rows = total_rows;
        });
    }
    let exported_at = now_ms();
    let dir = export_dir();
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| bad_gateway(format!("Tenant data export failed: {e}")))?;
    let filename = format!(
        "{}-{}.json",
        slug,
        iso_ms(exported_at).replace([':', '.'], "-")
    );
    let tmp_path = dir.join(format!(
        ".{filename}.tmp-{}",
        job_id
            .map(|j| j.to_string())
            .unwrap_or_else(|| "sync".into())
    ));
    let final_path = dir.join(&filename);
    let write_result = write_export_file(
        &tmp_path,
        job_id,
        &tenant,
        tenant_id,
        &slug,
        &table_order,
        exported_at,
    )
    .await;
    if let Err(e) = write_result {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err(e);
    }
    tracing::warn!(
        slug,
        "tenant export stored UNENCRYPTED (APP_ENCRYPTION_KEY not configured); exports contain customer PII"
    );
    tokio::fs::rename(&tmp_path, &final_path)
        .await
        .map_err(|e| bad_gateway(format!("Tenant data export failed: {e}")))?;
    let size_bytes = tokio::fs::metadata(&final_path)
        .await
        .map(|m| m.len() as i64)
        .unwrap_or(0);
    Ok(ExportResult {
        path: final_path,
        filename,
        size_bytes,
        encrypted: false,
    })
}

#[allow(clippy::too_many_arguments)]
async fn write_export_file(
    tmp_path: &PathBuf,
    job_id: Option<Uuid>,
    tenant: &Value,
    tenant_id: Uuid,
    slug: &str,
    table_order: &[String],
    exported_at: i64,
) -> Result<(), ApiError> {
    let mut file = tokio::fs::File::create(tmp_path)
        .await
        .map_err(|e| bad_gateway(format!("Tenant data export failed: {e}")))?;
    let header = format!(
        "{{\"version\":1,\"exportedAt\":{},\"platform\":{},\"tenant\":{{\"version\":1,\"tenantId\":{},\"tableOrder\":{},\"tables\":{{",
        json!(iso_ms(exported_at)),
        tenant,
        json!(tenant_id),
        json!(table_order),
    );
    file.write_all(header.as_bytes())
        .await
        .map_err(|e| bad_gateway(format!("Tenant data export failed: {e}")))?;
    let mut rows_written: i64 = 0;
    for (index, table) in table_order.iter().enumerate() {
        if let Some(job_id) = job_id {
            let current = table.clone();
            update(job_id, |job| {
                job.current_table = Some(current);
                job.tables_done = index as i64;
                job.rows_written = rows_written;
            });
        }
        let prefix = format!("{}{}:[", if index == 0 { "" } else { "," }, json!(table));
        file.write_all(prefix.as_bytes())
            .await
            .map_err(|e| bad_gateway(format!("Tenant data export failed: {e}")))?;
        let mut cursor: Option<String> = None;
        let mut first_row = true;
        loop {
            let chunk = backend_post(
                "/internal/provisioning/export/chunk",
                &json!({
                    "tenantId": tenant_id, "slug": slug, "table": table,
                    "cursor": cursor, "limit": 1000,
                }),
                Duration::from_millis(30_000),
                "INTERNAL_SERVICE_SECRET is not configured; tenant export is unavailable",
                "Tenant data export failed",
            )
            .await?;
            if let Some(rows) = chunk.get("rows").and_then(Value::as_array) {
                for row in rows {
                    let text = format!("{}{}", if first_row { "" } else { "," }, row);
                    file.write_all(text.as_bytes())
                        .await
                        .map_err(|e| bad_gateway(format!("Tenant data export failed: {e}")))?;
                    first_row = false;
                    rows_written += 1;
                }
            }
            if chunk.get("done").and_then(Value::as_bool) == Some(true) {
                break;
            }
            cursor = chunk
                .get("nextCursor")
                .and_then(Value::as_str)
                .map(str::to_string);
            if cursor.is_none() {
                break;
            }
        }
        file.write_all(b"]")
            .await
            .map_err(|e| bad_gateway(format!("Tenant data export failed: {e}")))?;
        if let Some(job_id) = job_id {
            update(job_id, |job| {
                job.tables_done = index as i64 + 1;
                job.rows_written = rows_written;
            });
        }
    }
    file.write_all(b"}}}")
        .await
        .map_err(|e| bad_gateway(format!("Tenant data export failed: {e}")))?;
    file.flush()
        .await
        .map_err(|e| bad_gateway(format!("Tenant data export failed: {e}")))?;
    Ok(())
}

/// Node exportToFile: join a running export or run synchronously.
/// Joining polls the registry (single-instance parity).
pub async fn export_to_file(
    state: &PlatformState,
    tenant_id: Uuid,
) -> Result<ExportResult, ApiError> {
    if let Some(running) = running_for(tenant_id) {
        loop {
            tokio::time::sleep(Duration::from_millis(250)).await;
            match get(running.job_id) {
                Some(job) if job.status == "done" => {
                    return Ok(ExportResult {
                        path: job.path.clone().unwrap_or_default(),
                        filename: job.filename.clone().unwrap_or_default(),
                        size_bytes: job.size_bytes.unwrap_or(0),
                        encrypted: job.encrypted,
                    });
                }
                Some(job) if job.status == "failed" => {
                    return Err(bad_gateway(
                        job.error
                            .clone()
                            .unwrap_or_else(|| "Tenant data export failed".to_string()),
                    ));
                }
                Some(_) => continue,
                None => return Err(bad_gateway("In-flight export disappeared".to_string())),
            }
        }
    }
    let job_id = start(tenant_id);
    match run_export(state, Some(job_id), tenant_id).await {
        Ok(result) => {
            complete(job_id, &result);
            Ok(result)
        }
        Err(e) => {
            fail(job_id, e.0.message.as_str().unwrap_or("export failed"));
            Err(e)
        }
    }
}

/// Audit-touch write tx after a successful export (Node
/// audit.record tenant.export; here the audit-mandatory tx sink).
pub async fn audit_export(state: &PlatformState, op: &OperatorContext, tenant_id: Uuid) {
    let _ = state
        .write_audited(
            op,
            "tenants.export",
            AuditEvent::tenant(tenant_id.to_string(), "Tenant", tenant_id.to_string()),
            |conn| {
                Box::pin(async move {
                    let _: Option<(String,)> =
                        sqlx::query_as(r#"SELECT id FROM "Tenant" WHERE id = $1 LIMIT 1"#)
                            .bind(tenant_id.to_string())
                            .fetch_optional(&mut *conn)
                            .await
                            .map_err(super::repo::db_err)?;
                    Ok::<_, ApiError>(())
                })
            },
        )
        .await;
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn registry_lifecycle() {
        let tenant = Uuid::new_v4();
        let job = start(tenant);
        assert_eq!(running_for(tenant).unwrap().job_id, job);
        complete(
            job,
            &ExportResult {
                path: PathBuf::from("/tmp/x.json"),
                filename: "x.json".into(),
                size_bytes: 3,
                encrypted: false,
            },
        );
        assert!(running_for(tenant).is_none());
        let done = get(job).unwrap();
        assert_eq!(done.status, "done");
        assert_eq!(done.to_json()["filename"], "x.json");
    }
}
