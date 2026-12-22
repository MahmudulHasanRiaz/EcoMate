//! SMS gateway test-send + balance (Node sms-gateway service +
//! providers mimsms/bulksmsbd/automas/ummahhostbd). Effective
//! config = stored row merged with SMS_* env overrides. Provider
//! errors surface as Node SmsGatewayError messages (502, or
//! 503 not_configured / 400 invalid_number); api keys are sent
//! only to the provider endpoint and never logged/returned.

use std::time::Duration;

use serde_json::{Value, json};

use super::dto::{bad, is_public_https_url};
use super::value::{Env, Rows, SmsStored, sms_configured, sms_stored};
use crate::error::ApiError;
use ecomate_core::error::HttpError;

pub const SMS_TEST_MESSAGE: &str = "EcoMate SMS gateway test — your gateway is working.";

fn err(status: u16, message: impl Into<String>) -> ApiError {
    ApiError(HttpError::new(status, message.into()))
}

fn env_override(env: Env, name: &str) -> Option<String> {
    env(name)
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Effective config (env wins), apiKey in memory only.
pub fn effective(rows: &Rows, env: Env) -> SmsStored {
    let stored = sms_stored(rows);
    SmsStored {
        provider: env_override(env, "SMS_PROVIDER").or(stored.provider),
        api_key: env_override(env, "SMS_API_KEY").or(stored.api_key),
        username: env_override(env, "SMS_USERNAME").or(stored.username),
        sender_id: env_override(env, "SMS_SENDER_ID").or(stored.sender_id),
        endpoint: env_override(env, "SMS_ENDPOINT").or(stored.endpoint),
    }
}

/// Normalize BD mobile to 8801XXXXXXXXX (Node normalizeBdMobile).
pub fn normalize_bd_mobile(raw: &str) -> Result<String, ApiError> {
    let stripped: String = raw
        .chars()
        .filter(|c| !matches!(c, ' ' | '-' | '(' | ')' | '\t'))
        .collect();
    let mut n = stripped.strip_prefix('+').unwrap_or(&stripped).to_string();
    if let Some(rest) = n.strip_prefix("01") {
        n = format!("8801{rest}");
    }
    let valid = n.len() == 13
        && n.starts_with("8801")
        && n.as_bytes()[4] >= b'3'
        && n.as_bytes()[4] <= b'9'
        && n.bytes().all(|b| b.is_ascii_digit());
    if valid {
        Ok(n)
    } else {
        Err(bad(
            "Phone number must be a Bangladeshi mobile (01XXXXXXXXX).",
        ))
    }
}

const GSM7_BASIC: &str = "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ÄÖÑÜ§¿äöñüàABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

pub fn is_gsm7(message: &str) -> bool {
    message
        .chars()
        .all(|c| GSM7_BASIC.contains(c) || "^{}\\[]~]|€".contains(c))
}

/// Billable segments (Node smsSegments).
pub fn sms_segments(message: &str) -> i64 {
    if message.is_empty() {
        return 0;
    }
    if is_gsm7(message) {
        let len: usize = message
            .chars()
            .map(|c| if "^{}\\[]~]|€".contains(c) { 2 } else { 1 })
            .sum();
        if len <= 160 {
            1
        } else {
            len.div_ceil(153) as i64
        }
    } else {
        let len = message.encode_utf16().count();
        if len <= 70 {
            1
        } else {
            len.div_ceil(67) as i64
        }
    }
}

struct ProviderReply {
    ok: bool,
    status: u16,
    text: String,
}

async fn post(url: &str, content_type: &str, body: String) -> Result<ProviderReply, ApiError> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| err(502, "SMS provider request failed: client error"))?;
    let res = client
        .post(url)
        .header("Content-Type", content_type)
        .body(body)
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                err(502, "SMS provider request timed out.")
            } else {
                // reqwest errors can carry the URL; provider URLs
                // here never carry the api key (body-only), but keep
                // the message generic regardless.
                err(502, "SMS provider request failed")
            }
        })?;
    let status = res.status().as_u16();
    let text = res.text().await.unwrap_or_default();
    Ok(ProviderReply {
        ok: (200..300).contains(&status),
        status,
        text,
    })
}

fn safe_json(text: &str) -> Option<Value> {
    serde_json::from_str::<Value>(text)
        .ok()
        .filter(Value::is_object)
}

