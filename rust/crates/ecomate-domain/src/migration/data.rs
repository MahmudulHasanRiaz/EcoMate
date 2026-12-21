//! Data-plane pure logic: bundle codec, COPY tenant rewrite,
//! delta collapse (Node migration-data.ts, main 69d487c).

use std::collections::HashMap;

use serde_json::Value;

use super::errors::MigrationError;
use super::model::{BundleSegment, DeltaChange, DeltaEntry, DeltaOp, SegmentKind};

/// Encode bundle segments: [u32be header_len][header JSON]
/// [u64be body_len][body] repeated (Node encodeBundle; note the
/// 12-byte prefix is header_len+body_len together, header JSON
/// follows it).
pub fn encode_bundle(segments: &[BundleSegment]) -> Vec<u8> {
    let mut out = Vec::new();
    for seg in segments {
        let kind = match seg.kind {
            SegmentKind::Table => "table",
            SegmentKind::File => "file",
        };
        let header = serde_json::json!({"kind": kind, "name": seg.name}).to_string();
        out.extend_from_slice(
            &u32::try_from(header.len())
                .unwrap_or(u32::MAX)
                .to_be_bytes(),
        );
        out.extend_from_slice(&(seg.body.len() as u64).to_be_bytes());
        out.extend_from_slice(header.as_bytes());
        out.extend_from_slice(&seg.body);
    }
    out
}

/// Decode bundle (Node decodeBundle, same rejection rules).
pub fn decode_bundle(payload: &[u8]) -> Result<Vec<BundleSegment>, MigrationError> {
    let mut out = Vec::new();
    let mut off = 0usize;
    while off < payload.len() {
        if off + 12 > payload.len() {
            return Err(MigrationError::BundleTruncated);
        }
        let header_len = u32::from_be_bytes(
            payload[off..off + 4]
                .try_into()
                .map_err(|_| MigrationError::BundleTruncated)?,
        ) as usize;
        let body_len = u64::from_be_bytes(
            payload[off + 4..off + 12]
                .try_into()
                .map_err(|_| MigrationError::BundleTruncated)?,
        );
        off += 12;
        if header_len == 0 || header_len > 65536 {
            return Err(MigrationError::BundleBadHeaderLength);
        }
        let body_len =
            usize::try_from(body_len).map_err(|_| MigrationError::BundleTruncatedSegment)?;
        if off + header_len + body_len > payload.len() {
            return Err(MigrationError::BundleTruncatedSegment);
        }
        let header: Value = serde_json::from_slice(&payload[off..off + header_len])
            .map_err(|_| MigrationError::BundleBadHeader)?;
        off += header_len;
        let kind = match header.get("kind").and_then(Value::as_str) {
            Some("table") => SegmentKind::Table,
            Some("file") => SegmentKind::File,
            _ => return Err(MigrationError::BundleBadHeader),
        };
        let name = header
            .get("name")
            .and_then(Value::as_str)
            .filter(|n| !n.is_empty())
            .ok_or(MigrationError::BundleBadHeader)?
            .to_string();
        out.push(BundleSegment {
            kind,
            name,
            body: payload[off..off + body_len].to_vec(),
        });
        off += body_len;
    }
    Ok(out)
}

/// Rewrite one COPY line's tenant_id field to the target's
/// (Node rewriteCopyLineTenant; everything else byte-preserved,
/// secrets included — migration carries them encrypted-only).
pub fn rewrite_copy_line_tenant(
    line: &str,
    columns: &[&str],
    target_tenant_id: &str,
) -> Result<String, MigrationError> {
    let mut fields: Vec<&str> = line.split('\t').collect();
    if fields.len() != columns.len() {
        return Err(MigrationError::CopyFieldCount {
            fields: fields.len(),
            columns: columns.len(),
        });
    }
    if let Some(idx) = columns.iter().position(|c| *c == "tenant_id") {
        fields[idx] = target_tenant_id;
    }
    Ok(fields.join("\t"))
}

/// Rewrite a whole COPY body; returns (body, row count).
/// Empty body stays empty (Node rewriteCopyBodyTenant).
pub fn rewrite_copy_body_tenant(
    body: &[u8],
    columns: &[&str],
    target_tenant_id: &str,
) -> Result<(Vec<u8>, u64), MigrationError> {
    let text = std::str::from_utf8(body).map_err(|_| MigrationError::CopyNotUtf8)?;
    if text.is_empty() {
        return Ok((Vec::new(), 0));
    }
    let mut out: Vec<String> = Vec::new();
    for line in text.split('\n') {
        if line.is_empty() {
            continue;
        }
        out.push(rewrite_copy_line_tenant(line, columns, target_tenant_id)?);
    }
    let rows = out.len() as u64;
    Ok((format!("{}\n", out.join("\n")).into_bytes(), rows))
}

/// Delta map key (Node deltaKey: table + NUL + pk joined by NUL).
pub fn delta_key(table: &str, pk: &[String]) -> String {
    format!("{table}\u{0}{}", pk.join("\u{0}"))
}

/// Collapse raw change-log entries: latest op per (table, pk)
/// wins, first-seen key order preserved (JS Map semantics),
/// delete = tombstone row None; a non-delete whose current row
/// is missing also yields None (Node `?? null` — row vanished
/// between log and fetch; apply treats it as delete-if-exists).
pub fn collapse_delta(
    entries: &[DeltaEntry],
    current_rows: &HashMap<String, String>,
) -> Vec<DeltaChange> {
    let mut order: Vec<String> = Vec::new();
    let mut latest: HashMap<String, &DeltaEntry> = HashMap::new();
    for entry in entries {
        let key = delta_key(&entry.table, &entry.pk);
        if !latest.contains_key(&key) {
            order.push(key.clone());
        }
        latest.insert(key, entry);
    }
    order
        .into_iter()
        .filter_map(|key| {
            let entry = latest.get(&key)?;
            let row = if entry.op == DeltaOp::Delete {
                None
            } else {
                current_rows.get(&key).cloned()
            };
            Some(DeltaChange {
                table: entry.table.clone(),
                op: entry.op,
                pk: entry.pk.clone(),
                row,
            })
        })
        .collect()
}
