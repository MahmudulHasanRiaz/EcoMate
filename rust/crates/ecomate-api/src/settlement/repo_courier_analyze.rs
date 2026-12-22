//! Wave 18 analyze leg (draft create/resume + preview).
//! Node evidence: courier-settlement-import.service.ts
//! analyze/nextDisplayId. Storage seam: bytes not stored
//! (fileStorageId NULL, like Node storeFile failure).

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::dto::ApiError;
use super::repo::db_err;
use super::repo_courier_import::{DRAFT_STATES, InvoiceHeader, derive_credential, prepare};
use super::repo_courier_preview::build_preview;

/// analyze(): resume same-sha draft or create draft + preview.
#[allow(clippy::too_many_arguments)]
pub async fn analyze(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    bytes: &[u8],
    filename: &str,
    mime: Option<&str>,
    courier_in: Option<&str>,
    revision_of: Option<&str>,
    _actor: Option<&str>,
) -> Result<Value, ApiError> {
    if bytes.is_empty() {
        return Err(ApiError::bad("Uploaded file is empty"));
    }
    if bytes.len() > 25 * 1024 * 1024 {
        return Err(ApiError::bad("File exceeds the 25 MB limit"));
    }
    let sha256 = Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    if revision_of.is_none() {
        let draft = sqlx::query(
            "SELECT id, \"displayId\", state::text AS state, \
             \"fileOriginalName\", \"fileMime\", \"fileSize\", \"fileSha256\" \
             FROM \"CourierSettlementInvoice\" WHERE tenant_id = $1::uuid \
             AND \"fileSha256\" = $2 AND \"isRevision\" = false \
             AND state::text = ANY($3::text[]) LIMIT 1",
        )
        .bind(tenant_id)
        .bind(&sha256)
        .bind(DRAFT_STATES.to_vec())
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        if let Some(draft) = draft {
            let header = InvoiceHeader {
                id: draft.get("id"),
                display_id: draft.get("displayId"),
                state: draft.get("state"),
                file_name: draft.get("fileOriginalName"),
                file_mime: draft.get("fileMime"),
                file_size: draft.get("fileSize"),
                file_sha256: draft.get("fileSha256"),
            };
            let p = prepare(
                conn,
                tenant_id,
                bytes,
                filename,
                mime,
                courier_in,
                None,
                Some(&header.id),
            )
            .await?;
            let preview = build_preview(conn, tenant_id, &p, &header, true).await?;
            return Ok(json!({"invoiceId": header.id,
                "displayId": header.display_id, "provider": p.parsed.provider,
                "state": header.state, "rowCount": p.rows.len(),
                "matchedCount": p.matched_count, "severity": p.severity(),
                "blocking": p.blocking(),
                "duplicateFile": p.duplicate_file, "resumed": true,
                "preview": preview}));
        }
    }
    let p = prepare(
        conn,
        tenant_id,
        bytes,
        filename,
        mime,
        courier_in,
        revision_of,
        None,
    )
    .await?;
    let display_id = next_display_id(conn, tenant_id).await?;
    let state = if p.state == "MAPPING_REQUIRED" {
        "MAPPING_REQUIRED"
    } else {
        "ANALYZED"
    };
    let credential = derive_credential(&p);
    let invoice_date = p.parsed.invoice_date.clone().unwrap_or_else(|| {
        time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_default()
    });
    let id: String = sqlx::query_scalar(
        "INSERT INTO \"CourierSettlementInvoice\" (tenant_id, id, \
         \"displayId\", courier, provider, \"credentialSetId\", \"invoiceNo\", \
         \"invoiceDate\", \"rowCount\", \"fileStorageId\", \"fileOriginalName\", \
         \"fileSha256\", \"fileMime\", \"fileSize\", \"rawTotals\", \
         \"isRevision\", \"revisionOfId\", state, \"createdAt\", \"updatedAt\") \
         VALUES ($1::uuid, gen_random_uuid(), $2, $3, $4, $5, $6, \
         ($7::timestamptz AT TIME ZONE 'UTC'), $8, NULL, $9, $10, $11, \
         $12, NULL, $13, $14, $15::\"CourierSettlementInvoiceState\", \
         (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) \
         RETURNING id",
    )
    .bind(tenant_id)
    .bind(&display_id)
    .bind(&p.courier)
    .bind(p.parsed.provider)
    .bind(credential.as_deref())
    .bind(&p.parsed.invoice_no)
    .bind(&invoice_date)
    .bind(p.rows.len() as i64)
    .bind(filename)
    .bind(&sha256)
    .bind(mime)
    .bind(bytes.len() as i64)
    .bind(revision_of.is_some())
    .bind(revision_of)
    .bind(state)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let header = InvoiceHeader {
        id: id.clone(),
        display_id: display_id.clone(),
        state: state.to_string(),
        file_name: Some(filename.to_string()),
        file_mime: mime.map(str::to_string),
        file_size: Some(bytes.len() as i64),
        file_sha256: Some(sha256),
    };
    let preview = build_preview(conn, tenant_id, &p, &header, false).await?;
    Ok(json!({"invoiceId": id, "displayId": display_id,
        "provider": p.parsed.provider, "state": state,
        "rowCount": p.rows.len(), "matchedCount": p.matched_count,
        "severity": p.severity(), "blocking": p.blocking(),
        "duplicateFile": p.duplicate_file, "resumed": false,
        "preview": preview}))
}

async fn next_display_id(conn: &mut PgConnection, tenant_id: Uuid) -> Result<String, ApiError> {
    let now = time::OffsetDateTime::now_utc() + time::Duration::hours(6);
    let date_str = format!(
        "{:02}{:02}{:02}",
        now.year().rem_euclid(100),
        now.month() as u32,
        now.day()
    );
    let seq: i64 = sqlx::query_scalar(
        "INSERT INTO \"OrderCounter\" (tenant_id, date, family, seq) \
         VALUES ($1::uuid, $2, 'ORD', 1) \
         ON CONFLICT (tenant_id, date, family) \
         DO UPDATE SET seq = \"OrderCounter\".seq + 1 RETURNING seq",
    )
    .bind(tenant_id)
    .bind(format!("CS{date_str}"))
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(format!("CS-{date_str}-{seq:04}"))
}
