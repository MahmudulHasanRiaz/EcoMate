//! Direct SMTP send (wave 28): generalized from the platform
//! settings test-mail client (Node nodemailer transport):
//! implicit TLS, required/opportunistic STARTTLS, AUTH LOGIN/PLAIN
//! when a user is configured, multipart/alternative when both
//! bodies are present. Errors are sanitized strings (credential
//! fragments redacted, 300-char cap); the password is used only
//! for AUTH and never logged or returned.

use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;
use tokio_rustls::rustls::{ClientConfig, RootCertStore};

const OP_TIMEOUT: Duration = Duration::from_secs(15);

/// TLS posture for one SMTP connection (Node `secure` +
/// `requireTLS` / tenant `SmtpEncryption`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SmtpTls {
    /// Implicit TLS from connect (port 465 style).
    Implicit,
    /// Plain connect, STARTTLS upgrade required.
    StartTlsRequired,
    /// Plain connect, upgrade when advertised (nodemailer default).
    Opportunistic,
    /// Plain connect, never upgrade.
    None,
}

#[derive(Clone)]
pub struct SmtpServer {
    pub host: String,
    pub port: u16,
    pub tls: SmtpTls,
    pub user: Option<String>,
    pub pass: Option<String>,
    pub from_email: String,
    pub from_name: String,
}

impl std::fmt::Debug for SmtpServer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SmtpServer")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("tls", &self.tls)
            .field("user", &self.user)
            .field("pass", &"<redacted>")
            .field("from_email", &self.from_email)
            .finish()
    }
}

#[derive(Debug, Clone, Default)]
pub struct SmtpMail {
    pub to: String,
    pub subject: String,
    pub html: Option<String>,
    pub text: Option<String>,
    pub reply_to: Option<String>,
}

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

/// Node sanitizeSmtpErrorMessage shape: redact credential-shaped
/// fragments, cap 300 chars, never empty.
pub fn sanitize_smtp_error(raw: &str) -> String {
    let mut out = raw.trim().to_string();
    for key in ["password", "passwd", "pwd", "pass", "secret", "token"] {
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
        "SMTP operation failed.".to_string()
    } else {
        capped
    }
}

fn err(message: String) -> String {
    sanitize_smtp_error(&message)
}

