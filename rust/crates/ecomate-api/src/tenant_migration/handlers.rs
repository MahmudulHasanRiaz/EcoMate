//! Tenant-migration handlers (Node tenant-migration.service.ts +
//! migration-data-plane.service.ts, main). Lifecycle, upload
//! chunk/status, package chunk, delta capture start/stop,
//! cutover, and the export/import/rollback data plane (package
//! crypto envelope + catalog/COPY pipeline, crypto.rs /
//! pipeline.rs) are implemented. Conditional-501 remains only
//! where evidence is missing: delta package encoding (fetch
//! read + apply crypto/bundle validation run first), media/file
//! segments, and FK-cyclic apply graphs — always before any
//! mutation, and no transfer is ever faked.
use super::dto::*;
use super::{crypto, pipeline, repo, storage};
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use ecomate_domain::migration::{Mode, decode_bundle, rules};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use uuid::Uuid;
#[derive(Clone)]
pub struct TenantMigrationState {
    pub db: Arc<DbPool>,
}
fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError::bad("Tenant context required"))
}
fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
fn validity(v: Option<i64>, default: Option<i64>) -> Result<u32, ApiError> {
    let h = v.or(default).unwrap_or(0);
    let hu = u32::try_from(h).unwrap_or(0);
    if rules::is_valid_validity_hours(hu) {
        Ok(hu)
    } else {
        Err(ApiError::bad(
            "validityHours must be one of 1, 6, 12, 24, 72",
        ))
    }
}
fn now_unix() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp()
}
pub async fn list(
    State(s): State<TenantMigrationState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT jsonb_build_object('id',id,'direction',direction,'mode',mode,
                   'transport',transport,'phase',phase,'progress',progress,
                   'snapshotBackupId',"snapshotBackupId",'errorMessage',"errorMessage",
                   'createdBy',"createdBy",'createdAt',"createdAt",'updatedAt',"updatedAt",
                   'completedAt',"completedAt")
                   FROM "TenantMigrationJob" WHERE tenant_id=$1
                   ORDER BY "createdAt" DESC LIMIT 50"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(json!({"items": rows.into_iter().map(|r| r.0).collect::<Vec<_>>()}))
        })
    })
    .await?;
    Ok(Json(out))
}
pub async fn create(
    State(s): State<TenantMigrationState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(d): Json<CreateMigration>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let direction = match d.direction.as_deref() {
        Some(v @ ("export" | "import")) => v.to_string(),
        _ => {
            return Err(ApiError::bad(
                "direction must be one of the following values: export, import",
            ));
        }
    };
    let mode = match d.mode.as_deref() {
        None => "replace".to_string(),
        Some(v @ ("replace" | "merge")) => v.to_string(),
        _ => {
            return Err(ApiError::bad(
                "mode must be one of the following values: replace, merge",
            ));
        }
    };
    let transport = match d.transport.as_deref() {
        None => "online".to_string(),
        Some(v @ ("online" | "file")) => v.to_string(),
        _ => {
            return Err(ApiError::bad(
                "transport must be one of the following values: online, file",
            ));
        }
    };
    let hours = validity(d.validity_hours, Some(12))?;
    let expires = rules::link_expires_at(now_unix(), hours)
        .map_err(|_| ApiError::bad("validityHours must be one of 1, 6, 12, 24, 72"))?;
    let mut entropy = [0u8; 32];
    {
        use std::io::Read;
        std::fs::File::open("/dev/urandom")
            .and_then(|mut f| f.read_exact(&mut entropy))
            .map_err(|_| ApiError::bad("entropy unavailable"))?;
    }
    let (token, secret_hash) = rules::issue_link_token(&entropy);
    let job_id = Uuid::new_v4().to_string();
    let link_id = Uuid::new_v4().to_string();
    let created_by = user.map(|Extension(u)| u.user_id);
    let checklist =
        serde_json::to_value(rules::default_reconnect_checklist()).unwrap_or_else(|_| json!([]));
    let (jid, lid) = (job_id.clone(), link_id.clone());
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "TenantMigrationJob"
                   (tenant_id,id,direction,mode,transport,phase,"reconnectChecklist","createdBy")
                   VALUES ($1,$2,$3,$4,$5,'link_issued',$6::jsonb,$7)"#,
            )
            .bind(t)
            .bind(&jid)
            .bind(&direction)
            .bind(&mode)
            .bind(&transport)
            .bind(&checklist)
            .bind(&created_by)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            sqlx::query(
                r#"INSERT INTO "TenantMigrationLink"
                   (tenant_id,id,"jobId","secretHash","validityHours","expiresAt","createdBy")
                   VALUES ($1,$2,$3,$4,$5,to_timestamp($6),$7)"#,
            )
            .bind(t)
            .bind(&lid)
            .bind(&jid)
            .bind(&secret_hash)
            .bind(i64::from(hours))
            .bind(expires as f64)
            .bind(&created_by)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    // Raw token returned exactly once; only its hash is stored.
    Ok(Json(json!({
        "jobId": job_id, "linkId": link_id, "token": token,
        "expiresAt": repo::iso(expires), "validityHours": hours,
    })))
}
pub async fn extend(
    State(s): State<TenantMigrationState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(d): Json<ExtendLink>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let hours = validity(d.validity_hours, None)?;
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let row: Option<(f64, Option<Value>)> = sqlx::query_as(
                r#"SELECT EXTRACT(EPOCH FROM "expiresAt")::float8, to_jsonb("revokedAt")
                   FROM "TenantMigrationLink" WHERE tenant_id=$1 AND id=$2"#,
            )
            .bind(t)
            .bind(&id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (current, revoked) =
                row.ok_or_else(|| ApiError::not_found("Migration link not found"))?;
            if revoked.is_some_and(|v| !v.is_null()) {
                return Err(ApiError::bad("Migration link is revoked"));
            }
            let expires = rules::extend_expiry(current as i64, now_unix(), hours)
                .map_err(|_| ApiError::bad("validityHours must be one of 1, 6, 12, 24, 72"))?;
            sqlx::query(
                r#"UPDATE "TenantMigrationLink"
                   SET "expiresAt"=to_timestamp($3),"validityHours"=$4,"updatedAt"=CURRENT_TIMESTAMP
                   WHERE tenant_id=$1 AND id=$2"#,
            )
            .bind(t)
            .bind(&id)
            .bind(expires as f64)
            .bind(i64::from(hours))
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(json!({"linkId": id, "expiresAt": repo::iso(expires)}))
        })
    })
    .await?;
    Ok(Json(out))
}
pub async fn revoke(
    State(s): State<TenantMigrationState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let row: Option<(String,)> = sqlx::query_as(
                r#"UPDATE "TenantMigrationLink"
                   SET "revokedAt"=CURRENT_TIMESTAMP,"updatedAt"=CURRENT_TIMESTAMP
                   WHERE tenant_id=$1 AND id=$2 AND "revokedAt" IS NULL
                   RETURNING "jobId""#,
            )
            .bind(t)
            .bind(&id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (job_id,) = row.ok_or_else(|| ApiError::not_found("Migration link not found"))?;
            sqlx::query(
                r#"UPDATE "TenantMigrationJob" SET phase='revoked',"updatedAt"=CURRENT_TIMESTAMP
                   WHERE tenant_id=$1 AND id=$2 AND phase IN ('created','link_issued')"#,
            )
            .bind(t)
            .bind(&job_id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(json!({"linkId": id, "revoked": true}))
        })
    })
    .await?;
    Ok(Json(out))
}
pub async fn claim(
    State(s): State<TenantMigrationState>,
    ctx: Option<Extension<TenantContext>>,
    Json(d): Json<Claim>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let token = d.token.unwrap_or_default();
    let secret = rules::parse_link_token(&token)
        .ok_or_else(|| ApiError::bad("Invalid migration code"))?
        .to_string();
    let hash = rules::hash_link_secret(&secret);
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            type LinkRow = (String, String, String, f64, Option<Value>, Option<Value>);
            let row: Option<LinkRow> = sqlx::query_as(
                r#"SELECT id,"jobId","secretHash",EXTRACT(EPOCH FROM "expiresAt")::float8,
                       to_jsonb("claimedAt"),to_jsonb("revokedAt")
                       FROM "TenantMigrationLink" WHERE tenant_id=$1 AND "secretHash"=$2"#,
            )
            .bind(t)
            .bind(&hash)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (link_id, job_id, stored, expires, _claimed, revoked) = row
                .filter(|r| rules::link_secret_matches(&secret, &r.2))
                .ok_or_else(|| ApiError::bad("Invalid migration code"))?;
            let _ = stored;
            if revoked.is_some_and(|v| !v.is_null()) {
                return Err(ApiError::bad("Migration link is revoked"));
            }
            if expires <= now_unix() as f64 {
                return Err(ApiError::bad("Migration link has expired"));
            }
            let claimed: Option<(String,)> = sqlx::query_as(
                r#"UPDATE "TenantMigrationLink"
                   SET "claimedAt"=CURRENT_TIMESTAMP,"updatedAt"=CURRENT_TIMESTAMP
                   WHERE tenant_id=$1 AND id=$2 AND "claimedAt" IS NULL
                   RETURNING "jobId""#,
            )
            .bind(t)
            .bind(&link_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if claimed.is_none() {
                return Err(ApiError::bad("Migration link was already used"));
            }
            sqlx::query(
                r#"UPDATE "TenantMigrationJob" SET phase='claimed',"updatedAt"=CURRENT_TIMESTAMP
                   WHERE tenant_id=$1 AND id=$2"#,
            )
            .bind(t)
            .bind(&job_id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(json!({"jobId": job_id, "phase": "claimed"}))
        })
    })
    .await?;
    Ok(Json(out))
}
async fn upload_status_value(
    s: &TenantMigrationState,
    t: Uuid,
    job_id: &str,
    total_override: Option<i64>,
) -> Result<Value, ApiError> {
    let job_id = job_id.to_string();
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let job = repo::job(conn, t, &job_id).await?;
            let total =
                total_override.unwrap_or_else(|| job["uploadTotalBytes"].as_i64().unwrap_or(0));
            let rows: Vec<(i64,)> = sqlx::query_as(
                r#"SELECT "index" FROM "TenantMigrationChunk" WHERE tenant_id=$1 AND "jobId"=$2"#,
            )
            .bind(t)
            .bind(&job_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let mut received: Vec<i64> = rows.into_iter().map(|r| r.0).collect();
            received.sort_unstable();
            let received_u: std::collections::HashSet<u64> = received
                .iter()
                .filter_map(|v| u64::try_from(*v).ok())
                .collect();
            let missing: Vec<u64> = if total > 0 {
                rules::missing_chunk_indexes(
                    total as u64,
                    ecomate_domain::migration::CHUNK_BYTES,
                    &received_u,
                )
            } else {
                Vec::new()
            };
            Ok::<_, ApiError>(json!({
                "jobId": job_id, "totalBytes": total,
                "chunkBytes": ecomate_domain::migration::CHUNK_BYTES,
                "received": received, "missing": missing,
                "complete": total > 0 && missing.is_empty(),
            }))
        })
    })
    .await
}
pub async fn upload_status(
    State(s): State<TenantMigrationState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    Ok(Json(upload_status_value(&s, t, &id, None).await?))
}
pub async fn upload_chunk(
    State(s): State<TenantMigrationState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(d): Json<UploadChunk>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let index = d.index.unwrap_or(-1);
    let total = d.total_bytes.unwrap_or(0);
    let sha = d.sha256.clone().unwrap_or_default();
    // Node order: getJob -> size -> checksum -> existing -> storage.
    let data = base64_decode(d.data_base64.as_deref().unwrap_or_default());
    let existing = with_tenant(&s.db, t, ro(), |conn| {
        let id = id.clone();
        Box::pin(async move {
            repo::job(conn, t, &id).await?;
            let row: Option<(String,)> = sqlx::query_as(
                r#"SELECT sha256 FROM "TenantMigrationChunk"
                   WHERE tenant_id=$1 AND "jobId"=$2 AND "index"=$3"#,
            )
            .bind(t)
            .bind(&id)
            .bind(index)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.map(|r| r.0))
        })
    })
    .await?;
    if data.len() as u64 > ecomate_domain::migration::CHUNK_BYTES {
        return Err(ApiError::bad("Chunk too large"));
    }
    let digest: String = Sha256::digest(&data)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if digest != sha {
        return Err(ApiError::bad("Chunk checksum mismatch"));
    }
    if let Some(prev) = existing {
        if prev != sha {
            return Err(ApiError::bad(
                "MIG_E_CHUNK_CONFLICT: different bytes for received chunk",
            ));
        }
        // Idempotent re-upload: Node returns status without storage.
        return Ok(Json(upload_status_value(&s, t, &id, Some(total)).await?));
    }
    // Node: store chunk bytes in private backup namespace, insert
    // chunk row (ON CONFLICT DO NOTHING), setPhase full_copy with
    // uploadTotalBytes, return upload status.
    let key = storage::create_backup_key(
        &format!("tenants/{t}/migration-upload"),
        &format!("{id}-{index}.chunk"),
    )?;
    let bytes = data.len() as i64;
    storage::store_backup(&key, data).await?;
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        let (id, sha, key) = (id.clone(), sha.clone(), key.clone());
        Box::pin(async move {
            repo::insert_chunk(conn, t, &id, index, bytes, &sha, &key).await?;
            repo::set_phase_upload(conn, t, &id, total).await
        })
    })
    .await?;
    Ok(Json(upload_status_value(&s, t, &id, Some(total)).await?))
}
fn base64_decode(s: &str) -> Vec<u8> {
    // Node Buffer.from(x,'base64') is lenient; checksum gate catches junk.
    let mut vals = Vec::with_capacity(s.len() * 3 / 4);
    let mut acc: u32 = 0;
    let mut nbits = 0;
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            _ => continue,
        } as u32;
        acc = (acc << 6) | v;
        nbits += 6;
        if nbits >= 8 {
            nbits -= 8;
            vals.push((acc >> nbits) as u8);
        }
    }
    vals
}
pub async fn package_chunk(
    State(s): State<TenantMigrationState>,
    ctx: Option<Extension<TenantContext>>,
    Path((id, index)): Path<(String, String)>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let job = with_tenant(&s.db, t, ro(), |conn| {
        let id = id.clone();
        Box::pin(async move { repo::job(conn, t, &id).await })
    })
    .await?;
    let total = job["packageBytes"].as_i64().unwrap_or(0);
    if job["packageKey"].is_null() || total == 0 {
        return Err(ApiError::bad("Migration package not exported yet"));
    }
    let idx: i64 = index.parse().unwrap_or(-1);
    if idx < 0 || idx as u64 * ecomate_domain::migration::CHUNK_BYTES >= total as u64 {
        return Err(ApiError::bad("Chunk index out of range"));
    }
    // Node reads the byte range from private backup storage;
    // the seam loads the whole object, slicing in memory.
    let package_key = job["packageKey"].as_str().unwrap_or_default().to_string();
    let data = storage::read_backup(&package_key).await?;
    if data.len() as i64 != total {
        return Err(ApiError(HttpError::plain(
            500,
            "Migration package size mismatch",
        )));
    }
    let start = (idx as u64 * ecomate_domain::migration::CHUNK_BYTES) as usize;
    let end = usize::min(
        data.len(),
        start + ecomate_domain::migration::CHUNK_BYTES as usize,
    );
    let chunk = &data[start..end];
    use base64::Engine;
    Ok(Json(json!({
        "jobId": id,
        "index": idx,
        "chunks": (total as u64).div_ceil(ecomate_domain::migration::CHUNK_BYTES),
        "totalBytes": total,
        "sha256": ecomate_domain::migration::sha256_hex(chunk),
        "dataBase64": base64::engine::general_purpose::STANDARD.encode(chunk),
    })))
}
/// Conditional-501 for legs whose wire/storage contract is not
/// in evidence. Message names the exact missing leg so the gap
/// is never mistaken for a completed transfer.
fn data_plane_501(leg: &str, reason: &str) -> ApiError {
    ApiError::not_implemented(&format!(
        "tenant-migration {leg} leg not yet ported: {reason}"
    ))
}

