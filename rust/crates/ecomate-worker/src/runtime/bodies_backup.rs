//! Tenant-backup archive pipeline (Node tenant-backup
//! service/archive/catalog, main): `.ecobak` seal/open
//! (header JSON line = GCM AAD, AES-256-GCM(gzip(framed
//! segments)), 16-byte tag trailer), live pg_catalog table
//! catalog (tenant_id-uuid tables, FORCE RLS fail-closed,
//! preserve/clear/export classes, secret redaction, FK topo
//! order with nullable-edge deferral, schema fingerprint),
//! COPY TO/STDIN export/restore on one tenant-role session,
//! safety snapshot before restore, retention. Included from
//! bodies_simple.rs via #[path] (lane file scope).
//!
//! Named deviations from Node streaming: archive/framed/file
//! bodies are whole-object in memory (the ObjectStorage seam
//! has no stream/list leg; S3 list is implemented here), and
//! the catalog is fetched inside the export snapshot tx.
//! Failures mark the BackupJob row exactly as Node and return
//! Unrecoverable (Node attempts=1) — never a fake success.

#![allow(clippy::type_complexity)]

use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::Arc;

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use ecomate_integrations::seams::storage::local_root_from_env;
use ecomate_integrations::seams::{ObjectStorage, S3Config};
use rand::RngCore;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use sqlx::{Connection, PgConnection};
use uuid::Uuid;

use super::super::bodies_common::{db_retry, tenant_tx};
use super::super::processors::ProcessError;

const ARCHIVE_MAGIC: &str = "ECOBAK";
const ARCHIVE_VERSION: i64 = 1;
const MAX_HEADER_BYTES: usize = 8192;
const MAX_SEGMENT_HEADER_BYTES: usize = 65536;
const AUTH_TAG_BYTES: usize = 16;
const MAX_MANUAL_BACKUPS: usize = 10;
const VISIBLE: &str = "type = ANY(ARRAY['manual','tenant_snapshot']::text[]) \
    AND manifest IS NOT NULL AND manifest <> 'null'::jsonb";

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn sha256_hex(data: &[u8]) -> String {
    hex(&Sha256::digest(data))
}

fn iso_now() -> String {
    let t = time::OffsetDateTime::now_utc();
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        t.year(),
        u8::from(t.month()),
        t.day(),
        t.hour(),
        t.minute(),
        t.second(),
        t.millisecond()
    )
}

fn safe_error(msg: &str) -> String {
    msg.chars().take(1000).collect()
}

// ---------- archive seal / open (archive.ts) ----------

/// Node archiveEncryptionKey: sha256 of the configured secret,
/// fail closed. Secret material never logged/returned.
fn archive_key_from(primary: Option<&str>, fallback: Option<&str>) -> Result<[u8; 32], String> {
    let secret = primary
        .filter(|v| !v.is_empty())
        .or_else(|| fallback.filter(|v| !v.is_empty()))
        .ok_or_else(|| {
            "Tenant backup encryption key is not configured \
             (TENANT_BACKUP_ENCRYPTION_KEY or INTERNAL_SERVICE_SECRET)"
                .to_string()
        })?;
    Ok(Sha256::digest(secret.as_bytes()).into())
}

fn archive_key() -> Result<[u8; 32], String> {
    archive_key_from(
        std::env::var("TENANT_BACKUP_ENCRYPTION_KEY")
            .ok()
            .as_deref(),
        std::env::var("INTERNAL_SERVICE_SECRET").ok().as_deref(),
    )
}

fn b64_encode(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            T[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            T[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

fn b64_decode(s: &str) -> Option<Vec<u8>> {
    let val = |c: u8| -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some((c - b'A') as u32),
            b'a'..=b'z' => Some((c - b'a' + 26) as u32),
            b'0'..=b'9' => Some((c - b'0' + 52) as u32),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };
    let bytes: Vec<u8> = s.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if bytes.is_empty() || !bytes.len().is_multiple_of(4) {
        return None;
    }
    let mut out = Vec::new();
    for chunk in bytes.chunks(4) {
        let pad = chunk.iter().filter(|&&c| c == b'=').count();
        if pad > 2 {
            return None;
        }
        let mut n: u32 = 0;
        for (i, &c) in chunk.iter().enumerate() {
            let v = if c == b'=' { 0 } else { val(c)? };
            n |= v << (18 - 6 * i);
        }
        out.push((n >> 16) as u8);
        if pad < 2 {
            out.push((n >> 8) as u8);
        }
        if pad < 1 {
            out.push(n as u8);
        }
    }
    Some(out)
}

type Segment = (Value, Vec<u8>);

fn frame_segments(segments: &[Segment]) -> Result<Vec<u8>, String> {
    let mut framed = Vec::new();
    for (header, body) in segments {
        let hj = serde_json::to_vec(header).map_err(|e| e.to_string())?;
        framed.extend_from_slice(&(hj.len() as u32).to_be_bytes());
        framed.extend_from_slice(&hj);
        for chunk in body.chunks(1024 * 1024) {
            framed.extend_from_slice(&(chunk.len() as u32).to_be_bytes());
            framed.extend_from_slice(chunk);
        }
        framed.extend_from_slice(&0u32.to_be_bytes());
    }
    Ok(framed)
}

fn parse_segments(framed: &[u8]) -> Result<Vec<Segment>, String> {
    let mut pos = 0usize;
    let mut out = Vec::new();
    let take = |pos: &mut usize, n: usize| -> Result<&[u8], String> {
        let end = pos
            .checked_add(n)
            .filter(|e| *e <= framed.len())
            .ok_or_else(|| "Archive segment stream is truncated".to_string())?;
        let slice = &framed[*pos..end];
        *pos = end;
        Ok(slice)
    };
    while pos < framed.len() {
        let header_len = u32::from_be_bytes(
            take(&mut pos, 4)?
                .try_into()
                .map_err(|_| "Archive segment stream is truncated".to_string())?,
        ) as usize;
        if header_len == 0 || header_len > MAX_SEGMENT_HEADER_BYTES {
            return Err("Archive segment header length is invalid".into());
        }
        let header: Value = serde_json::from_slice(take(&mut pos, header_len)?)
            .map_err(|_| "Archive segment header is not valid JSON".to_string())?;
        let mut body = Vec::new();
        loop {
            let chunk_len = u32::from_be_bytes(
                take(&mut pos, 4)?
                    .try_into()
                    .map_err(|_| "Archive segment stream is truncated".to_string())?,
            ) as usize;
            if chunk_len == 0 {
                break;
            }
            body.extend_from_slice(take(&mut pos, chunk_len)?);
        }
        out.push((header, body));
    }
    Ok(out)
}

/// Node createArchiveStream (whole-object body): header line,
/// AES-256-GCM(gzip(framed)) with header line as AAD, tag last.
fn seal_archive(
    tenant: Uuid,
    scope: &str,
    backup_id: &str,
    created_at: &str,
    key: &[u8; 32],
    segments: &[Segment],
) -> Result<Vec<u8>, String> {
    let mut iv = [0u8; 12];
    rand::rng().fill_bytes(&mut iv);
    seal_archive_with_iv(tenant, scope, backup_id, created_at, key, &iv, segments)
}

fn seal_archive_with_iv(
    tenant: Uuid,
    scope: &str,
    backup_id: &str,
    created_at: &str,
    key: &[u8; 32],
    iv: &[u8; 12],
    segments: &[Segment],
) -> Result<Vec<u8>, String> {
    // Key order matches Node ArchiveHeader JSON.stringify.
    let header = json!({
        "magic": ARCHIVE_MAGIC,
        "version": ARCHIVE_VERSION,
        "tenantId": tenant.to_string(),
        "scope": scope,
        "backupId": backup_id,
        "createdAt": created_at,
        "iv": b64_encode(iv),
    });
    let header_line = format!("{header}\n").into_bytes();
    let framed = frame_segments(segments)?;
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::new(6));
    gz.write_all(&framed).map_err(|e| e.to_string())?;
    let gzipped = gz.finish().map_err(|e| e.to_string())?;
    let cipher = Aes256Gcm::new(key.into());
    let sealed = cipher
        .encrypt(
            &Nonce::from(*iv),
            Payload {
                msg: &gzipped,
                aad: &header_line,
            },
        )
        .map_err(|_| "archive encryption failed".to_string())?;
    // aes-gcm appends the 16-byte tag: exactly Node's trailer.
    let mut out = header_line;
    out.extend_from_slice(&sealed);
    Ok(out)
}

/// Node decryptArchiveStream + parseSegments, fully consumed so
/// the GCM tag is verified before any segment is trusted.
fn open_archive(bytes: &[u8], key: &[u8; 32]) -> Result<(Value, Vec<Segment>), String> {
    let nl = bytes.iter().position(|b| *b == b'\n').ok_or_else(|| {
        if bytes.len() > MAX_HEADER_BYTES {
            "Archive header is too large".to_string()
        } else {
            "Archive is empty or truncated".to_string()
        }
    })?;
    if nl + 1 > MAX_HEADER_BYTES {
        return Err("Archive header is too large".into());
    }
    let (header_line, rest) = bytes.split_at(nl + 1);
    let header: Value = serde_json::from_slice(header_line)
        .map_err(|_| "Archive header is not valid JSON".to_string())?;
    if header["magic"] != json!(ARCHIVE_MAGIC) {
        return Err("Not an EcoMate tenant backup archive".into());
    }
    if header["version"] != json!(ARCHIVE_VERSION) {
        return Err(format!(
            "Unsupported archive version: {}",
            header["version"]
        ));
    }
    let iv = b64_decode(header["iv"].as_str().unwrap_or_default())
        .filter(|v| v.len() == 12)
        .ok_or_else(|| "Archive header has an invalid IV".to_string())?;
    if rest.len() <= AUTH_TAG_BYTES {
        return Err("Archive is truncated (missing auth tag)".into());
    }
    let cipher = Aes256Gcm::new(key.into());
    let gzipped = cipher
        .decrypt(
            &Nonce::from(
                <[u8; 12]>::try_from(iv.as_slice())
                    .map_err(|_| "Archive header has an invalid IV".to_string())?,
            ),
            Payload {
                msg: rest,
                aad: header_line,
            },
        )
        .map_err(|_| "Archive authentication failed".to_string())?;
    let mut framed = Vec::new();
    flate2::read::GzDecoder::new(&gzipped[..])
        .read_to_end(&mut framed)
        .map_err(|e| format!("Archive gunzip failed: {e}"))?;
    Ok((header, parse_segments(&framed)?))
}

// ---------- catalog (catalog.ts) ----------

#[derive(Debug, Clone, PartialEq)]
enum TableClass {
    Export,
    Preserve,
    Clear,
}

impl TableClass {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Export => "export",
            Self::Preserve => "preserve",
            Self::Clear => "clear",
        }
    }
}

#[derive(Debug, Clone)]
struct CatalogColumn {
    name: String,
    ty: String,
    not_null: bool,
    generated: bool,
    unique: bool,
}

#[derive(Debug, Clone)]
struct CatalogFk {
    name: String,
    columns: Vec<String>,
    ref_table: String,
    ref_columns: Vec<String>,
    nullable: bool,
}

#[derive(Debug, Clone)]
struct CatalogTable {
    name: String,
    columns: Vec<CatalogColumn>,
    primary_key: Vec<String>,
    foreign_keys: Vec<CatalogFk>,
    classification: TableClass,
    secret_columns: Vec<String>,
}

#[derive(Debug)]
struct TenantCatalog {
    export_tables: Vec<CatalogTable>,
    preserve_tables: Vec<CatalogTable>,
    clear_tables: Vec<CatalogTable>,
    deferred_edges: Vec<(String, CatalogFk)>,
    fingerprint: String,
}