impl Smtp {
    async fn read_reply(&mut self) -> Result<(u16, String), String> {
        let mut text = String::new();
        loop {
            let mut line = String::new();
            let n = tokio::time::timeout(OP_TIMEOUT, self.io.read_line(&mut line))
                .await
                .map_err(|_| err("SMTP server timed out".into()))?
                .map_err(|e| err(format!("SMTP read failed: {e}")))?;
            if n == 0 {
                return Err(err("SMTP connection closed unexpectedly".into()));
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

    async fn command(&mut self, cmd: &str, expect: &[u16]) -> Result<String, String> {
        tokio::time::timeout(OP_TIMEOUT, async {
            self.io.write_all(cmd.as_bytes()).await?;
            self.io.write_all(b"\r\n").await?;
            self.io.flush().await
        })
        .await
        .map_err(|_| err("SMTP server timed out".into()))?
        .map_err(|e| err(format!("SMTP write failed: {e}")))?;
        let (code, text) = self.read_reply().await?;
        if expect.contains(&code) {
            Ok(text)
        } else {
            Err(err(format!(
                "SMTP command failed ({code}): {}",
                text.trim()
            )))
        }
    }
}

fn tls_connector() -> Result<TlsConnector, String> {
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let config = ClientConfig::builder_with_provider(Arc::new(
        tokio_rustls::rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_err(|_| err("SMTP TLS configuration failed".into()))?
    .with_root_certificates(roots)
    .with_no_client_auth();
    Ok(TlsConnector::from(Arc::new(config)))
}

async fn wrap_tls(stream: TcpStream, host: &str) -> Result<Box<dyn Stream>, String> {
    let connector = tls_connector()?;
    let server_name = tokio_rustls::rustls::pki_types::ServerName::try_from(host.to_string())
        .map_err(|_| err(format!("Invalid SMTP host: {host}")))?;
    let tls = tokio::time::timeout(OP_TIMEOUT, connector.connect(server_name, stream))
        .await
        .map_err(|_| err("SMTP TLS handshake timed out".into()))?
        .map_err(|e| err(format!("TLS handshake failed: {e}")))?;
    Ok(Box::new(tls))
}

/// Header values never carry CR/LF (injection guard).
fn header_value(v: &str) -> String {
    v.chars()
        .filter(|c| *c != '\r' && *c != '\n')
        .collect::<String>()
        .trim()
        .to_string()
}

fn build_message(server: &SmtpServer, mail: &SmtpMail) -> String {
    let from_email = header_value(&server.from_email);
    let from_name = header_value(&server.from_name).replace('"', "");
    let to = header_value(&mail.to);
    let subject = header_value(&mail.subject);
    let mut message = String::new();
    if from_name.is_empty() {
        message.push_str(&format!("From: <{from_email}>\r\n"));
    } else {
        message.push_str(&format!("From: \"{from_name}\" <{from_email}>\r\n"));
    }
    if let Some(reply) = mail.reply_to.as_deref().filter(|r| !r.trim().is_empty()) {
        message.push_str(&format!("Reply-To: {}\r\n", header_value(reply)));
    }
    message.push_str(&format!("To: {to}\r\n"));
    message.push_str(&format!("Subject: {subject}\r\n"));
    message.push_str("MIME-Version: 1.0\r\n");
    let html = mail.html.as_deref().filter(|b| !b.is_empty());
    let text = mail.text.as_deref().filter(|b| !b.is_empty());
    // Normalize body line endings to CRLF for DATA.
    let crlf = |b: &str| b.replace("\r\n", "\n").replace('\n', "\r\n");
    match (text, html) {
        (Some(t), Some(h)) => {
            let boundary = "ecomate-mail-boundary";
            message.push_str(&format!(
                "Content-Type: multipart/alternative; boundary=\"{boundary}\"\r\n\r\n"
            ));
            message.push_str(&format!(
                "--{boundary}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n{}\r\n",
                crlf(t)
            ));
            message.push_str(&format!(
                "--{boundary}\r\nContent-Type: text/html; charset=utf-8\r\n\r\n{}\r\n",
                crlf(h)
            ));
            message.push_str(&format!("--{boundary}--\r\n"));
        }
        (None, Some(h)) => {
            message.push_str("Content-Type: text/html; charset=utf-8\r\n\r\n");
            message.push_str(&crlf(h));
            message.push_str("\r\n");
        }
        (t, None) => {
            message.push_str("Content-Type: text/plain; charset=utf-8\r\n\r\n");
            message.push_str(&crlf(t.unwrap_or("")));
            message.push_str("\r\n");
        }
    }
    // Dot-stuffing.
    message.replace("\r\n.", "\r\n..")
}

/// Send one message through a direct SMTP server. `Err` is a
/// sanitized, user-presentable message.
pub async fn send_smtp(server: &SmtpServer, mail: &SmtpMail) -> Result<(), String> {
    let tcp = tokio::time::timeout(
        OP_TIMEOUT,
        TcpStream::connect((server.host.as_str(), server.port)),
    )
    .await
    .map_err(|_| err(format!("SMTP connection to {} timed out", server.host)))?
    .map_err(|e| err(format!("SMTP connection failed: {e}")))?;

    let initial: Box<dyn Stream> = if server.tls == SmtpTls::Implicit {
        wrap_tls(tcp, &server.host).await?
    } else {
        Box::new(tcp)
    };
    let mut plain = Smtp {
        io: BufReader::new(initial),
    };
    let (code, greeting) = plain.read_reply().await?;
    if code != 220 {
        return Err(err(format!(
            "SMTP greeting failed ({code}): {}",
            greeting.trim()
        )));
    }
    let ehlo_name = "ecomate.local";
    let caps = plain.command(&format!("EHLO {ehlo_name}"), &[250]).await?;
    let advertised = caps.to_uppercase().contains("STARTTLS");
    let (mut conn, caps) = match server.tls {
        SmtpTls::StartTlsRequired | SmtpTls::Opportunistic if advertised => {
            plain.command("STARTTLS", &[220]).await?;
            // Replies are consumed line-exactly and the server
            // sends nothing more before the handshake, so the read
            // buffer is empty; recover the TcpStream.
            let inner = plain.io.into_inner();
            let tcp = inner
                .as_any()
                .downcast::<TcpStream>()
                .map_err(|_| err("SMTP STARTTLS upgrade failed".into()))?;
            let tls = wrap_tls(*tcp, &server.host).await?;
            let mut upgraded = Smtp {
                io: BufReader::new(tls),
            };
            let caps = upgraded
                .command(&format!("EHLO {ehlo_name}"), &[250])
                .await?;
            (upgraded, caps)
        }
        SmtpTls::StartTlsRequired => {
            return Err(err("SMTP server does not advertise STARTTLS".into()));
        }
        _ => (plain, caps),
    };
    if let Some(user) = server.user.as_deref().filter(|u| !u.is_empty()) {
        let pass = server.pass.clone().unwrap_or_default();
        let b64 = base64::engine::general_purpose::STANDARD;
        if caps.to_uppercase().contains("LOGIN") {
            conn.command("AUTH LOGIN", &[334]).await?;
            conn.command(&b64.encode(user), &[334]).await?;
            conn.command(&b64.encode(&pass), &[235]).await?;
        } else if caps.to_uppercase().contains("PLAIN") {
            let token = b64.encode(format!("\0{user}\0{pass}"));
            conn.command(&format!("AUTH PLAIN {token}"), &[235]).await?;
        } else {
            return Err(err(
                "SMTP server does not advertise AUTH LOGIN or PLAIN".into()
            ));
        }
    }
    let from_addr = header_value(&server.from_email);
    let to = header_value(&mail.to);
    conn.command(&format!("MAIL FROM:<{from_addr}>"), &[250])
        .await?;
    conn.command(&format!("RCPT TO:<{to}>"), &[250, 251])
        .await?;
    conn.command("DATA", &[354]).await?;
    let stuffed = build_message(server, mail);
    tokio::time::timeout(OP_TIMEOUT, async {
        conn.io.write_all(stuffed.as_bytes()).await?;
        conn.io.write_all(b".\r\n").await?;
        conn.io.flush().await
    })
    .await
    .map_err(|_| err("SMTP server timed out".into()))?
    .map_err(|e| err(format!("SMTP write failed: {e}")))?;
    let (code, text) = conn.read_reply().await?;
    if code != 250 {
        return Err(err(format!("SMTP send failed ({code}): {}", text.trim())));
    }
    let _ = conn.command("QUIT", &[221]).await;
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn sanitize_and_headers() {
        let out = sanitize_smtp_error("auth failed pass=hunter2 token: abc");
        assert!(!out.contains("hunter2"));
        assert!(!out.contains("abc"));
        assert_eq!(sanitize_smtp_error(""), "SMTP operation failed.");
        assert_eq!(header_value("a\r\nBcc: x@y.z"), "aBcc: x@y.z");
    }

    #[test]
    fn message_shapes() {
        let server = SmtpServer {
            host: "smtp.example.com".into(),
            port: 587,
            tls: SmtpTls::StartTlsRequired,
            user: None,
            pass: None,
            from_email: "no-reply@example.com".into(),
            from_name: "Shop".into(),
        };
        let mail = SmtpMail {
            to: "a@b.c".into(),
            subject: "Hi".into(),
            html: Some("<p>x</p>".into()),
            text: Some("x\n.line".into()),
            reply_to: None,
        };
        let m = build_message(&server, &mail);
        assert!(m.contains("multipart/alternative"));
        assert!(m.contains("\r\n..line"), "dot-stuffed: {m:?}");
        assert!(m.starts_with("From: \"Shop\" <no-reply@example.com>"));
    }

    /// Scripted SMTP server: greeting/EHLO/AUTH-less/DATA accept.
    #[tokio::test]
    async fn plain_send_wire() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 16384];
            let mut seen = String::new();
            sock.write_all(b"220 ready\r\n").await.unwrap();
            let replies = [
                "250-localhost\r\n250 AUTH LOGIN\r\n",
                "250 ok\r\n",
                "250 ok\r\n",
                "354 go\r\n",
                "250 queued\r\n",
                "221 bye\r\n",
            ];
            for reply in replies {
                let n = sock.read(&mut buf).await.unwrap();
                seen.push_str(&String::from_utf8_lossy(&buf[..n]));
                sock.write_all(reply.as_bytes()).await.unwrap();
            }
            seen
        });
        let server = SmtpServer {
            host: "127.0.0.1".into(),
            port: addr.port(),
            tls: SmtpTls::None,
            user: None,
            pass: None,
            from_email: "no-reply@example.com".into(),
            from_name: String::new(),
        };
        let mail = SmtpMail {
            to: "a@b.c".into(),
            subject: "Hi".into(),
            html: None,
            text: Some("hello".into()),
            reply_to: None,
        };
        send_smtp(&server, &mail).await.unwrap();
        let seen = handle.await.unwrap();
        assert!(seen.contains("MAIL FROM:<no-reply@example.com>"), "{seen}");
        assert!(seen.contains("RCPT TO:<a@b.c>"), "{seen}");
        assert!(seen.contains("hello"), "{seen}");
    }
}
