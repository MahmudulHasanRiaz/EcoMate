//! Auth service config: env names/defaults identical to Node
//! `apps/auth-service/src/config.ts` (AUTH-DESIGN §8). Fail-closed on
//! missing required secrets.

use std::collections::HashMap;

/// Runtime config for the auth service.
#[derive(Clone)]
pub struct AuthConfig {
    /// `BETTER_AUTH_SECRET` — cookie signing + symmetric key.
    pub secret: String,
    /// Versioned secrets from `BETTER_AUTH_SECRETS` (`2:…,1:…`), if set.
    pub secret_versions: Vec<(u32, String)>,
    /// `INTERNAL_SERVICE_SECRET` — internal route token.
    pub internal_secret: String,
    /// Account lockout threshold (`AUTH_LOCKOUT_MAX_ATTEMPTS`, 4).
    pub lockout_max_attempts: u32,
    /// Account lockout minutes (`AUTH_LOCKOUT_MINUTES`, 15).
    pub lockout_minutes: i64,
    /// IP sign-in failures per window (`AUTH_IP_SIGNIN_MAX_FAILURES`, 10).
    pub ip_signin_max: u32,
    /// IP sign-in window seconds (`AUTH_IP_SIGNIN_WINDOW_SECONDS`, 60).
    pub ip_signin_window_secs: i64,
    /// IP sign-in block seconds (`AUTH_IP_SIGNIN_BLOCK_SECONDS`, 900).
    pub ip_signin_block_secs: i64,
    /// IP MFA attempts per window (`AUTH_IP_MFA_MAX`, 10).
    pub ip_mfa_max: u32,
    /// IP MFA window seconds (`AUTH_IP_MFA_WINDOW_SECONDS`, 600).
    pub ip_mfa_window_secs: i64,
    /// Organization limit fallback (`AUTH_ORG_LIMIT`, 5).
    pub org_limit: i64,
    /// Membership limit (`AUTH_MEMBERSHIP_LIMIT`, 100).
    pub membership_limit: i64,
    /// Public base URL for reset/verification links (`AUTH_PUBLIC_URL`).
    pub public_url: String,
    /// `AUTH_ALLOWED_HOSTS` — dynamic baseURL allowedHosts (wildcard
    /// `*.` entries allowed); unknown host fails closed (Node config.ts
    /// DEFAULT_ALLOWED_HOSTS).
    pub allowed_hosts: Vec<String>,
    /// `AUTH_TRUSTED_HOSTS` — origin allowlist base layer (exact
    /// host or host:port; DEFAULT_TRUSTED_HOSTS).
    pub trusted_hosts: Vec<String>,
    /// `AUTH_BASE_PROTOCOL` (`https` unless exactly `http`).
    pub base_protocol: String,
    /// `AUTH_PLATFORM_API_URL` (fallback `PLATFORM_API_URL`) —
    /// tenant-registry source and platform mail/SMS relay base
    /// (includes the `/api` prefix, same convention as the
    /// registry/worker relay clients); empty = registry
    /// unconfigured (allowlist-only origins, Node parity) and
    /// relay mail/SMS fail loud / not-sent, never fake.
    pub platform_api_url: String,
    /// Log-only mail seam: ONLY when explicitly opted in via
    /// `AUTH_MAIL_MODE=log` (or log-only/log_only) or
    /// `AUTH_MAIL_LOG_ONLY=1`. Default is the real platform
    /// auth-mail relay.
    pub mail_log_only: bool,
    /// Log-only SMS seam: ONLY `AUTH_SMS_MODE=log` (or
    /// log-only/log_only) or `AUTH_SMS_LOG_ONLY=1`. Default is
    /// the real platform SaaS SMS relay.
    pub sms_log_only: bool,
    /// Social OAuth providers (`AUTH_GOOGLE_ID/SECRET` etc.).
    /// Empty id or secret = disabled (Node config.ts parity).
    pub social: SocialProviders,
    /// `AUTH_CONSOLE_HOSTS` — console social-handoff allowlist.
    pub console_hosts: Vec<String>,
    /// `AUTH_TENANT_PRIMARY_DOMAIN` — may be empty (registry-derived).
    pub tenant_primary_domain: String,
    /// `SOCIAL_HANDOFF_TTL_SECONDS` (300, clamp 60–900).
    pub social_handoff_ttl_secs: i64,
    /// `IMPERSONATION_TTL_SECONDS` (900, clamp 60–900: audited
    /// impersonation is 15 minutes max, env cannot extend it).
    pub impersonation_ttl_secs: i64,
    /// `AUTH_SOCIAL_TOTP_STRICT` — pre-redirect TOTP rejection.
    pub social_totp_strict: bool,
    /// `AUTH_TRUSTED_PROXIES` — audit-IP rightmost-trusted walk.
    pub trusted_proxies: Vec<String>,
    /// BA `user.changeEmail.enabled`. EcoMate does NOT enable it
    /// (auth-options: "changeEmail NOT enabled"), so the endpoint
    /// answers 400 CHANGE_EMAIL_DISABLED exactly like Node; the
    /// request flow behind the flag is implemented for parity if
    /// Boss ever enables it. No env in Node — none invented here.
    pub change_email_enabled: bool,
    /// `AUTH_SUPERADMIN_MFA_REQUIRED` (default true). Only an
    /// explicit `false` lets a SUPERADMIN disable two-factor
    /// (password still required); unset/anything else keeps the
    /// SUPERADMIN_MFA_DISABLE_FORBIDDEN guard. Staging sets
    /// `false` on auth + saas so the console shows Disable.
    pub superadmin_mfa_required: bool,
}

