//! Real provider HTTP clients (wave 14): courier geo/balance/track/
//! cancel + Meta token status. Node evidence: courier-manager.service
//! (BASE_URLS, jsonFetch 15s, exact paths/headers/messages) and
//! marketing meta-graph (`graph.facebook.com/v21.0/me`).
//! Credentials arrive decrypted via the caller's cipher seam, are
//! never logged, and `Debug` is redacted. No live call in tests:
//! request builders + response parsers are pure and golden-tested.

use std::collections::HashMap;
use std::time::Duration;

use serde_json::{Value, json};

/// Decrypted credential bag (column > legacy-JSON merge done by caller).
#[derive(Clone, Default)]
pub struct Credentials {
    /// Field map; values are secrets — never log.
    pub fields: HashMap<String, String>,
    /// Node mode: production | sandbox.
    pub mode: String,
}
impl std::fmt::Debug for Credentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Credentials")
            .field("keys", &self.fields.keys().collect::<Vec<_>>())
            .field("mode", &self.mode)
            .finish()
    }
}
impl Credentials {
    /// Non-empty field or None.
    pub fn get(&self, key: &str) -> Option<&str> {
        self.fields
            .get(key)
            .map(String::as_str)
            .filter(|v| !v.is_empty())
    }
}

/// Node BASE_URLS verbatim.
pub fn base_url(courier: &str, mode: &str) -> &'static str {
    match (courier, mode) {
        ("steadfast", _) => "https://portal.packzy.com/api/v1",
        ("pathao", "sandbox") => "https://courier-api-sandbox.pathao.com",
        ("pathao", _) => "https://api-hermes.pathao.com",
        ("redx", _) => "https://openapi.redx.com.bd/v1.0.0-beta",
        ("carrybee", "sandbox") => "https://sandbox.carrybee.com",
        ("carrybee", _) => "https://developers.carrybee.com",
        _ => "",
    }
}

/// Provider call failure; message mirrors Node BadRequestException.
#[derive(Debug)]
pub struct ProviderError(pub String);
impl std::fmt::Display for ProviderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for ProviderError {}
type PResult = Result<Value, ProviderError>;
fn bad(msg: impl Into<String>) -> ProviderError {
    ProviderError(msg.into())
}

/// Node jsonFetch error shaping (body truncated 200 chars).
pub fn http_error(status: u16, body: &str) -> ProviderError {
    let shown = if body.is_empty() {
        "(empty response body)"
    } else {
        body
    };
    bad(format!(
        "HTTP {status} from courier API: {}",
        shown.chars().take(200).collect::<String>()
    ))
}
/// Node non-JSON shaping.
pub fn non_json_error(status: u16, body: &str) -> ProviderError {
    let shown = if body.is_empty() {
        "(empty response body)"
    } else {
        body
    };
    bad(format!(
        "Courier API returned non-JSON (HTTP {status}): {}",
        shown.chars().take(200).collect::<String>()
    ))
}