async fn get_job(s: &TenantMigrationState, t: Uuid, id: &str) -> Result<Value, ApiError> {
    let id = id.to_string();
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::job(conn, t, &id).await })
    })
    .await
}

fn check_passphrase(passphrase: Option<&str>) -> Result<(), ApiError> {
    ecomate_domain::migration::check_passphrase(passphrase.unwrap_or_default())
        .map_err(|e| ApiError::bad(e.to_string()))
}

fn parse_mode(raw: Option<&str>) -> Result<Option<Mode>, ApiError> {
    match raw {
        None => Ok(None),
        Some("replace") => Ok(Some(Mode::Replace)),
        Some("merge") => Ok(Some(Mode::Merge)),
        _ => Err(ApiError::bad(
            "mode must be one of the following values: replace, merge",
        )),
    }
}

fn mode_str(mode: Mode) -> &'static str {
    match mode {
        Mode::Replace => "replace",
        Mode::Merge => "merge",
    }
}

/// Node archiveEncryptionKey(): snapshot passphrase source.
/// Missing env is a hard 500 before any snapshot/apply mutation.
/// The value itself is never logged or returned.
fn archive_passphrase() -> Result<String, ApiError> {
    ["TENANT_BACKUP_ENCRYPTION_KEY", "INTERNAL_SERVICE_SECRET"]
        .iter()
        .find_map(|k| std::env::var(k).ok().filter(|v| !v.is_empty()))
        .ok_or_else(|| {
            ApiError(HttpError::plain(
                500,
                "Tenant backup encryption key is not configured (TENANT_BACKUP_ENCRYPTION_KEY or INTERNAL_SERVICE_SECRET)",
            ))
        })
}

