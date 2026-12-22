//! Customer-history provider fetches (Node fetchSteadfast/Pathao/
//! RedX/Carrybee): merchant-login legs verbatim, 15s timeout,
//! secrets/passwords/tokens never logged, bodies never echoed.

use std::collections::HashMap;
use std::time::Duration;

use ecomate_db::with_tenant;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::ApiError;
use super::handlers::{CourierState, ro};
use super::handlers_history::{
    normalize_phone, num, pathao_actual, rating_level, ratio2, stamp, steadfast_report, to_bd_phone,
};
use super::repo;

struct Creds {
    enabled: bool,
    mode: String,
    fields: HashMap<String, String>,
}
async fn load_creds(s: &CourierState, t: Uuid, courier: &str) -> Option<Creds> {
    let c2 = courier.to_string();
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let row: Option<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(c) FROM "CourierCredentials" c
                   WHERE c.tenant_id=$1::uuid AND c.courier=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&c2)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.map(|r| r.0))
        })
    })
    .await
    .ok()??;
    let legacy = row.get("credentials").cloned().unwrap_or_else(|| json!({}));
    let mut fields = HashMap::new();
    for f in repo::SECRET_FIELDS {
        let col = row.get(f).and_then(Value::as_str).unwrap_or("");
        let leg = legacy.get(f).and_then(Value::as_str).unwrap_or("");
        let v = if col.is_empty() { leg } else { col };
        if !v.is_empty() {
            fields.insert(f.to_string(), v.to_string());
        }
    }
    Some(Creds {
        enabled: row.get("enabled").and_then(Value::as_bool) == Some(true),
        mode: row
            .get("mode")
            .and_then(Value::as_str)
            .unwrap_or("production")
            .to_string(),
        fields,
    })
}

/// Steadfast default-set auth (Node resolveAuth({})): per-field
/// decrypt_text else blob; any failure = None (Node catch -> null).
async fn steadfast_default_auth(s: &CourierState, t: Uuid) -> Option<(String, String)> {
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let row: Option<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(a) FROM "CourierCredentialSet" a
                   WHERE a.tenant_id=$1::uuid AND a.courier='steadfast'
                     AND a."isDefault"=true
                   ORDER BY a."createdAt" ASC LIMIT 1"#,
            )
            .bind(t)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.map(|r| r.0))
        })
    })
    .await
    .ok()??;
    let cipher = s.cipher.as_ref()?;
    let pick = |enc_key: &str, key: &str| -> Option<String> {
        if let Some(e) = row
            .get(enc_key)
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty())
        {
            return cipher.decrypt_text(e).ok();
        }
        let blob = row.get("credentialsEnc").and_then(Value::as_str)?;
        cipher
            .decrypt(blob)
            .ok()?
            .get(key)
            .and_then(Value::as_str)
            .map(str::to_string)
    };
    Some((
        pick("apiKeyEnc", "apiKey")?,
        pick("secretKeyEnc", "secretKey")?,
    ))
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap_or_default()
}
async fn get_json(req: reqwest::RequestBuilder) -> Option<(u16, Value, Vec<(String, String)>)> {
    let res = req.send().await.ok()?;
    let status = res.status().as_u16();
    let cookies = res
        .headers()
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .filter_map(|v| v.split(';').next().map(str::to_string))
        .filter_map(|kv| {
            kv.split_once('=')
                .map(|(k, v)| (k.trim().to_string(), v.to_string()))
        })
        .collect();
    let text = res.text().await.unwrap_or_default();
    Some((
        status,
        serde_json::from_str(&text).unwrap_or(Value::Null),
        cookies,
    ))
}