/// Node redactSecrets: mask credential-shaped values in free-form
/// courier/store body text before it reaches an error message/log.
/// Simplified port (no regex crate): `key: token` / `key=token` /
/// `"key": "token"` assignments. Field names + validation prose
/// stay intact (separator must contain `:` or `=`).
pub fn redact_secrets(text: &str) -> String {
    let mut out = text.to_string();
    for _ in 0..32 {
        let next = redact_once(&out);
        if next == out {
            break;
        }
        out = next;
    }
    out
}
fn redact_once(text: &str) -> String {
    const KEYS: [&str; 12] = [
        "api_key",
        "api-key",
        "secret_key",
        "secret-key",
        "client_secret",
        "client-secret",
        "access_token",
        "refresh_token",
        "password",
        "passwd",
        "authorization",
        "webhook_secret",
    ];
    let lower = text.to_lowercase();
    for key in KEYS {
        let mut from = 0;
        while let Some(rel) = lower[from..].find(key) {
            let after = from + rel + key.len();
            let rest = &text[after..];
            let sep_len = rest
                .char_indices()
                .take_while(|(_, c)| matches!(c, ' ' | '"' | '\'' | ':' | '=' | '-'))
                .map(|(i, c)| i + c.len_utf8())
                .last()
                .unwrap_or(0);
            let sep = &rest[..sep_len];
            if !(sep.contains(':') || sep.contains('=')) {
                from = after;
                continue;
            }
            let val_start = after + sep_len;
            let val = &text[val_start..];
            let bearer = usize::from(val.to_lowercase().starts_with("bearer ")) * 7;
            let tok_len = val[bearer..]
                .char_indices()
                .take_while(|(_, c)| !matches!(c, ' ' | ',' | ';' | '&' | '}' | '"' | '\''))
                .map(|(i, c)| i + c.len_utf8())
                .last()
                .unwrap_or(0);
            if tok_len == 0 || &val[bearer..bearer + tok_len] == "[REDACTED]" {
                from = after;
                continue;
            }
            let mut out = text.to_string();
            out.replace_range(
                val_start + bearer..val_start + bearer + tok_len,
                "[REDACTED]",
            );
            return out;
        }
    }
    text.to_string()
}

