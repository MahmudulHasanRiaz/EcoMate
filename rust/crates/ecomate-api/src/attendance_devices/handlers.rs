//! Thin attendance-device handlers (Node attendance-devices.service.ts
//! and attendance-settings.service.ts). TCP probe (test/sync,
//! probe.rs) and credential encryption (AppCipher, Node
//! EncryptionService format) implemented; credentials never
//! plaintext at rest / never returned.
use super::dto::*;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::body::Bytes;
use axum::extract::{Extension, Path, Query, State};
use axum::http::HeaderMap;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Map, Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct AttendanceDevicesState {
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
fn req_str<'a>(m: &'a Map<String, Value>, k: &str) -> Result<&'a str, ApiError> {
    m.get(k)
        .and_then(Value::as_str)
        .filter(|x| !x.is_empty())
        .ok_or_else(|| ApiError::bad(format!("{k} should not be empty")))
}
fn opt_str(m: &Map<String, Value>, k: &str) -> Result<Option<String>, ApiError> {
    match m.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(x)) => Ok(Some(x.clone())),
        Some(_) => Err(ApiError::bad(format!("{k} must be a string"))),
    }
}
fn opt_port(m: &Map<String, Value>) -> Result<Option<i32>, ApiError> {
    match m.get("port") {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            let n = v
                .as_i64()
                .ok_or_else(|| ApiError::bad("port must be an integer number"))?;
            if !(1..=65535).contains(&n) {
                return Err(ApiError::bad("port must not be greater than 65535"));
            }
            Ok(Some(n as i32))
        }
    }
}
fn opt_bool(m: &Map<String, Value>, k: &str) -> Result<Option<bool>, ApiError> {
    match m.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(x)) => Ok(Some(*x)),
        Some(_) => Err(ApiError::bad(format!("{k} must be a boolean value"))),
    }
}