async fn fetch_steadfast(s: &CourierState, t: Uuid, phone: &str) -> Option<Value> {
    let creds = load_creds(s, t, "steadfast").await?;
    if !creds.enabled {
        return None;
    }
    let (api_key, secret_key) = match steadfast_default_auth(s, t).await {
        Some(pair) => pair,
        None => (
            creds.fields.get("apiKey")?.clone(),
            creds.fields.get("secretKey")?.clone(),
        ),
    };
    let base = ecomate_integrations::outbound::provider::base_url("steadfast", &creds.mode);
    for attempt in 0..3 {
        let (status, data, _) = get_json(
            client()
                .get(format!("{base}/fraud_check/score/{phone}"))
                .header("Content-Type", "application/json")
                .header("Api-Key", &api_key)
                .header("Secret-Key", &secret_key),
        )
        .await?;
        if status == 429 {
            if attempt < 2 {
                tokio::time::sleep(Duration::from_millis(250 << attempt)).await;
                continue;
            }
            tracing::warn!(phone, "steadfast fraud-check rate limited (429)");
            return None;
        }
        if !(200..300).contains(&status) || !data.is_object() {
            return None;
        }
        return Some(steadfast_report(&data));
    }
    None
}

async fn calibration(s: &CourierState, t: Uuid) -> HashMap<&'static str, f64> {
    let mut out: HashMap<&str, f64> = [
        ("excellent", 90.0),
        ("good", 80.0),
        ("moderate", 70.0),
        ("risky", 40.0),
    ]
    .into_iter()
    .collect();
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let row: Option<(Value,)> = sqlx::query_as(
                r#"SELECT value FROM "SystemSetting"
                   WHERE tenant_id=$1::uuid
                     AND key='pathao_rating_calibration' LIMIT 1"#,
            )
            .bind(t)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.map(|r| r.0))
        })
    })
    .await
    .ok()
    .flatten();
    // Node stores a JSON string; jsonb may also carry the object.
    let parsed = match row {
        Some(Value::String(v)) => serde_json::from_str::<Value>(&v).ok(),
        other => other,
    };
    if let Some(obj) = parsed.as_ref().and_then(Value::as_object) {
        for level in ["excellent", "good", "moderate", "risky"] {
            if let Some(v) = num(obj.get(level)).filter(|v| (0.0..=100.0).contains(v)) {
                out.insert(level, v);
            }
        }
    }
    out
}

async fn smart_scale(s: &CourierState, t: Uuid, phone: &str) -> f64 {
    let phone = phone.to_string();
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT report FROM "CourierReportCache"
                   WHERE tenant_id=$1::uuid AND phone=$2
                     AND courier<>'pathao'"#,
            )
            .bind(t)
            .bind(&phone)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows)
        })
    })
    .await
    .unwrap_or_default();
    let max = rows
        .iter()
        .filter_map(|r| num(r.0.get("total")))
        .fold(0.0, f64::max);
    if max > 0.0 { max } else { 100.0 }
}

async fn fetch_pathao(s: &CourierState, t: Uuid, phone: &str) -> Option<Value> {
    let creds = load_creds(s, t, "pathao").await?;
    if !creds.enabled {
        return None;
    }
    let (user, pass) = (creds.fields.get("username")?, creds.fields.get("password")?);
    let (status, login, _) = get_json(
        client()
            .post("https://merchant.pathao.com/api/v1/login")
            .json(&json!({"username": user, "password": pass})),
    )
    .await?;
    if !(200..300).contains(&status) {
        tracing::warn!(phone, status, "pathao history merchant login failed");
        return None;
    }
    let token = login
        .get("access_token")
        .or_else(|| login.get("accessToken"))
        .and_then(Value::as_str)?;
    let (status, body, _) = get_json(
        client()
            .post("https://merchant.pathao.com/api/v1/user/success")
            .header("Authorization", format!("Bearer {token}"))
            .json(&json!({"phone": phone})),
    )
    .await?;
    if !(200..300).contains(&status) {
        tracing::warn!(phone, status, "pathao history lookup failed");
        return None;
    }
    let d = body.get("data").filter(|d| d.is_object())?;
    let rating = d
        .get("customer_rating")
        .and_then(Value::as_str)
        .unwrap_or("");
    let level = rating_level(rating);
    if let Some((total, success)) = pathao_actual(d) {
        return Some(stamp(json!({
            "success": success, "cancel": total - success, "total": total,
            "successRatio": ratio2(success, total), "source": "actual",
            "rating": rating,
        })));
    }
    let counts_visible = d.get("show_count") != Some(&json!(false));
    let customer = d.get("customer");
    let total_orders = ["total_orders", "totalOrders", "total_delivery", "total"]
        .iter()
        .find_map(|k| num(d.get(k)))
        .or_else(|| {
            if counts_visible {
                ["total_delivery", "total_orders", "total"]
                    .iter()
                    .find_map(|k| customer.and_then(|c| num(c.get(k))))
            } else {
                None
            }
        });
    if level != "unknown" {
        let real_total = total_orders.filter(|v| *v > 0.0);
        if level == "new" {
            return Some(stamp(json!({
                "success": 0, "cancel": 0, "total": real_total.unwrap_or(0.0),
                "successRatio": null, "source": "new", "rating": rating,
            })));
        }
        let calibrated = calibration(s, t).await[level];
        let total = match real_total {
            Some(v) => v,
            None => smart_scale(s, t, phone).await,
        };
        let success = (total * calibrated / 100.0).round();
        return Some(stamp(json!({
            "success": success, "cancel": total - success, "total": total,
            "successRatio": calibrated, "source": "normalized",
            "rating": rating,
        })));
    }
    let total = total_orders.filter(|v| *v > 0.0)?;
    Some(stamp(json!({
        "success": 0, "cancel": 0, "total": total,
        "successRatio": null, "source": "new", "rating": rating,
    })))
}

