//! Wave 18 adjustment create/reverse (all classes).
//! Node evidence: courier-settlement-money-drizzle
//! .repository.ts createAdjustment/reverseAdjustment +
//! adjustments.service.ts source class + rematchRow.

use ecomate_core::error::HttpError;
use rust_decimal::Decimal;
use serde_json::Value;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::courier_logic::correction_entry;
use super::dto::ApiError;
use super::repo::db_err;
use super::repo_courier::{Bind, dec_text, round2, rows_json, text};
use super::repo_courier_journal::{after_cascade, post_correction, threshold, write_back_many};
use super::repo_courier_source::create_source_adjustment;
use super::repo_courier_write::not_found;

struct RowMoney {
    id: String,
    order_id: Option<String>,
    declared_collected: Decimal,
    declared_charges: Decimal,
    declared_net: Decimal,
    eff_collected: Decimal,
    eff_charges: Decimal,
    eff_net: Decimal,
}

async fn load_row(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    row_id: &str,
) -> Result<Option<RowMoney>, ApiError> {
    let row = sqlx::query(
        "SELECT id, \"orderId\", \"declaredCollected\"::text AS dc, \
         \"declaredCharges\"::text AS dch, \"declaredNet\"::text AS dn, \
         \"effectiveCollected\"::text AS ec, \
         \"effectiveCharges\"::text AS ech, \"effectiveNet\"::text AS en \
         FROM \"CourierSettlementRow\" WHERE tenant_id = $1::uuid AND id = $2 \
         LIMIT 1 FOR UPDATE",
    )
    .bind(tenant_id)
    .bind(row_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|r| RowMoney {
        id: r.get("id"),
        order_id: r.get("orderId"),
        declared_collected: dec_text(r.get("dc")),
        declared_charges: dec_text(r.get("dch")),
        declared_net: dec_text(r.get("dn")),
        eff_collected: dec_text(r.get("ec")),
        eff_charges: dec_text(r.get("ech")),
        eff_net: dec_text(r.get("en")),
    }))
}

fn read_target(row: Option<&RowMoney>, field: &str) -> Decimal {
    let Some(r) = row else { return Decimal::ZERO };
    match field {
        "collected" | "effectiveCollected" => r.eff_collected,
        "charges" | "effectiveCharges" => r.eff_charges,
        "net" | "effectiveNet" => r.eff_net,
        "declaredCollected" => r.declared_collected,
        "declaredCharges" => r.declared_charges,
        "declaredNet" => r.declared_net,
        _ => Decimal::ZERO,
    }
}

const ADJ_JSON: &str = "jsonb_build_object('tenantId',a.tenant_id,'id',a.id,\
 'invoiceId',a.\"invoiceId\",'rowId',a.\"rowId\",'orderId',a.\"orderId\",\
 'adjustmentClass',a.\"adjustmentClass\",'field',a.field,\
 'originalValue',a.\"originalValue\",'adjustedValue',a.\"adjustedValue\",\
 'difference',a.difference::text,'reason',a.reason,'counterpart',a.counterpart,\
 'userId',a.\"userId\",'journalEntryId',a.\"journalEntryId\",\
 'createdAt',to_char(a.\"createdAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
 'reversalOfId',a.\"reversalOfId\",'reversedById',a.\"reversedById\")";

#[allow(clippy::too_many_arguments)]
pub(super) async fn insert_adjustment(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
    row_id: Option<&str>,
    class: &str,
    field: &str,
    original: Option<&str>,
    adjusted: Option<&str>,
    difference: Option<Decimal>,
    reason: Option<&str>,
    counterpart: Option<&str>,
    actor: Option<&str>,
    journal_entry_id: Option<&str>,
    reversal_of: Option<&str>,
) -> Result<Value, ApiError> {
    let rows = rows_json(
        conn,
        format!(
            "INSERT INTO \"CourierSettlementAdjustment\" AS a (tenant_id, id, \
         \"invoiceId\", \"rowId\", \"adjustmentClass\", field, \"originalValue\", \
         \"adjustedValue\", difference, reason, counterpart, \"userId\", \
         \"journalEntryId\", \"createdAt\", \"reversalOfId\") VALUES \
         ($1::uuid, gen_random_uuid(), $2, $3, $4, $5, $6, $7, \
         $8::numeric, $9, $10, $11, $12, (now() AT TIME ZONE 'UTC'), $13) \
         RETURNING {ADJ_JSON} AS j"
        ),
        vec![
            Bind::Tenant(tenant_id),
            text(Some(invoice_id)),
            text(row_id),
            text(Some(class)),
            text(Some(field)),
            text(original),
            text(adjusted),
            text(difference.map(|d| d.to_string()).as_deref()),
            text(reason),
            text(counterpart),
            text(actor),
            text(journal_entry_id),
            text(reversal_of),
        ],
    )
    .await?;
    rows.into_iter()
        .next()
        .ok_or_else(|| ApiError(HttpError::internal()))
}