/// Job-row update after a data-plane leg has actually succeeded
/// (or, for snapshotKey/verifying, after the snapshot object is
/// stored). Column names are the evidenced job fields.
async fn update_job(
    s: &TenantMigrationState,
    t: Uuid,
    id: &str,
    sql: &'static str,
    binds: Vec<Value>,
) -> Result<(), ApiError> {
    let id = id.to_string();
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let mut query = sqlx::query(sqlx::AssertSqlSafe(sql)).bind(t).bind(&id);
            for bind in &binds {
                query = match bind {
                    Value::String(v) => query.bind(v.clone()),
                    Value::Number(v) => query.bind(v.as_i64().unwrap_or_default()),
                    other => query.bind(other.clone()),
                };
            }
            query.execute(&mut *conn).await.map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await
}

async fn mark_failed(s: &TenantMigrationState, t: Uuid, id: &str, err: &ApiError) {
    let message = err
        .0
        .message
        .as_str()
        .unwrap_or("Migration failed")
        .chars()
        .take(1000)
        .collect::<String>();
    let _ = update_job(
        s,
        t,
        id,
        r#"UPDATE "TenantMigrationJob"
           SET phase='failed', "errorMessage"=$3, "updatedAt"=CURRENT_TIMESTAMP
           WHERE tenant_id=$1 AND id=$2"#,
        vec![json!(message)],
    )
    .await;
}