const PRESERVE_TABLES: [&str; 8] = [
    "BackupJob",
    "TenantEntitlementCache",
    "UsageCounter",
    "StorageDailyGauge",
    "SwuDailyCounter",
    "InboxAuditLog",
    "MarketingAuditLog",
    "AdminActivityLog",
];
const CLEAR_TABLES: [&str; 8] = [
    "PackingLock",
    "OrderEditLock",
    "TrackingOutbox",
    "TrackingDispatch",
    "CourierReportCache",
    "AnalyticsDailyRollup",
    "CourierAuthToken",
    "VerificationToken",
];
const SECRET_COLUMNS: &[(&str, &[&str])] = &[
    (
        "CourierCredentials",
        &[
            "apiKey",
            "secretKey",
            "password",
            "clientSecret",
            "webhookSecret",
            "pathaoIntegrationSecret",
            "credentials",
        ],
    ),
    ("PaymentGateway", &["credentials"]),
    (
        "CourierCredentialSet",
        &[
            "credentialsEnc",
            "apiKeyEnc",
            "secretKeyEnc",
            "webhookSecretEnc",
        ],
    ),
    ("StoreCredential", &["credentialsEnc"]),
    ("SmtpConfig", &["passwordEncrypted"]),
    (
        "MarketingConnection",
        &["accessTokenEnc", "refreshTokenEnc"],
    ),
    (
        "InboxChannelConnection",
        &["accessTokenEnc", "refreshTokenEnc"],
    ),
    ("AttendanceDevice", &["credentialsEncrypted"]),
    ("AuthSettings", &["clientSecret"]),
    ("Order", &["viewToken"]),
    ("ProductFeedConfig", &["secureToken"]),
    ("MarketingSession", &["sessionToken"]),
];
const SECRET_SUFFIX_TABLES: [&str; 6] = [
    "CourierCredentialSet",
    "StoreCredential",
    "SmtpConfig",
    "MarketingConnection",
    "InboxChannelConnection",
    "AttendanceDevice",
];
const REDACTED_SENTINEL_PREFIX: &str = "ecobak-redacted:";
const COUNTER_TABLES: [(&str, &str); 4] = [
    ("OrderCounter", "seq"),
    ("ReturnCounter", "seq"),
    ("PurchaseCounter", "seq"),
    ("CommissionThresholdCounter", "count"),
];

fn classify_table(name: &str) -> TableClass {
    if PRESERVE_TABLES.contains(&name) || name.starts_with("SecurityEvent") {
        TableClass::Preserve
    } else if CLEAR_TABLES.contains(&name) {
        TableClass::Clear
    } else {
        TableClass::Export
    }
}

fn secret_columns_for(table: &str, columns: &[CatalogColumn]) -> Vec<String> {
    let named: &[&str] = SECRET_COLUMNS
        .iter()
        .find(|(t, _)| *t == table)
        .map(|(_, cols)| *cols)
        .unwrap_or(&[]);
    columns
        .iter()
        .map(|c| c.name.clone())
        .filter(|name| {
            named.contains(&name.as_str())
                || (SECRET_SUFFIX_TABLES.contains(&table)
                    && (name.ends_with("Enc") || name.ends_with("Encrypted")))
        })
        .collect()
}

fn export_columns(table: &CatalogTable) -> Vec<&CatalogColumn> {
    table.columns.iter().filter(|c| !c.generated).collect()
}

fn quote_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn export_expression(table: &CatalogTable, column: &CatalogColumn) -> String {
    let ident = quote_ident(&column.name);
    if !table.secret_columns.contains(&column.name) {
        return ident;
    }
    if !column.not_null {
        return format!("NULL::{} AS {ident}", column.ty);
    }
    if column.unique {
        let pk = if table.primary_key.is_empty() {
            "ctid::text".to_string()
        } else {
            table
                .primary_key
                .iter()
                .map(|c| format!("{}::text", quote_ident(c)))
                .collect::<Vec<_>>()
                .join(" || '|' || ")
        };
        return format!(
            "('{REDACTED_SENTINEL_PREFIX}' || md5({pk}))::{} AS {ident}",
            column.ty
        );
    }
    let empty = if column.ty.contains("json") {
        format!("'{{}}'::{}", column.ty)
    } else {
        format!("''::{}", column.ty)
    };
    format!("{empty} AS {ident}")
}

fn export_copy_sql(table: &CatalogTable, tenant: Uuid) -> String {
    let cols = export_columns(table)
        .iter()
        .map(|c| export_expression(table, c))
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "COPY (SELECT {cols} FROM public.{} WHERE tenant_id = '{tenant}'::uuid) TO STDOUT",
        quote_ident(&table.name)
    )
}

/// Node validateCopyLine: field count, tenant binding, secret
/// columns carry only NULL / empty / redacted sentinel.
fn validate_copy_line(line: &str, table: &CatalogTable, tenant: Uuid) -> Result<(), String> {
    let cols = export_columns(table);
    let fields: Vec<&str> = line.split('\t').collect();
    if fields.len() != cols.len() {
        return Err(format!(
            "Restore validation: {} row has {} fields, expected {}",
            table.name,
            fields.len(),
            cols.len()
        ));
    }
    for (col, value) in cols.iter().zip(fields.iter()) {
        if col.name == "tenant_id" {
            if !value.eq_ignore_ascii_case(&tenant.to_string()) {
                return Err(format!(
                    "Restore validation: {} row belongs to a different tenant",
                    table.name
                ));
            }
        } else if table.secret_columns.contains(&col.name) {
            let ok =
                *value == "\\N" || value.is_empty() || value.starts_with(REDACTED_SENTINEL_PREFIX);
            if !ok {
                return Err(format!(
                    "Restore validation: {}.{} carries a non-redacted secret",
                    table.name, col.name
                ));
            }
        }
    }
    Ok(())
}

/// Validate a whole COPY-text segment body; returns row count.
fn validate_copy_body(body: &[u8], table: &CatalogTable, tenant: Uuid) -> Result<u64, String> {
    if body.is_empty() {
        return Ok(0);
    }
    if !body.ends_with(b"\n") {
        return Err(format!(
            "Restore validation: {} segment is truncated",
            table.name
        ));
    }
    let text = String::from_utf8_lossy(body);
    let mut rows = 0u64;
    for line in text.split('\n') {
        if line.is_empty() {
            continue;
        }
        validate_copy_line(line, table, tenant)?;
        rows += 1;
    }
    Ok(rows)
}

/// Node topoSort: parents first; nullable cycle/self edges defer;
/// a NOT NULL cycle fails closed.
fn topo_sort(
    tables: Vec<CatalogTable>,
) -> Result<(Vec<CatalogTable>, Vec<(String, CatalogFk)>), String> {
    let names: HashSet<String> = tables.iter().map(|t| t.name.clone()).collect();
    let mut deferred: Vec<(String, CatalogFk)> = Vec::new();
    let mut deferred_key: HashSet<String> = HashSet::new();
    for table in &tables {
        for fk in &table.foreign_keys {
            if fk.ref_table == table.name && fk.nullable {
                deferred.push((table.name.clone(), fk.clone()));
                deferred_key.insert(format!("{}:{}", table.name, fk.name));
            }
        }
    }
    let mut ordered: Vec<CatalogTable> = Vec::new();
    let mut placed: HashSet<String> = HashSet::new();
    let mut remaining: Vec<CatalogTable> = tables;
    let blockers = |table: &CatalogTable,
                    placed: &HashSet<String>,
                    deferred_key: &HashSet<String>|
     -> Vec<CatalogFk> {
        table
            .foreign_keys
            .iter()
            .filter(|fk| {
                fk.ref_table != table.name
                    && names.contains(&fk.ref_table)
                    && !placed.contains(&fk.ref_table)
                    && !deferred_key.contains(&format!("{}:{}", table.name, fk.name))
            })
            .cloned()
            .collect()
    };
    while !remaining.is_empty() {
        let mut progressed = false;
        let mut i = 0;
        while i < remaining.len() {
            if blockers(&remaining[i], &placed, &deferred_key).is_empty() {
                let table = remaining.remove(i);
                placed.insert(table.name.clone());
                ordered.push(table);
                progressed = true;
            } else {
                i += 1;
            }
        }
        if progressed {
            continue;
        }
        let mut did_defer = false;
        for table in &remaining {
            if let Some(edge) = blockers(table, &placed, &deferred_key)
                .into_iter()
                .find(|fk| fk.nullable)
            {
                deferred_key.insert(format!("{}:{}", table.name, edge.name));
                deferred.push((table.name.clone(), edge));
                did_defer = true;
                break;
            }
        }
        if !did_defer {
            let names_left: Vec<&str> = remaining.iter().map(|t| t.name.as_str()).collect();
            return Err(format!(
                "Tenant backup: non-nullable FK cycle among tables: {}",
                names_left.join(", ")
            ));
        }
    }
    Ok((ordered, deferred))
}

/// Node schemaFingerprint: sha256 of canonical JSON (tables
/// locale-sorted — approximated case-insensitively, then raw;
/// FK tuples JS-default-sorted by their joined string form).
fn schema_fingerprint(tables: &[CatalogTable]) -> String {
    let mut sorted: Vec<&CatalogTable> = tables.iter().collect();
    sorted.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.name.cmp(&b.name))
    });
    let canonical: Vec<Value> = sorted
        .iter()
        .map(|t| {
            let mut fks: Vec<Value> = t
                .foreign_keys
                .iter()
                .map(|fk| json!([fk.columns, fk.ref_table, fk.ref_columns]))
                .collect();
            fks.sort_by_key(|fk| {
                let cols = fk[0]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(Value::as_str)
                            .collect::<Vec<_>>()
                            .join(",")
                    })
                    .unwrap_or_default();
                let refs = fk[2]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(Value::as_str)
                            .collect::<Vec<_>>()
                            .join(",")
                    })
                    .unwrap_or_default();
                format!("{cols},{},{refs}", fk[1].as_str().unwrap_or_default())
            });
            let mut secrets = t.secret_columns.clone();
            secrets.sort();
            // serde_json Map is BTree-ordered without the
            // preserve_order feature; build the object manually
            // below instead of relying on json! key order.
            let _ = &fks;
            json!({
                "name": t.name,
                "classification": t.classification.as_str(),
                "columns": export_columns(t)
                    .iter()
                    .map(|c| json!([c.name, c.ty, c.not_null]))
                    .collect::<Vec<_>>(),
                "primaryKey": t.primary_key,
                "foreignKeys": fks,
                "secretColumns": secrets,
            })
        })
        .collect();
    // Rebuild with Node key order (JSON.stringify insertion
    // order): name, classification, columns, primaryKey,
    // foreignKeys, secretColumns.
    let mut text = String::from("[");
    for (i, entry) in canonical.iter().enumerate() {
        if i > 0 {
            text.push(',');
        }
        text.push_str(&format!(
            "{{\"name\":{},\"classification\":{},\"columns\":{},\"primaryKey\":{},\"foreignKeys\":{},\"secretColumns\":{}}}",
            entry["name"], entry["classification"], entry["columns"],
            entry["primaryKey"], entry["foreignKeys"], entry["secretColumns"],
        ));
    }
    text.push(']');
    sha256_hex(text.as_bytes())
}