fn numeric_code(parsed: Option<&Value>, keys: &[&str]) -> Option<i64> {
    for key in keys {
        match parsed.and_then(|p| p.get(key)) {
            Some(Value::Number(n)) => return n.as_i64(),
            Some(Value::String(s))
                if s.trim().bytes().all(|b| b.is_ascii_digit()) && !s.trim().is_empty() =>
            {
                return s.trim().parse().ok();
            }
            _ => {}
        }
    }
    None
}

fn resolve(cfg: &SmsStored) -> Result<(&str, String, String), ApiError> {
    // (provider, api_key, sender_id)
    let provider = cfg.provider.as_deref().unwrap_or("");
    if provider.is_empty() || !sms_configured(Some(provider), cfg) {
        return Err(err(
            503,
            "No SMS gateway is configured. Select a provider and save its credentials in Settings → SMS gateway.",
        ));
    }
    if let Some(endpoint) = &cfg.endpoint
        && !is_public_https_url(endpoint)
    {
        return Err(err(
            503,
            "The SMS endpoint must be an https URL on a public host. Fix it in Settings → SMS gateway (or the SMS_ENDPOINT env var).",
        ));
    }
    Ok((
        provider,
        cfg.api_key.clone().unwrap_or_default(),
        cfg.sender_id.clone().unwrap_or_default(),
    ))
}

async fn send_mimsms(cfg: &SmsStored, to: &str, message: &str) -> Result<Option<String>, ApiError> {
    let sender = cfg.sender_id.clone().unwrap_or_default();
    let body = json!({
        "apiKey": cfg.api_key.clone().unwrap_or_default(),
        "userName": cfg.username.clone().unwrap_or_default().trim(),
        "campaignName": "EcoMate",
        "senderName": sender.trim(),
        "transactionType": "T",
        "mobileNumber": to,
        "message": message,
    });
    let res = post(
        "https://api.mimsms.com/api/V2/SMS",
        "application/json",
        body.to_string(),
    )
    .await?;
    let parsed = safe_json(&res.text);
    let code = mimsms_code(parsed.as_ref(), &res.text);
    if let Some(code) = code
        && code != 200
    {
        let meaning = mimsms_meaning(code);
        let hint = if [208, 217, 218].contains(&code) {
            format!(
                " Sender name sent: \"{}\" — it must exactly match an active Sender ID in the MiMSMS panel (Utility → Sender ID).",
                sender.trim()
            )
        } else {
            String::new()
        };
        return Err(err(
            502,
            format!(
                "MiMSMS send failed (code {code}{}).{hint}",
                meaning.map(|m| format!(": {m}")).unwrap_or_default()
            ),
        ));
    }
    if !res.ok {
        return Err(err(
            502,
            format!("MiMSMS send failed (HTTP {}).", res.status),
        ));
    }
    if code != Some(200) {
        return Err(err(
            502,
            "MiMSMS send failed (no success code in the provider response).",
        ));
    }
    Ok(mimsms_message_id(parsed.as_ref()))
}

fn mimsms_code(parsed: Option<&Value>, raw: &str) -> Option<i64> {
    let keys = [
        "statusCode",
        "StatusCode",
        "code",
        "Code",
        "status",
        "Status",
        "response_code",
        "responseCode",
        "ResponseCode",
        "errorCode",
    ];
    for scope in [
        parsed,
        parsed.and_then(|p| p.get("data")),
        parsed.and_then(|p| p.get("result")),
    ] {
        if let Some(code) = numeric_code(scope, &keys) {
            return Some(code);
        }
    }
    let bare = raw.trim();
    if !bare.is_empty() && bare.bytes().all(|b| b.is_ascii_digit()) {
        return bare.parse().ok();
    }
    None
}

fn mimsms_meaning(code: i64) -> Option<&'static str> {
    Some(match code {
        205 => "Invalid message content",
        206 => "Invalid mobile number",
        208 => "Invalid Sender ID",
        209 => "Message length exceeds maximum limit",
        213 => "Parameter mismatch",
        216 => "Insufficient balance",
        217 => "Sender ID not found",
        218 => "Sender ID not active",
        219 => "Account not active",
        220 => "Account expired",
        221 => "SMS sending failed",
        401 => "IP blacklisted or invalid username/API key",
        500 => "MiMSMS internal server error",
        _ => return None,
    })
}