/// Geo list shaping: Node inner.data || data, id/name fallbacks.
pub fn shape_geo(parsed: &Value, kind: &str) -> Vec<Value> {
    let inner = parsed.get("data");
    let list = inner
        .and_then(|d| d.get("data").or_else(|| d.get(kind)).or(Some(d)))
        .or_else(|| parsed.get(kind))
        .or_else(|| parsed.get("data"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let (idk, namek) = if kind == "cities" {
        ("city_id", "city_name")
    } else {
        ("zone_id", "zone_name")
    };
    list.iter()
        .map(|i| {
            json!({"id": i.get(idk).or_else(|| i.get("id")).cloned().unwrap_or(Value::Null),
                   "name": i.get(namek).or_else(|| i.get("name")).cloned().unwrap_or(Value::Null)})
        })
        .collect()
}

/// RedX charge validation + query (Node exact messages/order).
pub fn redx_charge_query(q: &HashMap<String, String>) -> Result<String, ProviderError> {
    let num = |k: &str| q.get(k).and_then(|v| v.parse::<f64>().ok());
    let area = num("delivery_area_id")
        .filter(|n| n.is_finite() && *n > 0.0)
        .ok_or_else(|| bad("RedX charge preview: field 'delivery_area_id' is required"))?;
    let cash = num("cash_collection_amount")
        .filter(|n| n.is_finite() && *n >= 0.0)
        .ok_or_else(|| {
            bad("RedX charge preview: field 'cash_collection_amount' must be a non-negative number")
        })?;
    let weight = num("weight")
        .filter(|n| n.is_finite() && *n > 0.0)
        .ok_or_else(|| {
            bad("RedX charge preview: field 'weight' must be a positive number (grams)")
        })?;
    let mut qs = format!(
        "delivery_area_id={}&cash_collection_amount={}&weight={}",
        area.trunc() as i64,
        cash,
        weight.trunc() as i64
    );
    if let Some(p) = num("pickup_area_id").filter(|n| n.is_finite() && *n > 0.0) {
        qs.push_str(&format!("&pickup_area_id={}", p.trunc() as i64));
    }
    Ok(qs)
}

/// reqwest-backed provider client (15s timeout, Node parity).
#[derive(Clone)]
pub struct ProviderHttp {
    client: reqwest::Client,
}
impl Default for ProviderHttp {
    fn default() -> Self {
        Self::new()
    }
}
impl ProviderHttp {
    /// Build with Node 15s timeout; TLS via rustls workspace pin.
    pub fn new() -> Self {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()
            .unwrap_or_default();
        Self { client }
    }
    /// Raw fetch: (status, body text); transport error only. Booking
    /// legs shape Node-exact errors + retry discipline from this.
    pub(crate) async fn raw_fetch(
        &self,
        method: reqwest::Method,
        url: String,
        headers: &[(&str, String)],
        body: Option<Value>,
    ) -> Result<(u16, String), ProviderError> {
        let mut req = self.client.request(method, &url);
        for (k, v) in headers {
            req = req.header(*k, v);
        }
        if let Some(b) = body {
            req = req.json(&b);
        }
        let res = req
            .send()
            .await
            .map_err(|e| bad(format!("courier API request failed: {}", e.without_url())))?;
        let status = res.status().as_u16();
        let text = res.text().await.unwrap_or_default();
        Ok((status, text))
    }
    async fn json_fetch(
        &self,
        method: reqwest::Method,
        url: String,
        headers: &[(&str, String)],
        body: Option<Value>,
    ) -> PResult {
        let (status, text) = self.raw_fetch(method, url, headers, body).await?;
        if !(200..300).contains(&status) {
            return Err(http_error(status, &text));
        }
        serde_json::from_str(&text).map_err(|_| non_json_error(status, &text))
    }
    pub(crate) fn carrybee_headers(
        &self,
        c: &Credentials,
    ) -> Result<Vec<(&'static str, String)>, ProviderError> {
        let id = c
            .get("clientId")
            .ok_or_else(|| bad("Carrybee credentials not configured"))?;
        let secret = c
            .get("clientSecret")
            .ok_or_else(|| bad("Carrybee credentials not configured"))?;
        Ok(vec![
            ("Client-ID", id.to_string()),
            ("Client-Secret", secret.to_string()),
            (
                "Client-Context",
                c.get("clientContext").unwrap_or("merchant").to_string(),
            ),
        ])
    }
    pub(crate) async fn pathao_token(&self, c: &Credentials) -> Result<String, ProviderError> {
        let (Some(id), Some(secret), Some(user), Some(pass)) = (
            c.get("clientId"),
            c.get("clientSecret"),
            c.get("username"),
            c.get("password"),
        ) else {
            return Err(bad("Pathao credentials not configured"));
        };
        let base = base_url("pathao", &c.mode);
        let data = self
            .json_fetch(
                reqwest::Method::POST,
                format!("{base}/aladdin/api/v1/issue-token"),
                &[("Content-Type", "application/json".into())],
                Some(json!({"client_id": id, "client_secret": secret,
                            "username": user, "password": pass,
                            "grant_type": "password"})),
            )
            .await?;
        data.get("access_token")
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| bad("Pathao token response missing access_token"))
    }

    /// GET steadfast balance → `{current_balance}`.
    pub async fn steadfast_balance(&self, c: &Credentials) -> PResult {
        let (Some(k), Some(s)) = (c.get("apiKey"), c.get("secretKey")) else {
            return Err(bad("Steadfast API key/secret not configured"));
        };
        let data = self
            .json_fetch(
                reqwest::Method::GET,
                format!("{}/get_balance", base_url("steadfast", &c.mode)),
                &[
                    ("Api-Key", k.into()),
                    ("Secret-Key", s.into()),
                    ("Content-Type", "application/json".into()),
                ],
                None,
            )
            .await?;
        Ok(json!({"current_balance":
            data.get("current_balance").and_then(Value::as_f64).unwrap_or(0.0)}))
    }
    fn redx_token<'a>(&self, c: &'a Credentials) -> Result<&'a str, ProviderError> {
        c.get("apiKey")
            .ok_or_else(|| bad("RedX API token not configured"))
    }
    /// RedX parcel info / track (Node paths verbatim).
    pub async fn redx_parcel(&self, c: &Credentials, id: &str, track: bool) -> PResult {
        let token = self.redx_token(c)?;
        let leg = if track { "track" } else { "info" };
        self.json_fetch(
            reqwest::Method::GET,
            format!("{}/parcel/{leg}/{}", base_url("redx", &c.mode), urlenc(id)),
            &[
                ("Content-Type", "application/json".into()),
                ("API-ACCESS-TOKEN", format!("Bearer {token}")),
            ],
            None,
        )
        .await
    }
    /// RedX charge calculator.
    pub async fn redx_charge(&self, c: &Credentials, q: &HashMap<String, String>) -> PResult {
        let qs = redx_charge_query(q)?;
        let token = self.redx_token(c)?;
        let data = self
            .json_fetch(
                reqwest::Method::GET,
                format!(
                    "{}/charge/charge_calculator?{qs}",
                    base_url("redx", &c.mode)
                ),
                &[
                    ("Content-Type", "application/json".into()),
                    ("API-ACCESS-TOKEN", format!("Bearer {token}")),
                ],
                None,
            )
            .await?;
        Ok(
            json!({"deliveryCharge": data.get("deliveryCharge").and_then(Value::as_f64).unwrap_or(0.0),
                  "codCharge": data.get("codCharge").and_then(Value::as_f64).unwrap_or(0.0)}),
        )
    }
    /// RedX cancel via PATCH /parcels (Node Task 6).
    pub async fn redx_cancel(&self, c: &Credentials, id: &str, reason: &str) -> PResult {
        let token = self.redx_token(c)?;
        let data = self
            .json_fetch(
                reqwest::Method::PATCH,
                format!("{}/parcels", base_url("redx", &c.mode)),
                &[
                    ("Content-Type", "application/json".into()),
                    ("API-ACCESS-TOKEN", format!("Bearer {token}")),
                ],
                Some(json!({"entity_type": "parcel-tracking-id", "entity_id": id,
                    "update_details": {"property_name": "status",
                        "new_value": "cancelled", "reason": reason}})),
            )
            .await?;
        if data.get("success") == Some(&Value::Bool(false)) {
            return Err(bad(format!(
                "RedX parcel update rejected: {}",
                data.get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("request not accepted")
            )));
        }
        Ok(
            json!({"success": data.get("success").cloned().unwrap_or(json!(true)),
                  "message": data.get("message").cloned().unwrap_or(Value::Null)}),
        )
    }
    /// Carrybee order details.
    pub async fn carrybee_details(&self, c: &Credentials, id: &str) -> PResult {
        let data = self
            .json_fetch(
                reqwest::Method::GET,
                format!(
                    "{}/api/v2/orders/{}/details",
                    base_url("carrybee", &c.mode),
                    urlenc(id)
                ),
                &self.carrybee_headers(c)?,
                None,
            )
            .await?;
        if data.get("error") == Some(&Value::Bool(true)) {
            return Err(bad(format!(
                "Carrybee details rejected: {}",
                data.get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("request not accepted")
            )));
        }
        Ok(data.get("data").cloned().unwrap_or(data))
    }
    /// Carrybee cancel (reason required, <200 chars — Node exact).
    pub async fn carrybee_cancel(&self, c: &Credentials, id: &str, reason: &str) -> PResult {
        let reason = reason.trim();
        if reason.is_empty() {
            return Err(bad("Carrybee cancellation_reason is required"));
        }
        if reason.chars().count() >= 200 {
            return Err(bad(
                "Carrybee cancellation_reason must be shorter than 200 chars",
            ));
        }
        let data = self
            .json_fetch(
                reqwest::Method::POST,
                format!(
                    "{}/api/v2/orders/{}/cancel",
                    base_url("carrybee", &c.mode),
                    urlenc(id)
                ),
                &self.carrybee_headers(c)?,
                Some(json!({"cancellation_reason": reason})),
            )
            .await?;
        if data.get("error") == Some(&Value::Bool(true)) {
            return Err(bad(format!(
                "Carrybee cancel rejected: {}",
                data.get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("request not accepted")
            )));
        }
        Ok(json!({"success": true,
                  "message": data.get("message").cloned().unwrap_or(json!("Cancellation confirmed"))}))
    }
    /// Pathao consignment info (inner data unwrap, Node).
    pub async fn pathao_info(&self, c: &Credentials, id: &str) -> PResult {
        if id.trim().is_empty() {
            return Err(bad("consignmentId is required"));
        }
        let token = self.pathao_token(c).await?;
        let data = self
            .json_fetch(
                reqwest::Method::GET,
                format!(
                    "{}/aladdin/api/v1/orders/{}/info",
                    base_url("pathao", &c.mode),
                    urlenc(id.trim())
                ),
                &[("Authorization", format!("Bearer {token}"))],
                None,
            )
            .await?;
        Ok(match data.get("data") {
            Some(d) if d.is_object() => d.clone(),
            _ => data,
        })
    }
    /// Pathao cancel: POST orders/{id}/cancel, no body (Node
    /// cancelPathaoOrder). Error envelope on HTTP 200 = rejection;
    /// success envelope returned verbatim for the dispatch audit.
    pub async fn pathao_cancel(&self, c: &Credentials, id: &str) -> PResult {
        let id = id.trim();
        if id.is_empty() {
            return Err(bad("consignmentId is required"));
        }
        let token = self.pathao_token(c).await?;
        let data = self
            .json_fetch(
                reqwest::Method::POST,
                format!(
                    "{}/aladdin/api/v1/orders/{}/cancel",
                    base_url("pathao", &c.mode),
                    urlenc(id)
                ),
                &[("Authorization", format!("Bearer {token}"))],
                None,
            )
            .await?;
        if data.get("type").and_then(Value::as_str) == Some("error") {
            return Err(bad(format!(
                "Pathao cancel rejected: {}",
                data.get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("request not accepted")
            )));
        }
        Ok(data)
    }
    /// Cities/zones via enabled geo courier (pathao first, Node).
    pub async fn geo(&self, courier: &str, c: &Credentials, city: Option<&str>) -> PResult {
        let kind = if city.is_some() { "zones" } else { "cities" };
        let parsed = match (courier, city) {
            ("pathao", None) => {
                let t = self.pathao_token(c).await?;
                self.json_fetch(
                    reqwest::Method::GET,
                    format!("{}/aladdin/api/v1/city-list", base_url("pathao", &c.mode)),
                    &[("Authorization", format!("Bearer {t}"))],
                    None,
                )
                .await?
            }
            ("pathao", Some(city)) => {
                let t = self.pathao_token(c).await?;
                self.json_fetch(
                    reqwest::Method::GET,
                    format!(
                        "{}/aladdin/api/v1/cities/{}/zone-list",
                        base_url("pathao", &c.mode),
                        urlenc(city)
                    ),
                    &[("Authorization", format!("Bearer {t}"))],
                    None,
                )
                .await?
            }
            ("carrybee", None) => {
                self.json_fetch(
                    reqwest::Method::GET,
                    format!("{}/api/v2/cities", base_url("carrybee", &c.mode)),
                    &self.carrybee_headers(c)?,
                    None,
                )
                .await?
            }
            ("carrybee", Some(city)) => {
                self.json_fetch(
                    reqwest::Method::GET,
                    format!(
                        "{}/api/v2/cities/{}/zones",
                        base_url("carrybee", &c.mode),
                        urlenc(city)
                    ),
                    &self.carrybee_headers(c)?,
                    None,
                )
                .await?
            }
            _ => return Err(bad(format!("{courier} is not configured or disabled"))),
        };
        Ok(json!({kind: shape_geo(&parsed, kind),
                  "courierConfigured": true, "source": courier}))
    }
    /// Meta token status: GET graph /me?fields=id,name (token in
    /// Authorization header, never URL/log — Node spec used query;
    /// header is Graph-supported and keeps secret out of URLs).
    pub async fn meta_me(&self, access_token: &str) -> PResult {
        self.json_fetch(
            reqwest::Method::GET,
            "https://graph.facebook.com/v21.0/me?fields=id,name".into(),
            &[("Authorization", format!("Bearer {access_token}"))],
            None,
        )
        .await
    }
    /// Steadfast booking POST /create_order (Node payload built by
    /// caller; same invoice on retry = no double-book).
    pub async fn steadfast_book(&self, c: &Credentials, payload: Value) -> PResult {
        let (Some(k), Some(sec)) = (c.get("apiKey"), c.get("secretKey")) else {
            return Err(bad("Steadfast API key/secret not configured"));
        };
        self.json_fetch(
            reqwest::Method::POST,
            format!("{}/create_order", base_url("steadfast", &c.mode)),
            &[
                ("Content-Type", "application/json".into()),
                ("Api-Key", k.into()),
                ("Secret-Key", sec.into()),
            ],
            Some(payload),
        )
        .await
    }
    /// Meta entity status POST /{id} status=PAUSED|ACTIVE.
    pub async fn meta_set_status(&self, token: &str, entity: &str, status: &str) -> PResult {
        if !matches!(status, "PAUSED" | "ACTIVE") {
            return Err(bad("status must be PAUSED or ACTIVE"));
        }
        self.json_fetch(
            reqwest::Method::POST,
            format!("https://graph.facebook.com/v21.0/{}", urlenc(entity)),
            &[("Authorization", format!("Bearer {token}"))],
            Some(json!({"status": status})),
        )
        .await
    }
    /// Store test-connection probe: GET {domain}/ (reachability +
    /// status; authenticated leg needs provider adapter — caller
    /// shapes honestly, never fakes authenticated).
    pub async fn store_probe(&self, domain: &str) -> PResult {
        let host = domain
            .trim()
            .trim_start_matches("https://")
            .trim_start_matches("http://");
        let host = host.trim_end_matches('/');
        if host.is_empty() || host.contains(char::is_whitespace) {
            return Err(bad("store domain is required"));
        }
        match self.client.get(format!("https://{host}/")).send().await {
            Ok(res) => Ok(json!({"reachable": true, "status": res.status().as_u16()})),
            Err(e) => Ok(json!({"reachable": false,
                "error": format!("{}", e.without_url())})),
        }
    }
}