fn neutralise_statements(catalog: &TenantCatalog) -> Vec<String> {
    let has = |table: &str, column: &str| {
        catalog
            .export_tables
            .iter()
            .chain(catalog.preserve_tables.iter())
            .chain(catalog.clear_tables.iter())
            .any(|t| t.name == table && t.columns.iter().any(|c| c.name == column))
    };
    let mut statements = Vec::new();
    if has("CourierWebhookEvent", "status") {
        statements.push(
            "UPDATE public.\"CourierWebhookEvent\" SET status = 'DEAD', \"lockedAt\" = NULL, \
             \"lockedBy\" = NULL WHERE tenant_id = current_setting('app.tenant_id')::uuid \
             AND status IN ('PENDING', 'PROCESSING')"
                .to_string(),
        );
    }
    if has("StoreWebhookFailure", "status") {
        statements.push(
            "UPDATE public.\"StoreWebhookFailure\" SET status = 'IGNORED' \
             WHERE tenant_id = current_setting('app.tenant_id')::uuid AND status = 'OPEN'"
                .to_string(),
        );
    }
    if has("InboxWebhookEvent", "processedAt") {
        statements.push(
            "UPDATE public.\"InboxWebhookEvent\" SET \"processedAt\" = now() \
             WHERE tenant_id = current_setting('app.tenant_id')::uuid \
             AND \"processedAt\" IS NULL"
                .to_string(),
        );
    }
    statements
}

/// Node fetchCatalog on an already tenant-bound connection.
async fn fetch_catalog(conn: &mut PgConnection) -> Result<TenantCatalog, String> {
    let db = |e: sqlx::Error| format!("catalog query failed: {e}");
    let tables_res: Vec<(String, bool, bool)> = sqlx::query_as(
        r#"SELECT c.relname AS name,
                  c.relforcerowsecurity AS "forceRls",
                  c.relrowsecurity AS "rlsEnabled"
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind = 'r'"#,
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(db)?;
    let cols_res: Vec<(String, String, String, bool, bool, bool)> = sqlx::query_as(
        r#"SELECT c.relname AS table_name,
                  a.attname AS column_name,
                  format_type(a.atttypid, a.atttypmod) AS type,
                  a.attnotnull AS not_null,
                  (a.attgenerated <> '') AS generated,
                  (a.attname = 'tenant_id' AND a.atttypid = 'uuid'::regtype)
                    AS is_tenant_id_uuid
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_attribute a ON a.attrelid = c.oid
            WHERE n.nspname = 'public' AND c.relkind = 'r'
              AND a.attnum > 0 AND NOT a.attisdropped
            ORDER BY c.relname, a.attnum"#,
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(db)?;
    let fk_res: Vec<(String, String, Vec<String>, String, Vec<String>)> = sqlx::query_as(
        r#"SELECT src.relname AS table_name,
                  con.conname AS constraint_name,
                  ARRAY(SELECT att.attname::text FROM unnest(con.conkey)
                          WITH ORDINALITY AS k(attnum, ord)
                          JOIN pg_attribute att
                            ON att.attrelid = con.conrelid AND att.attnum = k.attnum
                         ORDER BY k.ord) AS columns,
                  ref.relname AS ref_table,
                  ARRAY(SELECT att.attname::text FROM unnest(con.confkey)
                          WITH ORDINALITY AS k(attnum, ord)
                          JOIN pg_attribute att
                            ON att.attrelid = con.confrelid AND att.attnum = k.attnum
                         ORDER BY k.ord) AS ref_columns
             FROM pg_constraint con
             JOIN pg_class src ON src.oid = con.conrelid
             JOIN pg_class ref ON ref.oid = con.confrelid
             JOIN pg_namespace n ON n.oid = src.relnamespace
            WHERE con.contype = 'f' AND n.nspname = 'public'"#,
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(db)?;
    let pk_res: Vec<(String, Vec<String>)> = sqlx::query_as(
        r#"SELECT c.relname AS table_name,
                  ARRAY(SELECT att.attname::text FROM unnest(con.conkey)
                          WITH ORDINALITY AS k(attnum, ord)
                          JOIN pg_attribute att
                            ON att.attrelid = con.conrelid AND att.attnum = k.attnum
                         ORDER BY k.ord) AS columns
             FROM pg_constraint con
             JOIN pg_class c ON c.oid = con.conrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE con.contype = 'p' AND n.nspname = 'public'"#,
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(db)?;
    let unique_res: Vec<(String, String)> = sqlx::query_as(
        r#"SELECT c.relname AS table_name, a.attname AS column_name
             FROM pg_index i
             JOIN pg_class c ON c.oid = i.indrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = i.indkey[0]
            WHERE n.nspname = 'public' AND i.indisunique AND i.indnatts = 1
              AND i.indpred IS NULL"#,
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(db)?;

    let mut cols_by_table: HashMap<String, Vec<(String, String, bool, bool, bool)>> =
        HashMap::new();
    for (table, name, ty, not_null, generated, is_tenant_uuid) in cols_res {
        cols_by_table.entry(table).or_default().push((
            name,
            ty,
            not_null,
            generated,
            is_tenant_uuid,
        ));
    }
    let mut unique_by_table: HashMap<String, HashSet<String>> = HashMap::new();
    for (table, column) in unique_res {
        unique_by_table.entry(table).or_default().insert(column);
    }
    let pk_by_table: HashMap<String, Vec<String>> = pk_res.into_iter().collect();

    let mut tenant_tables: Vec<CatalogTable> = Vec::new();
    let mut unsafe_tables: Vec<String> = Vec::new();
    for (name, force_rls, rls_enabled) in tables_res {
        let raw_cols = cols_by_table.get(&name).cloned().unwrap_or_default();
        if !raw_cols.iter().any(|c| c.4) {
            continue; // global table, never in a tenant archive
        }
        if !rls_enabled || !force_rls {
            unsafe_tables.push(name);
            continue;
        }
        let columns: Vec<CatalogColumn> = raw_cols
            .iter()
            .map(|(col_name, ty, not_null, generated, _)| CatalogColumn {
                name: col_name.clone(),
                ty: ty.clone(),
                not_null: *not_null,
                generated: *generated,
                unique: unique_by_table
                    .get(&name)
                    .is_some_and(|s| s.contains(col_name)),
            })
            .collect();
        tenant_tables.push(CatalogTable {
            secret_columns: secret_columns_for(&name, &columns),
            classification: classify_table(&name),
            primary_key: pk_by_table.get(&name).cloned().unwrap_or_default(),
            name,
            columns,
            foreign_keys: Vec::new(),
        });
    }
    if !unsafe_tables.is_empty() {
        unsafe_tables.sort();
        return Err(format!(
            "Tenant backup refused: tenant tables without FORCE ROW LEVEL SECURITY: {}",
            unsafe_tables.join(", ")
        ));
    }
    for (table_name, constraint, columns, ref_table, ref_columns) in fk_res {
        let Some(table) = tenant_tables.iter_mut().find(|t| t.name == table_name) else {
            continue;
        };
        let nullable = columns.iter().all(|c| {
            table
                .columns
                .iter()
                .find(|col| &col.name == c)
                .is_some_and(|col| !col.not_null)
        });
        table.foreign_keys.push(CatalogFk {
            name: constraint,
            columns,
            ref_table,
            ref_columns,
            nullable,
        });
    }
    let fingerprint = schema_fingerprint(&tenant_tables);
    let (export_all, preserve_tables, clear_tables) = tenant_tables.into_iter().fold(
        (Vec::new(), Vec::new(), Vec::new()),
        |(mut e, mut p, mut c), t| {
            match t.classification {
                TableClass::Export => e.push(t),
                TableClass::Preserve => p.push(t),
                TableClass::Clear => c.push(t),
            }
            (e, p, c)
        },
    );
    let (export_tables, deferred_edges) = topo_sort(export_all)?;
    Ok(TenantCatalog {
        export_tables,
        preserve_tables,
        clear_tables,
        deferred_edges,
        fingerprint,
    })
}

// ---------- storage (storage.service.ts backup/media legs) ----------

const PRIVATE_LOCAL_PREFIX: &str = "private-local/";
const PRIVATE_R2_PREFIX: &str = "private-r2/";

fn private_r2_config() -> Result<Option<S3Config>, String> {
    let get = |k: &str| std::env::var(k).unwrap_or_default();
    let cfg = S3Config {
        endpoint: get("BACKUP_R2_ENDPOINT"),
        bucket: get("BACKUP_R2_BUCKET"),
        access_key: get("BACKUP_R2_ACCESS_KEY"),
        secret_key: get("BACKUP_R2_SECRET_KEY"),
    };
    let set = [&cfg.endpoint, &cfg.bucket, &cfg.access_key, &cfg.secret_key]
        .iter()
        .filter(|v| !v.is_empty())
        .count();
    if set == 0 {
        return Ok(None);
    }
    if set < 4 {
        return Err("Dedicated backup R2 storage requires BACKUP_R2_ENDPOINT, \
             BACKUP_R2_ACCESS_KEY, BACKUP_R2_SECRET_KEY, and BACKUP_R2_BUCKET"
            .into());
    }
    Ok(Some(cfg))
}

/// Node createBackupKey(`tenants/{tenantId}`, `{id}.ecobak`).
fn create_backup_key(tenant: Uuid, backup_id: &str) -> Result<String, String> {
    let prefix = if private_r2_config()?.is_some() {
        PRIVATE_R2_PREFIX
    } else {
        PRIVATE_LOCAL_PREFIX
    };
    Ok(format!("{prefix}tenants/{tenant}/{backup_id}.ecobak"))
}

fn private_storage_for(key: &str) -> Result<ObjectStorage, String> {
    if key.starts_with(PRIVATE_R2_PREFIX) {
        let cfg = private_r2_config()?
            .ok_or_else(|| "Private R2 backup storage is not configured".to_string())?;
        return ObjectStorage::s3(cfg);
    }
    if key.starts_with(PRIVATE_LOCAL_PREFIX) {
        let root = std::env::var("BACKUP_STORAGE_DIR")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("backup-storage"));
        return Ok(ObjectStorage::local(root));
    }
    Err("Invalid private backup key".into())
}

const STORAGE_KEYS: [&str; 5] = [
    "storage_provider",
    "storage_r2_endpoint",
    "storage_r2_access_key",
    "storage_r2_secret_key",
    "storage_r2_bucket",
];

async fn storage_settings(
    db: &Arc<DbPool>,
    tenant: Uuid,
) -> Result<HashMap<String, String>, String> {
    let rows: Vec<(String, String)> = with_tenant(
        db,
        tenant,
        TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..TxOptions::default()
        },
        |conn| {
            Box::pin(async move {
                sqlx::query_as::<_, (String, String)>(
                    "SELECT key, value FROM \"SystemSetting\" \
                     WHERE tenant_id = $1::uuid AND key = ANY($2)",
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
        },
    )
    .await
    .map_err(|e: ProcessError| e.message().to_string())?;
    Ok(rows.into_iter().collect())
}

fn settings_r2(map: &HashMap<String, String>) -> Option<ObjectStorage> {
    let get = |k: &str| map.get(k).cloned().unwrap_or_default();
    if get("storage_r2_endpoint").is_empty()
        || get("storage_r2_access_key").is_empty()
        || get("storage_r2_secret_key").is_empty()
        || get("storage_r2_bucket").is_empty()
    {
        return None;
    }
    ObjectStorage::s3(S3Config {
        endpoint: get("storage_r2_endpoint"),
        bucket: get("storage_r2_bucket"),
        access_key: get("storage_r2_access_key"),
        secret_key: get("storage_r2_secret_key"),
    })
    .ok()
}

/// Node legacyBackupProviders order (tenant_backup/storage.rs).
async fn legacy_storages(db: &Arc<DbPool>, tenant: Uuid) -> Result<Vec<ObjectStorage>, String> {
    let map = storage_settings(db, tenant).await?;
    let local = ObjectStorage::local(local_root_from_env());
    Ok(
        match (
            map.get("storage_provider").map(String::as_str),
            settings_r2(&map),
        ) {
            (Some("r2"), Some(r2)) => vec![r2, local],
            (_, Some(r2)) => vec![local, r2],
            (_, None) => vec![local],
        },
    )
}

/// Node getConfig media storage: r2/s3 provider -> tenant R2
/// config, anything else local uploads root.
async fn media_storage(db: &Arc<DbPool>, tenant: Uuid) -> Result<ObjectStorage, String> {
    let map = storage_settings(db, tenant).await?;
    let provider = map.get("storage_provider").map(String::as_str);
    if provider == Some("r2") || provider == Some("s3") {
        let get = |k: &str| map.get(k).cloned().unwrap_or_default();
        return ObjectStorage::s3(S3Config {
            endpoint: get("storage_r2_endpoint"),
            bucket: get("storage_r2_bucket"),
            access_key: get("storage_r2_access_key"),
            secret_key: get("storage_r2_secret_key"),
        });
    }
    Ok(ObjectStorage::local(local_root_from_env()))
}

async fn store_backup(key: &str, bytes: Vec<u8>) -> Result<(), String> {
    private_storage_for(key)?
        .put(key, bytes, "application/octet-stream")
        .await
}

async fn read_backup(db: &Arc<DbPool>, tenant: Uuid, key: &str) -> Result<Vec<u8>, String> {
    if key.starts_with(PRIVATE_R2_PREFIX) || key.starts_with(PRIVATE_LOCAL_PREFIX) {
        return private_storage_for(key)?
            .get(key)
            .await
            .map_err(|e| format!("Private backup not found: {key} ({e})"));
    }
    let mut last: Option<String> = None;
    for store in legacy_storages(db, tenant).await? {
        match store.get(key).await {
            Ok(bytes) => return Ok(bytes),
            Err(e) => last = Some(e),
        }
    }
    Err(last.unwrap_or_else(|| "Legacy backup not found".to_string()))
}

async fn delete_backup(db: &Arc<DbPool>, tenant: Uuid, key: &str) -> Result<(), String> {
    if key.starts_with(PRIVATE_R2_PREFIX) || key.starts_with(PRIVATE_LOCAL_PREFIX) {
        return private_storage_for(key)?.delete(key).await;
    }
    let mut first_err: Option<String> = None;
    for store in legacy_storages(db, tenant).await? {
        if let Err(e) = store.delete(key).await
            && first_err.is_none()
        {
            first_err = Some(e);
        }
    }
    match first_err {
        Some(e) => Err(e),
        None => Ok(()),
    }
}

fn tenant_file_prefixes(tenant: Uuid) -> [String; 2] {
    [format!("tenants/{tenant}/"), format!("t/{tenant}/")]
}

fn is_excluded_file_key(key: &str, tenant: Uuid) -> bool {
    key.starts_with(&format!("tenants/{tenant}/backups/"))
        || key.starts_with(&format!("t/{tenant}/backups/"))
        || key.contains("/private-local/")
        || key.contains("/private-r2/")
}

fn mime_type_for_key(key: &str) -> &'static str {
    match key
        .rsplit('.')
        .next()
        .unwrap_or_default()
        .to_lowercase()
        .as_str()
    {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "txt" => "text/plain",
        "json" => "application/json",
        "mp4" => "video/mp4",
        "mp3" => "audio/mpeg",
        _ => "application/octet-stream",
    }
}

/// Node listKeys: recursive local walk / S3 ListObjectsV2 pages.
/// Private/backup namespaces are never enumerated here (the
/// caller only passes tenant media prefixes).
async fn list_keys(storage: &ObjectStorage, prefix: &str) -> Result<Vec<String>, String> {
    match storage {
        ObjectStorage::Local { root } => {
            let clean = prefix.trim_end_matches('/');
            let base = root.join(clean);
            let mut out = Vec::new();
            let mut stack = vec![(base, clean.to_string())];
            while let Some((dir, key_prefix)) = stack.pop() {
                let mut entries = match tokio::fs::read_dir(&dir).await {
                    Ok(e) => e,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(e) => return Err(format!("listKeys failed for {prefix}: {e}")),
                };
                while let Some(entry) = entries
                    .next_entry()
                    .await
                    .map_err(|e| format!("listKeys failed for {prefix}: {e}"))?
                {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    let key = format!("{key_prefix}/{name}");
                    let ty = entry
                        .file_type()
                        .await
                        .map_err(|e| format!("listKeys failed for {prefix}: {e}"))?;
                    if ty.is_dir() {
                        stack.push((entry.path(), key));
                    } else if ty.is_file() {
                        out.push(key);
                    }
                }
            }
            out.sort();
            Ok(out)
        }
        ObjectStorage::S3 { config, client } => s3_list_keys(config, client, prefix).await,
    }
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut block = [0u8; 64];
    if key.len() > 64 {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let ipad: Vec<u8> = block.iter().map(|b| b ^ 0x36).collect();
    let opad: Vec<u8> = block.iter().map(|b| b ^ 0x5c).collect();
    let mut inner = Sha256::new();
    inner.update(&ipad);
    inner.update(data);
    let mut outer = Sha256::new();
    outer.update(&opad);
    outer.update(inner.finalize());
    outer.finalize().to_vec()
}

fn encode_query_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn xml_unescape(s: &str) -> String {
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

fn xml_tag_all<'a>(xml: &'a str, tag: &str) -> Vec<&'a str> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some(start) = rest.find(&open) {
        let after = &rest[start + open.len()..];
        let Some(end) = after.find(&close) else { break };
        out.push(&after[..end]);
        rest = &after[end + close.len()..];
    }
    out
}

/// SigV4 ListObjectsV2 (path-style, region auto) — the one
/// storage leg ObjectStorage does not expose.
async fn s3_list_keys(
    config: &S3Config,
    client: &reqwest::Client,
    prefix: &str,
) -> Result<Vec<String>, String> {
    let endpoint = config.endpoint.trim_end_matches('/');
    let host = endpoint
        .split("://")
        .nth(1)
        .unwrap_or(endpoint)
        .split('/')
        .next()
        .unwrap_or_default()
        .to_string();
    let canonical_uri = format!("/{}", encode_query_component(&config.bucket));
    let empty_hash = sha256_hex(&[]);
    let mut keys = Vec::new();
    let mut token: Option<String> = None;
    loop {
        let mut params: Vec<(String, String)> = vec![
            ("list-type".into(), "2".into()),
            ("prefix".into(), prefix.to_string()),
        ];
        if let Some(t) = &token {
            params.push(("continuation-token".into(), t.clone()));
        }
        params.sort();
        let canonical_query = params
            .iter()
            .map(|(k, v)| {
                format!(
                    "{}={}",
                    encode_query_component(k),
                    encode_query_component(v)
                )
            })
            .collect::<Vec<_>>()
            .join("&");
        let now = time::OffsetDateTime::now_utc();
        let amz_date = format!(
            "{:04}{:02}{:02}T{:02}{:02}{:02}Z",
            now.year(),
            u8::from(now.month()),
            now.day(),
            now.hour(),
            now.minute(),
            now.second()
        );
        let date_stamp = &amz_date[..8];
        let canonical_headers =
            format!("host:{host}\nx-amz-content-sha256:{empty_hash}\nx-amz-date:{amz_date}\n");
        let canonical_request = format!(
            "GET\n{canonical_uri}\n{canonical_query}\n{canonical_headers}\n\
             host;x-amz-content-sha256;x-amz-date\n{empty_hash}"
        );
        let scope = format!("{date_stamp}/auto/s3/aws4_request");
        let string_to_sign = format!(
            "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
            sha256_hex(canonical_request.as_bytes())
        );
        let k_date = hmac_sha256(
            format!("AWS4{}", config.secret_key).as_bytes(),
            date_stamp.as_bytes(),
        );
        let k_region = hmac_sha256(&k_date, b"auto");
        let k_service = hmac_sha256(&k_region, b"s3");
        let k_signing = hmac_sha256(&k_service, b"aws4_request");
        let signature = hex(&hmac_sha256(&k_signing, string_to_sign.as_bytes()));
        let url = format!("{endpoint}{canonical_uri}?{canonical_query}");
        let resp = client
            .get(&url)
            .header(
                "authorization",
                format!(
                    "AWS4-HMAC-SHA256 Credential={}/{scope}, \
                     SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature={signature}",
                    config.access_key
                ),
            )
            .header("x-amz-content-sha256", &empty_hash)
            .header("x-amz-date", &amz_date)
            .send()
            .await
            .map_err(|_| "storage list failed (network)".to_string())?;
        let status = resp.status();
        let body = resp
            .text()
            .await
            .map_err(|_| "storage list failed (read)".to_string())?;
        if !status.is_success() {
            return Err(format!("storage list failed: status {status}"));
        }
        for key in xml_tag_all(&body, "Key") {
            let key = xml_unescape(key);
            if !key.ends_with('/') {
                keys.push(key);
            }
        }
        let truncated = xml_tag_all(&body, "IsTruncated")
            .first()
            .is_some_and(|v| *v == "true");
        token = xml_tag_all(&body, "NextContinuationToken")
            .first()
            .map(|v| xml_unescape(v));
        if !truncated || token.is_none() {
            break;
        }
    }
    Ok(keys)
}

// ---------- BackupJob row legs (drizzle repository) ----------

#[derive(Debug, Clone)]
struct BackupRow {
    id: String,
    row_type: String,
    scope: String,
    status: String,
    file_key: Option<String>,
    created_by: Option<String>,
}

async fn get_row(
    db: &Arc<DbPool>,
    tenant: Uuid,
    id: &str,
) -> Result<Option<BackupRow>, ProcessError> {
    let id = id.to_string();
    tenant_tx(db, tenant, |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT id, type, scope, status, "fileKey", "createdBy"
                     FROM "BackupJob"
                    WHERE tenant_id = $1::uuid AND id = $2 AND {VISIBLE}
                    LIMIT 1"#
            );
            let row: Option<(
                String,
                String,
                String,
                String,
                Option<String>,
                Option<String>,
            )> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(tenant)
                .bind(&id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_retry)?;
            Ok(row.map(
                |(id, row_type, scope, status, file_key, created_by)| BackupRow {
                    id,
                    row_type,
                    scope,
                    status,
                    file_key,
                    created_by,
                },
            ))
        })
    })
    .await
}

