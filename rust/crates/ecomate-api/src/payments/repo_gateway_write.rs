//! Gateway write closure (split from repo_gateways.rs): eligible
//! account, settlement ensure, credential-merge create/upsert.

use serde_json::{Map, Value, json};
use sqlx::{AssertSqlSafe, PgConnection, Row};
use uuid::Uuid;

use super::dto::ApiError;
use super::repo::{Bind, NOW, db_err, rows_json, text};
use super::repo_gateways::{ensure_option, gateway_json};
use ecomate_core::error::HttpError;

/// Eligible CoA asset leaf check (assertEligibleAssetAccountInTx).
pub(crate) async fn assert_eligible_account(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    account_id: &str,
    label: &str,
) -> Result<(), ApiError> {
    let row = sqlx::query(
        "SELECT name, type::text AS type, \"isGroup\", \"isActive\" \
         FROM \"Account\" WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(account_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(row) = row else {
        return Err(ApiError::not_found(format!(
            "{label} {account_id} not found"
        )));
    };
    let name: String = row.get("name");
    if row.get::<String, _>("type") != "asset"
        || row.get::<bool, _>("isGroup")
        || !row.get::<bool, _>("isActive")
    {
        return Err(ApiError::bad(format!(
            "{label} \"{name}\" is not an active, non-group Asset account (Cash/Bank)"
        )));
    }
    Ok(())
}

/// normalizeAccountId: absent -> None(outer), null/'' -> clear,
/// string -> validated. Outer None = untouched on update.
pub(crate) async fn normalize_account_id(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    body: &Map<String, Value>,
) -> Result<Option<Option<String>>, ApiError> {
    match body.get("accountId") {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(Value::String(s)) if s.is_empty() => Ok(Some(None)),
        Some(Value::String(s)) => {
            assert_eligible_account(conn, tenant_id, s, "Settlement account").await?;
            Ok(Some(Some(s.clone())))
        }
        Some(_) => Err(ApiError::bad("Settlement account must be an account id")),
    }
}

/// Settlement-account ensure (ensureGatewaySettlementAccountInTx):
/// create namesake asset account if absent; map only on the
/// creating pass when eligible + gateway unmapped.
pub(crate) async fn ensure_settlement_account(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    gateway_id: &str,
    code: &str,
    name: &str,
    current_account: Option<&str>,
) -> Result<Option<String>, ApiError> {
    let (spec_code, spec_name) = if code == "cash" {
        ("cash-in-hand", "Cash in Hand")
    } else {
        (code, name)
    };
    let cols = "id, type::text AS type, \"isActive\", \"isGroup\"";
    let mut row = sqlx::query(AssertSqlSafe(format!(
        "SELECT {cols} FROM \"Account\" WHERE tenant_id = $1::uuid AND code = $2 LIMIT 1"
    )))
    .bind(tenant_id)
    .bind(spec_code)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let mut created = false;
    if row.is_none() {
        row = sqlx::query(AssertSqlSafe(format!(
            "INSERT INTO \"Account\" AS a (tenant_id, id, code, name, type, \
             \"isGroup\", \"isActive\", \"isSystem\", description, \
             \"createdAt\", \"updatedAt\") \
             VALUES ($1::uuid, $2, $3, $4, 'asset'::\"AccountType\", false, \
                     true, true, $5, {NOW}, {NOW}) \
             ON CONFLICT (tenant_id, code) DO NOTHING \
             RETURNING a.id, a.type::text AS type, a.\"isActive\", a.\"isGroup\""
        )))
        .bind(tenant_id)
        .bind(Uuid::new_v4().to_string())
        .bind(spec_code)
        .bind(spec_name)
        .bind(format!(
            "Auto-created settlement account for the {name} gateway."
        ))
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        if row.is_some() {
            created = true;
        } else {
            row = sqlx::query(AssertSqlSafe(format!(
                "SELECT {cols} FROM \"Account\" \
                 WHERE tenant_id = $1::uuid AND code = $2 LIMIT 1"
            )))
            .bind(tenant_id)
            .bind(spec_code)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
        }
    }
    let Some(account) = row else {
        return Ok(current_account.map(str::to_string));
    };
    let eligible = account.get::<String, _>("type") == "asset"
        && !account.get::<bool, _>("isGroup")
        && account.get::<bool, _>("isActive");
    if created && eligible && current_account.is_none() {
        let account_id: String = account.get("id");
        sqlx::query(
            "UPDATE \"PaymentGateway\" SET \"accountId\" = $3, \
             \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
             WHERE tenant_id = $1::uuid AND id = $2",
        )
        .bind(tenant_id)
        .bind(gateway_id)
        .bind(&account_id)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        return Ok(Some(account_id));
    }
    Ok(current_account.map(str::to_string))
}