/// Node assembleUploaded: complete check, per-chunk storage read
/// + sha256 verify, assembled size check.
async fn assemble_uploaded(
    s: &TenantMigrationState,
    t: Uuid,
    job_id: &str,
) -> Result<Vec<u8>, ApiError> {
    let status = upload_status_value(s, t, job_id, None).await?;
    if status["complete"] != json!(true) {
        let missing: Vec<String> = status["missing"]
            .as_array()
            .map(|a| a.iter().map(|v| v.to_string()).collect())
            .unwrap_or_default();
        return Err(ApiError::bad(format!(
            "Upload incomplete: missing chunks {}",
            missing.join(",")
        )));
    }
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        let job_id = job_id.to_string();
        Box::pin(async move { repo::chunk_rows(conn, t, &job_id).await })
    })
    .await?;
    let mut pkg: Vec<u8> = Vec::new();
    for (index, sha, key) in rows {
        let data = storage::read_backup(&key).await?;
        if ecomate_domain::migration::sha256_hex(&data) != sha {
            return Err(ApiError::bad(format!("Stored chunk {index} corrupted")));
        }
        pkg.extend_from_slice(&data);
    }
    if pkg.len() as i64 != status["totalBytes"].as_i64().unwrap_or_default() {
        return Err(ApiError::bad("Assembled package size mismatch"));
    }
    Ok(pkg)
}