/// Best-effort progress (Node setProgress swallows failures);
/// bounded so a saturated pool cannot stall the export tx.
async fn set_progress(db: &Arc<DbPool>, tenant: Uuid, id: &str, progress: i32, stage: &str) {
    let clamped = progress.clamp(0, 100);
    let id = id.to_string();
    let stage = stage.to_string();
    let db = Arc::clone(db);
    let fut = async move {
        let _ = tenant_tx(&db, tenant, |conn| {
            Box::pin(async move {
                sqlx::query(
                    r#"UPDATE "BackupJob" SET progress = $3, stage = $4,
                              "updatedAt" = (now() AT TIME ZONE 'UTC')
                        WHERE tenant_id = $1::uuid AND id = $2"#,
                )
                .bind(tenant)
                .bind(&id)
                .bind(clamped)
                .bind(&stage)
                .execute(&mut *conn)
                .await
                .map_err(db_retry)?;
                Ok::<(), ProcessError>(())
            })
        })
        .await;
    };
    let _ = tokio::time::timeout(std::time::Duration::from_secs(5), fut).await;
}

async fn update_job(
    db: &Arc<DbPool>,
    tenant: Uuid,
    sql: &'static str,
    binds: Vec<Value>,
) -> Result<(), String> {
    tenant_tx(db, tenant, |conn| {
        Box::pin(async move {
            let mut q = sqlx::query(sql).bind(tenant);
            for bind in &binds {
                q = match bind {
                    Value::String(s) => q.bind(s.clone()),
                    Value::Number(n) => q.bind(n.as_i64().unwrap_or_default()),
                    Value::Null => q.bind(Option::<String>::None),
                    other => q.bind(other.clone()),
                };
            }
            q.execute(&mut *conn).await.map_err(db_retry)?;
            Ok::<(), ProcessError>(())
        })
    })
    .await
    .map_err(|e| e.message().to_string())
}

