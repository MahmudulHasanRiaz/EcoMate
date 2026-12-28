//! Verification mail (Node PlatformMailService.sendVerification):
//! SMTP from stored settings (env wins, SettingsService.getSmtp
//! shape) with implicit TLS or opportunistic STARTTLS, AUTH
//! LOGIN/PLAIN. Unconfigured: production 503 (Node message),
//! dev/test logs and reports undelivered. The verification URL
//! (carries the token) is never logged outside that dev path,
//! exactly as Node.

use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use serde_json::{Map, Value};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;
use tokio_rustls::rustls::{ClientConfig, RootCertStore};

use crate::error::ApiError;
use ecomate_core::error::HttpError;

const OP_TIMEOUT: Duration = Duration::from_secs(15);

trait Stream: AsyncRead + AsyncWrite + Unpin + Send + std::any::Any {
    fn as_any(self: Box<Self>) -> Box<dyn std::any::Any + Send>;
}
impl<T: AsyncRead + AsyncWrite + Unpin + Send + 'static> Stream for T {
    fn as_any(self: Box<Self>) -> Box<dyn std::any::Any + Send> {
        self
    }
}

struct Smtp {
    io: BufReader<Box<dyn Stream>>,
}

fn failure(message: String) -> ApiError {
    // Node rethrows the nodemailer error (unhandled 500 body);
    // detail stays in logs only, never the token/password.
    tracing::error!(error = %message, "verification mail send failed");
    ApiError(HttpError::internal())
}

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn split_from(value: &str) -> (String, String) {
    let t = value.trim();
    if let Some(open) = t.rfind('<')
        && t.ends_with('>')
    {
        let email = &t[open + 1..t.len() - 1];
        if email.contains('@') && !email.contains(char::is_whitespace) {
            let name = t[..open].trim().trim_matches('"').trim().to_string();
            return (name, email.to_string());
        }
    }
    (String::new(), t.to_string())
}

struct MailConfig {
    host: String,
    port: u16,
    secure: bool,
    user: String,
    pass: Option<String>,
    from: String,
    from_name: String,
    platform_name: String,
    support_email: String,
}

