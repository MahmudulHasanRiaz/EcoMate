//! Gateways SQL. Node evidence: gateways-drizzle.repository.ts
//! (options/admin/overrides/bank-accounts/:code reads + safe
//! writes), gateway-credential-merge-drizzle.repository.ts
//! (create/upsert, blank=keep merge in SQL), public-list +
//! payment-form presence repos (PipraPay configured boolean in
//! SQL), payment-account-drizzle.ts (eligible account, settlement
//! ensure). SECRET RULE: credential VALUES are never selected;
//! only credentialKeys (key names, computed in PG) leave the DB.
//! Supplied values arrive pre-encrypted (enc:v1:) from handler.

use serde_json::{Map, Value};
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::ApiError;
use super::repo::{Bind, NOW, TS, db_err, rows_json, text};
use ecomate_core::error::HttpError;

/// credentialKeys: non-blank string / non-null non-string keys,
/// computed in PG (values never selected). filtered=false = all
/// keys (createGateway maskCreated parity).
pub(crate) fn credential_keys(a: &str, filtered: bool) -> String {
    let filter = if filtered {
        "WHERE (jsonb_typeof(value) = 'string' AND btrim(value #>> '{}') <> '') \
         OR jsonb_typeof(value) NOT IN ('string', 'null')"
    } else {
        ""
    };
    format!(
        "CASE WHEN jsonb_typeof(COALESCE({a}.credentials, '{{}}'::jsonb)) = 'object' \
         THEN COALESCE((SELECT jsonb_agg(k ORDER BY ord) FROM (\
           SELECT key AS k, row_number() OVER () AS ord \
           FROM jsonb_each({a}.credentials) AS e(key, value) {filter}) s),\
           '[]'::jsonb) ELSE '[]'::jsonb END"
    )
}

/// PipraPay configured boolean in SQL (isPipraPayConfigured):
/// baseUrl/apiKey non-blank strings, baseUrl http(s) URL or
/// enc:v1: encrypted (validated after decrypt in provider leg).
pub(crate) const PIPRAPAY_CONFIGURED: &str = "(jsonb_typeof(g.credentials) = 'object' \
    AND jsonb_typeof(g.credentials -> 'apiKey') = 'string' \
    AND btrim(g.credentials ->> 'apiKey') <> '' \
    AND jsonb_typeof(g.credentials -> 'baseUrl') = 'string' \
    AND (btrim(g.credentials ->> 'baseUrl') LIKE 'enc:v1:%' \
      OR btrim(g.credentials ->> 'baseUrl') ~* \
      '^https?://([^[:space:]/?#@]+@)?(\\[[0-9a-f:]+\\]|[a-z0-9._-]+)(:[0-9]{1,5})?([/?#][^[:space:]]*)?$'))";

/// Gateway row JSON (masked: credentialKeys only).
pub(crate) fn gateway_json(a: &str, filtered_keys: bool) -> String {
    format!(
        "jsonb_build_object('tenantId',{a}.tenant_id,'id',{a}.id,\
         'code',{a}.code,'name',{a}.name,'type',{a}.type,\
         'paymentOptionType',{a}.\"paymentOptionType\"::text,\
         'enabled',{a}.enabled,'mode',{a}.mode,\
         'phoneNumber',{a}.\"phoneNumber\",'accountId',{a}.\"accountId\",\
         'sortOrder',{a}.\"sortOrder\",\
         'staffAutoVerifiedOverride',{a}.\"staffAutoVerifiedOverride\",\
         'editAllowedOverride',{a}.\"editAllowedOverride\",\
         'showOnStorefront',{a}.\"showOnStorefront\",\
         'showOnAdmin',{a}.\"showOnAdmin\",'showOnPos',{a}.\"showOnPos\",\
         'logoUrl',{a}.\"logoUrl\",\
         'createdAt',to_char({a}.\"createdAt\",{TS}),\
         'updatedAt',to_char({a}.\"updatedAt\",{TS}),\
         'credentialKeys',{})",
        credential_keys(a, filtered_keys)
    )
}