pub async fn export_package(
    State(s): State<TenantMigrationState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(d): Json<PassphraseBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let job = get_job(&s, t, &id).await?;
    check_passphrase(d.passphrase.as_deref())?;
    let mode = parse_mode(job["mode"].as_str())?.unwrap_or(Mode::DEFAULT);
    // Catalog + COPY snapshot + seal + store all happen before
    // the job row moves: a failure leaves phase/packageKey as-is.
    let mut conn = connect_tenant_client(t).await?;
    let catalog = pipeline::catalog(&mut conn).await?;
    let (pkg, manifest) = pipeline::build_package(
        &mut conn,
        t,
        &catalog,
        mode,
        d.passphrase.as_deref().unwrap_or_default(),
    )
    .await?;
    let key =
        storage::create_backup_key(&format!("tenants/{t}/migration"), &format!("{id}.ecomate"))?;
    let package_bytes = pkg.len() as i64;
    storage::store_backup(&key, pkg).await?;
    update_job(
        &s,
        t,
        &id,
        r#"UPDATE "TenantMigrationJob"
           SET phase='full_copy', "packageKey"=$3, "packageBytes"=$4,
               "updatedAt"=CURRENT_TIMESTAMP
           WHERE tenant_id=$1 AND id=$2"#,
        vec![json!(key), json!(package_bytes)],
    )
    .await?;
    Ok(Json(json!({
        "jobId": id,
        "phase": "full_copy",
        "packageBytes": package_bytes,
        "chunks": (package_bytes as u64)
            .div_ceil(ecomate_domain::migration::CHUNK_BYTES),
        "tables": manifest.tables.len(),
        "watermark": manifest.watermark,
    })))
}

/// Shared import/rollback apply: unpack (verify+decrypt),
/// decode bundle, validate against target catalog — all before
/// mutation — then single-transaction apply.
async fn apply_package_bytes(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
    pkg: &[u8],
    passphrase: &str,
    mode_override: Option<Mode>,
) -> Result<(ecomate_domain::migration::Manifest, Mode, u64), ApiError> {
    let (header, plaintext) = crypto::unpack_package(pkg, passphrase)?;
    let segments = decode_bundle(&plaintext).map_err(|e| ApiError::bad(e.to_string()))?;
    let catalog = pipeline::catalog(conn).await?;
    let prepared = pipeline::validate_segments(&header.manifest, &segments, &catalog, t)?;
    let mode = mode_override.unwrap_or(header.manifest.mode);
    let rows = pipeline::apply_tables(conn, t, &catalog, &prepared, mode).await?;
    Ok((header.manifest, mode, rows))
}

