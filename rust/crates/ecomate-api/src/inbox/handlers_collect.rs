//! Wave 24 collect-from-message (Node InboxService.
//! collectFromMessage + pinned repo legs). Verify kinds
//! (order/payment/product) never write; write kinds resolve or
//! create the customer profile, dedupe, audit. Money exact
//! ::text strings (Node Number() — exact wins). All legs in
//! ONE tenant tx (Node issued sequential txs; tightening).

use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, State};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::{TxOptions, with_tenant};
use ecomate_domain::inbox::parse_collect_birthday;
use ecomate_domain::orders::{normalize_phone, phone_variants};
use serde_json::{Value, json};
use sqlx::PgConnection;

use super::collect_summary::{address_fingerprint, customer_summary};
use super::dto::InboxActor;
use super::handlers::{ApiErr, InboxState, err_response, tenant_uuid};
use super::repo;
use crate::tenant_middleware::TenantContext;

pub(super) type R<T> = Result<T, ApiErr>;
fn bad(m: &str) -> ApiErr {
    ApiErr(HttpError::bad_request(m.to_string()))
}
fn not_found(m: &str) -> ApiErr {
    ApiErr(HttpError::not_found(m.to_string()))
}
pub(super) async fn q1(
    conn: &mut PgConnection,
    sql: &str,
    binds: &[Option<String>],
) -> R<Option<Value>> {
    let mut query = sqlx::query(sqlx::AssertSqlSafe(sql));
    for b in binds {
        query = query.bind(b.clone());
    }
    let row = query
        .fetch_optional(&mut *conn)
        .await
        .map_err(|e| ApiErr(repo::db_err(e)))?;
    Ok(row.map(|r| {
        use sqlx::Row;
        r.get::<Value, _>("j")
    }))
}
async fn exec(conn: &mut PgConnection, sql: &str, binds: &[Option<String>]) -> R<u64> {
    let mut query = sqlx::query(sqlx::AssertSqlSafe(sql));
    for b in binds {
        query = query.bind(b.clone());
    }
    let res = query
        .execute(&mut *conn)
        .await
        .map_err(|e| ApiErr(repo::db_err(e)))?;
    Ok(res.rows_affected())
}
pub(super) fn s(v: &Value, k: &str) -> Option<String> {
    v[k].as_str().map(str::to_string)
}

const PROFILE_J: &str = "jsonb_build_object('id',p.id,'name',p.name,'phone',p.phone,\
 'email',p.email,'dateOfBirth',p.\"dateOfBirth\"::text,'company',p.company)";

async fn resolve_profile(
    conn: &mut PgConnection,
    tid: &str,
    customer_id: Option<&str>,
    variants: &[String],
) -> R<Option<Value>> {
    if let Some(cid) = customer_id {
        let sql = format!(
            "SELECT {PROFILE_J} AS j FROM \"CustomerProfile\" p \
             WHERE p.tenant_id = $1::uuid AND p.id = $2 LIMIT 1"
        );
        if let Some(v) = q1(conn, &sql, &[Some(tid.into()), Some(cid.into())]).await? {
            return Ok(Some(v));
        }
    }
    if variants.is_empty() {
        return Ok(None);
    }
    let vars = variants.to_vec();
    let linked_sql = format!(
        "SELECT {PROFILE_J} AS j FROM \"CustomerPhone\" cp \
         JOIN \"CustomerProfile\" p ON p.tenant_id = $1::uuid \
         AND p.id = cp.\"customerProfileId\" \
         WHERE cp.tenant_id = $1::uuid AND cp.phone = ANY($2::text[]) \
         ORDER BY cp.id ASC LIMIT 1"
    );
    let row = sqlx::query(sqlx::AssertSqlSafe(linked_sql.as_str()))
        .bind(tid)
        .bind(&vars)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|e| ApiErr(repo::db_err(e)))?;
    if let Some(r) = row {
        use sqlx::Row;
        return Ok(Some(r.get::<Value, _>("j")));
    }
    let sql = format!(
        "SELECT {PROFILE_J} AS j FROM \"CustomerProfile\" p \
         WHERE p.tenant_id = $1::uuid AND p.phone = ANY($2::text[]) \
         ORDER BY p.id ASC LIMIT 1"
    );
    let row = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tid)
        .bind(&vars)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|e| ApiErr(repo::db_err(e)))?;
    Ok(row.map(|r| {
        use sqlx::Row;
        r.get::<Value, _>("j")
    }))
}