/// Minimal percent-encoding for path segments.
pub fn urlenc(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    #[test]
    fn bases_and_geo_shape() {
        assert_eq!(
            base_url("pathao", "sandbox"),
            "https://courier-api-sandbox.pathao.com"
        );
        assert_eq!(
            base_url("steadfast", "x"),
            "https://portal.packzy.com/api/v1"
        );
        let v = json!({"data": {"data": [{"city_id": 1, "city_name": "Dhaka"}]}});
        assert_eq!(
            shape_geo(&v, "cities"),
            vec![json!({"id": 1, "name": "Dhaka"})]
        );
        let v = json!({"data": {"zones": [{"id": 2, "name": "Mirpur"}]}});
        assert_eq!(
            shape_geo(&v, "zones"),
            vec![json!({"id": 2, "name": "Mirpur"})]
        );
    }
    #[test]
    fn redx_charge_validation() {
        let mut q = HashMap::new();
        assert!(
            redx_charge_query(&q)
                .unwrap_err()
                .0
                .contains("delivery_area_id")
        );
        q.insert("delivery_area_id".into(), "10.9".into());
        q.insert("cash_collection_amount".into(), "500".into());
        q.insert("weight".into(), "1000.7".into());
        assert_eq!(
            redx_charge_query(&q).unwrap(),
            "delivery_area_id=10&cash_collection_amount=500&weight=1000"
        );
    }
    #[test]
    fn errors_and_redaction() {
        assert!(http_error(500, "").0.contains("(empty response body)"));
        assert!(non_json_error(200, "x").0.contains("non-JSON"));
        let mut c = Credentials::default();
        c.fields.insert("apiKey".into(), "sekret".into());
        assert!(!format!("{c:?}").contains("sekret"));
        assert_eq!(urlenc("a/b c"), "a%2Fb%20c");
        assert_eq!(
            redact_secrets(r#"{"api_key": "sekret", "message": "password must be 8 chars"}"#),
            r#"{"api_key": "[REDACTED]", "message": "password must be 8 chars"}"#
        );
        assert_eq!(
            redact_secrets("Authorization: Bearer abc123 end"),
            "Authorization: Bearer [REDACTED] end"
        );
    }
}