pub(crate) fn option_json(a: &str) -> String {
    format!(
        "jsonb_build_object('tenantId',{a}.tenant_id,'id',{a}.id,\
         'type',{a}.type::text,'name',{a}.name,\
         'description',{a}.description,'enabled',{a}.enabled,\
         'sortOrder',{a}.\"sortOrder\",\
         'createdAt',to_char({a}.\"createdAt\",{TS}),\
         'updatedAt',to_char({a}.\"updatedAt\",{TS}))"
    )
}

/// Public bank account shape (toPublicBankAccount).
pub(crate) fn bank_json(a: &str) -> String {
    format!(
        "jsonb_build_object('id',{a}.id,'bankName',{a}.\"bankName\",\
         'accountHolderName',{a}.\"accountHolderName\",\
         'accountNumber',{a}.\"accountNumber\",\
         'branchName',{a}.\"branchName\",\
         'routingNumber',{a}.\"routingNumber\",\
         'accountType',{a}.\"accountType\"::text,\
         'isActive',{a}.\"isActive\",'sortOrder',{a}.\"sortOrder\")"
    )
}

fn bank_accounts_subquery(gateway_expr: &str, active_only: bool) -> String {
    format!(
        "COALESCE((SELECT jsonb_agg({} ORDER BY b.\"sortOrder\", b.id) \
         FROM \"BankAccount\" b WHERE b.tenant_id = $1::uuid \
         AND b.\"gatewayId\" = {gateway_expr} {}) , '[]'::jsonb)",
        bank_json("b"),
        if active_only {
            "AND b.\"isActive\" = true"
        } else {
            ""
        }
    )
}

fn account_subquery(account_expr: &str) -> String {
    format!(
        "(SELECT jsonb_build_object('id',a.id,'code',a.code,'name',a.name,\
         'type',a.type::text) FROM \"Account\" a \
         WHERE a.tenant_id = $1::uuid AND a.id = {account_expr} LIMIT 1)"
    )
}

/// GET /api/gateways — public storefront/POS list. Entitlement
/// filtering is the guard lane's; PipraPay-unconfigured hidden here.
pub(crate) async fn public_list(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    is_pos: bool,
) -> Result<Vec<Value>, ApiError> {
    let surface_col = if is_pos {
        "\"showOnPos\""
    } else {
        "\"showOnStorefront\""
    };
    let option_enabled = if is_pos { "" } else { "AND o.enabled = true" };
    let rows = rows_json(
        conn,
        format!(
            "SELECT jsonb_build_object('id',g.id,'code',g.code,'name',g.name,\
             'type',g.type,'paymentOptionType',g.\"paymentOptionType\"::text,\
             'paymentOptionName',o.name,'enabled',g.enabled,'mode',g.mode,\
             'phoneNumber',g.\"phoneNumber\",'logoUrl',g.\"logoUrl\",\
             'bankAccounts',{}) AS j \
             FROM \"PaymentGateway\" g \
             LEFT JOIN \"PaymentOption\" o ON o.tenant_id = $1::uuid \
             AND o.type = g.\"paymentOptionType\" \
             WHERE g.tenant_id = $1::uuid AND g.enabled = true \
             AND g.{surface_col} = true {option_enabled} \
             AND (g.code <> 'piprapay' OR {PIPRAPAY_CONFIGURED}) \
             ORDER BY g.\"sortOrder\" ASC, g.id ASC",
            bank_accounts_subquery("g.id", true)
        ),
        vec![Bind::Tenant(tenant_id)],
    )
    .await?;
    Ok(rows)
}

/// Option defaults (ensurePaymentOption self-heal).
pub(crate) fn option_default(type_: &str) -> Option<(&'static str, &'static str, i64)> {
    match type_ {
        "FULL_PAYMENT" => Some(("Full Payment", "Pay the full order amount online", 1)),
        "PARTIAL_PAYMENT" => Some((
            "Partial Payment",
            "Pay a partial amount online, rest on delivery",
            2,
        )),
        "CASH_ON_DELIVERY" => Some(("Cash on Delivery", "Pay in cash when order is delivered", 3)),
        _ => None,
    }
}

