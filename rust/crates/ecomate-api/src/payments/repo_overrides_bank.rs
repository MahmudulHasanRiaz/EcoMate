//! Overrides + bank accounts SQL (split from repo_gateways.rs).

use serde_json::{Map, Value};
use sqlx::{AssertSqlSafe, PgConnection};
use uuid::Uuid;

use super::dto::{ApiError, BankAccountBody};
use super::repo::{Bind, NOW, TS, db_err, rows_json, text};
use super::repo_gateways::{bank_json, ensure_option, option_json};
use ecomate_core::error::HttpError;

/// Product/combo overrides list (+ paymentOption).
pub(crate) async fn list_overrides(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    column: &str,
    id: &str,
) -> Result<Vec<Value>, ApiError> {
    rows_json(
        conn,
        format!(
            "SELECT {} || jsonb_build_object('paymentOption', \
               CASE WHEN o.id IS NULL THEN NULL ELSE {} END) AS j \
             FROM \"ProductPaymentOption\" p \
             LEFT JOIN \"PaymentOption\" o ON o.tenant_id = $1::uuid \
             AND o.type = p.\"paymentOptionType\" \
             WHERE p.tenant_id = $1::uuid AND p.\"{column}\" = $2 \
             ORDER BY p.id ASC",
            override_json("p"),
            option_json("o")
        ),
        vec![Bind::Tenant(tenant_id), text(Some(id))],
    )
    .await
}

fn override_json(a: &str) -> String {
    format!(
        "jsonb_build_object('tenantId',{a}.tenant_id,'id',{a}.id,\
         'productId',{a}.\"productId\",'comboId',{a}.\"comboId\",\
         'paymentOptionType',{a}.\"paymentOptionType\"::text,\
         'enabled',{a}.enabled,\
         'partialFixedAmount',{a}.\"partialFixedAmount\"::text,\
         'partialPercentage',{a}.\"partialPercentage\"::text,\
         'createdAt',to_char({a}.\"createdAt\",{TS}),\
         'updatedAt',to_char({a}.\"updatedAt\",{TS}))"
    )
}

/// Override upsert (intended semantics; Node Prisma path broken on
/// compound-null unique, drizzle path implements intended upsert).
pub(crate) async fn upsert_override(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    kind: &str,
    target_id: &str,
    type_: &str,
    body: &Map<String, Value>,
) -> Result<Value, ApiError> {
    ensure_option(conn, tenant_id, type_).await?;
    let (target_col, other_col) = if kind == "product" {
        ("productId", "comboId")
    } else {
        ("comboId", "productId")
    };
    let existing: Option<String> = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT id FROM \"ProductPaymentOption\" \
         WHERE tenant_id = $1::uuid AND \"{target_col}\" = $2 \
         AND \"{other_col}\" IS NULL \
         AND \"paymentOptionType\" = $3::\"PaymentOptionType\" \
         ORDER BY \"createdAt\" ASC, id ASC LIMIT 1"
    )))
    .bind(tenant_id)
    .bind(target_id)
    .bind(type_)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let dec = |k: &str| -> Option<String> {
        match body.get(k) {
            Some(Value::Number(n)) => Some(n.to_string()),
            Some(Value::String(s)) => Some(s.clone()),
            _ => None,
        }
    };
    if let Some(id) = existing {
        let mut binds = vec![Bind::Tenant(tenant_id), text(Some(&id))];
        let mut sets = Vec::new();
        if let Some(enabled) = body.get("enabled").and_then(Value::as_bool) {
            binds.push(Bind::Bool(enabled));
            sets.push(format!("enabled = ${}", binds.len()));
        }
        if body.contains_key("partialFixedAmount") {
            binds.push(text(dec("partialFixedAmount").as_deref()));
            sets.push(format!(
                "\"partialFixedAmount\" = ${}::numeric(10,2)",
                binds.len()
            ));
        }
        if body.contains_key("partialPercentage") {
            binds.push(text(dec("partialPercentage").as_deref()));
            sets.push(format!(
                "\"partialPercentage\" = ${}::numeric(5,2)",
                binds.len()
            ));
        }
        sets.push(format!("\"updatedAt\" = {NOW}"));
        let rows = rows_json(
            conn,
            format!(
                "UPDATE \"ProductPaymentOption\" p SET {} \
                 WHERE p.tenant_id = $1::uuid AND p.id = $2 \
                 RETURNING {} AS j",
                sets.join(", "),
                override_json("p")
            ),
            binds,
        )
        .await?;
        return rows
            .into_iter()
            .next()
            .ok_or_else(|| ApiError(HttpError::internal()));
    }
    let rows = rows_json(
        conn,
        format!(
            "INSERT INTO \"ProductPaymentOption\" AS p (tenant_id, id, \
             \"productId\", \"comboId\", \"paymentOptionType\", enabled, \
             \"partialFixedAmount\", \"partialPercentage\", \
             \"createdAt\", \"updatedAt\") \
             VALUES ($1::uuid, $2, $3, $4, $5::\"PaymentOptionType\", $6, \
                     $7::numeric(10,2), $8::numeric(5,2), {NOW}, {NOW}) \
             RETURNING {} AS j",
            override_json("p")
        ),
        vec![
            Bind::Tenant(tenant_id),
            text(Some(&Uuid::new_v4().to_string())),
            text(if kind == "product" {
                Some(target_id)
            } else {
                None
            }),
            text(if kind == "combo" {
                Some(target_id)
            } else {
                None
            }),
            text(Some(type_)),
            Bind::Bool(body.get("enabled").and_then(Value::as_bool).unwrap_or(true)),
            text(dec("partialFixedAmount").as_deref()),
            text(dec("partialPercentage").as_deref()),
        ],
    )
    .await?;
    rows.into_iter()
        .next()
        .ok_or_else(|| ApiError(HttpError::internal()))
}