/// Parse `AUTH_SUPERADMIN_MFA_REQUIRED`: default true, only an
/// explicit `false` (trimmed, case-insensitive) disables it —
/// a typo can never silently drop the SUPERADMIN MFA guard.
pub fn parse_superadmin_mfa_required(raw: Option<&str>) -> bool {
    !matches!(
        raw.map(|v| v.trim().to_lowercase()).as_deref(),
        Some("false")
    )
}

/// One social provider's credentials (never logged; Debug redacted).
#[derive(Clone, Default)]
pub struct ProviderCreds {
    /// Client id (empty = disabled).
    pub client_id: String,
    /// Client secret (empty = disabled).
    pub client_secret: String,
}

impl ProviderCreds {
    /// Provider usable only with both halves present.
    pub fn enabled(&self) -> bool {
        !self.client_id.is_empty() && !self.client_secret.is_empty()
    }
}

impl std::fmt::Debug for ProviderCreds {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProviderCreds")
            .field("client_id", &"[redacted]")
            .field("client_secret", &"[redacted]")
            .finish()
    }
}

/// Google/GitHub/Facebook credentials (auth-options socialProviders).
#[derive(Clone, Default, Debug)]
pub struct SocialProviders {
    /// Google.
    pub google: ProviderCreds,
    /// GitHub.
    pub github: ProviderCreds,
    /// Facebook.
    pub facebook: ProviderCreds,
}

impl SocialProviders {
    /// Credentials by provider id.
    pub fn get(&self, provider: &str) -> Option<&ProviderCreds> {
        match provider {
            "google" => Some(&self.google),
            "github" => Some(&self.github),
            "facebook" => Some(&self.facebook),
            _ => None,
        }
    }
}

/// Node `AUTH_CONSOLE_HOSTS` default (config.ts).
pub const DEFAULT_CONSOLE_HOSTS: &[&str] = &[
    "console.em.commercians.com",
    "saas.em.commercians.com",
    "saas.staging.em.commercians.com",
];

fn parse_i64_warn(name: &str, raw: &str) -> Option<i64> {
    match raw.trim().parse::<i64>() {
        Ok(v) => Some(v),
        Err(e) => {
            tracing::warn!(env = name, value = raw, error = %e, "auth config parse failed; using default");
            None
        }
    }
}

