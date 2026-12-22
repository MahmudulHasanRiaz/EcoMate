//! Platform relay bodies (wave 16): email + SMS via platform-api
//! internal endpoints, Node contracts verbatim:
//! - email: `POST {PLATFORM_API_URL}/internal/saas-smtp/send`
//!   (worker RelayEmail / SmtpSettingsService.sendViaRelay),
//!   header `x-platform-service-token`, 15s timeout;
//! - order SMS: `POST /internal/tenant-sms/send`
//!   (order-sms.processor sendViaRelay), same header, 15s,
//!   non-2xx (429/5xx) transient, malformed body transient;
//! - auth OTP SMS: `POST /internal/saas-sms/send`
//!   (auth-service sms-sender), `Authorization: Bearer`, 5s.
//!
//! Idempotency is the caller's `reference` (job id / log id /
//! randomUUID) — never regenerated inside a retry here.
//! Secret, message body, phone and code are never logged.

use std::time::Duration;

use serde_json::{Value, json};

/// Relay outcome: `sent` flag + machine reason + raw body for the
/// caller's settling (providerResponse column).
#[derive(Debug, Clone, PartialEq)]
pub struct RelayOutcome {
    pub sent: bool,
    pub reason: Option<String>,
    pub body: Value,
}

/// Transient = retry same reference (network, 429, 5xx,
/// malformed). Refused reasons arrive as `Ok(sent=false)`.
#[derive(Debug, Clone, PartialEq)]
pub enum RelayError {
    Transient(String),
    NotConfigured,
}

impl std::fmt::Display for RelayError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Transient(m) => write!(f, "platform_unavailable: {m}"),
            Self::NotConfigured => write!(
                f,
                "platform relay is not configured (PLATFORM_API_URL / INTERNAL_SERVICE_SECRET)"
            ),
        }
    }
}

/// Platform relay client. Secret redacted in Debug.
#[derive(Clone)]
pub struct PlatformRelay {
    base: String,
    secret: String,
    client: reqwest::Client,
}

impl std::fmt::Debug for PlatformRelay {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PlatformRelay")
            .field("base", &self.base)
            .field("secret", &"<redacted>")
            .finish()
    }
}

/// Parse a relay JSON body; `sent` must be boolean (Node rule).
pub fn parse_relay_body(body: &Value) -> Result<RelayOutcome, RelayError> {
    let sent = body
        .get("sent")
        .and_then(Value::as_bool)
        .ok_or_else(|| RelayError::Transient("relay returned a malformed response".into()))?;
    Ok(RelayOutcome {
        sent,
        reason: body
            .get("reason")
            .and_then(Value::as_str)
            .map(str::to_string),
        body: body.clone(),
    })
}

/// Normalize `PLATFORM_API_URL` to the `/api` base the platform
/// routes live under (`/api/internal/...` in ecomate-platform).
/// Node env carries the `/api` suffix; staging compose sets a
/// bare host:port — accept both, append `/api` only when the
/// path does not already end with it.
pub fn normalize_platform_base(base: &str) -> String {
    let base = base.trim().trim_end_matches('/');
    if base.is_empty() || base.ends_with("/api") {
        base.to_string()
    } else {
        format!("{base}/api")
    }
}

impl PlatformRelay {
    /// `None` when base/secret missing (Node throws at send time;
    /// seam wiring treats absent as unclaimed, never fake).
    pub fn new(base: &str, secret: &str) -> Option<Self> {
        let base = normalize_platform_base(base);
        if base.is_empty() || secret.trim().is_empty() {
            return None;
        }
        Some(Self {
            base,
            secret: secret.to_string(),
            client: reqwest::Client::new(),
        })
    }

    pub fn from_env() -> Option<Self> {
        Self::new(
            &std::env::var("PLATFORM_API_URL").unwrap_or_default(),
            &std::env::var("INTERNAL_SERVICE_SECRET").unwrap_or_default(),
        )
    }

    async fn post(
        &self,
        path: &str,
        body: Value,
        bearer: bool,
        timeout: Duration,
    ) -> Result<RelayOutcome, RelayError> {
        let mut req = self
            .client
            .post(format!("{}{path}", self.base))
            .json(&body)
            .timeout(timeout);
        req = if bearer {
            req.header("authorization", format!("Bearer {}", self.secret))
        } else {
            req.header("x-platform-service-token", &self.secret)
        };
        let resp = req.send().await.map_err(|e| {
            RelayError::Transient(format!("relay request failed: {}", e.is_timeout()))
        })?;
        if !resp.status().is_success() {
            return Err(RelayError::Transient(format!(
                "relay HTTP {}",
                resp.status().as_u16()
            )));
        }
        let value: Value = resp
            .json()
            .await
            .map_err(|_| RelayError::Transient("relay returned a malformed response".into()))?;
        parse_relay_body(&value)
    }