/// Override delete; None = not found (controller 404 message).
pub(crate) async fn delete_override(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    kind: &str,
    target_id: &str,
    type_: &str,
) -> Result<Option<Value>, ApiError> {
    let (target_col, other_col) = if kind == "product" {
        ("productId", "comboId")
    } else {
        ("comboId", "productId")
    };
    let rows = rows_json(
        conn,
        format!(
            "DELETE FROM \"ProductPaymentOption\" p \
             WHERE p.tenant_id = $1::uuid AND p.id = (\
               SELECT q.id FROM \"ProductPaymentOption\" q \
               WHERE q.tenant_id = $1::uuid AND q.\"{target_col}\" = $2 \
               AND q.\"{other_col}\" IS NULL \
               AND q.\"paymentOptionType\" = $3::\"PaymentOptionType\" \
               ORDER BY q.\"createdAt\" ASC, q.id ASC LIMIT 1) \
             RETURNING {} AS j",
            override_json("p")
        ),
        vec![
            Bind::Tenant(tenant_id),
            text(Some(target_id)),
            text(Some(type_)),
        ],
    )
    .await?;
    Ok(rows.into_iter().next())
}

async fn require_bank_gateway(
    conn: &mut PgConnection,
    tenant_id: Uuid,
) -> Result<String, ApiError> {
    let id: Option<String> = sqlx::query_scalar(
        "SELECT id FROM \"PaymentGateway\" \
         WHERE tenant_id = $1::uuid AND code = 'bank' LIMIT 1",
    )
    .bind(tenant_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    id.ok_or_else(|| {
        ApiError::not_found("Bank gateway is not configured yet (run the gateway seed)")
    })
}

/// GET /api/gateways/bank-accounts
pub(crate) async fn list_bank_accounts(
    conn: &mut PgConnection,
    tenant_id: Uuid,
) -> Result<Vec<Value>, ApiError> {
    let gateway_id = require_bank_gateway(conn, tenant_id).await?;
    rows_json(
        conn,
        format!(
            "SELECT {} AS j FROM \"BankAccount\" b \
             WHERE b.tenant_id = $1::uuid AND b.\"gatewayId\" = $2 \
             ORDER BY b.\"sortOrder\" ASC, b.id ASC",
            bank_json("b")
        ),
        vec![Bind::Tenant(tenant_id), text(Some(&gateway_id))],
    )
    .await
}

/// POST /api/gateways/bank-accounts
pub(crate) async fn create_bank_account(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    dto: &BankAccountBody,
) -> Result<Value, ApiError> {
    let gateway_id = require_bank_gateway(conn, tenant_id).await?;
    let rows = rows_json(
        conn,
        format!(
            "INSERT INTO \"BankAccount\" AS b (tenant_id, id, \"gatewayId\", \
             \"bankName\", \"accountHolderName\", \"accountNumber\", \
             \"branchName\", \"routingNumber\", \"accountType\", \"isActive\", \
             \"sortOrder\", \"createdAt\", \"updatedAt\") \
             VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, \
                     $9::\"BankAccountType\", $10, $11, {NOW}, {NOW}) \
             RETURNING {} AS j",
            bank_json("b")
        ),
        vec![
            Bind::Tenant(tenant_id),
            text(Some(&Uuid::new_v4().to_string())),
            text(Some(&gateway_id)),
            text(dto.bank_name.as_deref()),
            text(dto.account_holder_name.as_deref()),
            text(dto.account_number.as_deref()),
            text(dto.branch_name.as_deref()),
            text(dto.routing_number.as_deref()),
            text(dto.account_type.as_deref()),
            Bind::Bool(dto.is_active.unwrap_or(true)),
            Bind::Int(dto.sort_order.unwrap_or(0)),
        ],
    )
    .await?;
    rows.into_iter()
        .next()
        .ok_or_else(|| ApiError(HttpError::internal()))
}

/// PUT /api/gateways/bank-accounts/:id
pub(crate) async fn update_bank_account(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
    dto: &BankAccountBody,
) -> Result<Value, ApiError> {
    let gateway_id = require_bank_gateway(conn, tenant_id).await?;
    let mut binds = vec![Bind::Tenant(tenant_id), text(Some(id))];
    let mut sets = Vec::new();
    let fields: [(&str, Option<&str>); 5] = [
        ("bankName", dto.bank_name.as_deref()),
        ("accountHolderName", dto.account_holder_name.as_deref()),
        ("accountNumber", dto.account_number.as_deref()),
        ("branchName", dto.branch_name.as_deref()),
        ("routingNumber", dto.routing_number.as_deref()),
    ];
    for (col, val) in fields {
        if let Some(v) = val {
            binds.push(text(Some(v)));
            sets.push(format!("\"{col}\" = ${}", binds.len()));
        }
    }
    if let Some(t) = dto.account_type.as_deref() {
        binds.push(text(Some(t)));
        sets.push(format!(
            "\"accountType\" = ${}::\"BankAccountType\"",
            binds.len()
        ));
    }
    if let Some(active) = dto.is_active {
        binds.push(Bind::Bool(active));
        sets.push(format!("\"isActive\" = ${}", binds.len()));
    }
    if let Some(sort) = dto.sort_order {
        binds.push(Bind::Int(sort));
        sets.push(format!("\"sortOrder\" = ${}", binds.len()));
    }
    sets.push(format!("\"updatedAt\" = {NOW}"));
    binds.push(text(Some(&gateway_id)));
    let gw_at = binds.len();
    let rows = rows_json(
        conn,
        format!(
            "UPDATE \"BankAccount\" b SET {} \
             WHERE b.tenant_id = $1::uuid AND b.id = $2 \
             AND b.\"gatewayId\" = ${gw_at} RETURNING {} AS j",
            sets.join(", "),
            bank_json("b")
        ),
        binds,
    )
    .await?;
    rows.into_iter()
        .next()
        .ok_or_else(|| ApiError::not_found(format!("Bank account \"{id}\" not found")))
}

/// DELETE /api/gateways/bank-accounts/:id
pub(crate) async fn delete_bank_account(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
) -> Result<(), ApiError> {
    let gateway_id = require_bank_gateway(conn, tenant_id).await?;
    let rows = rows_json(
        conn,
        format!(
            "DELETE FROM \"BankAccount\" b \
             WHERE b.tenant_id = $1::uuid AND b.id = $2 \
             AND b.\"gatewayId\" = $3 RETURNING {} AS j",
            bank_json("b")
        ),
        vec![
            Bind::Tenant(tenant_id),
            text(Some(id)),
            text(Some(&gateway_id)),
        ],
    )
    .await?;
    if rows.is_empty() {
        return Err(ApiError::not_found(format!(
            "Bank account \"{id}\" not found"
        )));
    }
    Ok(())
}