fn clamped(env: &HashMap<String, String>, name: &str, default: i64, lo: i64, hi: i64) -> i64 {
    get(env, name)
        .and_then(|v| parse_i64_warn(name, v))
        .map(|v| v.clamp(lo, hi))
        .unwrap_or(default)
}

/// Node `DEFAULT_ALLOWED_HOSTS` (config.ts).
pub const DEFAULT_ALLOWED_HOSTS: &[&str] = &[
    "faah.net",
    "*.faah.net",
    "em.commercians.com",
    "*.em.commercians.com",
];

/// Node `DEFAULT_TRUSTED_HOSTS` (config.ts).
pub const DEFAULT_TRUSTED_HOSTS: &[&str] = &[
    "faah.net",
    "em.commercians.com",
    "auth.em.commercians.com",
    "auth.staging.em.commercians.com",
    "console.em.commercians.com",
    "saas.em.commercians.com",
    "saas.staging.em.commercians.com",
];

fn split_list(env: &HashMap<String, String>, name: &str, fallback: &[&str]) -> Vec<String> {
    match get(env, name) {
        Some(raw) => {
            let items: Vec<String> = raw
                .split(',')
                .map(|v| v.trim().to_lowercase())
                .filter(|v| !v.is_empty())
                .collect();
            if items.is_empty() {
                fallback.iter().map(|v| v.to_string()).collect()
            } else {
                items
            }
        }
        None => fallback.iter().map(|v| v.to_string()).collect(),
    }
}

impl std::fmt::Debug for AuthConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AuthConfig")
            .field("secret", &"[redacted]")
            .field("internal_secret", &"[redacted]")
            .finish_non_exhaustive()
    }
}

/// Explicit log-only opt-in (existing AUTH_*_MODE names, plus
/// the AUTH_*_LOG_ONLY=1 spelling). Anything else — unset,
/// `relay`, unknown values — means the real relay: log-only is
/// never the silent default.
fn log_only(env: &HashMap<String, String>, mode: &str, flag: &str) -> bool {
    if matches!(
        get(env, flag).map(|v| v.trim().to_lowercase()).as_deref(),
        Some("1" | "true")
    ) {
        return true;
    }
    matches!(
        get(env, mode).map(|v| v.trim().to_lowercase()).as_deref(),
        Some("log" | "log-only" | "log_only")
    )
}

fn get<'a>(env: &'a HashMap<String, String>, name: &str) -> Option<&'a str> {
    env.get(name).map(String::as_str).filter(|v| !v.is_empty())
}

fn num2(env: &HashMap<String, String>, name: &str, alias: &str, default: i64) -> i64 {
    get(env, name)
        .or_else(|| get(env, alias))
        .and_then(|v| parse_i64_warn(name, v))
        .filter(|v| *v > 0)
        .unwrap_or(default)
}

fn num(env: &HashMap<String, String>, name: &str, default: i64) -> i64 {
    get(env, name)
        .and_then(|v| parse_i64_warn(name, v))
        .filter(|v| *v > 0)
        .unwrap_or(default)
}