async fn fetch_redx(s: &CourierState, t: Uuid, phone: &str) -> Option<Value> {
    let creds = load_creds(s, t, "redx").await?;
    if !creds.enabled {
        return None;
    }
    let (user, pass) = (creds.fields.get("username")?, creds.fields.get("password")?);
    let (status, login, _) = get_json(
        client()
            .post("https://api.redx.com.bd/v4/auth/login")
            .header("Accept", "application/json")
            .json(&json!({"phone": to_bd_phone(user), "password": pass})),
    )
    .await?;
    if !(200..300).contains(&status) {
        return None;
    }
    let token = login
        .pointer("/data/accessToken")
        .or_else(|| login.get("accessToken"))
        .and_then(Value::as_str)?;
    let (status, body, _) = get_json(
        client()
            .get(format!(
                "https://redx.com.bd/api/redx_se/admin/parcel/customer-success-return-rate?phoneNumber={}",
                to_bd_phone(phone)
            ))
            .header("User-Agent", "Mozilla/5.0")
            .header("Accept", "application/json, text/plain, */*")
            .header("Authorization", format!("Bearer {token}")),
    )
    .await?;
    if !(200..300).contains(&status) {
        return None;
    }
    let d = body.get("data")?;
    let success = num(d.get("deliveredParcels"))
        .or_else(|| num(d.get("delivered")))
        .unwrap_or(0.0);
    let total = num(d.get("totalParcels"))
        .or_else(|| num(d.get("total")))
        .unwrap_or(0.0);
    if total <= 0.0 {
        return None;
    }
    let cancel = num(d.get("cancelledParcels"))
        .or_else(|| num(d.get("cancelled")))
        .unwrap_or_else(|| (total - success).max(0.0));
    Some(stamp(json!({
        "success": success, "cancel": cancel, "total": total,
        "successRatio": ratio2(success, total), "source": "actual",
    })))
}

