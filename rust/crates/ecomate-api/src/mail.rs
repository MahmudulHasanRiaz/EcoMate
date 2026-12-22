//! Tenant email dispatch (wave 28): Node SmtpSettingsService
//! send path shared by settings smtp/test, notifications send
//! and users invite. Mode SAAS = platform relay
//! (`/internal/saas-smtp/send`, balance-consuming, reference =
//! caller idempotency key); mode BYO = direct SMTP with the
//! tenant's stored config, password decrypted via the cipher
//! seam (absent cipher = named 501, never plaintext). Legacy
//! system-settings `smtp_*` keys are the fallback config for the
//! legacy test route. Secrets are never logged or returned.

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbError, DbPool, TxOptions, with_tenant};
use ecomate_integrations::seams::{
    PlatformRelay, RelayError, SmtpMail, SmtpServer, SmtpTls, send_smtp,
};
use uuid::Uuid;

use crate::seam_impls::{AppCipherAdapter, cipher_from_env};
use crate::settings::SecretCipher;

/// One outbound tenant email.
#[derive(Debug, Clone, Default)]
pub struct TenantMail {
    pub to: String,
    pub subject: String,
    pub html: Option<String>,
    pub text: Option<String>,
    pub reply_to: Option<String>,
}

fn cipher() -> Option<&'static Arc<AppCipherAdapter>> {
    static CIPHER: OnceLock<Option<Arc<AppCipherAdapter>>> = OnceLock::new();
    CIPHER.get_or_init(|| cipher_from_env().ok()).as_ref()
}

struct MailErr(HttpError);
impl From<DbError> for MailErr {
    fn from(_: DbError) -> Self {
        Self(HttpError::internal())
    }
}

fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}

struct SmtpConfigRow {
    mode: String,
    enabled: bool,
    host: Option<String>,
    port: Option<i32>,
    username: Option<String>,
    password_encrypted: Option<String>,
    encryption: String,
    from_email: Option<String>,
    from_name: Option<String>,
}

async fn load_config(db: &DbPool, t: Uuid) -> Result<Option<SmtpConfigRow>, HttpError> {
    type Row = (
        String,
        bool,
        Option<String>,
        Option<i32>,
        Option<String>,
        Option<String>,
        String,
        Option<String>,
        Option<String>,
    );
    let row: Option<Row> = with_tenant(db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Option<Row> = sqlx::query_as(
                r#"SELECT mode::text, enabled, host, port, username,
                     "passwordEncrypted", encryption::text, "fromEmail", "fromName"
                   FROM "SmtpConfig" WHERE tenant_id = $1::uuid LIMIT 1"#,
            )
            .bind(t)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|e| {
                tracing::error!(error = %e, "smtp config load failed");
                MailErr(HttpError::internal())
            })?;
            Ok::<_, MailErr>(r)
        })
    })
    .await
    .map_err(|e: MailErr| e.0)?;
    Ok(row.map(
        |(
            mode,
            enabled,
            host,
            port,
            username,
            password_encrypted,
            encryption,
            from_email,
            from_name,
        )| {
            SmtpConfigRow {
                mode,
                enabled,
                host,
                port,
                username,
                password_encrypted,
                encryption,
                from_email,
                from_name,
            }
        },
    ))
}

async fn load_legacy(db: &DbPool, t: Uuid) -> Result<HashMap<String, String>, HttpError> {
    let rows: Vec<(String, String)> = with_tenant(db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Vec<(String, String)> = sqlx::query_as(
                r#"SELECT key, value FROM "SystemSetting"
                   WHERE tenant_id = $1::uuid AND key = ANY($2)"#,
            )
            .bind(t)
            .bind(
                [
                    "smtp_host",
                    "smtp_port",
                    "smtp_user",
                    "smtp_pass",
                    "smtp_from_email",
                    "smtp_from_name",
                ]
                .iter()
                .map(|k| k.to_string())
                .collect::<Vec<_>>(),
            )
            .fetch_all(&mut *conn)
            .await
            .map_err(|e| {
                tracing::error!(error = %e, "legacy smtp load failed");
                MailErr(HttpError::internal())
            })?;
            Ok::<_, MailErr>(r)
        })
    })
    .await
    .map_err(|e: MailErr| e.0)?;
    Ok(rows.into_iter().collect())
}

fn relay_reason_error(reason: Option<&str>) -> HttpError {
    // Node email-queue processor reason mapping (worker parity).
    let message = match reason {
        Some("email_balance_exhausted") => {
            "email_balance_exhausted: the email balance is empty — top up from the SMTP page to keep sending"
        }
        Some("saas_smtp_disabled") => {
            "saas_smtp_disabled: SaaS SMTP is disabled on the platform — switch to Own SMTP or contact support"
        }
        Some("tenant_suspended") => {
            "tenant_suspended: this workspace is suspended, cancelled or deleted"
        }
        Some("platform_smtp_unconfigured") => {
            "platform_smtp_unconfigured: Email delivery is not configured. Set SMTP settings first."
        }
        Some(other) => {
            return HttpError::new(502, format!("{other}: relay refused send"));
        }
        None => "relay refused send",
    };
    HttpError::new(502, message)
}