pub async fn import_package(
    State(s): State<TenantMigrationState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(d): Json<PassphraseBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let mode_override = parse_mode(d.mode.as_deref())?;
    let job = get_job(&s, t, &id).await?;
    // Node package source order: uploaded chunks, else stored
    // exported package, else 400.
    let pkg = if job["uploadTotalBytes"].as_i64().unwrap_or_default() > 0 {
        assemble_uploaded(&s, t, &id).await?
    } else if let Some(key) = job["packageKey"].as_str().filter(|k| !k.is_empty()) {
        storage::read_backup(key).await?
    } else {
        return Err(ApiError::bad("No package uploaded or exported"));
    };
    check_passphrase(d.passphrase.as_deref())?;
    let passphrase = d.passphrase.clone().unwrap_or_default();
    // Validate the whole package against the target catalog
    // before snapshot or apply mutate anything. The apply leg
    // re-validates on its own connection state; this pass is
    // the zero-mutation gate (bad package = tenant untouched,
    // no snapshot churn, phase unchanged).
    let mut conn = connect_tenant_client(t).await?;
    let (header, plaintext) = crypto::unpack_package(&pkg, &passphrase)?;
    let segments = decode_bundle(&plaintext).map_err(|e| ApiError::bad(e.to_string()))?;
    let catalog = pipeline::catalog(&mut conn).await?;
    let prepared = pipeline::validate_segments(&header.manifest, &segments, &catalog, t)?;
    let mode = mode_override.unwrap_or(header.manifest.mode);
    // Pre-import snapshot (SPEC §12), sealed under the archive
    // key; missing key fails before any mutation.
    let archive = archive_passphrase()?;
    let (snapshot, _snapshot_manifest) =
        pipeline::build_package(&mut conn, t, &catalog, Mode::Replace, &archive).await?;
    let snapshot_key = storage::create_backup_key(
        &format!("tenants/{t}/migration-snapshot"),
        &format!("{id}.ecomate"),
    )?;
    storage::store_backup(&snapshot_key, snapshot).await?;
    update_job(
        &s,
        t,
        &id,
        r#"UPDATE "TenantMigrationJob"
           SET phase='verifying', "snapshotKey"=$3, "updatedAt"=CURRENT_TIMESTAMP
           WHERE tenant_id=$1 AND id=$2"#,
        vec![json!(snapshot_key)],
    )
    .await?;
    let rows = match pipeline::apply_tables(&mut conn, t, &catalog, &prepared, mode).await {
        Ok(rows) => rows,
        Err(e) => {
            // Apply tx rolled back; snapshot stays for rollback.
            mark_failed(&s, t, &id, &e).await;
            return Err(e);
        }
    };
    let checklist =
        serde_json::to_value(&header.manifest.reconnect_checklist).unwrap_or_else(|_| json!([]));
    update_job(
        &s,
        t,
        &id,
        r#"UPDATE "TenantMigrationJob"
           SET phase='completed', progress=100,
               "reconnectChecklist"=$3::jsonb,
               "completedAt"=CURRENT_TIMESTAMP, "updatedAt"=CURRENT_TIMESTAMP
           WHERE tenant_id=$1 AND id=$2"#,
        vec![checklist],
    )
    .await?;
    Ok(Json(json!({
        "jobId": id,
        "phase": "completed",
        "mode": mode_str(mode),
        "tables": prepared.len(),
        "rows": rows,
        "watermark": header.manifest.watermark,
    })))
}

pub async fn rollback(
    State(s): State<TenantMigrationState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let job = get_job(&s, t, &id).await?;
    let Some(key) = job["snapshotKey"].as_str().filter(|k| !k.is_empty()) else {
        return Err(ApiError::bad("No migration snapshot for this job"));
    };
    let pkg = storage::read_backup(key).await?;
    // Node seals snapshots under archiveEncryptionKey(); missing
    // env is a hard 500 before any apply.
    let archive = archive_passphrase()?;
    let mut conn = connect_tenant_client(t).await?;
    let (manifest, _mode, rows) =
        apply_package_bytes(&mut conn, t, &pkg, &archive, Some(Mode::Replace)).await?;
    update_job(
        &s,
        t,
        &id,
        r#"UPDATE "TenantMigrationJob"
           SET phase='rolled_back', "updatedAt"=CURRENT_TIMESTAMP
           WHERE tenant_id=$1 AND id=$2"#,
        vec![],
    )
    .await?;
    Ok(Json(json!({
        "jobId": id,
        "phase": "rolled_back",
        "tables": manifest.tables.len(),
        "rows": rows,
    })))
}