/// POST invoices/:id/adjustments (all three classes).
#[allow(clippy::too_many_arguments)]
pub async fn create_adjustment(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
    row_id: Option<&str>,
    class: &str,
    field: &str,
    adjusted_raw: &Value,
    reason: Option<&str>,
    counterpart_in: Option<&str>,
    actor: Option<&str>,
) -> Result<Value, ApiError> {
    let invoice = sqlx::query(
        "SELECT id, \"displayId\" FROM \"CourierSettlementInvoice\" \
         WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1 FOR UPDATE",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(invoice) = invoice else {
        return Err(not_found("Invoice not found"));
    };
    let display_id: String = invoice.get("displayId");
    if class == "source" {
        return create_source_adjustment(
            conn,
            tenant_id,
            invoice_id,
            row_id,
            field,
            adjusted_raw,
            reason,
            actor,
        )
        .await;
    }
    let row = match row_id {
        Some(id) => load_row(conn, tenant_id, id).await?,
        None => None,
    };
    let before = read_target(row.as_ref(), field);
    let adjusted = round2(parse_adjusted(adjusted_raw));
    let difference = round2(adjusted - before);
    let is_net = matches!(field, "effectiveNet" | "net");
    let is_collected = matches!(field, "effectiveCollected" | "collected");
    let (counterpart, delta_g, delta_c, delta_n) = if class == "cost" {
        let cp = counterpart_in.or(if difference.abs() > Decimal::ZERO {
            None
        } else {
            Some("net")
        });
        (
            cp,
            if cp == Some("gross") {
                difference
            } else {
                Decimal::ZERO
            },
            difference,
            if cp == Some("net") {
                round2(-difference)
            } else {
                Decimal::ZERO
            },
        )
    } else {
        let cp = counterpart_in.or(if is_collected { Some("gross") } else { None });
        (
            cp,
            if is_collected {
                difference
            } else {
                Decimal::ZERO
            },
            Decimal::ZERO,
            if is_net { difference } else { Decimal::ZERO },
        )
    };
    let validation = correction_entry(
        delta_g,
        delta_c,
        delta_n,
        counterpart,
        threshold(conn, tenant_id).await?,
    );
    if validation.rejected {
        return Err(ApiError::bad(
            validation
                .rejection_reason
                .unwrap_or_else(|| "Correction rejected".into()),
        ));
    }
    let journal_id = post_correction(
        conn,
        tenant_id,
        delta_g,
        delta_c,
        delta_n,
        counterpart,
        &format!("CS-{display_id}-adj"),
        &format!(
            "Correction of {display_id} ({field}, counterpart={})",
            counterpart.unwrap_or("none")
        ),
        actor,
    )
    .await?;
    let record = insert_adjustment(
        conn,
        tenant_id,
        invoice_id,
        row_id,
        class,
        field,
        Some(&before.to_string()),
        Some(&adjusted.to_string()),
        Some(difference),
        reason,
        counterpart,
        actor,
        Some(&journal_id),
        None,
    )
    .await?;
    if let Some(row) = &row {
        if class == "cost" {
            let residual = round2(row.eff_collected - adjusted - row.eff_net);
            sqlx::query(
                "UPDATE \"CourierSettlementRow\" SET \
                 \"effectiveCharges\" = $3::numeric, \
                 \"effectiveResidual\" = $4::numeric, \"hasAdjustment\" = true, \
                 \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
                 WHERE tenant_id = $1::uuid AND id = $2",
            )
            .bind(tenant_id)
            .bind(&row.id)
            .bind(adjusted.to_string())
            .bind(residual.to_string())
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
            if let Some(order_id) = &row.order_id {
                write_back_many(conn, tenant_id, std::slice::from_ref(order_id), actor).await?;
            }
        } else {
            let residual = round2(
                (if is_collected {
                    adjusted
                } else {
                    row.eff_collected
                }) - row.eff_charges
                    - (if is_net { adjusted } else { row.eff_net }),
            );
            let set_col = if is_net {
                "\"effectiveNet\" = $3::numeric, "
            } else if is_collected {
                "\"effectiveCollected\" = $3::numeric, "
            } else {
                ""
            };
            let sql = format!(
                "UPDATE \"CourierSettlementRow\" SET {set_col}\
                 \"effectiveResidual\" = $4::numeric, \"hasAdjustment\" = true, \
                 \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
                 WHERE tenant_id = $1::uuid AND id = $2"
            );
            sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(tenant_id)
                .bind(&row.id)
                .bind(adjusted.to_string())
                .bind(residual.to_string())
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
        }
    }
    after_cascade(conn, tenant_id, invoice_id, actor).await?;
    Ok(record)
}

fn parse_adjusted(v: &Value) -> Decimal {
    match v {
        Value::Number(n) => n.to_string().parse().unwrap_or(Decimal::ZERO),
        Value::String(s) => s.replace(',', "").trim().parse().unwrap_or(Decimal::ZERO),
        _ => Decimal::ZERO,
    }
}

/// POST adjustments/:id/reverse.
pub async fn reverse_adjustment(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    adjustment_id: &str,
    reason: &str,
    actor: Option<&str>,
) -> Result<Value, ApiError> {
    let originals = rows_json(
        conn,
        format!(
            "SELECT {ADJ_JSON} AS j FROM \"CourierSettlementAdjustment\" a \
         WHERE a.tenant_id = $1::uuid AND a.id = $2 LIMIT 1 FOR UPDATE OF a"
        ),
        vec![Bind::Tenant(tenant_id), text(Some(adjustment_id))],
    )
    .await?;
    let Some(original) = originals.into_iter().next() else {
        return Err(not_found("Adjustment not found"));
    };
    if original.get("reversedById").is_some_and(|v| !v.is_null()) {
        return Err(ApiError::bad("Adjustment already reversed"));
    }
    let get_s = |k: &str| original.get(k).and_then(Value::as_str).map(str::to_string);
    let invoice_id = get_s("invoiceId").unwrap_or_default();
    let field = get_s("field").unwrap_or_default();
    let class = get_s("adjustmentClass").unwrap_or_default();
    let counterpart = get_s("counterpart");
    let difference = dec_text(get_s("difference"));
    let is_net = matches!(field.as_str(), "effectiveNet" | "net");
    let is_collected = matches!(field.as_str(), "effectiveCollected" | "collected");
    let is_cost = class == "cost";
    let display_id: Option<String> = sqlx::query_scalar(
        "SELECT \"displayId\" FROM \"CourierSettlementInvoice\" \
         WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(&invoice_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let mut journal_id = None;
    if get_s("journalEntryId").is_some() {
        journal_id = Some(
            post_correction(
                conn,
                tenant_id,
                if is_collected {
                    -difference
                } else {
                    Decimal::ZERO
                },
                if is_cost { -difference } else { Decimal::ZERO },
                // Preserved Node formula.
                if is_net && counterpart.as_deref() == Some("net") {
                    difference
                } else {
                    Decimal::ZERO
                },
                counterpart.as_deref(),
                &format!("CS-{}-rev", display_id.as_deref().unwrap_or(&invoice_id)),
                &format!("Reversal of adjustment {adjustment_id} ({field})"),
                actor,
            )
            .await?,
        );
    }
    let reversal = insert_adjustment(
        conn,
        tenant_id,
        &invoice_id,
        get_s("rowId").as_deref(),
        &class,
        &field,
        get_s("adjustedValue").as_deref(),
        get_s("originalValue").as_deref(),
        Some(round2(-difference)),
        Some(reason),
        counterpart.as_deref(),
        actor,
        journal_id.as_deref(),
        Some(adjustment_id),
    )
    .await?;
    let reversal_id = reversal
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    sqlx::query(
        "UPDATE \"CourierSettlementAdjustment\" SET \"reversedById\" = $3 \
         WHERE tenant_id = $1::uuid AND id = $2 AND \"reversedById\" IS NULL",
    )
    .bind(tenant_id)
    .bind(adjustment_id)
    .bind(&reversal_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    if let Some(row_id) = get_s("rowId")
        && let Some(row) = load_row(conn, tenant_id, &row_id).await?
    {
        let (column, current) = if is_cost {
            ("effectiveCharges", row.eff_charges)
        } else if is_net {
            ("effectiveNet", row.eff_net)
        } else {
            ("effectiveCollected", row.eff_collected)
        };
        let restored = round2(current - difference);
        let sql = format!(
            "UPDATE \"CourierSettlementRow\" SET \"{column}\" = $3::numeric, \
             \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
             WHERE tenant_id = $1::uuid AND id = $2"
        );
        sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(tenant_id)
            .bind(&row.id)
            .bind(restored.to_string())
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        if is_cost && let Some(order_id) = &row.order_id {
            write_back_many(conn, tenant_id, std::slice::from_ref(order_id), actor).await?;
        }
    }
    after_cascade(conn, tenant_id, &invoice_id, actor).await?;
    Ok(reversal)
}