impl AuthConfig {
    /// Build from an env map; missing required secret = error.
    pub fn from_env_map(env: &HashMap<String, String>) -> Result<Self, String> {
        let secret = get(env, "BETTER_AUTH_SECRET")
            .ok_or("BETTER_AUTH_SECRET is required")?
            .to_string();
        let internal_secret = get(env, "INTERNAL_SERVICE_SECRET")
            .ok_or("INTERNAL_SERVICE_SECRET is required")?
            .to_string();
        let mut secret_versions = Vec::new();
        if let Some(raw) = get(env, "BETTER_AUTH_SECRETS") {
            for part in raw.split(',') {
                if let Some((v, s)) = part.trim().split_once(':')
                    && let Ok(version) = v.trim().parse::<u32>()
                    && !s.is_empty()
                {
                    secret_versions.push((version, s.to_string()));
                }
            }
        }
        Ok(Self {
            secret,
            secret_versions,
            internal_secret,
            lockout_max_attempts: num(env, "AUTH_LOCKOUT_MAX_ATTEMPTS", 4) as u32,
            lockout_minutes: num(env, "AUTH_LOCKOUT_MINUTES", 15),
            ip_signin_max: num2(env, "AUTH_IP_SIGNIN_MAX_FAILURES", "AUTH_IP_SIGNIN_MAX", 10)
                as u32,
            ip_signin_window_secs: num(env, "AUTH_IP_SIGNIN_WINDOW_SECONDS", 60),
            ip_signin_block_secs: num2(
                env,
                "AUTH_IP_SIGNIN_BLOCK_SECONDS",
                "AUTH_IP_SIGNIN_BLOCK_MINUTES",
                900,
            ) * if get(env, "AUTH_IP_SIGNIN_BLOCK_SECONDS").is_none()
                && get(env, "AUTH_IP_SIGNIN_BLOCK_MINUTES").is_some()
            {
                60
            } else {
                1
            },
            ip_mfa_max: num2(env, "AUTH_IP_MFA_MAX_ATTEMPTS", "AUTH_IP_MFA_MAX", 10) as u32,
            ip_mfa_window_secs: num(env, "AUTH_IP_MFA_WINDOW_SECONDS", 600),
            org_limit: num(env, "AUTH_ORG_LIMIT", 5),
            membership_limit: num(env, "AUTH_MEMBERSHIP_LIMIT", 100),
            public_url: get(env, "AUTH_PUBLIC_URL")
                .unwrap_or("https://auth.em.commercians.com")
                .trim_end_matches('/')
                .to_string(),
            allowed_hosts: split_list(env, "AUTH_ALLOWED_HOSTS", DEFAULT_ALLOWED_HOSTS),
            trusted_hosts: split_list(env, "AUTH_TRUSTED_HOSTS", DEFAULT_TRUSTED_HOSTS),
            base_protocol: if get(env, "AUTH_BASE_PROTOCOL") == Some("http") {
                "http".to_string()
            } else {
                "https".to_string()
            },
            platform_api_url: get(env, "AUTH_PLATFORM_API_URL")
                .or_else(|| get(env, "PLATFORM_API_URL"))
                .unwrap_or_default()
                .trim_end_matches('/')
                .to_string(),
            mail_log_only: log_only(env, "AUTH_MAIL_MODE", "AUTH_MAIL_LOG_ONLY"),
            sms_log_only: log_only(env, "AUTH_SMS_MODE", "AUTH_SMS_LOG_ONLY"),
            social: SocialProviders {
                google: ProviderCreds {
                    client_id: get(env, "AUTH_GOOGLE_ID").unwrap_or_default().to_string(),
                    client_secret: get(env, "AUTH_GOOGLE_SECRET")
                        .unwrap_or_default()
                        .to_string(),
                },
                github: ProviderCreds {
                    client_id: get(env, "AUTH_GITHUB_ID").unwrap_or_default().to_string(),
                    client_secret: get(env, "AUTH_GITHUB_SECRET")
                        .unwrap_or_default()
                        .to_string(),
                },
                facebook: ProviderCreds {
                    client_id: get(env, "AUTH_FACEBOOK_ID").unwrap_or_default().to_string(),
                    client_secret: get(env, "AUTH_FACEBOOK_SECRET")
                        .unwrap_or_default()
                        .to_string(),
                },
            },
            console_hosts: split_list(env, "AUTH_CONSOLE_HOSTS", DEFAULT_CONSOLE_HOSTS),
            tenant_primary_domain: get(env, "AUTH_TENANT_PRIMARY_DOMAIN")
                .unwrap_or_default()
                .trim()
                .to_lowercase(),
            social_handoff_ttl_secs: clamped(env, "SOCIAL_HANDOFF_TTL_SECONDS", 300, 60, 900),
            impersonation_ttl_secs: clamped(env, "IMPERSONATION_TTL_SECONDS", 900, 60, 900),
            social_totp_strict: get(env, "AUTH_SOCIAL_TOTP_STRICT") == Some("true"),
            trusted_proxies: split_list(env, "AUTH_TRUSTED_PROXIES", &[]),
            change_email_enabled: false,
            superadmin_mfa_required: parse_superadmin_mfa_required(get(
                env,
                "AUTH_SUPERADMIN_MFA_REQUIRED",
            )),
        })
    }