/// Tenant-role session guard (Node connectTenantClient):
/// TENANT_DATABASE_URL only, bypass-RLS/superuser refused.
/// The worker tenant pool is that role; env presence is the
/// fail-closed gate Node applies before connecting.
fn require_tenant_db_url() -> Result<(), String> {
    match std::env::var("TENANT_DATABASE_URL") {
        Ok(v) if !v.is_empty() => Ok(()),
        _ => Err("TENANT_DATABASE_URL is required for tenant backup".into()),
    }
}

async fn assert_tenant_role(conn: &mut PgConnection) -> Result<(), String> {
    let row: Option<(bool, bool)> =
        sqlx::query_as("SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user")
            .fetch_optional(&mut *conn)
            .await
            .map_err(|e| format!("tenant role check failed: {e}"))?;
    match row {
        Some((false, false)) => Ok(()),
        _ => Err("Tenant backup refused: TENANT_DATABASE_URL role can bypass RLS".into()),
    }
}

async fn bind_tenant_guc(conn: &mut PgConnection, tenant: Uuid) -> Result<(), String> {
    sqlx::query(
        "SELECT set_config('app.tenant_id', $1, true), \
                set_config('statement_timeout', '0', true)",
    )
    .bind(tenant.to_string())
    .execute(&mut *conn)
    .await
    .map_err(|e| format!("tenant GUC bind failed: {e}"))?;
    let current: Option<String> =
        sqlx::query_scalar("SELECT current_setting('app.tenant_id', true)")
            .fetch_optional(&mut *conn)
            .await
            .map_err(|e| format!("tenant GUC check failed: {e}"))?;
    if current.as_deref() != Some(tenant.to_string().as_str()) {
        return Err("Tenant backup refused: tenant context mismatch".into());
    }
    Ok(())
}

// ---------- backup export ----------

struct ExportOutcome {
    file_key: String,
    file_size: i64,
    tables: usize,
    files: usize,
}