    /// SaaS email relay. `reference` = BullMQ job id (idempotency).
    pub async fn send_email(
        &self,
        tenant_id: &str,
        to: &str,
        subject: &str,
        html: Option<&str>,
        text: Option<&str>,
        reference: &str,
    ) -> Result<RelayOutcome, RelayError> {
        self.post(
            "/internal/saas-smtp/send",
            json!({
                "tenantId": tenant_id,
                "to": to,
                "subject": subject,
                "html": html,
                "text": text,
                "reference": reference,
            }),
            false,
            Duration::from_secs(15),
        )
        .await
    }

    /// Tenant order-SMS relay. `reference` = OrderSmsLog id
    /// (attempt-suffixed by caller after a refunded send_failed).
    pub async fn send_tenant_sms(
        &self,
        tenant_id: &str,
        to: &str,
        message: &str,
        reference: &str,
    ) -> Result<RelayOutcome, RelayError> {
        self.post(
            "/internal/tenant-sms/send",
            json!({
                "tenantId": tenant_id,
                "to": to,
                "message": message,
                "reference": reference,
            }),
            false,
            Duration::from_secs(15),
        )
        .await
    }

    /// Auth OTP SMS relay (Bearer, 5s — auth-service contract).
    pub async fn send_saas_sms(
        &self,
        tenant_id: &str,
        to: &str,
        message: &str,
        reference: &str,
    ) -> Result<RelayOutcome, RelayError> {
        self.post(
            "/internal/saas-sms/send",
            json!({
                "tenantId": tenant_id,
                "to": to,
                "message": message,
                "reference": reference,
            }),
            true,
            Duration::from_secs(5),
        )
        .await
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn platform_base_normalizes_api_prefix() {
        assert_eq!(
            normalize_platform_base("http://saas-api:4100"),
            "http://saas-api:4100/api"
        );
        assert_eq!(
            normalize_platform_base("http://saas-api:4100/api/"),
            "http://saas-api:4100/api"
        );
        assert_eq!(normalize_platform_base(""), "");
    }

    #[test]
    fn parse_rules() {
        let ok = parse_relay_body(&json!({"sent": true, "remaining": 9})).unwrap();
        assert!(ok.sent && ok.reason.is_none());
        let refused =
            parse_relay_body(&json!({"sent": false, "reason": "sms_balance_exhausted"})).unwrap();
        assert_eq!(refused.reason.as_deref(), Some("sms_balance_exhausted"));
        assert!(parse_relay_body(&json!({"ok": true})).is_err());
        assert!(PlatformRelay::new("", "s").is_none());
        assert!(PlatformRelay::new("https://p", "").is_none());
        let dbg = format!(
            "{:?}",
            PlatformRelay::new("https://p/", "topsecret").unwrap()
        );
        assert!(!dbg.contains("topsecret"));
    }

    /// One-shot HTTP server: captures request, replies canned JSON.
    async fn serve_once(
        status: u16,
        payload: &'static str,
    ) -> (String, tokio::task::JoinHandle<String>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let resp = format!(
                "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{payload}",
                payload.len()
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
            req
        });
        (format!("http://{addr}"), handle)
    }

    #[tokio::test]
    async fn tenant_sms_wire_shape() {
        let (base, handle) = serve_once(200, r#"{"sent":true,"remaining":4,"segments":1}"#).await;
        let relay = PlatformRelay::new(&base, "svc-secret").unwrap();
        let out = relay
            .send_tenant_sms("t1", "+8801700000000", "order shipped", "log-1")
            .await
            .unwrap();
        assert!(out.sent);
        let req = handle.await.unwrap();
        assert!(
            req.starts_with("POST /api/internal/tenant-sms/send"),
            "{req}"
        );
        assert!(
            req.to_lowercase()
                .contains("x-platform-service-token: svc-secret")
        );
        assert!(req.contains(r#""reference":"log-1""#));
    }

    #[tokio::test]
    async fn http_429_is_transient() {
        let (base, handle) = serve_once(429, r#"{"sent":false}"#).await;
        let relay = PlatformRelay::new(&base, "svc-secret").unwrap();
        let err = relay
            .send_email("t1", "a@b.c", "Hi", Some("<p>x</p>"), None, "job-1")
            .await
            .unwrap_err();
        assert_eq!(err, RelayError::Transient("relay HTTP 429".into()));
        let _ = handle.await;
    }
}