pub(crate) async fn ensure_option(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    type_: &str,
) -> Result<(), ApiError> {
    let Some((name, description, sort)) = option_default(type_) else {
        return Ok(());
    };
    sqlx::query(
        "INSERT INTO \"PaymentOption\" \
         (tenant_id, id, type, name, description, enabled, \"sortOrder\", \
          \"createdAt\", \"updatedAt\") \
         VALUES ($1::uuid, $2, $3::\"PaymentOptionType\", $4, $5, true, $6, \
                 (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) \
         ON CONFLICT (tenant_id, type) DO NOTHING",
    )
    .bind(tenant_id)
    .bind(Uuid::new_v4().to_string())
    .bind(type_)
    .bind(name)
    .bind(description)
    .bind(sort)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// GET /api/gateways/options — options + nested masked gateways.
pub(crate) async fn list_options(
    conn: &mut PgConnection,
    tenant_id: Uuid,
) -> Result<Vec<Value>, ApiError> {
    for t in ["FULL_PAYMENT", "PARTIAL_PAYMENT", "CASH_ON_DELIVERY"] {
        ensure_option(conn, tenant_id, t).await?;
    }
    rows_json(
        conn,
        format!(
            "SELECT {} || jsonb_build_object('gateways', COALESCE((\
               SELECT jsonb_agg({} || jsonb_build_object('account',{}) \
                 ORDER BY g.\"sortOrder\", g.id) \
               FROM \"PaymentGateway\" g \
               WHERE g.tenant_id = $1::uuid \
               AND g.\"paymentOptionType\" = o.type), '[]'::jsonb)) AS j \
             FROM \"PaymentOption\" o WHERE o.tenant_id = $1::uuid \
             ORDER BY o.\"sortOrder\" ASC, o.type ASC",
            option_json("o"),
            gateway_json("g", true),
            account_subquery("g.\"accountId\"")
        ),
        vec![Bind::Tenant(tenant_id)],
    )
    .await
}

/// PUT /api/gateways/options/:type (allowlisted fields only).
pub(crate) async fn upsert_option(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    type_: &str,
    body: &Map<String, Value>,
) -> Result<Value, ApiError> {
    let (display_name, _, _) = option_default(type_).unwrap_or((type_, "", 0));
    let mut binds = vec![
        Bind::Tenant(tenant_id),
        text(Some(&Uuid::new_v4().to_string())),
        text(Some(type_)),
        text(Some(
            body.get("name")
                .and_then(Value::as_str)
                .unwrap_or(display_name),
        )),
        text(body.get("description").and_then(Value::as_str)),
        Bind::Bool(body.get("enabled").and_then(Value::as_bool).unwrap_or(true)),
        Bind::Int(body.get("sortOrder").and_then(Value::as_i64).unwrap_or(0)),
    ];
    let mut sets = Vec::new();
    if let Some(name) = body.get("name").and_then(Value::as_str) {
        binds.push(text(Some(name)));
        sets.push(format!("name = ${}", binds.len()));
    }
    if body.contains_key("description") {
        binds.push(text(body.get("description").and_then(Value::as_str)));
        sets.push(format!("description = ${}", binds.len()));
    }
    if let Some(enabled) = body.get("enabled").and_then(Value::as_bool) {
        binds.push(Bind::Bool(enabled));
        sets.push(format!("enabled = ${}", binds.len()));
    }
    if let Some(sort) = body.get("sortOrder").and_then(Value::as_i64) {
        binds.push(Bind::Int(sort));
        sets.push(format!("\"sortOrder\" = ${}", binds.len()));
    }
    sets.push(format!("\"updatedAt\" = {NOW}"));
    let rows = rows_json(
        conn,
        format!(
            "INSERT INTO \"PaymentOption\" AS o (tenant_id, id, type, name, \
             description, enabled, \"sortOrder\", \"createdAt\", \"updatedAt\") \
             VALUES ($1::uuid, $2, $3::\"PaymentOptionType\", $4, $5, $6, $7, \
                     {NOW}, {NOW}) \
             ON CONFLICT (tenant_id, type) DO UPDATE SET {} \
             RETURNING {} AS j",
            sets.join(", "),
            option_json("o")
        ),
        binds,
    )
    .await?;
    rows.into_iter()
        .next()
        .ok_or_else(|| ApiError(HttpError::internal()))
}

/// GET /api/gateways/admin — masked admin shape.
pub(crate) async fn list_admin(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    option_type: Option<&str>,
) -> Result<Vec<Value>, ApiError> {
    let mut binds = vec![Bind::Tenant(tenant_id)];
    let mut where_ = "g.tenant_id = $1::uuid".to_string();
    if let Some(t) = option_type.filter(|s| !s.is_empty()) {
        binds.push(text(Some(t)));
        where_ += &format!(
            " AND g.\"paymentOptionType\" = ${}::\"PaymentOptionType\"",
            binds.len()
        );
    }
    rows_json(
        conn,
        format!(
            "SELECT jsonb_build_object('id',g.id,'code',g.code,'name',g.name,\
             'type',g.type,'paymentOptionType',g.\"paymentOptionType\"::text,\
             'paymentOptionName',o.name,'paymentOptionEnabled',o.enabled,\
             'enabled',g.enabled,'showOnStorefront',g.\"showOnStorefront\",\
             'showOnAdmin',g.\"showOnAdmin\",'showOnPos',g.\"showOnPos\",\
             'logoUrl',g.\"logoUrl\",'mode',g.mode,\
             'phoneNumber',g.\"phoneNumber\",'accountId',g.\"accountId\",\
             'account',{},'credentialKeys',{},'sortOrder',g.\"sortOrder\",\
             'bankAccounts',{},\
             'staffAutoVerifiedOverride',g.\"staffAutoVerifiedOverride\",\
             'editAllowedOverride',g.\"editAllowedOverride\") AS j \
             FROM \"PaymentGateway\" g \
             LEFT JOIN \"PaymentOption\" o ON o.tenant_id = $1::uuid \
             AND o.type = g.\"paymentOptionType\" \
             WHERE {where_} \
             ORDER BY g.\"paymentOptionType\" ASC, g.\"sortOrder\" ASC, g.id ASC",
            account_subquery("g.\"accountId\""),
            credential_keys("g", true),
            bank_accounts_subquery("g.id", false)
        ),
        binds,
    )
    .await
}

/// GET /api/gateways/payment-form — enabled set, staff-safe fields;
/// deactivated mapped account reads as unmapped (null).
pub(crate) async fn payment_form(
    conn: &mut PgConnection,
    tenant_id: Uuid,
) -> Result<Vec<Value>, ApiError> {
    rows_json(
        conn,
        format!(
            "SELECT jsonb_build_object('id',g.id,'code',g.code,'name',g.name,\
             'type',g.type,'paymentOptionType',g.\"paymentOptionType\"::text,\
             'enabled',g.enabled,'showOnAdmin',g.\"showOnAdmin\",\
             'logoUrl',g.\"logoUrl\",'phoneNumber',g.\"phoneNumber\",\
             'accountId',g.\"accountId\",'account',\
             (SELECT jsonb_build_object('id',a.id,'code',a.code,\
               'name',a.name,'type',a.type::text) FROM \"Account\" a \
              WHERE a.tenant_id = $1::uuid AND a.id = g.\"accountId\" \
              AND a.\"isActive\" = true LIMIT 1)) AS j \
             FROM \"PaymentGateway\" g \
             WHERE g.tenant_id = $1::uuid AND g.enabled = true \
             AND (g.code <> 'piprapay' OR {PIPRAPAY_CONFIGURED}) \
             ORDER BY g.\"paymentOptionType\" ASC, g.\"sortOrder\" ASC, g.id ASC"
        ),
        vec![Bind::Tenant(tenant_id)],
    )
    .await
}

/// GET /api/gateways/:code — masked row + bank accounts.
pub(crate) async fn find_one(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    code: &str,
) -> Result<Option<Value>, ApiError> {
    let rows = rows_json(
        conn,
        format!(
            "SELECT {} || jsonb_build_object('bankAccounts',{}) AS j \
             FROM \"PaymentGateway\" g \
             WHERE g.tenant_id = $1::uuid AND g.code = $2 LIMIT 1",
            gateway_json("g", true),
            bank_accounts_subquery("g.id", false)
        ),
        vec![Bind::Tenant(tenant_id), text(Some(code))],
    )
    .await?;
    Ok(rows.into_iter().next())
}