fn config_from_rows(rows: &Map<String, Value>) -> Option<MailConfig> {
    let branding = rows.get("branding").and_then(Value::as_object);
    let platform_name = branding
        .and_then(|b| b.get("platformName"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("EcoMate")
        .to_string();
    let support_email = branding
        .and_then(|b| b.get("supportEmail"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let env_host = std::env::var("SMTP_HOST").unwrap_or_default();
    if !env_host.trim().is_empty() {
        let raw_from = std::env::var("SMTP_FROM")
            .ok()
            .filter(|v| !v.is_empty())
            .or_else(|| std::env::var("PLATFORM_MAIL_FROM").ok())
            .unwrap_or_default();
        let (name, email) = split_from(&raw_from);
        let port = std::env::var("SMTP_PORT")
            .ok()
            .and_then(|v| v.trim().parse::<f64>().ok())
            .filter(|p| *p != 0.0)
            .unwrap_or(587.0);
        return Some(MailConfig {
            host: env_host.trim().to_string(),
            port: port as u16,
            secure: std::env::var("SMTP_SECURE").as_deref() == Ok("true"),
            user: std::env::var("SMTP_USER")
                .unwrap_or_default()
                .trim()
                .to_string(),
            pass: std::env::var("SMTP_PASS").ok().filter(|v| !v.is_empty()),
            from: email,
            from_name: name,
            platform_name,
            support_email,
        });
    }
    let smtp = rows.get("smtp").and_then(Value::as_object)?;
    let host = smtp.get("host").and_then(Value::as_str).unwrap_or_default();
    if host.trim().is_empty() {
        return None;
    }
    let (name, email) = split_from(smtp.get("from").and_then(Value::as_str).unwrap_or_default());
    let stored_name = smtp
        .get("fromName")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    Some(MailConfig {
        host: host.trim().to_string(),
        port: smtp
            .get("port")
            .and_then(Value::as_f64)
            .filter(|p| *p != 0.0)
            .unwrap_or(587.0) as u16,
        secure: smtp.get("secure").and_then(Value::as_bool).unwrap_or(false),
        user: smtp
            .get("user")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        pass: smtp
            .get("pass")
            .and_then(Value::as_str)
            .filter(|p| !p.is_empty())
            .map(str::to_string),
        from: email,
        from_name: if stored_name.is_empty() {
            name
        } else {
            stored_name
        },
        platform_name,
        support_email,
    })
}

impl Smtp {
    async fn read_reply(&mut self) -> Result<(u16, String), ApiError> {
        let mut text = String::new();
        loop {
            let mut line = String::new();
            let read = tokio::time::timeout(OP_TIMEOUT, self.io.read_line(&mut line))
                .await
                .map_err(|_| failure("SMTP server timed out".into()))?
                .map_err(|e| failure(format!("SMTP read failed: {e}")))?;
            if read == 0 {
                return Err(failure("SMTP connection closed".into()));
            }
            let code: u16 = line.get(..3).and_then(|c| c.parse().ok()).unwrap_or(0);
            let more = line.as_bytes().get(3) == Some(&b'-');
            text.push_str(&line);
            if !more {
                return Ok((code, text));
            }
        }
    }

    async fn command(&mut self, cmd: &str, expect: &[u16]) -> Result<String, ApiError> {
        tokio::time::timeout(OP_TIMEOUT, async {
            self.io.write_all(cmd.as_bytes()).await?;
            self.io.write_all(b"\r\n").await?;
            self.io.flush().await
        })
        .await
        .map_err(|_| failure("SMTP server timed out".into()))?
        .map_err(|e| failure(format!("SMTP write failed: {e}")))?;
        let (code, text) = self.read_reply().await?;
        if expect.contains(&code) {
            Ok(text)
        } else {
            Err(failure(format!(
                "SMTP command failed ({code}): {}",
                text.trim()
            )))
        }
    }
}

async fn wrap_tls(tcp: TcpStream, host: &str) -> Result<Box<dyn Stream>, ApiError> {
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let config = ClientConfig::builder_with_provider(Arc::new(
        tokio_rustls::rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_err(|_| failure("SMTP TLS configuration failed".into()))?
    .with_root_certificates(roots)
    .with_no_client_auth();
    let connector = TlsConnector::from(Arc::new(config));
    let server_name = tokio_rustls::rustls::pki_types::ServerName::try_from(host.to_string())
        .map_err(|_| failure("SMTP TLS server name invalid".into()))?;
    let tls = tokio::time::timeout(OP_TIMEOUT, connector.connect(server_name, tcp))
        .await
        .map_err(|_| failure("SMTP TLS handshake timed out".into()))?
        .map_err(|e| failure(format!("SMTP TLS handshake failed: {e}")))?;
    Ok(Box::new(tls))
}

/// Send the verification email. Err = Node throw (caller runs
/// the compensating delete/restore, then rethrows).
pub async fn send_verification(
    rows: &Map<String, Value>,
    to: &str,
    tenant_name: &str,
    verification_url: &str,
) -> Result<(), ApiError> {
    let Some(cfg) = config_from_rows(rows) else {
        if std::env::var("NODE_ENV").as_deref() == Ok("production") {
            return Err(ApiError(HttpError::new(
                503,
                "Email delivery is not configured. Set SMTP_HOST/SMTP_FROM.",
            )));
        }
        // Dev/test: Node logs the link instead of failing signup.
        tracing::info!("[dev] verification link for {to}: {verification_url}");
        return Ok(());
    };
    let tcp = tokio::time::timeout(
        OP_TIMEOUT,
        TcpStream::connect((cfg.host.as_str(), cfg.port)),
    )
    .await
    .map_err(|_| failure(format!("SMTP connection to {} timed out", cfg.host)))?
    .map_err(|e| failure(format!("SMTP connection failed: {e}")))?;
    let initial: Box<dyn Stream> = if cfg.secure {
        wrap_tls(tcp, &cfg.host).await?
    } else {
        Box::new(tcp)
    };
    let mut plain = Smtp {
        io: BufReader::new(initial),
    };
    let (code, greeting) = plain.read_reply().await?;
    if code != 220 {
        return Err(failure(format!(
            "SMTP greeting failed ({code}): {}",
            greeting.trim()
        )));
    }
    let caps = plain.command("EHLO ecomate.local", &[250]).await?;
    let (mut conn, caps) = if !cfg.secure && caps.to_uppercase().contains("STARTTLS") {
        plain.command("STARTTLS", &[220]).await?;
        let inner = plain.io.into_inner();
        let tcp = inner
            .as_any()
            .downcast::<TcpStream>()
            .map_err(|_| failure("SMTP STARTTLS upgrade failed".into()))?;
        let tls = wrap_tls(*tcp, &cfg.host).await?;
        let mut upgraded = Smtp {
            io: BufReader::new(tls),
        };
        let caps = upgraded.command("EHLO ecomate.local", &[250]).await?;
        (upgraded, caps)
    } else {
        (plain, caps)
    };
    if !cfg.user.is_empty() {
        let pass = cfg.pass.clone().unwrap_or_default();
        let b64 = base64::engine::general_purpose::STANDARD;
        if caps.to_uppercase().contains("LOGIN") {
            conn.command("AUTH LOGIN", &[334]).await?;
            conn.command(&b64.encode(&cfg.user), &[334]).await?;
            conn.command(&b64.encode(&pass), &[235]).await?;
        } else if caps.to_uppercase().contains("PLAIN") {
            let token = b64.encode(format!("\0{}\0{}", cfg.user, pass));
            conn.command(&format!("AUTH PLAIN {token}"), &[235]).await?;
        } else {
            return Err(failure(
                "SMTP server does not advertise AUTH LOGIN or PLAIN".into(),
            ));
        }
    }
    let from_addr = if cfg.from.is_empty() {
        let (_, email) = split_from(&std::env::var("PLATFORM_MAIL_FROM").unwrap_or_default());
        if email.is_empty() {
            String::new()
        } else {
            email
        }
    } else {
        cfg.from.clone()
    };
    let from_name = if cfg.from_name.trim().is_empty() {
        cfg.platform_name.clone()
    } else {
        cfg.from_name.clone()
    };
    conn.command(&format!("MAIL FROM:<{from_addr}>"), &[250])
        .await?;
    conn.command(&format!("RCPT TO:<{to}>"), &[250, 251])
        .await?;
    conn.command("DATA", &[354]).await?;
    let boundary = "ecomate-verify-boundary";
    let name = escape_html(tenant_name);
    let mut message = String::new();
    message.push_str(&format!("From: \"{from_name}\" <{from_addr}>\r\n"));
    if !cfg.support_email.is_empty() {
        message.push_str(&format!("Reply-To: {}\r\n", cfg.support_email));
    }
    message.push_str(&format!("To: {to}\r\n"));
    message.push_str(&format!("Subject: Verify your email for {tenant_name}\r\n"));
    message.push_str("MIME-Version: 1.0\r\n");
    message.push_str(&format!(
        "Content-Type: multipart/alternative; boundary=\"{boundary}\"\r\n\r\n"
    ));
    message.push_str(&format!(
        "--{boundary}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n"
    ));
    message.push_str(&format!(
        "Hi,\r\n\r\nConfirm your email to continue setting up {tenant_name}:\r\n\r\n{verification_url}\r\n\r\nThis link expires in 24 hours. If you did not request this, ignore this email.\r\n"
    ));
    message.push_str(&format!(
        "\r\n--{boundary}\r\nContent-Type: text/html; charset=utf-8\r\n\r\n"
    ));
    message.push_str(&format!(
        "<p style=\"font-size:20px;font-weight:700;letter-spacing:-.02em;margin:0 0 16px\"><span style=\"color:#1446CB\">Eco</span><span style=\"color:#031233\">Mate</span></p><p>Hi,</p><p>Confirm your email to continue setting up <strong>{name}</strong>:</p><p><a href=\"{verification_url}\">Verify your email</a></p><p>This link expires in 24 hours. If you did not request this, ignore this email.</p>\r\n"
    ));
    message.push_str(&format!("\r\n--{boundary}--\r\n"));
    let stuffed = message.replace("\r\n.", "\r\n..");
    tokio::time::timeout(OP_TIMEOUT, async {
        conn.io.write_all(stuffed.as_bytes()).await?;
        conn.io.write_all(b".\r\n").await?;
        conn.io.flush().await
    })
    .await
    .map_err(|_| failure("SMTP server timed out".into()))?
    .map_err(|e| failure(format!("SMTP write failed: {e}")))?;
    let (code, text) = conn.read_reply().await?;
    if code != 250 {
        return Err(failure(format!(
            "SMTP send failed ({code}): {}",
            text.trim()
        )));
    }
    let _ = conn.command("QUIT", &[221]).await;
    Ok(())
}