async fn export_archive(
    db: &Arc<DbPool>,
    tenant: Uuid,
    row: &BackupRow,
) -> Result<ExportOutcome, String> {
    let key = archive_key()?;
    require_tenant_db_url()?;
    let file_key = create_backup_key(tenant, &row.id)?;
    let media = if row.scope == "db_files" {
        Some(media_storage(db, tenant).await?)
    } else {
        None
    };

    let mut conn = db
        .pool()
        .acquire()
        .await
        .map_err(|e| format!("tenant DB acquire failed: {e}"))?;
    assert_tenant_role(&mut conn).await?;
    let mut tx = conn
        .begin_with(sqlx::AssertSqlSafe(
            "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
        ))
        .await
        .map_err(|e| format!("export tx begin failed: {e}"))?;

    let collected = collect_segments(db, tenant, row, &mut tx, media.as_ref()).await;
    let (catalog, manifest, segments) = match collected {
        Ok(v) => v,
        Err(e) => {
            let _ = tx.rollback().await;
            let _ = delete_backup(db, tenant, &file_key).await;
            return Err(e);
        }
    };
    tx.commit()
        .await
        .map_err(|e| format!("export tx commit failed: {e}"))?;

    let created_at = manifest["createdAt"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let archive = seal_archive(tenant, &row.scope, &row.id, &created_at, &key, &segments)?;
    let checksum = sha256_hex(&archive);
    let file_size = archive.len() as i64;
    if let Err(e) = store_backup(&file_key, archive).await {
        let _ = delete_backup(db, tenant, &file_key).await;
        return Err(e);
    }

    let db_dump_size: i64 = manifest["tables"]
        .as_object()
        .map(|tables| tables.values().filter_map(|t| t["bytes"].as_i64()).sum())
        .unwrap_or_default();
    let files_size: Option<i64> = if row.scope == "db_files" {
        Some(
            manifest["files"]
                .as_array()
                .map(|files| files.iter().filter_map(|f| f["bytes"].as_i64()).sum())
                .unwrap_or_default(),
        )
    } else {
        None
    };
    let mut stored_manifest = Map::new();
    stored_manifest.insert("format".into(), json!(ARCHIVE_MAGIC));
    stored_manifest.insert("version".into(), json!(ARCHIVE_VERSION));
    if let Some(obj) = manifest.as_object() {
        for (k, v) in obj {
            stored_manifest.insert(k.clone(), v.clone());
        }
    }
    let tables_count = catalog.export_tables.len();
    let files_count = manifest["files"].as_array().map_or(0, Vec::len);
    update_job(
        db,
        tenant,
        r#"UPDATE "BackupJob" SET status = 'completed', progress = 100,
                  stage = NULL, "fileKey" = $3, "fileSize" = $4::bigint,
                  checksum = $5, "dbDumpSize" = $6::bigint,
                  "filesSize" = $7::bigint, manifest = $8::jsonb,
                  "errorMessage" = NULL,
                  "completedAt" = (now() AT TIME ZONE 'UTC'),
                  "updatedAt" = (now() AT TIME ZONE 'UTC')
            WHERE tenant_id = $1::uuid AND id = $2"#,
        vec![
            json!(row.id),
            json!(file_key),
            json!(file_size),
            json!(checksum),
            json!(db_dump_size),
            files_size.map_or(Value::Null, |v| json!(v)),
            Value::Object(stored_manifest),
        ],
    )
    .await?;
    Ok(ExportOutcome {
        file_key,
        file_size,
        tables: tables_count,
        files: files_count,
    })
}

async fn collect_segments(
    db: &Arc<DbPool>,
    tenant: Uuid,
    row: &BackupRow,
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    media: Option<&ObjectStorage>,
) -> Result<(TenantCatalog, Value, Vec<Segment>), String> {
    bind_tenant_guc(tx, tenant).await?;
    let catalog = fetch_catalog(tx).await?;
    let created_at = iso_now();
    let mut manifest_tables = Map::new();
    let mut manifest_files: Vec<Value> = Vec::new();
    let mut segments: Vec<Segment> = Vec::new();
    segments.push((
        json!({"kind": "meta"}),
        serde_json::to_vec(&json!({
            "tenantId": tenant.to_string(),
            "scope": row.scope,
            "backupId": row.id,
            "type": row_type(row),
            "createdAt": created_at,
            "schemaFingerprint": catalog.fingerprint,
            "tables": catalog.export_tables.iter().map(|t| t.name.clone()).collect::<Vec<_>>(),
        }))
        .map_err(|e| e.to_string())?,
    ));

    let total = catalog.export_tables.len();
    for (i, table) in catalog.export_tables.iter().enumerate() {
        let progress = 5 + (55 * i / total.max(1)) as i32;
        set_progress(
            db,
            tenant,
            &row.id,
            progress,
            &format!("dumping {}/{} {}", i + 1, total, table.name),
        )
        .await;
        let sql = export_copy_sql(table, tenant);
        let mut stream = tx
            .copy_out_raw(&sql)
            .await
            .map_err(|e| format!("COPY out {} failed: {e}", table.name))?;
        let mut body: Vec<u8> = Vec::new();
        loop {
            let next = std::future::poll_fn(|cx| stream.as_mut().poll_next(cx)).await;
            match next {
                Some(Ok(chunk)) => body.extend_from_slice(&chunk),
                Some(Err(e)) => {
                    return Err(format!("COPY out {} failed: {e}", table.name));
                }
                None => break,
            }
        }
        manifest_tables.insert(
            table.name.clone(),
            json!({
                "rows": body.iter().filter(|b| **b == b'\n').count(),
                "bytes": body.len(),
                "sha256": sha256_hex(&body),
            }),
        );
        segments.push((json!({"kind": "table", "name": table.name}), body));
    }

    if row.scope == "db_files" {
        set_progress(db, tenant, &row.id, 65, "archiving").await;
        let media = media.ok_or_else(|| "media storage not resolved".to_string())?;
        for prefix in tenant_file_prefixes(tenant) {
            for key in list_keys(media, &prefix).await? {
                if is_excluded_file_key(&key, tenant) {
                    continue;
                }
                let body = media.get(&key).await?;
                manifest_files.push(json!({
                    "key": key,
                    "bytes": body.len(),
                    "sha256": sha256_hex(&body),
                }));
                segments.push((json!({"kind": "file", "key": key}), body));
            }
        }
    }

    set_progress(db, tenant, &row.id, 90, "uploading").await;
    let manifest = json!({
        "tenantId": tenant.to_string(),
        "scope": row.scope,
        "backupId": row.id,
        "createdAt": created_at,
        "schemaFingerprint": catalog.fingerprint,
        "tables": Value::Object(manifest_tables),
        "files": manifest_files,
    });
    segments.push((
        json!({"kind": "manifest"}),
        serde_json::to_vec(&manifest).map_err(|e| e.to_string())?,
    ));
    Ok((catalog, manifest, segments))
}

/// Meta segment `type`: manual vs safety snapshot. The row
/// query does not select it; snapshot ids are only created by
/// restore, which passes through run_backup with the row
/// re-read — keep the column on the row instead.
fn row_type(row: &BackupRow) -> &str {
    &row.row_type
}

/// Node enforceRetention: unlocked manual, expired or beyond
/// newest 10 completed. Failures only log (caller).
async fn enforce_retention(db: &Arc<DbPool>, tenant: Uuid) -> Result<(), String> {
    let rows: Vec<(String, String, Option<String>, bool)> = tenant_tx(db, tenant, |conn| {
        Box::pin(async move {
            sqlx::query_as(
                r#"SELECT id, status, "fileKey",
                          ("expiresAt" IS NOT NULL
                           AND "expiresAt" < (now() AT TIME ZONE 'UTC')) AS expired
                     FROM "BackupJob"
                    WHERE tenant_id = $1::uuid AND type = 'manual'
                      AND manifest IS NOT NULL AND manifest <> 'null'::jsonb
                      AND locked = false
                      AND status = ANY(ARRAY['completed','failed']::text[])
                    ORDER BY "createdAt" DESC, id DESC"#,
            )
            .bind(tenant)
            .fetch_all(&mut *conn)
            .await
            .map_err(db_retry)
        })
    })
    .await
    .map_err(|e: ProcessError| e.message().to_string())?;

    let mut doomed: Vec<(String, Option<String>)> = Vec::new();
    let mut kept_completed: Vec<(String, Option<String>)> = Vec::new();
    for (id, status, file_key, expired) in rows {
        if expired {
            doomed.push((id, file_key));
        } else if status == "completed" {
            kept_completed.push((id, file_key));
        }
    }
    doomed.extend(kept_completed.into_iter().skip(MAX_MANUAL_BACKUPS));
    for (id, file_key) in &doomed {
        if let Some(key) = file_key {
            let _ = delete_backup(db, tenant, key).await;
        }
        let _ = update_job(
            db,
            tenant,
            "DELETE FROM \"BackupJob\" WHERE tenant_id = $1::uuid AND id = $2",
            vec![json!(id)],
        )
        .await;
    }
    if !doomed.is_empty() {
        tracing::info!(tenant = %tenant, removed = doomed.len(), "tenant backup retention");
    }
    Ok(())
}

// ---------- restore ----------

/// Node decryptAndVerify checks (archive already authenticated
/// by open_archive): header/meta/manifest tenant binding,
/// schema fingerprint, exact table set, per-table/file
/// hash+bytes+rows, COPY-line tenant/secret rules, file-key
/// safety, db_only carries no files.
fn verify_archive(
    header: &Value,
    segments: &[Segment],
    row: &BackupRow,
    tenant: Uuid,
    catalog: &TenantCatalog,
) -> Result<Value, String> {
    if header["tenantId"].as_str() != Some(tenant.to_string().as_str()) {
        return Err("Archive belongs to a different tenant".into());
    }
    if header["scope"].as_str() != Some(row.scope.as_str())
        || header["backupId"].as_str() != Some(row.id.as_str())
    {
        return Err("Archive header does not match the backup record".into());
    }
    let table_by_name: HashMap<&str, &CatalogTable> = catalog
        .export_tables
        .iter()
        .map(|t| (t.name.as_str(), t))
        .collect();
    let mut seen_tables: HashSet<String> = HashSet::new();
    let mut seen_files: HashSet<String> = HashSet::new();
    let mut table_stats: HashMap<String, Value> = HashMap::new();
    let mut file_stats: Vec<Value> = Vec::new();
    let mut manifest: Option<Value> = None;
    let mut saw_meta = false;

    for (seg_header, body) in segments {
        match seg_header["kind"].as_str().unwrap_or_default() {
            "meta" => {
                let meta: Value = serde_json::from_slice(body)
                    .map_err(|_| "Archive meta is not valid JSON".to_string())?;
                if meta["tenantId"].as_str() != Some(tenant.to_string().as_str()) {
                    return Err("Archive meta belongs to a different tenant".into());
                }
                saw_meta = true;
            }
            "table" => {
                let name = seg_header["name"].as_str().unwrap_or_default();
                let table = table_by_name
                    .get(name)
                    .ok_or_else(|| format!("Archive contains unknown table {name}"))?;
                if !seen_tables.insert(name.to_string()) {
                    return Err(format!("Archive contains duplicate table {name}"));
                }
                let rows = validate_copy_body(body, table, tenant)?;
                table_stats.insert(
                    name.to_string(),
                    json!({"rows": rows, "bytes": body.len(), "sha256": sha256_hex(body)}),
                );
            }
            "file" => {
                let key = seg_header["key"].as_str().unwrap_or_default();
                let prefixes = tenant_file_prefixes(tenant);
                if !prefixes.iter().any(|p| key.starts_with(p.as_str()))
                    || is_excluded_file_key(key, tenant)
                    || key
                        .split('/')
                        .any(|p| p.is_empty() || p == "." || p == "..")
                {
                    return Err(format!("Archive contains unsafe file key {key}"));
                }
                if !seen_files.insert(key.to_string()) {
                    return Err(format!("Archive contains duplicate file {key}"));
                }
                file_stats.push(json!({
                    "key": key, "bytes": body.len(), "sha256": sha256_hex(body),
                }));
            }
            "manifest" => {
                manifest = Some(
                    serde_json::from_slice(body)
                        .map_err(|_| "Archive manifest is not valid JSON".to_string())?,
                );
            }
            other => return Err(format!("Unknown archive segment kind {other}")),
        }
    }

    let manifest = match (saw_meta, manifest) {
        (true, Some(m)) => m,
        _ => return Err("Archive is missing meta or manifest segment".into()),
    };
    if manifest["tenantId"].as_str() != Some(tenant.to_string().as_str())
        || manifest["backupId"].as_str() != Some(row.id.as_str())
    {
        return Err("Archive manifest does not match this tenant/backup".into());
    }
    if manifest["schemaFingerprint"].as_str() != Some(catalog.fingerprint.as_str()) {
        return Err(
            "Archive schema fingerprint does not match the current schema; restore refused".into(),
        );
    }
    if seen_tables.len() != catalog.export_tables.len() {
        return Err("Archive table set does not match the current schema".into());
    }
    for table in &catalog.export_tables {
        let expected = &manifest["tables"][&table.name];
        let actual = table_stats.get(&table.name);
        if expected.is_null() || actual.is_none() {
            return Err(format!("Archive manifest is missing table {}", table.name));
        }
        let actual = actual.cloned().unwrap_or(Value::Null);
        if expected["rows"] != actual["rows"]
            || expected["bytes"] != actual["bytes"]
            || expected["sha256"] != actual["sha256"]
        {
            return Err(format!(
                "Archive checksum mismatch for table {}",
                table.name
            ));
        }
    }
    let manifest_files = manifest["files"].as_array().cloned().unwrap_or_default();
    if manifest_files.len() != file_stats.len() {
        return Err("Archive file list does not match its manifest".into());
    }
    let manifest_by_key: HashMap<&str, &Value> = manifest_files
        .iter()
        .filter_map(|f| f["key"].as_str().map(|k| (k, f)))
        .collect();
    for file in &file_stats {
        let key = file["key"].as_str().unwrap_or_default();
        let expected = manifest_by_key.get(key).copied().unwrap_or(&Value::Null);
        if expected["bytes"] != file["bytes"] || expected["sha256"] != file["sha256"] {
            return Err(format!("Archive checksum mismatch for file {key}"));
        }
    }
    if row.scope == "db_only" && !file_stats.is_empty() {
        return Err("db_only archive unexpectedly contains files".into());
    }
    Ok(manifest)
}

async fn catalog_for_restore(db: &Arc<DbPool>, tenant: Uuid) -> Result<TenantCatalog, String> {
    require_tenant_db_url()?;
    let mut conn = db
        .pool()
        .acquire()
        .await
        .map_err(|e| format!("tenant DB acquire failed: {e}"))?;
    assert_tenant_role(&mut conn).await?;
    let mut tx = conn
        .begin_with(sqlx::AssertSqlSafe(
            "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY",
        ))
        .await
        .map_err(|e| format!("catalog tx begin failed: {e}"))?;
    let result = async {
        bind_tenant_guc(&mut tx, tenant).await?;
        fetch_catalog(&mut tx).await
    }
    .await;
    match result {
        Ok(catalog) => {
            tx.commit()
                .await
                .map_err(|e| format!("catalog tx commit failed: {e}"))?;
            Ok(catalog)
        }
        Err(e) => {
            let _ = tx.rollback().await;
            Err(e)
        }
    }
}

/// Node restoreDatabase: one tx — advisory lock, counter
/// capture, staging COPY (re-validated), wipe, parents-first
/// insert with deferred FKs nulled, fixups, counter merge-max,
/// neutralisation, sequence advance, count verification.
async fn restore_database(
    db: &Arc<DbPool>,
    tenant: Uuid,
    catalog: &TenantCatalog,
    manifest: &Value,
    segments: &[Segment],
) -> Result<(), String> {
    let mut deferred_by_table: HashMap<String, HashSet<String>> = HashMap::new();
    for (table_name, fk) in &catalog.deferred_edges {
        let table = catalog.export_tables.iter().find(|t| &t.name == table_name);
        if table.is_none_or(|t| t.primary_key.is_empty()) {
            return Err(format!(
                "Restore refused: deferred FK on {table_name} has no primary key for fixup"
            ));
        }
        let set = deferred_by_table.entry(table_name.clone()).or_default();
        for col in &fk.columns {
            set.insert(col.clone());
        }
    }

    let mut conn = db
        .pool()
        .acquire()
        .await
        .map_err(|e| format!("tenant DB acquire failed: {e}"))?;
    assert_tenant_role(&mut conn).await?;
    let mut tx = conn
        .begin_with(sqlx::AssertSqlSafe("BEGIN"))
        .await
        .map_err(|e| format!("restore tx begin failed: {e}"))?;
    let result = restore_database_tx(
        &mut tx,
        tenant,
        catalog,
        manifest,
        segments,
        &deferred_by_table,
    )
    .await;
    match result {
        Ok(()) => tx
            .commit()
            .await
            .map_err(|e| format!("restore tx commit failed: {e}")),
        Err(e) => {
            let _ = tx.rollback().await;
            Err(e)
        }
    }
}

async fn restore_database_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    tenant: Uuid,
    catalog: &TenantCatalog,
    manifest: &Value,
    segments: &[Segment],
    deferred_by_table: &HashMap<String, HashSet<String>>,
) -> Result<(), String> {
    let db_err = |e: sqlx::Error| format!("restore query failed: {e}");
    bind_tenant_guc(tx, tenant).await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
        .bind(format!("tenant-backup-restore:{tenant}"))
        .execute(&mut **tx)
        .await
        .map_err(db_err)?;

    let counters: Vec<(&str, &str)> = COUNTER_TABLES
        .iter()
        .copied()
        .filter(|(table, _)| catalog.export_tables.iter().any(|t| t.name == *table))
        .collect();
    for (table, _) in &counters {
        let sql = format!(
            "CREATE TEMP TABLE {} ON COMMIT DROP AS \
             SELECT * FROM public.{} WHERE tenant_id = $1::uuid",
            quote_ident(&format!("ecobak_ctr_{table}")),
            quote_ident(table)
        );
        sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(tenant)
            .execute(&mut **tx)
            .await
            .map_err(db_err)?;
    }
    for table in &catalog.export_tables {
        let sql = format!(
            "CREATE TEMP TABLE {} (LIKE public.{} INCLUDING DEFAULTS) ON COMMIT DROP",
            quote_ident(&format!("ecobak_stg_{}", table.name)),
            quote_ident(&table.name)
        );
        sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
            .execute(&mut **tx)
            .await
            .map_err(db_err)?;
    }

    // Load staging from the verified archive (validate again).
    let table_by_name: HashMap<&str, &CatalogTable> = catalog
        .export_tables
        .iter()
        .map(|t| (t.name.as_str(), t))
        .collect();
    for (seg_header, body) in segments {
        if seg_header["kind"].as_str() != Some("table") {
            continue;
        }
        let name = seg_header["name"].as_str().unwrap_or_default();
        let table = table_by_name
            .get(name)
            .ok_or_else(|| "Archive table vanished during restore".to_string())?;
        let rows = validate_copy_body(body, table, tenant)?;
        let cols = export_columns(table)
            .iter()
            .map(|c| quote_ident(&c.name))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "COPY {} ({cols}) FROM STDIN",
            quote_ident(&format!("ecobak_stg_{}", table.name))
        );
        let mut copy = tx
            .copy_in_raw(&sql)
            .await
            .map_err(|e| format!("COPY in {} failed: {e}", table.name))?;
        if let Err(e) = copy.send(body.as_slice()).await {
            let _ = copy.abort("tenant backup restore copy failed").await;
            return Err(format!("COPY in {} failed: {e}", table.name));
        }
        copy.finish()
            .await
            .map_err(|e| format!("COPY in {} failed: {e}", table.name))?;
        if manifest["tables"][&table.name]["rows"].as_u64() != Some(rows) {
            return Err(format!("Row count mismatch loading {}", table.name));
        }
    }

    // Wipe clear tables, then export tables children-first.
    for table in &catalog.clear_tables {
        let sql = format!(
            "DELETE FROM public.{} WHERE tenant_id = $1::uuid",
            quote_ident(&table.name)
        );
        sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(tenant)
            .execute(&mut **tx)
            .await
            .map_err(db_err)?;
    }
    for table in catalog.export_tables.iter().rev() {
        let sql = format!(
            "DELETE FROM public.{} WHERE tenant_id = $1::uuid",
            quote_ident(&table.name)
        );
        sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(tenant)
            .execute(&mut **tx)
            .await
            .map_err(db_err)?;
    }

    // Insert parents-first; deferred nullable FKs start NULL.
    for table in &catalog.export_tables {
        let cols = export_columns(table);
        let nulled = deferred_by_table.get(&table.name);
        let col_list = cols
            .iter()
            .map(|c| quote_ident(&c.name))
            .collect::<Vec<_>>()
            .join(", ");
        let select_list = cols
            .iter()
            .map(|c| {
                if nulled.is_some_and(|s| s.contains(&c.name)) {
                    format!("NULL::{} AS {}", c.ty, quote_ident(&c.name))
                } else {
                    quote_ident(&c.name)
                }
            })
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "INSERT INTO public.{} ({col_list}) SELECT {select_list} FROM {}",
            quote_ident(&table.name),
            quote_ident(&format!("ecobak_stg_{}", table.name))
        );
        sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
            .execute(&mut **tx)
            .await
            .map_err(db_err)?;
    }
    // Phase 2: deferred FK fixups from staging.
    for (table_name, fk) in &catalog.deferred_edges {
        let table = table_by_name
            .get(table_name.as_str())
            .ok_or_else(|| "Archive table vanished during restore".to_string())?;
        let assignments = fk
            .columns
            .iter()
            .map(|c| format!("{} = s.{}", quote_ident(c), quote_ident(c)))
            .collect::<Vec<_>>()
            .join(", ");
        let join = table
            .primary_key
            .iter()
            .map(|c| format!("t.{} = s.{}", quote_ident(c), quote_ident(c)))
            .collect::<Vec<_>>()
            .join(" AND ");
        let not_null = fk
            .columns
            .iter()
            .map(|c| format!("s.{} IS NOT NULL", quote_ident(c)))
            .collect::<Vec<_>>()
            .join(" OR ");
        let sql = format!(
            "UPDATE public.{} t SET {assignments} FROM {} s WHERE {join} AND ({not_null})",
            quote_ident(table_name),
            quote_ident(&format!("ecobak_stg_{table_name}"))
        );
        sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
            .execute(&mut **tx)
            .await
            .map_err(db_err)?;
    }

    // Counters never move backwards.
    for (table_name, value_column) in &counters {
        let Some(table) = table_by_name.get(table_name) else {
            continue;
        };
        if table.primary_key.is_empty() {
            continue;
        }
        let conflict = table
            .primary_key
            .iter()
            .map(|c| quote_ident(c))
            .collect::<Vec<_>>()
            .join(", ");
        let cols = export_columns(table)
            .iter()
            .map(|c| quote_ident(&c.name))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "INSERT INTO public.{} ({cols}) SELECT {cols} FROM {} \
             ON CONFLICT ({conflict}) DO UPDATE SET {} = \
             GREATEST(public.{}.{}, EXCLUDED.{})",
            quote_ident(table_name),
            quote_ident(&format!("ecobak_ctr_{table_name}")),
            quote_ident(value_column),
            quote_ident(table_name),
            quote_ident(value_column),
            quote_ident(value_column),
        );
        sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
            .execute(&mut **tx)
            .await
            .map_err(db_err)?;
    }

    for statement in neutralise_statements(catalog) {
        sqlx::query(sqlx::AssertSqlSafe(statement.as_str()))
            .execute(&mut **tx)
            .await
            .map_err(db_err)?;
    }

    // Advance identity/serial sequences past restored values;
    // insufficient privilege per sequence is best-effort (Node).
    let serial_cols: Vec<(String, String, String)> = sqlx::query_as(
        r#"SELECT c.relname AS table_name, a.attname AS column_name,
                  pg_get_serial_sequence('public.' || quote_ident(c.relname), a.attname) AS seq
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_attribute a ON a.attrelid = c.oid
            WHERE n.nspname = 'public' AND c.relkind = 'r'
              AND a.attnum > 0 AND NOT a.attisdropped
              AND pg_get_serial_sequence('public.' || quote_ident(c.relname), a.attname)
                  IS NOT NULL"#,
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(db_err)?;
    for (table_name, column_name, seq) in serial_cols {
        if !table_by_name.contains_key(table_name.as_str()) {
            continue;
        }
        let sql = format!(
            "DO $$ DECLARE maxv bigint; BEGIN \
               EXECUTE format('SELECT COALESCE(MAX(%I), 0) FROM public.%I', '{}', '{}') INTO maxv; \
               BEGIN \
                 PERFORM setval('{}', GREATEST(maxv, 1), maxv > 0); \
               EXCEPTION WHEN insufficient_privilege THEN NULL; \
               END; \
             END $$",
            column_name.replace('\'', "''"),
            table_name.replace('\'', "''"),
            seq.replace('\'', "''"),
        );
        sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
            .execute(&mut **tx)
            .await
            .map_err(db_err)?;
    }

    // Final count verification inside the transaction.
    for table in &catalog.export_tables {
        let sql = format!(
            "SELECT count(*)::bigint FROM public.{} WHERE tenant_id = $1::uuid",
            quote_ident(&table.name)
        );
        let actual: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(tenant)
            .fetch_one(&mut **tx)
            .await
            .map_err(db_err)?;
        let expected = manifest["tables"][&table.name]["rows"]
            .as_i64()
            .unwrap_or(-1);
        let is_counter = counters.iter().any(|(t, _)| *t == table.name);
        if if is_counter {
            actual < expected
        } else {
            actual != expected
        } {
            return Err(format!(
                "Restore count verification failed for {}: {actual} != {expected}",
                table.name
            ));
        }
    }
    Ok(())
}

