//! Tenant-migration handlers. Lifecycle (list/create/extend/revoke/
//! claim) + upload-status ported from Node service; data-plane IO
//! legs (export/import/rollback/delta/cutover/package storage)
//! honest 501 — COPY-stream + encrypted package + backup storage
//! seams not yet wired in Rust. Never fake a transfer.
use super::dto::*;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use ecomate_domain::migration::rules;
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
    Err(ApiError::not_implemented("upload chunk storage"))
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
    Err(ApiError::not_implemented("package chunk storage read"))
}
macro_rules! leg501 {
    ($name:ident, $leg:literal) => {
        pub async fn $name() -> HandlerResult {
            Err(ApiError::not_implemented($leg))
        }
    };
}
leg501!(
    export_package,
    "export package (COPY + encrypted package + storage)"
);
leg501!(
    import_package,
    "import package (snapshot + apply + rollback)"
);
leg501!(rollback, "rollback snapshot restore");
leg501!(delta_start, "delta capture start (triggers)");
leg501!(delta_stop, "delta capture stop");
leg501!(delta_fetch, "delta fetch package");
leg501!(delta_apply, "delta apply package");
leg501!(cutover, "cutover");