fn mimsms_message_id(parsed: Option<&Value>) -> Option<String> {
    if let Some(first) = parsed
        .and_then(|p| p.get("success_Data"))
        .and_then(Value::as_array)
        .and_then(|a| a.first())
        && let Some(tid) = first.get("trackingId")
    {
        return match tid {
            Value::String(s) if !s.is_empty() => Some(s.clone()),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        };
    }
    for scope in [
        parsed,
        parsed.and_then(|p| p.get("data")),
        parsed.and_then(|p| p.get("result")),
    ] {
        for key in ["trackingId", "trxnId", "messageId", "id"] {
            match scope.and_then(|p| p.get(key)) {
                Some(Value::String(s)) if !s.is_empty() => return Some(s.clone()),
                Some(Value::Number(n)) => return Some(n.to_string()),
                _ => {}
            }
        }
    }
    None
}

fn form_encode(pairs: &[(&str, &str)]) -> String {
    let enc = |s: &str| {
        s.bytes()
            .map(|b| match b {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                    (b as char).to_string()
                }
                b' ' => "+".to_string(),
                _ => format!("%{b:02X}"),
            })
            .collect::<String>()
    };
    pairs
        .iter()
        .map(|(k, v)| format!("{}={}", enc(k), enc(v)))
        .collect::<Vec<_>>()
        .join("&")
}

async fn send_bulksmsbd(
    cfg: &SmsStored,
    to: &str,
    message: &str,
) -> Result<Option<String>, ApiError> {
    let body = form_encode(&[
        ("api_key", cfg.api_key.as_deref().unwrap_or_default()),
        ("type", if is_gsm7(message) { "text" } else { "unicode" }),
        ("number", to),
        ("senderid", cfg.sender_id.as_deref().unwrap_or_default()),
        ("message", message),
    ]);
    let res = post(
        "https://bulksmsbd.net/api/smsapi",
        "application/x-www-form-urlencoded",
        body,
    )
    .await?;
    let parsed = safe_json(&res.text);
    let code = numeric_code(parsed.as_ref(), &["response_code", "code", "status"]);
    if let Some(code) = code
        && code != 202
    {
        return Err(err(
            502,
            format!("BulkSMSBD send failed (response_code {code})."),
        ));
    }
    if !res.ok {
        return Err(err(
            502,
            format!("BulkSMSBD send failed (HTTP {}).", res.status),
        ));
    }
    if code != Some(202) {
        return Err(err(
            502,
            "BulkSMSBD send failed (no success response_code in the provider response).",
        ));
    }
    Ok(parsed.and_then(|p| {
        p.get("message_id")
            .and_then(Value::as_str)
            .map(str::to_string)
    }))
}

async fn send_automas(
    cfg: &SmsStored,
    to: &str,
    message: &str,
) -> Result<Option<String>, ApiError> {
    let Some(endpoint) = &cfg.endpoint else {
        return Err(err(
            503,
            "Automas API endpoint is not configured — copy it from the Automas panel into the SMS gateway settings.",
        ));
    };
    let local = format!("0{}", &to[3.min(to.len())..]);
    let mut body = json!({
        "api_key": cfg.api_key.clone().unwrap_or_default(),
        "senderid": cfg.sender_id.clone().unwrap_or_default(),
        "type": "text",
        "scheduledDateTime": "",
        "msg": message,
        "contacts": local,
    });
    if !is_gsm7(message) {
        body["smsformat"] = json!(8);
    }
    let res = post(endpoint, "application/json", body.to_string()).await?;
    let parsed = safe_json(&res.text);
    let first = parsed
        .as_ref()
        .and_then(|p| p.get("response"))
        .and_then(Value::as_array)
        .and_then(|a| a.first().cloned());
    let status = numeric_code(first.as_ref(), &["status"]);
    if let Some(status) = status
        && status != 0
    {
        return Err(err(502, format!("Automas send failed (status {status}).")));
    }
    if !res.ok {
        return Err(err(
            502,
            format!("Automas send failed (HTTP {}).", res.status),
        ));
    }
    if status != Some(0) {
        return Err(err(
            502,
            "Automas send failed (no success status in the provider response).",
        ));
    }
    Ok(first.and_then(|f| match f.get("id") {
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }))
}