/// Node restoreFiles: overwrite archived keys, delete tenant
/// files absent from the archive (backup exclusions survive).
async fn restore_files(
    db: &Arc<DbPool>,
    tenant: Uuid,
    manifest: &Value,
    segments: &[Segment],
) -> Result<(), String> {
    let media = media_storage(db, tenant).await?;
    let archived: HashSet<String> = manifest["files"]
        .as_array()
        .map(|files| {
            files
                .iter()
                .filter_map(|f| f["key"].as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    for (seg_header, body) in segments {
        if seg_header["kind"].as_str() != Some("file") {
            continue;
        }
        let key = seg_header["key"].as_str().unwrap_or_default();
        media.put(key, body.clone(), mime_type_for_key(key)).await?;
    }
    for prefix in tenant_file_prefixes(tenant) {
        for key in list_keys(&media, &prefix).await? {
            if archived.contains(&key) || is_excluded_file_key(&key, tenant) {
                continue;
            }
            media.delete(&key).await?;
        }
    }
    Ok(())
}

// ---------- processor entries (runBackup / runRestore) ----------

/// Node runBackup: CAS claim pending->running (not pending =
/// skip, missing row = named Unrecoverable — stricter than
/// Node's silent skip), export, retention; failure marks the
/// row failed and surfaces Unrecoverable (attempts=1).
pub async fn run_backup(
    db: &Arc<DbPool>,
    tenant: Uuid,
    backup_id: &str,
) -> Result<Value, ProcessError> {
    let id = backup_id.to_string();
    let claimed: Option<String> = tenant_tx(db, tenant, |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"UPDATE "BackupJob" SET status = 'running',
                          "startedAt" = (now() AT TIME ZONE 'UTC'),
                          progress = 1, stage = 'verifying',
                          "updatedAt" = (now() AT TIME ZONE 'UTC')
                    WHERE tenant_id = $1::uuid AND id = $2
                      AND status = 'pending' AND {VISIBLE}
                    RETURNING id"#
            );
            sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(tenant)
                .bind(&id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_retry)
        })
    })
    .await?;
    if claimed.is_none() {
        return match get_row(db, tenant, backup_id).await? {
            None => Err(ProcessError::Unrecoverable(format!(
                "tenant_backup_not_found: {backup_id}"
            ))),
            Some(row) => {
                tracing::warn!(backup = %backup_id, status = %row.status,
                    "tenant backup not pending; skipping");
                Ok(json!({"ok": true, "skipped": "not-pending", "status": row.status}))
            }
        };
    }
    let row = get_row(db, tenant, backup_id).await?.ok_or_else(|| {
        ProcessError::Unrecoverable(format!("tenant_backup_not_found: {backup_id}"))
    })?;
    match export_archive(db, tenant, &row).await {
        Ok(outcome) => {
            if let Err(e) = enforce_retention(db, tenant).await {
                tracing::warn!(error = %e, "tenant backup retention pass failed");
            }
            tracing::info!(backup = %backup_id, bytes = outcome.file_size,
                tables = outcome.tables, files = outcome.files,
                "tenant backup completed");
            Ok(json!({
                "ok": true, "backupId": backup_id,
                "fileKey": outcome.file_key, "fileSize": outcome.file_size,
                "tables": outcome.tables, "files": outcome.files,
            }))
        }
        Err(e) => {
            let _ = update_job(
                db,
                tenant,
                r#"UPDATE "BackupJob" SET status = 'failed', stage = NULL,
                          "errorMessage" = $3,
                          "completedAt" = (now() AT TIME ZONE 'UTC'),
                          "updatedAt" = (now() AT TIME ZONE 'UTC')
                    WHERE tenant_id = $1::uuid AND id = $2"#,
                vec![json!(backup_id), json!(safe_error(&e))],
            )
            .await;
            Err(ProcessError::Unrecoverable(safe_error(&e)))
        }
    }
}

/// Node runRestore: verify, mandatory locked safety snapshot
/// of current state, restore DB then files; failure returns
/// the row to completed with the error recorded.
pub async fn run_restore(
    db: &Arc<DbPool>,
    tenant: Uuid,
    backup_id: &str,
) -> Result<Value, ProcessError> {
    let row = match get_row(db, tenant, backup_id).await? {
        None => {
            return Err(ProcessError::Unrecoverable(format!(
                "tenant_backup_not_found: {backup_id}"
            )));
        }
        Some(row) => row,
    };
    if row.status != "restoring" || row.file_key.is_none() {
        tracing::warn!(backup = %backup_id, status = %row.status,
            "tenant restore not in restoring state; skipping");
        return Ok(json!({"ok": true, "skipped": "not-restoring", "status": row.status}));
    }
    match restore_inner(db, tenant, &row).await {
        Ok(snapshot_id) => {
            let _ = update_job(
                db,
                tenant,
                r#"UPDATE "BackupJob" SET status = 'completed', progress = 100,
                          stage = NULL, "errorMessage" = NULL,
                          "updatedAt" = (now() AT TIME ZONE 'UTC')
                    WHERE tenant_id = $1::uuid AND id = $2"#,
                vec![json!(backup_id)],
            )
            .await;
            tracing::info!(backup = %backup_id, snapshot = %snapshot_id,
                "tenant restore completed");
            Ok(json!({"ok": true, "backupId": backup_id, "snapshotId": snapshot_id}))
        }
        Err(e) => {
            let _ = update_job(
                db,
                tenant,
                r#"UPDATE "BackupJob" SET status = 'completed', stage = NULL,
                          "errorMessage" = $3,
                          "updatedAt" = (now() AT TIME ZONE 'UTC')
                    WHERE tenant_id = $1::uuid AND id = $2"#,
                vec![
                    json!(backup_id),
                    json!(safe_error(&format!("Restore failed: {e}"))),
                ],
            )
            .await;
            Err(ProcessError::Unrecoverable(safe_error(&e)))
        }
    }
}