async fn send_via_relay(t: Uuid, mail: &TenantMail, reference: &str) -> Result<(), HttpError> {
    let relay = PlatformRelay::from_env().ok_or_else(|| {
        HttpError::new(
            503,
            "Email delivery is not configured. Set SMTP settings first.",
        )
    })?;
    let outcome = relay
        .send_email(
            &t.to_string(),
            &mail.to,
            &mail.subject,
            mail.html.as_deref(),
            mail.text.as_deref(),
            reference,
        )
        .await
        .map_err(|e| match e {
            RelayError::NotConfigured => HttpError::new(
                503,
                "Email delivery is not configured. Set SMTP settings first.",
            ),
            RelayError::Transient(m) => HttpError::new(502, m),
        })?;
    if outcome.sent {
        Ok(())
    } else {
        Err(relay_reason_error(outcome.reason.as_deref()))
    }
}

async fn send_direct(server: SmtpServer, mail: &TenantMail) -> Result<(), HttpError> {
    send_smtp(
        &server,
        &SmtpMail {
            to: mail.to.clone(),
            subject: mail.subject.clone(),
            html: mail.html.clone(),
            text: mail.text.clone(),
            reply_to: mail.reply_to.clone(),
        },
    )
    .await
    .map_err(|m| HttpError::new(502, m))
}

fn tls_of(encryption: &str, port: u16) -> SmtpTls {
    match encryption.to_ascii_uppercase().as_str() {
        "SSL" | "TLS" | "IMPLICIT" => SmtpTls::Implicit,
        "STARTTLS" => SmtpTls::StartTlsRequired,
        "NONE" => SmtpTls::None,
        _ if port == 465 => SmtpTls::Implicit,
        _ => SmtpTls::Opportunistic,
    }
}

/// Send via the tenant's SmtpConfig (SAAS relay / BYO direct).
/// Absent row = Node default SAAS + enabled. `reference` is the
/// relay idempotency key (log/job id), never regenerated here.
pub async fn send_tenant_email(
    db: &DbPool,
    t: Uuid,
    mail: &TenantMail,
    reference: &str,
) -> Result<(), HttpError> {
    let cfg = load_config(db, t).await?;
    let Some(cfg) = cfg else {
        return send_via_relay(t, mail, reference).await;
    };
    if !cfg.enabled {
        return Err(HttpError::bad_request(
            "Email sending is disabled for this workspace",
        ));
    }
    if cfg.mode != "BYO" {
        return send_via_relay(t, mail, reference).await;
    }
    let host = cfg.host.clone().unwrap_or_default();
    let port = cfg.port.unwrap_or(587);
    if host.trim().is_empty() || !(1..=65535).contains(&port) {
        return Err(HttpError::bad_request(
            "Own SMTP is not fully configured (host and port are required)",
        ));
    }
    let username = cfg.username.clone().filter(|u| !u.trim().is_empty());
    let pass = match (&username, &cfg.password_encrypted) {
        (Some(_), Some(blob)) if !blob.is_empty() => {
            let cipher = cipher().ok_or_else(|| {
                HttpError::new(
                    501,
                    "not yet ported (tenant mail BYO: cipher seam not wired, APP_ENCRYPTION_KEY absent)",
                )
            })?;
            Some(
                SecretCipher::decrypt(cipher.as_ref(), blob)
                    .map_err(|_| HttpError::new(502, "SMTP password could not be decrypted"))?,
            )
        }
        (Some(_), _) => {
            return Err(HttpError::bad_request(
                "Own SMTP is not fully configured (password is required with a username)",
            ));
        }
        _ => None,
    };
    let from_email = cfg
        .from_email
        .clone()
        .filter(|f| !f.trim().is_empty())
        .or_else(|| username.clone())
        .ok_or_else(|| {
            HttpError::bad_request("Own SMTP is not fully configured (from email is required)")
        })?;
    send_direct(
        SmtpServer {
            host,
            port: port as u16,
            tls: tls_of(&cfg.encryption, port as u16),
            user: username,
            pass,
            from_email,
            from_name: cfg.from_name.clone().unwrap_or_default(),
        },
        mail,
    )
    .await
}

/// Send via legacy system-settings `smtp_*` keys (legacy test
/// route). Incomplete legacy config is an honest 400, never a
/// silent fallthrough to a different transport.
pub async fn send_legacy_smtp_email(
    db: &DbPool,
    t: Uuid,
    mail: &TenantMail,
) -> Result<(), HttpError> {
    let map = load_legacy(db, t).await?;
    let get = |k: &str| {
        map.get(k)
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };
    let (Some(host), Some(from_email)) = (get("smtp_host"), get("smtp_from_email")) else {
        return Err(HttpError::bad_request(
            "SMTP is not configured. Set SMTP settings first.",
        ));
    };
    let port: u16 = get("smtp_port")
        .and_then(|v| v.parse().ok())
        .filter(|p| (1..=65535).contains(p))
        .unwrap_or(587);
    send_direct(
        SmtpServer {
            host,
            port,
            tls: tls_of("", port),
            user: get("smtp_user"),
            pass: get("smtp_pass"),
            from_email,
            from_name: get("smtp_from_name").unwrap_or_default(),
        },
        mail,
    )
    .await
}
