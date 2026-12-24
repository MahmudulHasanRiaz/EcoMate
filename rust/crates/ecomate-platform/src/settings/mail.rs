//! SMTP transport (Node PlatformMailService + nodemailer):
//! console test send, auth-mail, and the SaaS SMTP relay all share
//! `send_message`. Implicit TLS when `secure`, opportunistic
//! STARTTLS otherwise, AUTH LOGIN/PLAIN when a user is configured.
//! Errors map to 502 with a sanitized message (Node
//! sanitizeMailErrorMessage); unconfigured is 503. The password is
//! used only for AUTH and never logged or returned. No lettre dep
//! in the workspace — this hand-rolled client is the existing
//! transport (wave 21 test send), generalized in wave 28.

use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;
use tokio_rustls::rustls::{ClientConfig, RootCertStore};

use super::value::{SmtpEffective, split_from};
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

fn gateway(message: String) -> ApiError {
    ApiError(HttpError::new(502, sanitize(&message)))
}

/// Node sanitizeMailErrorMessage (redact credential-shaped text,
/// cap 300 chars, never empty).
pub fn sanitize(raw: &str) -> String {
    let mut out = raw.trim().to_string();
    for key in ["password", "passwd", "pwd", "pass", "secret", "token"] {
        // Replace `<key>[:=]<value>` occurrences case-insensitively.
        let lower = out.to_lowercase();
        let mut rebuilt = String::new();
        let mut rest = out.as_str();
        let mut rest_lower = lower.as_str();
        while let Some(pos) = rest_lower.find(key) {
            let after = &rest[pos + key.len()..];
            let trimmed = after.trim_start();
            if let Some(v) = trimmed.strip_prefix([':', '=']) {
                let v = v.trim_start();
                let vlen = v.find(char::is_whitespace).unwrap_or(v.len());
                rebuilt.push_str(&rest[..pos + key.len()]);
                rebuilt.push_str(": [redacted]");
                let consumed = rest.len() - v.len() + vlen;
                rest = &rest[consumed..];
                rest_lower = &rest_lower[consumed..];
            } else {
                break;
            }
        }
        rebuilt.push_str(rest);
        out = rebuilt;
    }
    let capped: String = out.chars().take(300).collect();
    let capped = capped.trim().to_string();
    if capped.is_empty() {
        "Sending the test email failed.".to_string()
    } else {
        capped
    }
}

impl Smtp {
    async fn read_reply(&mut self) -> Result<(u16, String), ApiError> {
        let mut text = String::new();
        loop {
            let mut line = String::new();
            let n = tokio::time::timeout(OP_TIMEOUT, self.io.read_line(&mut line))
                .await
                .map_err(|_| gateway("SMTP server timed out".into()))?
                .map_err(|e| gateway(format!("SMTP read failed: {e}")))?;
            if n == 0 {
                return Err(gateway("SMTP connection closed unexpectedly".into()));
            }
            text.push_str(&line);
            let bytes = line.as_bytes();
            if bytes.len() >= 4 && bytes[3] == b' ' {
                break;
            }
            if bytes.len() < 4 {
                break;
            }
        }
        let code = text
            .get(..3)
            .and_then(|c| c.parse::<u16>().ok())
            .unwrap_or(0);
        Ok((code, text))
    }

    async fn command(&mut self, cmd: &str, expect: &[u16]) -> Result<String, ApiError> {
        tokio::time::timeout(OP_TIMEOUT, async {
            self.io.write_all(cmd.as_bytes()).await?;
            self.io.write_all(b"\r\n").await?;
            self.io.flush().await
        })
        .await
        .map_err(|_| gateway("SMTP server timed out".into()))?
        .map_err(|e| gateway(format!("SMTP write failed: {e}")))?;
        let (code, text) = self.read_reply().await?;
        if expect.contains(&code) {
            Ok(text)
        } else {
            Err(gateway(format!(
                "SMTP command failed ({code}): {}",
                text.trim()
            )))
        }
    }
}