/// Real provider send (auth OTP relay / tenant order SMS /
/// console test). Returns the Node test-send shape
/// `{sent, provider, segments, messageId?}`; provider failure is
/// the provider's own 502/503 ApiError (message sanitized by the
/// provider legs — api key never in it).
pub async fn send(
    rows: &Rows,
    env: Env<'_>,
    to_raw: &str,
    message: &str,
) -> Result<Value, ApiError> {
    let to = normalize_bd_mobile(to_raw)?;
    let cfg = effective(rows, env);
    let (provider, _, _) = resolve(&cfg)?;
    let message_id = match provider {
        "mimsms" => send_mimsms(&cfg, &to, message).await?,
        "bulksmsbd" => send_bulksmsbd(&cfg, &to, message).await?,
        "automas" => send_automas(&cfg, &to, message).await?,
        // ummahhostbd is never "configured" (docs pending), so
        // resolve() already returned not_configured; keep the
        // provider's own message for completeness.
        _ => {
            return Err(err(
                502,
                "UmmahHostBD API documentation is not available yet — the endpoint and parameters must come from the provider before this gateway can send.",
            ));
        }
    };
    let mut out = json!({
        "sent": true,
        "provider": provider,
        "segments": sms_segments(message),
    });
    if let Some(id) = message_id {
        out["messageId"] = json!(id);
    }
    Ok(out)
}

/// Console test-send (Node testSend): fixed message, 1 segment.
pub async fn test_send(rows: &Rows, env: Env<'_>, to_raw: &str) -> Result<Value, ApiError> {
    send(rows, env, to_raw, SMS_TEST_MESSAGE).await
}

/// Best-effort balance (Node getBalance): never throws.
pub async fn balance(rows: &Rows, env: Env<'_>) -> Value {
    let cfg = effective(rows, env);
    let provider = cfg.provider.clone();
    let nulls = json!({ "balance": null, "unit": null, "provider": provider });
    if provider.is_none() || !sms_configured(provider.as_deref(), &cfg) {
        return nulls;
    }
    let result = match provider.as_deref() {
        Some("mimsms") => balance_mimsms(&cfg).await,
        Some("bulksmsbd") => balance_bulksmsbd(&cfg).await,
        _ => None,
    };
    match result {
        Some(balance) => json!({ "balance": balance, "unit": "sms", "provider": provider }),
        None => nulls,
    }
}

async fn balance_mimsms(cfg: &SmsStored) -> Option<Value> {
    let body = json!({
        "apiKey": cfg.api_key.clone().unwrap_or_default(),
        "userName": cfg.username.clone().unwrap_or_default().trim(),
    });
    let res = post(
        "https://api.mimsms.com/api/V2/BalanceCheck",
        "application/json",
        body.to_string(),
    )
    .await
    .ok()?;
    if !res.ok {
        return None;
    }
    let parsed = safe_json(&res.text)?;
    let code = mimsms_code(Some(&parsed), &res.text);
    if code == Some(200)
        && let Some(s) = parsed.get("responseResult").and_then(Value::as_str)
        && let Ok(n) = s.trim().parse::<f64>()
    {
        return serde_json::Number::from_f64(n).map(Value::Number);
    }
    parsed
        .get("balance")
        .or_else(|| parsed.get("Balance"))
        .filter(|v| v.is_number())
        .cloned()
}

async fn balance_bulksmsbd(cfg: &SmsStored) -> Option<Value> {
    let body = form_encode(&[("api_key", cfg.api_key.as_deref().unwrap_or_default())]);
    let res = post(
        "https://bulksmsbd.net/api/getBalanceApi",
        "application/x-www-form-urlencoded",
        body,
    )
    .await
    .ok()?;
    if !res.ok {
        return None;
    }
    let parsed = safe_json(&res.text)?;
    parsed
        .get("balance")
        .or_else(|| parsed.get("Balance"))
        .filter(|v| v.is_number())
        .cloned()
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn normalize_and_segments() {
        assert_eq!(normalize_bd_mobile("01712345678").unwrap(), "8801712345678");
        assert_eq!(
            normalize_bd_mobile("+880 1712-345678").unwrap(),
            "8801712345678"
        );
        assert!(normalize_bd_mobile("01212345678").is_err());
        assert_eq!(sms_segments(SMS_TEST_MESSAGE), 1);
        assert_eq!(sms_segments(&"a".repeat(161)), 2);
        assert_eq!(sms_segments(&"অ".repeat(71)), 2);
    }
}