fn require_tenant_db_url() -> Result<String, ApiError> {
    std::env::var("TENANT_DATABASE_URL")
        .ok()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| {
            ApiError(HttpError::plain(
                500,
                "TENANT_DATABASE_URL is required for migration",
            ))
        })
}

/// Node connectTenantClient: dedicated TENANT_DATABASE_URL
/// session with app.tenant_id startup option, fail-closed when
/// the role can bypass RLS or the tenant setting mismatches.
async fn connect_tenant_client(t: Uuid) -> Result<sqlx::PgConnection, ApiError> {
    use sqlx::Connection;
    use std::str::FromStr;
    let url = require_tenant_db_url()?;
    let opts = sqlx::postgres::PgConnectOptions::from_str(&url)
        .map_err(|_| ApiError(HttpError::plain(500, "TENANT_DATABASE_URL is invalid")))?
        .options([("app.tenant_id", t.to_string())]);
    let mut conn = sqlx::PgConnection::connect_with(&opts)
        .await
        .map_err(repo::db_err)?;
    let row: Option<(bool, bool, Option<String>)> = sqlx::query_as(
        "SELECT rolbypassrls, rolsuper,          current_setting('app.tenant_id', true)          FROM pg_roles WHERE rolname = current_user",
    )
    .fetch_optional(&mut conn)
    .await
    .map_err(repo::db_err)?;
    match row {
        Some((true, _, _)) | Some((_, true, _)) | None => Err(ApiError(HttpError::plain(
            500,
            "Migration refused: TENANT_DATABASE_URL role can bypass RLS",
        ))),
        Some((false, false, ref tenant)) if tenant.as_deref() != Some(t.to_string().as_str()) => {
            Err(ApiError(HttpError::plain(
                500,
                "Migration refused: tenant context mismatch",
            )))
        }
        Some(_) => Ok(conn),
    }
}