pub async fn list_devices(
    State(s): State<AttendanceDevicesState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {} AS j FROM "AttendanceDevice" d WHERE d.tenant_id=$1
                   ORDER BY d."createdAt" DESC, d.id DESC"#,
                repo::DEVICE_LIST_JSON
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(Value::Array(rows.into_iter().map(|r| r.0).collect()))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn create_device(
    State(s): State<AttendanceDevicesState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let m = body
        .as_object()
        .ok_or_else(|| ApiError::bad("name should not be empty"))?;
    let name = req_str(m, "name")?.to_string();
    let device_type = req_str(m, "deviceType")?.to_string();
    // Node: `if (dto.credentialsEncrypted) data.credentialsEncrypted
    // = encryption.encrypt(...)` — empty string is falsy (skipped),
    // missing/invalid APP_ENCRYPTION_KEY throws (500, fail closed,
    // never plaintext at rest).
    let credentials_encrypted: Option<String> = match m.get("credentialsEncrypted") {
        None | Some(Value::Null) => None,
        Some(Value::String(x)) if x.is_empty() => None,
        Some(Value::String(x)) => {
            let cipher = ecomate_integrations::seams::AppCipher::from_env()
                .map_err(|e| ApiError(ecomate_core::error::HttpError::plain(500, e)))?;
            Some(
                cipher
                    .encrypt(x)
                    .map_err(|e| ApiError(ecomate_core::error::HttpError::plain(500, e)))?,
            )
        }
        Some(_) => return Err(ApiError::bad("credentialsEncrypted must be a string")),
    };
    let vendor = opt_str(m, "vendor")?;
    let identifier = opt_str(m, "identifier")?;
    let location = opt_str(m, "location")?;
    let connection = opt_str(m, "connectionMethod")?.unwrap_or_else(|| "API".into());
    let host = opt_str(m, "host")?;
    let port = opt_port(m)?;
    let enabled = opt_bool(m, "enabled")?;
    let actor = user.map(|Extension(u)| u.user_id);
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"INSERT INTO "AttendanceDevice" AS d
                   (tenant_id,id,name,"deviceType",vendor,identifier,location,
                    "connectionMethod",host,port,enabled,"syncStatus","lastSyncAt",
                    "lastSyncError","credentialsEncrypted","createdById","createdAt","updatedAt")
                   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'IDLE',NULL,NULL,$12,$13,
                           (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))
                   RETURNING {} AS j"#,
                repo::DEVICE_JSON
            );
            let row: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(name)
                .bind(device_type)
                .bind(vendor)
                .bind(identifier)
                .bind(location)
                .bind(connection)
                .bind(host)
                .bind(port)
                .bind(enabled.unwrap_or(false))
                .bind(credentials_encrypted)
                .bind(actor)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.0)
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn update_device(
    State(s): State<AttendanceDevicesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let m = body.as_object().cloned().unwrap_or_default();
    // Node strips syncStatus/credentialsEncrypted; whitelist only.
    // Present-vs-absent preserved (explicit null clears nullable).
    enum Bind {
        S(Option<String>),
        I(Option<i32>),
        B(Option<bool>),
    }
    let mut sets: Vec<String> = Vec::new();
    let mut binds: Vec<Bind> = Vec::new();
    for col in [
        "name",
        "deviceType",
        "vendor",
        "identifier",
        "location",
        "connectionMethod",
        "host",
    ] {
        if m.contains_key(col) {
            let v = opt_str(&m, col)?;
            if matches!(col, "name" | "deviceType") {
                req_str(&m, col)?;
            }
            sets.push(format!("\"{col}\"=${}", sets.len() + 3));
            binds.push(Bind::S(v));
        }
    }
    if m.contains_key("port") {
        sets.push(format!("\"port\"=${}", sets.len() + 3));
        binds.push(Bind::I(opt_port(&m)?));
    }
    if m.contains_key("enabled") {
        sets.push(format!("\"enabled\"=${}", sets.len() + 3));
        binds.push(Bind::B(opt_bool(&m, "enabled")?));
    }
    sets.push("\"updatedAt\"=(now() AT TIME ZONE 'UTC')".into());
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"UPDATE "AttendanceDevice" d SET {} WHERE d.tenant_id=$1 AND d.id=$2
                   RETURNING {} AS j"#,
                sets.join(", "),
                repo::DEVICE_JSON
            );
            let mut q = sqlx::query_as::<_, (Value,)>(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id);
            for b in binds {
                q = match b {
                    Bind::S(v) => q.bind(v),
                    Bind::I(v) => q.bind(v),
                    Bind::B(v) => q.bind(v),
                };
            }
            let row: Option<(Value,)> = q.fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
            row.map(|r| r.0)
                .ok_or_else(|| ApiError::not_found("Attendance device not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn delete_device(
    State(s): State<AttendanceDevicesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"DELETE FROM "AttendanceDevice" d WHERE d.tenant_id=$1 AND d.id=$2
                   RETURNING {} AS j"#,
                repo::DEVICE_JSON
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            row.map(|r| r.0)
                .ok_or_else(|| ApiError::not_found("Attendance device not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

/// test/sync shared device read (Node requireDeviceForSync):
/// 404, then host/port gate (400, verb-exact). Returns
/// (host, port, lastSyncAt ISO-or-null as pre-read).
async fn probe_gate(
    s: &AttendanceDevicesState,
    t: Uuid,
    id: &str,
    verb: &str,
) -> Result<(String, i32, Value), ApiError> {
    let id = id.to_string();
    let verb = verb.to_string();
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let row: Option<(Option<String>, Option<i32>, Option<String>)> = sqlx::query_as(
                r#"SELECT host, port,
                     CASE WHEN "lastSyncAt" IS NULL THEN NULL
                          ELSE to_char("lastSyncAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END
                   FROM "AttendanceDevice"
                   WHERE tenant_id=$1 AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (host, port, last_sync_at) =
                row.ok_or_else(|| ApiError::not_found("Attendance device not found"))?;
            // Node `if (!device.host || !device.port)`: empty host
            // and port 0 are falsy too.
            if host.as_deref().unwrap_or("").is_empty() || port.is_none_or(|p| p == 0) {
                return Err(ApiError::bad(format!(
                    "Device must have host and port configured before {verb}."
                )));
            }
            Ok::<_, ApiError>((
                host.unwrap_or_default(),
                port.unwrap_or_default(),
                last_sync_at.map_or(Value::Null, Value::String),
            ))
        })
    })
    .await
}

/// Node writeSyncState: status write outside the probe; a row
/// deleted between read and write is a 404 (packet51-C pin).
async fn write_sync_state(
    s: &AttendanceDevicesState,
    t: Uuid,
    id: &str,
    status: &str,
    last_sync_error: Option<Option<&str>>,
    touch_last_sync_at: bool,
) -> Result<(), ApiError> {
    let id = id.to_string();
    let status = status.to_string();
    let last_sync_error = last_sync_error.map(|o| o.map(str::to_string));
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let r = sqlx::query(
                r#"UPDATE "AttendanceDevice" SET
                     "syncStatus"=CASE $3
                       WHEN 'CONNECTED' THEN 'CONNECTED'
                       WHEN 'DISCONNECTED' THEN 'DISCONNECTED'
                       WHEN 'SYNCING' THEN 'SYNCING'
                       ELSE 'FAILED' END,
                     "lastSyncError"=CASE WHEN $4 THEN $5 ELSE "lastSyncError" END,
                     "lastSyncAt"=CASE WHEN $6 THEN (now() AT TIME ZONE 'UTC')
                                       ELSE "lastSyncAt" END,
                     "updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE tenant_id=$1 AND id=$2"#,
            )
            .bind(t)
            .bind(&id)
            .bind(&status)
            .bind(last_sync_error.is_some())
            .bind(last_sync_error.flatten())
            .bind(touch_last_sync_at)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if r.rows_affected() == 0 {
                return Err(ApiError::not_found("Attendance device not found"));
            }
            Ok::<_, ApiError>(())
        })
    })
    .await
}