    /// Build from process env.
    pub fn from_env() -> Result<Self, String> {
        Self::from_env_map(&std::env::vars().collect())
    }

    /// Versioned keys as `(&str)` pairs for format decryption.
    pub fn secret_key_refs(&self) -> Vec<(u32, &str)> {
        self.secret_versions
            .iter()
            .map(|(v, s)| (*v, s.as_str()))
            .collect()
    }
}

/// Session lifetime 7d, sliding refresh 1d, freshAge 1d (auth-options).
pub const SESSION_EXPIRES_SECS: i64 = 60 * 60 * 24 * 7;
/// Sliding-refresh threshold.
pub const SESSION_UPDATE_AGE_SECS: i64 = 60 * 60 * 24;
/// cookieCache maxAge.
pub const COOKIE_CACHE_MAX_AGE_SECS: i64 = 300;
/// Reset token TTL.
pub const RESET_TOKEN_TTL_SECS: i64 = 900;
/// Email/phone OTP TTL.
pub const OTP_TTL_SECS: i64 = 900;
/// OTP allowed attempts (EcoMate config).
pub const OTP_ALLOWED_ATTEMPTS: u32 = 5;
/// Email-verification link TTL (auth-options expiresIn 24 h).
pub const EMAIL_VERIFICATION_TTL_SECS: i64 = 60 * 60 * 24;
/// Two-factor challenge cookie/row TTL (plugin default 600 s).
pub const TWO_FACTOR_CHALLENGE_TTL_SECS: i64 = 600;
/// Trust-device lifetime (plugin default 2592e3 s = 30 d).
pub const TRUST_DEVICE_MAX_AGE_SECS: i64 = 2_592_000;
/// TOTP issuer / BA appName.
pub const APP_NAME: &str = "EcoMate";

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn env_with(extra: Option<(&str, &str)>) -> HashMap<String, String> {
        let mut env = HashMap::from([
            ("BETTER_AUTH_SECRET".to_string(), "s".to_string()),
            ("INTERNAL_SERVICE_SECRET".to_string(), "i".to_string()),
        ]);
        if let Some((k, v)) = extra {
            env.insert(k.to_string(), v.to_string());
        }
        env
    }

    #[test]
    fn superadmin_mfa_required_defaults_true() {
        assert!(parse_superadmin_mfa_required(None));
        assert!(parse_superadmin_mfa_required(Some("true")));
        assert!(parse_superadmin_mfa_required(Some("")));
        assert!(parse_superadmin_mfa_required(Some("no")));
        assert!(
            AuthConfig::from_env_map(&env_with(None))
                .unwrap()
                .superadmin_mfa_required
        );
    }

    #[test]
    fn impersonation_ttl_capped_at_15_minutes() {
        assert_eq!(
            AuthConfig::from_env_map(&env_with(None))
                .unwrap()
                .impersonation_ttl_secs,
            900
        );
        assert_eq!(
            AuthConfig::from_env_map(&env_with(Some(("IMPERSONATION_TTL_SECONDS", "3600"))))
                .unwrap()
                .impersonation_ttl_secs,
            900
        );
        assert_eq!(
            AuthConfig::from_env_map(&env_with(Some(("IMPERSONATION_TTL_SECONDS", "300"))))
                .unwrap()
                .impersonation_ttl_secs,
            300
        );
    }

    #[test]
    fn superadmin_mfa_required_explicit_false_only() {
        assert!(!parse_superadmin_mfa_required(Some("false")));
        assert!(!parse_superadmin_mfa_required(Some(" False ")));
        assert!(
            !AuthConfig::from_env_map(&env_with(Some(("AUTH_SUPERADMIN_MFA_REQUIRED", "false"))))
                .unwrap()
                .superadmin_mfa_required
        );
    }
}