async fn fetch_carrybee(s: &CourierState, t: Uuid, phone: &str) -> Option<Value> {
    let creds = load_creds(s, t, "carrybee").await?;
    if !creds.enabled {
        return None;
    }
    let (user, pass) = (creds.fields.get("username")?, creds.fields.get("password")?);
    let ua = "Mozilla/5.0 width/1920 height/1080";
    let mut jar: HashMap<String, String> = HashMap::new();
    let cookie = |jar: &HashMap<String, String>| {
        jar.iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect::<Vec<_>>()
            .join("; ")
    };
    let (status, csrf, cookies) = get_json(
        client()
            .get("https://merchant.carrybee.com/api/auth/csrf")
            .header("User-Agent", ua)
            .header("Accept", "application/json")
            .header("Referer", "https://merchant.carrybee.com/login"),
    )
    .await?;
    if !(200..300).contains(&status) {
        return None;
    }
    jar.extend(cookies);
    let csrf_token = csrf.get("csrfToken").and_then(Value::as_str)?;
    // Form body built manually: password never logged/echoed.
    let form = format!(
        "phone={}&password={}&csrfToken={}&callbackUrl={}",
        urlenc(&normalize_phone(user)),
        urlenc(pass),
        urlenc(csrf_token),
        urlenc("https://merchant.carrybee.com/login"),
    );
    let res = client()
        .post("https://merchant.carrybee.com/api/auth/callback/login")
        .header("User-Agent", ua)
        .header("Accept", "application/json")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header("Referer", "https://merchant.carrybee.com/login")
        .header("Cookie", cookie(&jar))
        .body(form)
        .send()
        .await
        .ok()?;
    for v in res.headers().get_all(reqwest::header::SET_COOKIE) {
        if let Some(kv) = v.to_str().ok().and_then(|v| v.split(';').next())
            && let Some((k, val)) = kv.split_once('=')
        {
            jar.insert(k.trim().to_string(), val.to_string());
        }
    }
    let redirect = res
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .filter(|v| !v.is_empty())?
        .to_string();
    let (_, _, cookies) = get_json(
        client()
            .get(&redirect)
            .header("User-Agent", ua)
            .header("Accept", "application/json")
            .header("Cookie", cookie(&jar)),
    )
    .await?;
    jar.extend(cookies);
    if !jar.contains_key("__Secure-authjs.session-token")
        && !jar.contains_key("next-auth.session-token")
    {
        return None;
    }
    let (status, session, _) = get_json(
        client()
            .get("https://merchant.carrybee.com/api/auth/session")
            .header("User-Agent", ua)
            .header("Accept", "application/json")
            .header("Cookie", cookie(&jar)),
    )
    .await?;
    if !(200..300).contains(&status) {
        return None;
    }
    let token = session.get("accessToken").and_then(Value::as_str)?;
    let business = session.pointer("/user/selectedBusinessId")?;
    let business = match business {
        Value::String(v) => v.clone(),
        Value::Number(n) => n.to_string(),
        _ => return None,
    };
    let clean = format!(
        "+880{}",
        phone
            .trim_start_matches("+880")
            .trim_start_matches("880")
            .trim_start_matches('0')
    );
    let (status, body, _) = get_json(
        client()
            .get(format!(
                "https://api-merchant.carrybee.com/api/v2/businesses/{business}/customers/{clean}"
            ))
            .header("User-Agent", ua)
            .header("Accept", "application/json")
            .header("Authorization", format!("Bearer {token}")),
    )
    .await?;
    if !(200..300).contains(&status) {
        return None;
    }
    let d = body.get("data")?;
    let total = num(d.get("total_order"))
        .or_else(|| num(d.get("totalOrder")))
        .unwrap_or(0.0);
    let cancelled = num(d.get("cancelled_order"))
        .or_else(|| num(d.get("cancel")))
        .unwrap_or(0.0);
    let delivered = num(d.get("delivered_order"))
        .or_else(|| num(d.get("delivered")))
        .unwrap_or(0.0);
    let success = if delivered > 0.0 {
        delivered
    } else {
        (total - cancelled).max(0.0)
    };
    let rate = num(d.get("success_rate"))
        .or_else(|| num(d.get("successRatio")))
        .unwrap_or(0.0);
    Some(stamp(json!({
        "success": success, "cancel": cancelled, "total": total,
        "successRatio": if rate > 0.0 { rate }
            else if total > 0.0 { ratio2(success, total) } else { 0.0 },
        "source": "actual",
    })))
}
fn urlenc(v: &str) -> String {
    ecomate_integrations::outbound::provider::urlenc(v)
}

pub(super) async fn fetch_from(
    s: &CourierState,
    t: Uuid,
    courier: &str,
    phone: &str,
) -> Option<Value> {
    match courier {
        "steadfast" => fetch_steadfast(s, t, phone).await,
        "pathao" => fetch_pathao(s, t, phone).await,
        "redx" => fetch_redx(s, t, phone).await,
        "carrybee" => fetch_carrybee(s, t, phone).await,
        _ => None,
    }
}