fn now_iso_ms() -> String {
    // Node `new Date().toISOString()` shape (ms, Z).
    let now = time::OffsetDateTime::now_utc();
    format!(
        "{}.{:03}Z",
        now.format(&time::macros::format_description!(
            "[year]-[month]-[day]T[hour]:[minute]:[second]"
        ))
        .unwrap_or_default(),
        now.millisecond()
    )
}

/// POST …/test — Node testConnection: probe, persist
/// CONNECTED/DISCONNECTED + error, never throw on probe failure.
pub async fn test(
    State(s): State<AttendanceDevicesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (host, port, last_sync_at) = probe_gate(&s, t, &id, "testing the connection").await?;
    match super::probe::probe_tcp(&host, port).await {
        Err(error) => {
            write_sync_state(&s, t, &id, "DISCONNECTED", Some(Some(&error)), false).await?;
            Ok(Json(json!({"syncStatus": "DISCONNECTED", "error": error})))
        }
        Ok(()) => {
            write_sync_state(&s, t, &id, "CONNECTED", Some(None), false).await?;
            Ok(Json(
                json!({"syncStatus": "CONNECTED", "lastSyncAt": last_sync_at}),
            ))
        }
    }
}

/// POST …/sync — Node syncDevice: SYNCING first, probe, then
/// CONNECTED (+lastSyncAt=now) or FAILED (+error). No event pull
/// exists in Node either — the probe IS the sync.
pub async fn sync(
    State(s): State<AttendanceDevicesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (host, port, _last) = probe_gate(&s, t, &id, "syncing").await?;
    write_sync_state(&s, t, &id, "SYNCING", Some(None), false).await?;
    match super::probe::probe_tcp(&host, port).await {
        Err(error) => {
            write_sync_state(&s, t, &id, "FAILED", Some(Some(&error)), false).await?;
            Ok(Json(json!({"syncStatus": "FAILED", "error": error})))
        }
        Ok(()) => {
            write_sync_state(&s, t, &id, "CONNECTED", None, true).await?;
            Ok(Json(
                json!({"syncStatus": "CONNECTED", "lastSyncAt": now_iso_ms()}),
            ))
        }
    }
}