fn tls_connector() -> Result<TlsConnector, ApiError> {
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let config = ClientConfig::builder_with_provider(Arc::new(
        tokio_rustls::rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_err(|_| gateway("SMTP TLS configuration failed".into()))?
    .with_root_certificates(roots)
    .with_no_client_auth();
    Ok(TlsConnector::from(Arc::new(config)))
}

async fn wrap_tls(stream: TcpStream, host: &str) -> Result<Box<dyn Stream>, ApiError> {
    let connector = tls_connector()?;
    let server_name = tokio_rustls::rustls::pki_types::ServerName::try_from(host.to_string())
        .map_err(|_| gateway(format!("Invalid SMTP host: {host}")))?;
    let tls = tokio::time::timeout(OP_TIMEOUT, connector.connect(server_name, stream))
        .await
        .map_err(|_| gateway("SMTP TLS handshake timed out".into()))?
        .map_err(|e| gateway(format!("TLS handshake failed: {e}")))?;
    Ok(Box::new(tls))
}

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// One outgoing message (auth-mail / SaaS relay / test send).
pub struct OutgoingMail {
    pub to: String,
    pub subject: String,
    pub text: Option<String>,
    pub html: Option<String>,
    /// Explicit Reply-To; None falls back to branding support email.
    pub reply_to: Option<String>,
}

fn header_clean(s: &str) -> String {
    s.replace(['\r', '\n'], " ").trim().to_string()
}

/// RFC 2047 encoded-word(s) for non-ASCII header text (nodemailer
/// parity); ASCII passes through with CRLF stripped.
fn header_encode(s: &str) -> String {
    let clean = header_clean(s);
    if clean.is_ascii() {
        return clean;
    }
    let b64 = base64::engine::general_purpose::STANDARD;
    let mut words = Vec::new();
    let mut chunk = String::new();
    for c in clean.chars() {
        if chunk.len() + c.len_utf8() > 36 && !chunk.is_empty() {
            words.push(format!("=?UTF-8?B?{}?=", b64.encode(&chunk)));
            chunk.clear();
        }
        chunk.push(c);
    }
    if !chunk.is_empty() {
        words.push(format!("=?UTF-8?B?{}?=", b64.encode(&chunk)));
    }
    words.join("\r\n ")
}

fn from_header(name: &str, addr: &str) -> String {
    let name = header_clean(name);
    if name.is_empty() {
        return addr.to_string();
    }
    if name.is_ascii() {
        format!(
            "\"{}\" <{addr}>",
            name.replace('\\', "\\\\").replace('"', "\\\"")
        )
    } else {
        format!("{} <{addr}>", header_encode(&name))
    }
}

fn normalize_body(s: &str) -> String {
    s.replace("\r\n", "\n").replace('\n', "\r\n")
}

/// Send one message via the effective SMTP config.
/// `platform_name`/`support_email` come from branding (Node
/// fromAddress/replyTo fallbacks).
async fn send_message_once(
    smtp: &SmtpEffective,
    platform_name: &str,
    support_email: &str,
    mail: &OutgoingMail,
) -> Result<(), ApiError> {
    if !smtp.configured {
        return Err(ApiError(HttpError::new(
            503,
            "Email delivery is not configured. Set SMTP settings first.",
        )));
    }
    let to = header_clean(&mail.to);
    if to.is_empty() || to.contains(char::is_whitespace) || to.contains(['<', '>']) {
        return Err(gateway(format!("Invalid recipient address: {to}")));
    }
    let tcp = tokio::time::timeout(
        OP_TIMEOUT,
        TcpStream::connect((smtp.host.as_str(), smtp.port as u16)),
    )
    .await
    .map_err(|_| gateway(format!("SMTP connection to {} timed out", smtp.host)))?
    .map_err(|e| gateway(format!("SMTP connection failed: {e}")))?;

    // Phase 1: implicit TLS when secure, else plain so STARTTLS
    // can upgrade it (nodemailer opportunistic STARTTLS).
    let initial: Box<dyn Stream> = if smtp.secure {
        wrap_tls(tcp, &smtp.host).await?
    } else {
        Box::new(tcp)
    };
    let mut plain = Smtp {
        io: BufReader::new(initial),
    };
    let (code, greeting) = plain.read_reply().await?;
    if code != 220 {
        return Err(gateway(format!(
            "SMTP greeting failed ({code}): {}",
            greeting.trim()
        )));
    }
    let ehlo_domain = smtp
        .from
        .rsplit('@')
        .next()
        .filter(|d| d.contains('.') && !d.contains(char::is_whitespace))
        .unwrap_or("ecomate.bd")
        .to_string();
    let ehlo_name = ehlo_domain.as_str();
    let caps = plain.command(&format!("EHLO {ehlo_name}"), &[250]).await?;
    let (mut conn, caps) = if !smtp.secure && caps.to_uppercase().contains("STARTTLS") {
        plain.command("STARTTLS", &[220]).await?;
        // Replies are consumed line-exactly and the server sends
        // nothing more before the handshake, so the read buffer is
        // empty; recover the TcpStream for the TLS upgrade.
        let inner = plain.io.into_inner();
        let tcp = inner
            .as_any()
            .downcast::<TcpStream>()
            .map_err(|_| gateway("SMTP STARTTLS upgrade failed".into()))?;
        let tls = wrap_tls(*tcp, &smtp.host).await?;
        let mut upgraded = Smtp {
            io: BufReader::new(tls),
        };
        let caps = upgraded
            .command(&format!("EHLO {ehlo_name}"), &[250])
            .await?;
        (upgraded, caps)
    } else {
        (plain, caps)
    };
    if !smtp.user.is_empty() {
        let pass = smtp.pass.clone().unwrap_or_default();
        let b64 = base64::engine::general_purpose::STANDARD;
        if caps.to_uppercase().contains("LOGIN") {
            conn.command("AUTH LOGIN", &[334]).await?;
            conn.command(&b64.encode(&smtp.user), &[334]).await?;
            conn.command(&b64.encode(&pass), &[235]).await?;
        } else if caps.to_uppercase().contains("PLAIN") {
            let token = b64.encode(format!("\0{}\0{}", smtp.user, pass));
            conn.command(&format!("AUTH PLAIN {token}"), &[235]).await?;
        } else {
            return Err(gateway(
                "SMTP server does not advertise AUTH LOGIN or PLAIN".into(),
            ));
        }
    }
    let _ = &caps;
    let from_addr = if smtp.from.is_empty() {
        let (_, email) = split_from(&std::env::var("PLATFORM_MAIL_FROM").unwrap_or_default());
        if email.is_empty() {
            "no-reply@ecomate.bd".to_string()
        } else {
            email
        }
    } else {
        smtp.from.clone()
    };
    let from_addr = header_clean(&from_addr);
    if from_addr.contains(char::is_whitespace) || from_addr.contains(['<', '>']) {
        return Err(gateway(format!("Invalid sender address: {from_addr}")));
    }
    let from_name = if smtp.from_name.trim().is_empty() {
        platform_name.to_string()
    } else {
        smtp.from_name.clone()
    };
    conn.command(&format!("MAIL FROM:<{from_addr}>"), &[250])
        .await?;
    conn.command(&format!("RCPT TO:<{to}>"), &[250, 251])
        .await?;
    conn.command("DATA", &[354]).await?;
    let mut message = String::new();
    message.push_str(&format!(
        "From: {}\r\n",
        from_header(&from_name, &from_addr)
    ));
    let reply_to = mail
        .reply_to
        .as_deref()
        .map(header_clean)
        .filter(|r| !r.is_empty())
        .or_else(|| {
            let s = header_clean(support_email);
            (!s.is_empty()).then_some(s)
        });
    if let Some(reply_to) = reply_to {
        message.push_str(&format!("Reply-To: {reply_to}\r\n"));
    }
    message.push_str(&format!("To: {to}\r\n"));
    // nodemailer adds Date + Message-ID automatically; Gmail
    // spam-scores/drops mail without them (hand-rolled gap).
    let now = time::OffsetDateTime::now_utc();
    let date = now
        .format(&time::format_description::well_known::Rfc2822)
        .unwrap_or_default();
    if !date.is_empty() {
        message.push_str(&format!("Date: {date}\r\n"));
    }
    let domain = from_addr.rsplit('@').next().unwrap_or("ecomate.bd");
    message.push_str(&format!(
        "Message-ID: <{}@{}>\r\n",
        uuid::Uuid::new_v4().simple(),
        domain
    ));
    message.push_str(&format!("Subject: {}\r\n", header_encode(&mail.subject)));
    message.push_str("MIME-Version: 1.0\r\n");
    message.push_str("Auto-Submitted: auto-generated\r\n");
    message.push_str("X-Auto-Response-Suppress: All\r\n");
    match (&mail.text, &mail.html) {
        (Some(text), Some(html)) => {
            let boundary = format!("ecomate-{}", uuid::Uuid::new_v4().simple());
            message.push_str(&format!(
                "Content-Type: multipart/alternative; boundary=\"{boundary}\"\r\n\r\n"
            ));
            message.push_str(&format!(
                "--{boundary}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n"
            ));
            message.push_str(&normalize_body(text));
            message.push_str(&format!(
                "\r\n--{boundary}\r\nContent-Type: text/html; charset=utf-8\r\n\r\n"
            ));
            message.push_str(&normalize_body(html));
            message.push_str(&format!("\r\n--{boundary}--\r\n"));
        }
        (None, Some(html)) => {
            message.push_str("Content-Type: text/html; charset=utf-8\r\n\r\n");
            message.push_str(&normalize_body(html));
            message.push_str("\r\n");
        }
        (text, None) => {
            message.push_str("Content-Type: text/plain; charset=utf-8\r\n\r\n");
            message.push_str(&normalize_body(text.as_deref().unwrap_or_default()));
            message.push_str("\r\n");
        }
    }
    // Dot-stuffing.
    let stuffed = message.replace("\r\n.", "\r\n..");
    tokio::time::timeout(OP_TIMEOUT, async {
        conn.io.write_all(stuffed.as_bytes()).await?;
        conn.io.write_all(b".\r\n").await?;
        conn.io.flush().await
    })
    .await
    .map_err(|_| gateway("SMTP server timed out".into()))?
    .map_err(|e| gateway(format!("SMTP write failed: {e}")))?;
    let (code, text) = conn.read_reply().await?;
    if code != 250 {
        return Err(gateway(format!(
            "SMTP send failed ({code}): {}",
            text.trim()
        )));
    }
    tracing::info!(to = %to, smtp_reply = %text.trim(), "platform.mail.sent");
    let _ = conn.command("QUIT", &[221]).await;
    Ok(())
}

/// Transient SMTP failure (4xx / timeout / connection) is safe
/// to retry once: acceptance (250 after DATA) is the only
/// success, so a retry can at worst duplicate, never lose.
pub fn smtp_retryable(message: &str) -> bool {
    message.contains("(4")
        || message.contains("timed out")
        || message.contains("connection failed")
        || message.contains("closed unexpectedly")
}

pub async fn send_message(
    smtp: &SmtpEffective,
    platform_name: &str,
    support_email: &str,
    mail: &OutgoingMail,
) -> Result<(), ApiError> {
    match send_message_once(smtp, platform_name, support_email, mail).await {
        Ok(()) => Ok(()),
        Err(e) if smtp_retryable(&e.0.message.to_string()) => {
            tracing::warn!(error = %e.0.message.to_string(), "platform.mail.retry_once");
            tokio::time::sleep(Duration::from_millis(800)).await;
            send_message_once(smtp, platform_name, support_email, mail).await
        }
        Err(e) => Err(e),
    }
}

/// Send the console test email (Node sendTest wording verbatim).
pub async fn send_test(
    smtp: &SmtpEffective,
    platform_name: &str,
    support_email: &str,
    to: &str,
) -> Result<(), ApiError> {
    send_message(
        smtp,
        platform_name,
        support_email,
        &OutgoingMail {
            to: to.to_string(),
            subject: format!("{platform_name} test email"),
            text: Some(format!(
                "Hi,\r\n\r\nThis is a test email from your {platform_name} platform. If you received it, SMTP delivery is working.\r\n"
            )),
            html: Some(format!(
                "<p>Hi,</p><p>This is a test email from your <strong>{}</strong> platform. If you received it, SMTP delivery is working.</p>\r\n",
                escape_html(platform_name)
            )),
            reply_to: None,
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_redacts_and_caps() {
        let out = sanitize("auth failed pass=hunter2 token: abc");
        assert!(!out.contains("hunter2"));
        assert!(!out.contains("abc"));
        assert_eq!(sanitize(""), "Sending the test email failed.");
        assert!(sanitize(&"x".repeat(400)).len() <= 300);
    }

    #[test]
    fn retryable_classification() {
        assert!(smtp_retryable("SMTP send failed (450): try later"));
        assert!(smtp_retryable("SMTP server timed out"));
        assert!(!smtp_retryable("SMTP send failed (550): no such user"));
        assert!(!smtp_retryable("SMTP command failed (535): auth"));
    }

    #[test]
    fn header_safety() {
        assert_eq!(header_encode("Hi\r\nBcc: x@y.z"), "Hi  Bcc: x@y.z");
        assert!(header_encode("আপনার কোড").starts_with("=?UTF-8?B?"));
        assert_eq!(
            from_header("Eco \"Mate\"", "a@b.c"),
            "\"Eco \\\"Mate\\\"\" <a@b.c>"
        );
        assert_eq!(normalize_body("a\nb\r\nc"), "a\r\nb\r\nc");
    }
}