async fn restore_inner(db: &Arc<DbPool>, tenant: Uuid, row: &BackupRow) -> Result<String, String> {
    set_progress(db, tenant, &row.id, 5, "verifying").await;
    let catalog = catalog_for_restore(db, tenant).await?;
    let file_key = row
        .file_key
        .clone()
        .ok_or_else(|| "Backup file is not available".to_string())?;
    let bytes = read_backup(db, tenant, &file_key).await?;
    let (header, segments) = open_archive(&bytes, &archive_key()?)?;
    let manifest = verify_archive(&header, &segments, row, tenant, &catalog)?;

    // Mandatory safety snapshot, same scope, locked.
    set_progress(db, tenant, &row.id, 15, "dumping").await;
    let snapshot_id = Uuid::new_v4().to_string();
    let snapshot_manifest = json!({
        "format": ARCHIVE_MAGIC, "version": ARCHIVE_VERSION,
        "pending": true, "snapshotOf": row.id,
    });
    tenant_tx(db, tenant, |conn| {
        let snapshot_id = snapshot_id.clone();
        let scope = row.scope.clone();
        let created_by = row.created_by.clone();
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "BackupJob" (tenant_id, id, type, scope, status,
                          progress, stage, locked, "createdBy", "expiresAt",
                          manifest, "createdAt", "updatedAt")
                   VALUES ($1::uuid, $2, 'tenant_snapshot', $3, 'pending', 0,
                          NULL, true, $4, NULL, $5::jsonb,
                          (now() AT TIME ZONE 'UTC'),
                          (now() AT TIME ZONE 'UTC'))"#,
            )
            .bind(tenant)
            .bind(&snapshot_id)
            .bind(&scope)
            .bind(&created_by)
            .bind(&snapshot_manifest)
            .execute(&mut *conn)
            .await
            .map_err(db_retry)?;
            Ok::<(), ProcessError>(())
        })
    })
    .await
    .map_err(|e: ProcessError| e.message().to_string())?;
    // Box::pin breaks the async recursion cycle (restore ->
    // snapshot backup), same as Node's direct await.
    Box::pin(run_backup(db, tenant, &snapshot_id))
        .await
        .map_err(|e| format!("Restore aborted: safety snapshot failed: {}", e.message()))?;
    let snapshot_row = get_row(db, tenant, &snapshot_id)
        .await
        .map_err(|e| e.message().to_string())?;
    if snapshot_row.is_none_or(|r| r.status != "completed") {
        return Err("Restore aborted: safety snapshot did not complete".into());
    }

    set_progress(db, tenant, &row.id, 45, "restoring").await;
    restore_database(db, tenant, &catalog, &manifest, &segments).await?;
    if row.scope == "db_files" {
        set_progress(db, tenant, &row.id, 85, "archiving").await;
        restore_files(db, tenant, &manifest, &segments).await?;
    }
    Ok(snapshot_id)
}

/// Processor dispatch: Node anything-not-restore runs backup.
pub async fn run_tenant_backup(
    db: &Arc<DbPool>,
    tenant: Uuid,
    operation: &str,
    backup_id: &str,
) -> Result<Value, ProcessError> {
    if operation == "restore" {
        run_restore(db, tenant, backup_id).await
    } else {
        run_backup(db, tenant, backup_id).await
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    const TENANT: &str = "11111111-1111-4111-8111-111111111111";

    fn tenant() -> Uuid {
        TENANT.parse().unwrap()
    }

    fn sample_segments() -> Vec<Segment> {
        vec![
            (
                json!({"kind": "meta"}),
                json!({"tenantId": TENANT}).to_string().into_bytes(),
            ),
            (
                json!({"kind": "table", "name": "Order"}),
                format!("{TENANT}\to1\n{TENANT}\to2\n").into_bytes(),
            ),
            (
                json!({"kind": "file", "key": format!("tenants/{TENANT}/media/a.txt")}),
                b"hello file".to_vec(),
            ),
            (
                json!({"kind": "manifest"}),
                json!({"tenantId": TENANT, "tables": {}, "files": []})
                    .to_string()
                    .into_bytes(),
            ),
        ]
    }

    #[test]
    fn archive_round_trip_and_header_shape() {
        let key = archive_key_from(Some("test-key"), None).unwrap();
        let archive = seal_archive(
            tenant(),
            "db_files",
            "bk1",
            "2026-12-25T00:00:00.000Z",
            &key,
            &sample_segments(),
        )
        .unwrap();
        let nl = archive.iter().position(|b| *b == b'\n').unwrap();
        let header: Value = serde_json::from_slice(&archive[..nl]).unwrap();
        assert_eq!(header["magic"], "ECOBAK");
        assert_eq!(header["version"], 1);
        assert_eq!(header["tenantId"], TENANT);
        assert_eq!(header["scope"], "db_files");
        assert_eq!(header["backupId"], "bk1");
        assert_eq!(
            b64_decode(header["iv"].as_str().unwrap()).unwrap().len(),
            12
        );
        assert!(
            !archive
                .windows(b"hello file".len())
                .any(|w| w == b"hello file"),
            "payload must not be plaintext"
        );
        let (opened_header, segments) = open_archive(&archive, &key).unwrap();
        assert_eq!(opened_header["backupId"], "bk1");
        let kinds: Vec<&str> = segments
            .iter()
            .map(|(h, _)| h["kind"].as_str().unwrap())
            .collect();
        assert_eq!(kinds, ["meta", "table", "file", "manifest"]);
        assert_eq!(segments[2].1, b"hello file");
    }

    #[test]
    fn archive_rejects_tamper_header_swap_wrong_key_truncation() {
        let key = archive_key_from(Some("test-key"), None).unwrap();
        let archive = seal_archive(
            tenant(),
            "db_only",
            "bk1",
            "2026-12-25T00:00:00.000Z",
            &key,
            &sample_segments(),
        )
        .unwrap();
        let mut tampered = archive.clone();
        let i = tampered.len() - 20;
        tampered[i] ^= 0xff;
        assert!(open_archive(&tampered, &key).is_err());

        let nl = archive.iter().position(|b| *b == b'\n').unwrap();
        let mut header: Value = serde_json::from_slice(&archive[..nl]).unwrap();
        header["tenantId"] = json!("22222222-2222-4222-8222-222222222222");
        let mut swapped = format!("{header}\n").into_bytes();
        swapped.extend_from_slice(&archive[nl + 1..]);
        assert!(open_archive(&swapped, &key).is_err(), "AAD binding");

        let wrong = archive_key_from(Some("nope"), None).unwrap();
        assert!(open_archive(&archive, &wrong).is_err());
        assert!(open_archive(&archive[..archive.len() - 40], &key).is_err());
        assert!(open_archive(&[], &key).is_err());
    }

    #[test]
    fn archive_key_fails_closed() {
        assert!(archive_key_from(None, None).is_err());
        assert!(archive_key_from(Some(""), Some("")).is_err());
        assert_eq!(
            archive_key_from(None, Some("fallback")).unwrap(),
            Sha256::digest(b"fallback").as_slice()
        );
    }

    fn col(name: &str, ty: &str, not_null: bool) -> CatalogColumn {
        CatalogColumn {
            name: name.into(),
            ty: ty.into(),
            not_null,
            generated: false,
            unique: false,
        }
    }

    fn table(name: &str, columns: Vec<CatalogColumn>, fks: Vec<CatalogFk>) -> CatalogTable {
        CatalogTable {
            secret_columns: secret_columns_for(name, &columns),
            classification: classify_table(name),
            name: name.into(),
            columns,
            primary_key: vec!["id".into()],
            foreign_keys: fks,
        }
    }

    #[test]
    fn catalog_classify_secret_and_export_sql() {
        assert_eq!(classify_table("BackupJob"), TableClass::Preserve);
        assert_eq!(classify_table("SecurityEventDaily"), TableClass::Preserve);
        assert_eq!(classify_table("PackingLock"), TableClass::Clear);
        assert_eq!(classify_table("Order"), TableClass::Export);

        let mut view_token = col("viewToken", "text", true);
        view_token.unique = true;
        let order = table(
            "Order",
            vec![
                col("tenant_id", "uuid", true),
                col("id", "text", true),
                view_token,
            ],
            vec![],
        );
        assert_eq!(order.secret_columns, ["viewToken"]);
        let sql = export_copy_sql(&order, tenant());
        assert!(sql.contains("ecobak-redacted:"), "{sql}");
        assert!(
            sql.contains(&format!("tenant_id = '{TENANT}'::uuid")),
            "{sql}"
        );
        assert!(sql.ends_with("TO STDOUT"));

        // Suffix-matched encrypted column on a listed table.
        let smtp = table(
            "SmtpConfig",
            vec![
                col("tenant_id", "uuid", true),
                col("passwordEncrypted", "text", false),
            ],
            vec![],
        );
        assert_eq!(smtp.secret_columns, ["passwordEncrypted"]);
        assert!(export_copy_sql(&smtp, tenant()).contains("NULL::text"));
    }

    #[test]
    fn validate_copy_line_tenant_and_secret_rules() {
        let order = table(
            "Order",
            vec![
                col("tenant_id", "uuid", true),
                col("id", "text", true),
                col("viewToken", "text", true),
            ],
            vec![],
        );
        assert!(
            validate_copy_line(
                &format!("{TENANT}\to1\tecobak-redacted:abc"),
                &order,
                tenant()
            )
            .is_ok()
        );
        assert!(validate_copy_line(&format!("{TENANT}\to1\t\\N"), &order, tenant()).is_ok());
        assert!(
            validate_copy_line(&format!("{TENANT}\to1\treal-secret"), &order, tenant()).is_err()
        );
        assert!(
            validate_copy_line(
                "22222222-2222-4222-8222-222222222222\to1\tecobak-redacted:abc",
                &order,
                tenant()
            )
            .is_err()
        );
        assert!(validate_copy_line(&format!("{TENANT}\to1"), &order, tenant()).is_err());
        assert_eq!(
            validate_copy_body(format!("{TENANT}\to1\t\\N\n").as_bytes(), &order, tenant())
                .unwrap(),
            1
        );
        assert!(validate_copy_body(b"truncated", &order, tenant()).is_err());
        assert_eq!(validate_copy_body(b"", &order, tenant()).unwrap(), 0);
    }

    #[test]
    fn topo_sort_defers_nullable_cycle_and_fails_not_null_cycle() {
        let fk = |name: &str, ref_table: &str, nullable: bool| CatalogFk {
            name: name.into(),
            columns: vec!["parentId".into()],
            ref_table: ref_table.into(),
            ref_columns: vec!["id".into()],
            nullable,
        };
        let cols = || {
            vec![
                col("tenant_id", "uuid", true),
                col("id", "text", true),
                col("parentId", "text", false),
            ]
        };
        // Self-reference + A<->B nullable cycle.
        let (ordered, deferred) = topo_sort(vec![
            table(
                "A",
                cols(),
                vec![fk("a_b", "B", true), fk("a_self", "A", true)],
            ),
            table("B", cols(), vec![fk("b_a", "A", true)]),
        ])
        .unwrap();
        assert_eq!(ordered.len(), 2);
        assert!(deferred.iter().any(|(_, f)| f.name == "a_self"));
        assert!(deferred.len() >= 2);
        // Parent before child when acyclic.
        let (ordered, _) = topo_sort(vec![
            table("Child", cols(), vec![fk("c_p", "Parent", false)]),
            table("Parent", cols(), vec![]),
        ])
        .unwrap();
        assert_eq!(ordered[0].name, "Parent");
        // NOT NULL cycle fails closed.
        assert!(
            topo_sort(vec![
                table("A", cols(), vec![fk("a_b", "B", false)]),
                table("B", cols(), vec![fk("b_a", "A", false)]),
            ])
            .is_err()
        );
    }

    #[test]
    fn fingerprint_is_order_insensitive_and_shape_sensitive() {
        let cols = || vec![col("tenant_id", "uuid", true), col("id", "text", true)];
        let a = table("Alpha", cols(), vec![]);
        let b = table("Beta", cols(), vec![]);
        assert_eq!(
            schema_fingerprint(&[a.clone(), b.clone()]),
            schema_fingerprint(&[b.clone(), a.clone()])
        );
        let mut b2 = b;
        b2.columns.push(col("extra", "text", false));
        assert_ne!(
            schema_fingerprint(&[a.clone(), b2]),
            schema_fingerprint(&[a, table("Beta", cols(), vec![])])
        );
    }

    #[test]
    fn file_key_exclusions_and_mime() {
        assert!(is_excluded_file_key(
            &format!("tenants/{TENANT}/backups/x.ecobak"),
            tenant()
        ));
        assert!(is_excluded_file_key("tenants/x/private-local/y", tenant()));
        assert!(!is_excluded_file_key(
            &format!("tenants/{TENANT}/media/a.png"),
            tenant()
        ));
        assert_eq!(mime_type_for_key("a/b.PNG"), "image/png");
        assert_eq!(mime_type_for_key("a/b.unknown"), "application/octet-stream");
    }
}