pub async fn list_mappings(
    State(s): State<AttendanceDevicesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let device: Option<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "AttendanceDevice" WHERE tenant_id=$1 AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if device.is_none() {
                return Err(ApiError::not_found("Attendance device not found"));
            }
            let sql = format!(
                r#"SELECT {} || jsonb_build_object('employee',
                     CASE WHEN e."employeeId" IS NULL THEN NULL ELSE
                       jsonb_build_object('employeeId',e."employeeId",
                         'betterAuthUserId',e."betterAuthUserId",
                         'betterAuthUser',jsonb_build_object('name',
                           COALESCE(TRIM(COALESCE(p."firstName",'') || ' ' ||
                                         COALESCE(p."lastName",'')),'')))
                     END) AS j
                   FROM "DeviceEmployeeMapping" m
                   LEFT JOIN "Employee" e ON e.id=m."employeeId" AND e.tenant_id=$1
                   LEFT JOIN "User" p ON p."betterAuthUserId"=e."betterAuthUserId"
                     AND p.tenant_id=$1
                   WHERE m.tenant_id=$1 AND m."deviceId"=$2
                   ORDER BY m."createdAt" DESC, m.id DESC"#,
                repo::MAPPING_JSON
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(Value::Array(rows.into_iter().map(|r| r.0).collect()))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn create_mapping(
    State(s): State<AttendanceDevicesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(d): Json<CreateMapping>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let employee_id = d
        .employee_id
        .filter(|x| !x.is_empty())
        .ok_or_else(|| ApiError::bad("employeeId should not be empty"))?;
    let device_employee_id = d
        .device_employee_id
        .filter(|x| !x.is_empty())
        .ok_or_else(|| ApiError::bad("deviceEmployeeId should not be empty"))?;
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let device: Option<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "AttendanceDevice" WHERE tenant_id=$1 AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if device.is_none() {
                return Err(ApiError::not_found("Attendance device not found"));
            }
            let employee: Option<(String, Option<String>)> = sqlx::query_as(
                r#"SELECT id, "attendanceMethod"::text FROM "Employee"
                   WHERE tenant_id=$1 AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&employee_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let Some((_, method)) = employee else {
                return Err(ApiError::not_found("Employee not found"));
            };
            if method.as_deref() == Some("NONE") {
                return Err(ApiError::bad(
                    "NONE method employees cannot be mapped to devices.",
                ));
            }
            let by_dev: Option<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "DeviceEmployeeMapping" WHERE tenant_id=$1
                   AND "deviceId"=$2 AND "deviceEmployeeId"=$3 LIMIT 1"#,
            )
            .bind(t)
            .bind(&id)
            .bind(&device_employee_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if by_dev.is_some() {
                return Err(ApiError::conflict(
                    "This device employee ID is already mapped to an employee.",
                ));
            }
            let by_emp: Option<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "DeviceEmployeeMapping" WHERE tenant_id=$1
                   AND "deviceId"=$2 AND "employeeId"=$3 LIMIT 1"#,
            )
            .bind(t)
            .bind(&id)
            .bind(&employee_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if by_emp.is_some() {
                return Err(ApiError::conflict(
                    "This employee is already mapped to this device.",
                ));
            }
            let sql = format!(
                r#"INSERT INTO "DeviceEmployeeMapping" AS m
                   (tenant_id,id,"deviceId","employeeId","deviceEmployeeId","createdAt","updatedAt")
                   VALUES ($1,$2,$3,$4,$5,(now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))
                   RETURNING {} AS j"#,
                repo::MAPPING_JSON
            );
            let row: Result<(Value,), sqlx::Error> =
                sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .bind(Uuid::new_v4().to_string())
                    .bind(&id)
                    .bind(&employee_id)
                    .bind(&device_employee_id)
                    .fetch_one(&mut *conn)
                    .await;
            match row {
                Ok(r) => Ok::<_, ApiError>(r.0),
                Err(e) if repo::is_unique(&e) => Err(ApiError::conflict(
                    "A mapping with the same device employee ID or employee already exists for this device.",
                )),
                Err(e) => Err(repo::db_err(e)),
            }
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn delete_mapping(
    State(s): State<AttendanceDevicesState>,
    ctx: Option<Extension<TenantContext>>,
    Path((id, mapping_id)): Path<(String, String)>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let r = sqlx::query(
                r#"DELETE FROM "DeviceEmployeeMapping"
                   WHERE tenant_id=$1 AND id=$2 AND "deviceId"=$3 RETURNING id"#,
            )
            .bind(t)
            .bind(&mapping_id)
            .bind(&id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if r.rows_affected() == 0 {
                return Err(ApiError::not_found("Device mapping not found"));
            }
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({"deleted": true})))
}

pub async fn ingest(
    State(s): State<AttendanceDevicesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let text = String::from_utf8_lossy(&body).into_owned();
    let ctype = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let is_csv = ctype.contains("text/csv") || ctype.contains("application/csv");
    // Node order: requireDeviceGate before parseEvents.
    let id2 = id.clone();
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let device: Option<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "AttendanceDevice" WHERE tenant_id=$1 AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&id2)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if device.is_none() {
                return Err(ApiError::not_found("Attendance device not found"));
            }
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    let (events, malformed) = repo::parse_events(&text, is_csv)?;
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let (mut ingested, mut duplicates, mut unmapped, mut skipped, mut failed) =
                (0i64, 0i64, 0i64, 0i64, malformed);
            for event in &events {
                let key = format!(
                    "{}:{}:{}",
                    id, event.device_employee_id, event.occurred_at_ms
                );
                let existing: Option<(String,)> = sqlx::query_as(
                    r#"SELECT id FROM "RawAttendanceEvent"
                       WHERE tenant_id=$1 AND "idempotencyKey"=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(&key)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                if existing.is_some() {
                    duplicates += 1;
                    continue;
                }
                let mapping: Option<(String, Option<String>)> = sqlx::query_as(
                    r#"SELECT m."employeeId", e."attendanceMethod"::text
                       FROM "DeviceEmployeeMapping" m
                       LEFT JOIN "Employee" e ON e.id=m."employeeId" AND e.tenant_id=$1
                       WHERE m.tenant_id=$1 AND m."deviceId"=$2
                       AND m."deviceEmployeeId"=$3 LIMIT 1"#,
                )
                .bind(t)
                .bind(&id)
                .bind(&event.device_employee_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                // PROCESSED leg = HrAttendanceService.ingestMachineEvent
                // (not in evidence / not ported): park FAILED with the
                // leg named, exactly Node's ingest-failure path, so
                // the raw event survives for replay. Never fake PROCESSED.
                let (status, employee_id, payload): (&str, Option<String>, Option<Value>) =
                    match &mapping {
                        None => ("UNMAPPED", None, None),
                        Some((emp, method)) if method.as_deref() == Some("NONE") => {
                            ("SKIPPED", Some(emp.clone()), None)
                        }
                        Some((emp, _)) => (
                            "FAILED",
                            Some(emp.clone()),
                            Some(json!({"error": "HrAttendanceService.ingestMachineEvent leg not yet ported (wave10 attendance-devices)"})),
                        ),
                    };
                let inserted: Option<(String,)> = sqlx::query_as(
                    r#"INSERT INTO "RawAttendanceEvent"
                       (tenant_id,id,"deviceId","deviceEmployeeId","employeeId","eventType",
                        "occurredAt","rawPayload","idempotencyKey",status,"ingestedAt")
                       VALUES ($1,$2,$3,$4,$5,$6::text,
                               ($7::timestamptz AT TIME ZONE 'UTC'),$8,$9,$10::text,
                               (now() AT TIME ZONE 'UTC'))
                       ON CONFLICT DO NOTHING RETURNING id"#,
                )
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(&id)
                .bind(&event.device_employee_id)
                .bind(&employee_id)
                .bind(&event.event_type)
                .bind(&event.occurred_at)
                .bind(&payload)
                .bind(&key)
                .bind(status)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                if inserted.is_none() {
                    duplicates += 1;
                    continue;
                }
                match status {
                    "UNMAPPED" => unmapped += 1,
                    "SKIPPED" => skipped += 1,
                    "FAILED" => failed += 1,
                    _ => ingested += 1,
                }
            }
            Ok::<_, ApiError>(json!({
                "total": events.len() as i64 + malformed,
                "ingested": ingested, "duplicates": duplicates,
                "unmapped": unmapped, "skipped": skipped, "failed": failed
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn list_events(
    State(s): State<AttendanceDevicesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Query(q): Query<EventsQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let parse_int = |v: &Option<String>, name: &str| -> Result<Option<i64>, ApiError> {
        match v {
            None => Ok(None),
            Some(x) => x.parse::<i64>().map(Some).map_err(|_| {
                ApiError::bad(format!(
                    "Validation failed (numeric string is expected) for {name}"
                ))
            }),
        }
    };
    let page = parse_int(&q.page, "page")?.unwrap_or(1).max(1);
    let per_page = parse_int(&q.per_page, "perPage")?
        .unwrap_or(50)
        .clamp(1, 100);
    let status = q.status.clone().filter(|x| !x.is_empty());
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let device: Option<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "AttendanceDevice" WHERE tenant_id=$1 AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if device.is_none() {
                return Err(ApiError::not_found("Attendance device not found"));
            }
            let sql = format!(
                r#"SELECT {} AS j, count(*) OVER() AS total FROM "RawAttendanceEvent" e
                   WHERE e.tenant_id=$1 AND e."deviceId"=$2
                   AND ($3::text IS NULL OR e.status::text=$3)
                   ORDER BY e."occurredAt" DESC, e.id DESC LIMIT $4 OFFSET $5"#,
                repo::EVENT_JSON
            );
            let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .bind(&status)
                .bind(per_page)
                .bind((page - 1) * per_page)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let total = if rows.is_empty() {
                // Window total absent on empty page; Node count query.
                let c: (i64,) = sqlx::query_as(
                    r#"SELECT count(*)::int FROM "RawAttendanceEvent" e
                       WHERE e.tenant_id=$1 AND e."deviceId"=$2
                       AND ($3::text IS NULL OR e.status::text=$3)"#,
                )
                .bind(t)
                .bind(&id)
                .bind(&status)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                c.0
            } else {
                rows[0].1
            };
            Ok::<_, ApiError>(json!({
                "items": rows.into_iter().map(|r| r.0).collect::<Vec<_>>(),
                "total": total, "page": page, "perPage": per_page
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn get_settings(
    State(s): State<AttendanceDevicesState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {} AS j FROM "AttendanceSettings" s
                   WHERE s.tenant_id=$1 AND s.id='global' LIMIT 1"#,
                repo::SETTINGS_JSON
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(
                row.map(|r| r.0)
                    .unwrap_or_else(|| json!({"id": "global", "mode": "APP"})),
            )
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn update_settings(
    State(s): State<AttendanceDevicesState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(d): Json<SettingsBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let mode = d.mode.unwrap_or_default();
    if !matches!(mode.as_str(), "APP" | "MACHINE" | "BOTH") {
        return Err(ApiError::bad("mode must be one of APP, MACHINE, BOTH"));
    }
    let actor = user.map(|Extension(u)| u.user_id);
    let has_actor = actor.is_some();
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"INSERT INTO "AttendanceSettings" AS s
                   (tenant_id,id,mode,"updatedById","createdAt","updatedAt")
                   VALUES ($1,'global',$2::text,$3,
                           (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))
                   ON CONFLICT (tenant_id,id) DO UPDATE SET mode=$2::text,
                     "updatedById"=CASE WHEN $4 THEN $3 ELSE s."updatedById" END,
                     "updatedAt"=(now() AT TIME ZONE 'UTC')
                   RETURNING {} AS j"#,
                repo::SETTINGS_JSON
            );
            let row: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&mode)
                .bind(&actor)
                .bind(has_actor)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.0)
        })
    })
    .await?;
    Ok(Json(out))
}