/// Node startDeltaCapture: capture function + per-table triggers
/// on the tenant-role session (DDL rights fail closed), then
/// watermark = change-log max seq, phase -> delta.
pub async fn delta_start(
    State(s): State<TenantMigrationState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    get_job(&s, t, &id).await?;
    let mut conn = connect_tenant_client(t).await?;
    let tables = repo::delta_tables(&mut conn).await?;
    sqlx::query(
        r#"CREATE OR REPLACE FUNCTION public.migration_capture() RETURNS trigger AS $$
           DECLARE pk jsonb;
           BEGIN
             pk := to_jsonb(COALESCE(NEW, OLD));
             INSERT INTO "TenantMigrationChangeLog"
               (tenant_id, "jobId", "tableName", op, pk)
             VALUES (
               (NULLIF(current_setting('app.tenant_id', true), ''))::uuid,
               current_setting('app.migration_job', true),
               TG_TABLE_NAME,
               CASE TG_OP WHEN 'INSERT' THEN 'I' WHEN 'UPDATE' THEN 'U' ELSE 'D' END,
               pk
             );
             RETURN COALESCE(NEW, OLD);
           END $$ LANGUAGE plpgsql"#,
    )
    .execute(&mut conn)
    .await
    .map_err(repo::db_err)?;
    for table in &tables {
        let trigger: String = format!("mig_cap_{table}").chars().take(63).collect();
        let drop_sql = format!(
            "DROP TRIGGER IF EXISTS {} ON public.{}",
            repo::quote_ident(&trigger),
            repo::quote_ident(table)
        );
        sqlx::query(sqlx::AssertSqlSafe(drop_sql.as_str()))
            .execute(&mut conn)
            .await
            .map_err(repo::db_err)?;
        let create_sql = format!(
            "CREATE TRIGGER {} AFTER INSERT OR UPDATE OR DELETE ON public.{}              FOR EACH ROW EXECUTE FUNCTION public.migration_capture()",
            repo::quote_ident(&trigger),
            repo::quote_ident(table)
        );
        sqlx::query(sqlx::AssertSqlSafe(create_sql.as_str()))
            .execute(&mut conn)
            .await
            .map_err(repo::db_err)?;
    }
    let wm: (i64,) = sqlx::query_as(
        r#"SELECT COALESCE(MAX(seq), 0)::bigint
           FROM "TenantMigrationChangeLog" WHERE tenant_id = $1"#,
    )
    .bind(t)
    .fetch_one(&mut conn)
    .await
    .map_err(repo::db_err)?;
    with_tenant(&s.db, t, TxOptions::default(), |pool_conn| {
        let id = id.clone();
        Box::pin(async move {
            sqlx::query(
                r#"UPDATE "TenantMigrationJob" SET phase='delta', watermark=$3,
                     "updatedAt"=CURRENT_TIMESTAMP
                   WHERE tenant_id=$1 AND id=$2"#,
            )
            .bind(t)
            .bind(&id)
            .bind(wm.0)
            .execute(&mut *pool_conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({
        "jobId": id, "tables": tables.len(),
        "watermark": wm.0.to_string(),
    })))
}

/// Drop every mig_cap_* trigger on the tenant-role session,
/// failures swallowed per trigger (Node catch per drop).
async fn drop_capture_triggers(t: Uuid) -> Result<(), ApiError> {
    let mut conn = connect_tenant_client(t).await?;
    let triggers = repo::capture_triggers(&mut conn).await?;
    for (trigger, table) in triggers {
        let sql = format!(
            "DROP TRIGGER IF EXISTS {} ON public.{}",
            repo::quote_ident(&trigger),
            repo::quote_ident(&table)
        );
        let _ = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
            .execute(&mut conn)
            .await;
    }
    Ok(())
}

pub async fn delta_stop(
    State(s): State<TenantMigrationState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    get_job(&s, t, &id).await?;
    drop_capture_triggers(t).await?;
    Ok(Json(json!({"jobId": id, "stopped": true})))
}

pub async fn delta_fetch(
    State(s): State<TenantMigrationState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(d): Json<DeltaFetchBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    get_job(&s, t, &id).await?;
    // Node binds since as $2::bigint; junk fails the query.
    if d.since.as_deref().is_none_or(|v| v.parse::<i64>().is_err()) {
        return Err(ApiError::bad("since must be a watermark sequence number"));
    }
    check_passphrase(d.passphrase.as_deref())?;
    // Real read leg: collapse change log + fetch current rows.
    // The delta package encoding itself is not in evidence
    // (bundle segment kinds are table/file only), so sealing a
    // package here would invent a wire format the other side
    // cannot apply — conditional-501, zero mutation.
    let since: i64 = d.since.as_deref().unwrap_or_default().parse().unwrap_or(0);
    let mut conn = connect_tenant_client(t).await?;
    let catalog = pipeline::catalog(&mut conn).await?;
    let (changes, _watermark) = pipeline::delta_changes(&mut conn, t, &catalog, since).await?;
    let _ = changes.len();
    Err(data_plane_501(
        "delta fetch package",
        "delta package encoding not in evidence (bundle kinds are table/file only); change-log read/collapse/current-row fetch are wired",
    ))
}

pub async fn delta_apply(
    State(s): State<TenantMigrationState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(d): Json<DeltaApplyBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    get_job(&s, t, &id).await?;
    let pkg = base64_decode(d.package_base64.as_deref().unwrap_or_default());
    check_passphrase(d.passphrase.as_deref())?;
    // Full envelope validation first (header/digest/signature/
    // decrypt/bundle decode): a bad package 400s here, a good
    // one reaches the honest encoding gap with zero mutation.
    let (_header, plaintext) =
        crypto::unpack_package(&pkg, d.passphrase.as_deref().unwrap_or_default())?;
    decode_bundle(&plaintext).map_err(|e| ApiError::bad(e.to_string()))?;
    Err(data_plane_501(
        "delta apply package",
        "delta package encoding not in evidence (bundle kinds are table/file only); envelope verify/decrypt/bundle decode are wired",
    ))
}

/// Node cutover: best-effort delta stop (errors swallowed), then
/// phase -> completed. Watermark echoed from the job row.
pub async fn cutover(
    State(s): State<TenantMigrationState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let job = get_job(&s, t, &id).await?;
    let _ = drop_capture_triggers(t).await;
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        let id = id.clone();
        Box::pin(async move { repo::set_phase_completed(conn, t, &id).await })
    })
    .await?;
    Ok(Json(json!({
        "jobId": id, "phase": "completed",
        "watermark": job["watermark"],
    })))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn data_plane_501_is_conditional_and_named() {
        let err = data_plane_501(
            "delta fetch package",
            "delta package encoding not in evidence",
        );
        assert_eq!(err.0.status, 501);
        let msg = err.0.message.as_str().unwrap_or_default();
        assert!(msg.contains("delta fetch package"));
        assert!(msg.contains("not in evidence"));
    }

    #[test]
    fn passphrase_gate_uses_node_message() {
        let err = check_passphrase(Some("short")).unwrap_err();
        assert_eq!(err.0.status, 400);
        assert_eq!(
            err.0.message.as_str(),
            Some("Migration package passphrase must be at least 12 characters")
        );
        assert!(check_passphrase(Some("long-enough-passphrase")).is_ok());
    }
}