/// Blank=keep credentials merge in SQL (existing || non-blank
/// supplied entries); stored values never leave PG.
fn merge_credentials(existing: &str, supplied_param: &str) -> String {
    format!(
        "(CASE WHEN jsonb_typeof(COALESCE({existing}, '{{}}'::jsonb)) = 'object' \
          THEN COALESCE({existing}, '{{}}'::jsonb) ELSE '{{}}'::jsonb END) || \
         COALESCE((SELECT jsonb_object_agg(k, v) FROM \
           jsonb_each({supplied_param}::jsonb) AS e(k, v) \
           WHERE (jsonb_typeof(v) = 'string' AND v #>> '{{}}' ~ '\\S') \
              OR jsonb_typeof(v) NOT IN ('string', 'null')), '{{}}'::jsonb)"
    )
}

/// Gateway write fields extracted/validated in handler.
pub(crate) struct GatewayWrite {
    pub code: String,
    pub phone_number: Option<String>,
    /// Pre-encrypted credentials JSON text (enc:v1: values).
    pub credentials_json: String,
}

/// POST /api/gateways (createGateway) + PUT /api/gateways/:code
/// (upsertGateway) shared closure. `create_only` = POST semantics
/// (duplicate code = unique conflict, all credential keys out).
pub(crate) async fn write_gateway(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    body: &Map<String, Value>,
    write: &GatewayWrite,
    create_only: bool,
) -> Result<Value, ApiError> {
    let account = normalize_account_id(conn, tenant_id, body).await?;
    if let Some(t) = body.get("paymentOptionType").and_then(Value::as_str) {
        ensure_option(conn, tenant_id, t).await?;
    }
    // Serialise same-code upserts (probe + merge race).
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
        .bind(format!(
            "gateways.credential-merge:{tenant_id}:{}",
            write.code
        ))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    let existing: Option<String> = sqlx::query_scalar(
        "SELECT id FROM \"PaymentGateway\" \
         WHERE tenant_id = $1::uuid AND code = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(&write.code)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let str_field = |k: &str| body.get(k).and_then(Value::as_str);
    let bool_or = |k: &str, default: bool| body.get(k).and_then(Value::as_bool).unwrap_or(default);
    if existing.is_none() || create_only {
        let tri_state = |k: &str| -> Option<bool> {
            match body.get(k) {
                Some(Value::Bool(b)) => Some(*b),
                _ => None,
            }
        };
        let mut binds = vec![
            Bind::Tenant(tenant_id),
            text(Some(&Uuid::new_v4().to_string())),
            text(Some(&write.code)),
            text(str_field("name")),
            text(str_field("type")),
            text(str_field("paymentOptionType")),
            Bind::Bool(bool_or("enabled", false)),
            Bind::Bool(bool_or("showOnStorefront", true)),
            Bind::Bool(bool_or("showOnAdmin", true)),
            Bind::Bool(bool_or("showOnPos", true)),
            text(str_field("logoUrl").filter(|s| !s.is_empty())),
            text(Some(
                str_field("mode")
                    .filter(|s| !s.is_empty())
                    .unwrap_or("personal"),
            )),
            text(write.phone_number.as_deref()),
            text(account.clone().flatten().as_deref()),
        ];
        binds.push(text(Some(&write.credentials_json)));
        let cred_at = binds.len();
        binds.push(Bind::Int(
            body.get("sortOrder").and_then(Value::as_i64).unwrap_or(0),
        ));
        binds.push(match tri_state("staffAutoVerifiedOverride") {
            Some(b) => Bind::Bool(b),
            None => Bind::Text(None),
        });
        binds.push(match tri_state("editAllowedOverride") {
            Some(b) => Bind::Bool(b),
            None => Bind::Text(None),
        });
        let cred_expr = if create_only {
            format!("${cred_at}::jsonb")
        } else {
            merge_credentials("'{}'::jsonb", &format!("${cred_at}"))
        };
        let rows = rows_json(
            conn,
            format!(
                "INSERT INTO \"PaymentGateway\" AS g (tenant_id, id, code, name, \
                 type, \"paymentOptionType\", enabled, \"showOnStorefront\", \
                 \"showOnAdmin\", \"showOnPos\", \"logoUrl\", mode, \
                 \"phoneNumber\", \"accountId\", credentials, \"sortOrder\", \
                 \"staffAutoVerifiedOverride\", \"editAllowedOverride\", \
                 \"createdAt\", \"updatedAt\") \
                 VALUES ($1::uuid, $2, $3, $4, $5, $6::\"PaymentOptionType\", \
                 $7, $8, $9, $10, $11, $12, $13, $14, {cred_expr}, $16, \
                 $17, $18, {NOW}, {NOW}) RETURNING {} AS j",
                gateway_json("g", !create_only)
            ),
            binds,
        )
        .await?;
        let mut created = rows
            .into_iter()
            .next()
            .ok_or_else(|| ApiError(HttpError::internal()))?;
        if created.get("accountId").is_none_or(Value::is_null)
            && let (Some(id), Some(name)) = (
                created
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                created
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            )
        {
            let mapped =
                ensure_settlement_account(conn, tenant_id, &id, &write.code, &name, None).await?;
            if let Some(obj) = created.as_object_mut() {
                obj.insert("accountId".into(), json!(mapped));
            }
        }
        return Ok(created);
    }
    // Update: allowlisted SET, absent untouched, tri-states kept.
    let mut binds = vec![Bind::Tenant(tenant_id), text(Some(&write.code))];
    let mut sets = Vec::new();
    fn bind_text(
        binds: &mut Vec<Bind>,
        sets: &mut Vec<String>,
        col: &str,
        val: Option<&str>,
        cast: &str,
    ) {
        binds.push(text(val));
        sets.push(format!("\"{col}\" = ${}{cast}", binds.len()));
    }
    if body.contains_key("name") {
        bind_text(&mut binds, &mut sets, "name", str_field("name"), "");
    }
    if body.contains_key("type") {
        bind_text(&mut binds, &mut sets, "type", str_field("type"), "");
    }
    if body.contains_key("paymentOptionType") {
        bind_text(
            &mut binds,
            &mut sets,
            "paymentOptionType",
            str_field("paymentOptionType"),
            "::\"PaymentOptionType\"",
        );
    }
    if let Some(enabled) = body.get("enabled").and_then(Value::as_bool) {
        binds.push(Bind::Bool(enabled));
        sets.push(format!("enabled = ${}", binds.len()));
    }
    if body.contains_key("mode") {
        bind_text(&mut binds, &mut sets, "mode", str_field("mode"), "");
    }
    bind_text(
        &mut binds,
        &mut sets,
        "phoneNumber",
        write.phone_number.as_deref(),
        "",
    );
    if let Some(account_id) = &account {
        bind_text(
            &mut binds,
            &mut sets,
            "accountId",
            account_id.as_deref(),
            "",
        );
    }
    binds.push(text(Some(&write.credentials_json)));
    sets.push(format!(
        "credentials = {}",
        merge_credentials("g.credentials", &format!("${}", binds.len()))
    ));
    if let Some(sort) = body.get("sortOrder").and_then(Value::as_i64) {
        binds.push(Bind::Int(sort));
        sets.push(format!("\"sortOrder\" = ${}", binds.len()));
    }
    for key in ["staffAutoVerifiedOverride", "editAllowedOverride"] {
        if body.contains_key(key) {
            match body.get(key) {
                Some(Value::Bool(b)) => {
                    binds.push(Bind::Bool(*b));
                    sets.push(format!("\"{key}\" = ${}", binds.len()));
                }
                _ => sets.push(format!("\"{key}\" = NULL")),
            }
        }
    }
    for key in ["showOnStorefront", "showOnAdmin", "showOnPos"] {
        if body.contains_key(key) {
            binds.push(Bind::Bool(
                body.get(key).and_then(Value::as_bool).unwrap_or(false),
            ));
            sets.push(format!("\"{key}\" = ${}", binds.len()));
        }
    }
    if body.contains_key("logoUrl") {
        bind_text(
            &mut binds,
            &mut sets,
            "logoUrl",
            str_field("logoUrl").filter(|s| !s.is_empty()),
            "",
        );
    }
    sets.push(format!("\"updatedAt\" = {NOW}"));
    let rows = rows_json(
        conn,
        format!(
            "UPDATE \"PaymentGateway\" g SET {} \
             WHERE g.tenant_id = $1::uuid AND g.code = $2 \
             RETURNING {} AS j",
            sets.join(", "),
            gateway_json("g", true)
        ),
        binds,
    )
    .await?;
    rows.into_iter()
        .next()
        .ok_or_else(|| ApiError(HttpError::internal()))
}