/// POST /api/inbox/conversations/:id/collect
pub async fn collect_from_message(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    actor: Option<Extension<InboxActor>>,
    Json(body): Json<Value>,
) -> Response {
    let path = "/api/inbox/conversations/collect";
    let kind = body["kind"].as_str().unwrap_or_default().to_string();
    let mut errors = Vec::new();
    if !matches!(
        kind.as_str(),
        "email" | "phone" | "address" | "birthday" | "company" | "order" | "payment" | "product"
    ) {
        errors.push(
            "kind must be one of the following values: email, phone, address, birthday, company, order, payment, product"
                .to_string(),
        );
    }
    let value_raw = body["value"].as_str().unwrap_or_default().to_string();
    if body["value"].as_str().is_none() || value_raw.chars().count() > 500 {
        errors.push("value must be shorter than or equal to 500 characters".to_string());
    }
    let message_id = body["messageId"].as_str().map(str::to_string);
    if message_id.as_ref().is_some_and(|m| m.chars().count() > 100) {
        errors.push("messageId must be shorter than or equal to 100 characters".to_string());
    }
    let source_text = body["sourceText"].as_str().map(str::to_string);
    if source_text
        .as_ref()
        .is_some_and(|m| m.chars().count() > 500)
    {
        errors.push("sourceText must be shorter than or equal to 500 characters".to_string());
    }
    if !errors.is_empty() {
        return err_response(&HttpError::validation(errors), path);
    }
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let user_id = actor.and_then(|Extension(a)| a.user_id);
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            collect_tx(
                conn,
                &tenant_id,
                &id,
                &kind,
                &value_raw,
                message_id.as_deref(),
                source_text.as_deref(),
                user_id.as_deref(),
            )
            .await
        })
    })
    .await;
    match result {
        Ok(v) => Json(v).into_response(),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

#[allow(clippy::too_many_arguments)]
async fn collect_tx(
    conn: &mut PgConnection,
    tid: &str,
    conversation_id: &str,
    kind: &str,
    value_raw: &str,
    message_id: Option<&str>,
    source_text: Option<&str>,
    user_id: Option<&str>,
) -> R<Value> {
    let conv = q1(
        conn,
        "SELECT jsonb_build_object('id',c.id,'channel',c.channel,\
         'customerId',c.\"customerId\",'customerPhone',c.\"customerPhone\",\
         'customerName',c.\"customerName\") AS j FROM \"InboxConversation\" c \
         WHERE c.tenant_id = $1::uuid AND c.id = $2 LIMIT 1",
        &[Some(tid.into()), Some(conversation_id.into())],
    )
    .await?
    .ok_or_else(|| not_found("Conversation not found"))?;
    let raw = value_raw.trim().to_string();
    if raw.is_empty() {
        return Err(bad("value is required"));
    }
    if let Some(mid) = message_id {
        let msg = q1(
            conn,
            "SELECT jsonb_build_object('body',m.body) AS j FROM \"InboxMessage\" m \
             WHERE m.tenant_id = $1::uuid AND m.\"conversationId\" = $2 AND m.id = $3 LIMIT 1",
            &[
                Some(tid.into()),
                Some(conversation_id.into()),
                Some(mid.into()),
            ],
        )
        .await?
        .ok_or_else(|| not_found("Message not found"))?;
        let haystack = s(&msg, "body").unwrap_or_default();
        let needle = source_text.unwrap_or(&raw).trim().to_string();
        let appears = if kind == "phone" {
            // Message may carry the number in Bangla digits (০১৭…).
            let folded_haystack = ecomate_core::phone::fold_bangla_digits(&haystack);
            phone_variants(&raw)
                .iter()
                .any(|v| folded_haystack.contains(v))
                || folded_haystack.contains(
                    &ecomate_core::phone::fold_bangla_digits(&raw)
                        .chars()
                        .filter(|c| c.is_ascii_digit())
                        .collect::<String>()
                        .chars()
                        .rev()
                        .take(11)
                        .collect::<String>()
                        .chars()
                        .rev()
                        .collect::<String>(),
                )
        } else {
            haystack.to_lowercase().contains(&needle.to_lowercase())
        };
        if !appears {
            return Err(bad("That value is not in the message"));
        }
    }
    // Verify-only kinds.
    match kind {
        "order" => {
            let order = q1(
                conn,
                "SELECT jsonb_build_object('id',o.id,'displayId',o.\"displayId\",\
                 'total',o.total::text,'paymentStatus',o.\"paymentStatus\"::text,\
                 'statusName',st.name) AS j FROM \"Order\" o \
                 LEFT JOIN \"OrderStatus\" st ON st.tenant_id = $1::uuid \
                 AND st.id = o.\"statusId\" WHERE o.tenant_id = $1::uuid \
                 AND (o.\"displayId\" = $2 OR o.\"courierTrackingCode\" = $2) \
                 ORDER BY o.\"createdAt\" ASC, o.id ASC LIMIT 1",
                &[Some(tid.into()), Some(raw.clone())],
            )
            .await?;
            return Ok(match order {
                None => json!({"ok": true, "kind": "order", "value": raw, "match": Value::Null}),
                Some(o) => json!({"ok": true, "kind": "order", "value": raw, "match": {
                    "orderId": o["id"], "displayId": o["displayId"], "total": o["total"],
                    "paymentStatus": o["paymentStatus"], "status": o["statusName"],
                }}),
            });
        }
        "payment" => {
            let pay = q1(
                conn,
                "SELECT jsonb_build_object('id',pay.id,'orderId',pay.\"orderId\",\
                 'amount',pay.amount::text,'gatewayCode',pay.\"gatewayCode\",\
                 'status',pay.status::text,'displayId',o.\"displayId\") AS j \
                 FROM \"Payment\" pay LEFT JOIN \"Order\" o \
                 ON o.tenant_id = $1::uuid AND o.id = pay.\"orderId\" \
                 WHERE pay.tenant_id = $1::uuid AND pay.\"transactionId\" = $2 \
                 ORDER BY pay.\"createdAt\" ASC, pay.id ASC LIMIT 1",
                &[Some(tid.into()), Some(raw.clone())],
            )
            .await?;
            return Ok(match pay {
                None => {
                    json!({"ok": true, "kind": "payment", "value": raw, "match": Value::Null})
                }
                Some(p) => json!({"ok": true, "kind": "payment", "value": raw, "match": {
                    "paymentId": p["id"], "orderId": p["orderId"],
                    "displayId": p["displayId"], "amount": p["amount"],
                    "gatewayCode": p["gatewayCode"], "status": p["status"],
                }}),
            });
        }
        "product" => {
            let escaped = raw
                .replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_");
            let product = q1(
                conn,
                "SELECT jsonb_build_object('id',p.id,'name',p.name,'slug',p.slug,\
                 'salePrice',p.\"salePrice\"::text,'basePrice',p.\"basePrice\"::text,\
                 'effectivePrice',p.\"effectivePrice\"::text,'images',p.images) AS j \
                 FROM \"Product\" p WHERE p.tenant_id = $1::uuid \
                 AND p.sku ILIKE $2 ESCAPE '\\' \
                 ORDER BY p.\"createdAt\" ASC, p.id ASC LIMIT 1",
                &[Some(tid.into()), Some(escaped)],
            )
            .await?;
            return Ok(match product {
                None => {
                    json!({"ok": true, "kind": "product", "value": raw, "match": Value::Null})
                }
                Some(p) => {
                    let images = p["images"].as_array().cloned().unwrap_or_default();
                    let image_url = match images.first() {
                        Some(Value::String(u)) => json!(u),
                        Some(v) => v["url"].clone(),
                        None => Value::Null,
                    };
                    let price = ["salePrice", "effectivePrice", "basePrice"]
                        .iter()
                        .find_map(|k| s(&p, k))
                        .unwrap_or_else(|| "0".into());
                    json!({"ok": true, "kind": "product", "value": raw, "match": {
                        "productId": p["id"], "name": p["name"], "price": price,
                        "imageUrl": image_url,
                        "url": format!("/product/{}", s(&p, "slug").unwrap_or_default()),
                    }})
                }
            });
        }
        _ => {}
    }
    // Write kinds: resolve or create profile.
    let conv_phone = s(&conv, "customerPhone");
    let variants = conv_phone
        .as_deref()
        .map(phone_variants)
        .unwrap_or_default();
    let mut profile =
        resolve_profile(conn, tid, s(&conv, "customerId").as_deref(), &variants).await?;
    if profile.is_none() {
        let phone = conv_phone
            .as_deref()
            .and_then(normalize_phone)
            .ok_or_else(|| bad("No customer linked to this conversation"))?;
        let name = s(&conv, "customerName")
            .map(|n| n.trim().to_string())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| "Customer".into());
        let new_id = uuid::Uuid::new_v4().to_string();
        exec(
            conn,
            "INSERT INTO \"CustomerProfile\" (tenant_id, id, phone, name, \
             \"createdAt\", \"updatedAt\") VALUES ($1::uuid, $2, $3, $4, \
             (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))",
            &[
                Some(tid.into()),
                Some(new_id.clone()),
                Some(phone.clone()),
                Some(name.clone()),
            ],
        )
        .await?;
        profile = Some(json!({
            "id": new_id, "name": name, "phone": phone,
            "email": Value::Null, "dateOfBirth": Value::Null, "company": Value::Null,
        }));
    }
    let mut profile = profile.unwrap_or(Value::Null);
    let pid = s(&profile, "id").unwrap_or_default();
    // Persist the identity link: resolving/creating the profile
    // without writing conversation."customerId" left this
    // account unlinked, so its profile preview differed from
    // the customer's other accounts (Boss 2026-12-31).
    if !pid.is_empty() {
        exec(
            conn,
            "UPDATE \"InboxConversation\" SET \"customerId\" = $3, \
             \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
             WHERE tenant_id = $1::uuid AND id = $2",
            &[
                Some(tid.into()),
                Some(conversation_id.into()),
                Some(pid.clone()),
            ],
        )
        .await?;
    }
    let mut value = raw.clone();
    let mut duplicate = false;
    match kind {
        "email" => {
            value = raw.to_lowercase();
            let valid = {
                let parts: Vec<&str> = value.split('@').collect();
                parts.len() == 2
                    && !parts[0].is_empty()
                    && !value.chars().any(char::is_whitespace)
                    && parts[1].rsplit('.').next().is_some_and(|t| t.len() >= 2)
                    && parts[1].contains('.')
            };
            if !valid {
                return Err(bad("Not a valid email address"));
            }
            if s(&profile, "email").is_some_and(|e| e.to_lowercase() == value) {
                duplicate = true;
            } else {
                update_field(conn, tid, &pid, "email", &value).await?;
                profile["email"] = json!(value);
            }
        }
        "phone" => {
            let normalized =
                normalize_phone(&raw).ok_or_else(|| bad("Not a valid BD mobile number"))?;
            value = normalized.clone();
            let own = phone_variants(&s(&profile, "phone").unwrap_or_default());
            if own.contains(&normalized) {
                duplicate = true;
            } else {
                let owner = q1(
                    conn,
                    "SELECT jsonb_build_object('customerProfileId',ph.\"customerProfileId\") AS j \
                     FROM \"CustomerPhone\" ph WHERE ph.tenant_id = $1::uuid \
                     AND ph.phone = $2 LIMIT 1",
                    &[Some(tid.into()), Some(normalized.clone())],
                )
                .await?;
                match owner {
                    Some(o) if s(&o, "customerProfileId").as_deref() == Some(pid.as_str()) => {
                        duplicate = true;
                    }
                    Some(_) => {
                        return Err(ApiErr(HttpError::conflict(
                            "That number belongs to another customer",
                        )));
                    }
                    None => {
                        exec(
                            conn,
                            "INSERT INTO \"CustomerPhone\" (tenant_id, id, \
                             \"customerProfileId\", phone, source, \"createdAt\") \
                             VALUES ($1::uuid, $2, $3, $4, 'secondary', \
                             (now() AT TIME ZONE 'UTC'))",
                            &[
                                Some(tid.into()),
                                Some(uuid::Uuid::new_v4().to_string()),
                                Some(pid.clone()),
                                Some(normalized),
                            ],
                        )
                        .await?;
                    }
                }
            }
        }
        "birthday" => {
            let today = {
                let now = time::OffsetDateTime::now_utc();
                (now.year(), now.month() as u32, now.day() as u32)
            };
            let parsed = parse_collect_birthday(&raw, today)
                .ok_or_else(|| bad("Not a valid birthday (YYYY-MM-DD)"))?;
            value = parsed.clone();
            let stored = s(&profile, "dateOfBirth").and_then(|d| d.get(..10).map(str::to_string));
            if stored.as_deref() == Some(parsed.as_str()) {
                duplicate = true;
            } else {
                exec(
                    conn,
                    "UPDATE \"CustomerProfile\" SET \"dateOfBirth\" = $3::timestamp, \
                     \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
                     WHERE tenant_id = $1::uuid AND id = $2",
                    &[Some(tid.into()), Some(pid.clone()), Some(parsed.clone())],
                )
                .await?;
                profile["dateOfBirth"] = json!(parsed);
            }
        }
        "company" => {
            if !(2..=120).contains(&value.chars().count()) {
                return Err(bad("Company must be 2–120 characters"));
            }
            if s(&profile, "company").is_some_and(|c| c.to_lowercase() == value.to_lowercase()) {
                duplicate = true;
            } else {
                update_field(conn, tid, &pid, "company", &value).await?;
                profile["company"] = json!(value);
            }
        }
        _ => {
            // address
            if !(5..=500).contains(&value.chars().count()) {
                return Err(bad("Address must be 5–500 characters"));
            }
            let hash = address_fingerprint(
                &s(&profile, "name").unwrap_or_default(),
                &s(&profile, "phone").unwrap_or_default(),
                &value,
            );
            let existing = q1(
                conn,
                "SELECT jsonb_build_object('id',a.id) AS j FROM \"CustomerAddress\" a \
                 WHERE a.tenant_id = $1::uuid AND a.\"customerProfileId\" = $2 \
                 AND a.type::text = 'SHIPPING' AND a.\"normalizedHash\" = $3 LIMIT 1",
                &[Some(tid.into()), Some(pid.clone()), Some(hash.clone())],
            )
            .await?;
            if existing.is_some() {
                duplicate = true;
            } else {
                let has_default = q1(
                    conn,
                    "SELECT jsonb_build_object('id',a.id) AS j FROM \"CustomerAddress\" a \
                     WHERE a.tenant_id = $1::uuid AND a.\"customerProfileId\" = $2 \
                     AND a.type::text = 'SHIPPING' AND a.\"isDefault\" = true LIMIT 1",
                    &[Some(tid.into()), Some(pid.clone())],
                )
                .await?
                .is_some();
                let sql = format!(
                    "INSERT INTO \"CustomerAddress\" (tenant_id, id, \
                     \"customerProfileId\", type, \"isDefault\", \"fullName\", phone, \
                     \"addressLine\", country, \"normalizedHash\", \"createdAt\", \
                     \"updatedAt\") VALUES ($1::uuid, $2, $3, 'SHIPPING', {}, $4, $5, \
                     $6, 'Bangladesh', $7, (now() AT TIME ZONE 'UTC'), \
                     (now() AT TIME ZONE 'UTC'))",
                    if has_default { "false" } else { "true" }
                );
                exec(
                    conn,
                    &sql,
                    &[
                        Some(tid.into()),
                        Some(uuid::Uuid::new_v4().to_string()),
                        Some(pid.clone()),
                        s(&profile, "name"),
                        s(&profile, "phone"),
                        Some(value.clone()),
                        Some(hash),
                    ],
                )
                .await?;
            }
        }
    }
    if !duplicate {
        // Audit best-effort (Node audit() warn-only) — inside tx,
        // a savepoint-free failure would abort; use ON CONFLICT
        // DO NOTHING shape via ignore of duplicate id only.
        let _ = super::repo_write::audit(
            conn,
            tid,
            &format!("collect_customer_{kind}"),
            s(&conv, "channel").as_deref(),
            None,
            user_id,
        )
        .await;
    }
    let customer = customer_summary(conn, tid, &profile).await?;
    Ok(json!({
        "ok": true, "kind": kind, "value": value,
        "duplicate": duplicate, "customer": customer,
    }))
}

async fn update_field(
    conn: &mut PgConnection,
    tid: &str,
    pid: &str,
    field: &str,
    value: &str,
) -> R<()> {
    // field is a fixed whitelist literal from callers above.
    let sql = format!(
        "UPDATE \"CustomerProfile\" SET \"{field}\" = $3, \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2"
    );
    exec(
        conn,
        &sql,
        &[Some(tid.into()), Some(pid.into()), Some(value.into())],
    )
    .await?;
    Ok(())
}
