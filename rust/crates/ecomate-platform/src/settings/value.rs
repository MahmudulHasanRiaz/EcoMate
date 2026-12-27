//! Effective/public views of stored settings (Node SettingsService
//! loadAll + getters): defaults merged field-by-field, env
//! overrides layered where Node layers them (SMTP, landing SEO,
//! SMS env presence, OAuth env presence), secrets replaced by
//! presence flags. Stored rows arrive decrypted (secret.rs);
//! nothing here serializes a secret field.

use serde_json::{Map, Value, json};

use super::dto::{as_bool, as_f64, as_string, is_https_url, obj};

/// Env lookup (process env in handlers, map in tests).
pub type Env<'a> = &'a (dyn Fn(&str) -> Option<String> + Sync);

pub fn env_of(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

pub fn env_trim(env: Env, name: &str) -> String {
    env(name).unwrap_or_default().trim().to_string()
}

/// All stored rows by key (decrypted secrets in memory only).
pub type Rows = Map<String, Value>;

pub fn row<'a>(rows: &'a Rows, key: &str) -> Option<&'a Map<String, Value>> {
    obj(rows.get(key))
}

/// Split legacy "Name <email>" from-value (Node splitFrom).
pub fn split_from(value: &str) -> (String, String) {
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

/// Effective SMTP (env wins when SMTP_HOST set) incl. password —
/// internal only (mail test); public view strips it.
pub struct SmtpEffective {
    pub host: String,
    pub port: i64,
    pub secure: bool,
    pub user: String,
    pub pass: Option<String>,
    pub from: String,
    pub from_name: String,
    pub configured: bool,
    pub source: &'static str,
}

pub fn smtp_effective(rows: &Rows, env: Env) -> SmtpEffective {
    let env_host = env_trim(env, "SMTP_HOST");
    if !env_host.is_empty() {
        let raw_from = env("SMTP_FROM")
            .filter(|v| !v.is_empty())
            .or_else(|| env("PLATFORM_MAIL_FROM"))
            .unwrap_or_default();
        let (name, email) = split_from(&raw_from);
        let port = env("SMTP_PORT")
            .and_then(|v| v.trim().parse::<f64>().ok())
            .filter(|p| *p != 0.0)
            .unwrap_or(587.0);
        return SmtpEffective {
            host: env_host,
            port: port as i64,
            secure: env("SMTP_SECURE").as_deref() == Some("true"),
            user: env_trim(env, "SMTP_USER"),
            pass: env("SMTP_PASS").filter(|v| !v.is_empty()),
            from: email,
            from_name: name,
            configured: true,
            source: "env",
        };
    }
    if let Some(s) = row(rows, "smtp")
        && !as_string(s.get("host")).is_empty()
    {
        let (name, email) = split_from(as_string(s.get("from")));
        let from_name = {
            let stored = as_string(s.get("fromName"));
            if stored.is_empty() {
                name
            } else {
                stored.to_string()
            }
        };
        return SmtpEffective {
            host: as_string(s.get("host")).to_string(),
            port: as_f64(s.get("port"), 587.0) as i64,
            secure: as_bool(s.get("secure"), false),
            user: as_string(s.get("user")).to_string(),
            pass: {
                let p = as_string(s.get("pass"));
                (!p.is_empty()).then(|| p.to_string())
            },
            from: email,
            from_name,
            configured: true,
            source: "setting",
        };
    }
    let (name, email) = split_from(&env("PLATFORM_MAIL_FROM").unwrap_or_default());
    SmtpEffective {
        host: String::new(),
        port: 587,
        secure: false,
        user: String::new(),
        pass: None,
        from: email,
        from_name: name,
        configured: false,
        source: "none",
    }
}

pub fn smtp_public(rows: &Rows, env: Env) -> Value {
    let s = smtp_effective(rows, env);
    json!({
        "host": s.host, "port": s.port, "secure": s.secure,
        "user": s.user, "from": s.from, "fromName": s.from_name,
        "configured": s.configured, "source": s.source,
    })
}

pub fn trial_view(rows: &Rows) -> Value {
    let t = row(rows, "trial_defaults");
    let slugs = match t.and_then(|m| m.get("trialAddOnSlugs")) {
        Some(Value::Array(items)) => Value::Array(
            items
                .iter()
                .filter(|v| v.as_str().is_some_and(|s| !s.trim().is_empty()))
                .cloned()
                .collect(),
        ),
        _ => Value::Array(Vec::new()),
    };
    let policy = match t.map(|m| as_string(m.get("trialEndPolicy"))) {
        Some("suspend_immediately") => "suspend_immediately",
        _ => "grace_then_suspend",
    };
    json!({
        "trialDays": num_or(t.and_then(|m| m.get("trialDays")), 14),
        "graceDays": num_or(t.and_then(|m| m.get("graceDays")), 7),
        "trialAddOnSlugs": slugs,
        "trialEndPolicy": policy,
        "requireEmailVerification": as_bool(t.and_then(|m| m.get("requireEmailVerification")), true),
        "requirePhoneVerification": as_bool(t.and_then(|m| m.get("requirePhoneVerification")), false),
    })
}

/// Stored number preserved exactly, else default.
fn num_or(v: Option<&Value>, default: i64) -> Value {
    match v {
        Some(n @ Value::Number(_)) => n.clone(),
        _ => json!(default),
    }
}

pub fn billing_view(rows: &Rows) -> Value {
    let b = row(rows, "billing_settings");
    let refund = obj(b.and_then(|m| m.get("refundPolicy")));
    let period = match refund.and_then(|m| m.get("periodDays")) {
        Some(v) if super::dto::int_value(v).is_some_and(|n| n >= 0) => v.clone(),
        _ => Value::Null,
    };
    json!({
        "minDepositBdt": num_or(b.and_then(|m| m.get("minDepositBdt")), 2000),
        "refundPolicy": {
            "enabled": as_bool(refund.and_then(|m| m.get("enabled")), false),
            "periodDays": period,
        },
        "posGraceOrders": num_or(b.and_then(|m| m.get("posGraceOrders")), 10),
    })
}

pub fn retention_view(rows: &Rows) -> Value {
    let months = row(rows, "retention_settings")
        .and_then(|m| m.get("platformMediaRetentionMonths"))
        .and_then(super::dto::int_value)
        .filter(|n| (1..=120).contains(n))
        .unwrap_or(12);
    json!({ "platformMediaRetentionMonths": months })
}

pub fn tax_view(rows: &Rows) -> Value {
    let t = row(rows, "tax");
    json!({
        "ratePercent": num_or(t.and_then(|m| m.get("ratePercent")), 0),
        "label": as_string(t.and_then(|m| m.get("label"))),
        "inclusive": as_bool(t.and_then(|m| m.get("inclusive")), false),
    })
}

pub fn branding_view(rows: &Rows) -> Value {
    let b = row(rows, "branding");
    let name = as_string(b.and_then(|m| m.get("platformName")));
    json!({
        "platformName": if name.is_empty() { "EcoMate" } else { name },
        "supportEmail": as_string(b.and_then(|m| m.get("supportEmail"))),
        "logoUrl": as_string(b.and_then(|m| m.get("logoUrl"))),
        "logoUrlLight": as_string(b.and_then(|m| m.get("logoUrlLight"))),
        "logoUrlDark": as_string(b.and_then(|m| m.get("logoUrlDark"))),
        "faviconUrl": as_string(b.and_then(|m| m.get("faviconUrl"))),
    })
}

pub fn maintenance_view(rows: &Rows) -> Value {
    let m = row(rows, "maintenance");
    json!({
        "enabled": as_bool(m.and_then(|x| x.get("enabled")), false),
        "message": as_string(m.and_then(|x| x.get("message"))),
    })
}

/// Stored landing + SEO env override (Node loadLanding).
pub fn landing_view(rows: &Rows, env: Env) -> Value {
    let l = row(rows, "landing");
    let locale = match l.map(|m| as_string(m.get("defaultLocale"))) {
        Some("bn") => "bn",
        _ => "en",
    };
    let stored = as_bool(l.and_then(|m| m.get("seoIndexingEnabled")), true);
    let env_raw = env_trim(env, "SEO_INDEXING_ENABLED").to_lowercase();
    let (enabled, source) = match env_raw.as_str() {
        "true" => (true, "env"),
        "false" => (false, "env"),
        _ => (stored, "setting"),
    };
    json!({
        "defaultLocale": locale,
        "seoIndexingEnabled": enabled,
        "seoIndexingSource": source,
    })
}

/// SaaS rate settings (saas_smtp / saas_sms share the shape).
pub fn saas_view(rows: &Rows, key: &str) -> Value {
    let (unit_default, unit_alt) = if key == "saas_smtp" {
        ("PER_EMAIL", "PER_1000")
    } else {
        ("PER_SMS", "PER_1000")
    };
    let s = row(rows, key);
    let expiry = obj(s.and_then(|m| m.get("expiry")));
    let unit = if as_string(s.and_then(|m| m.get("unit"))) == unit_alt {
        unit_alt
    } else {
        unit_default
    };
    let price = match s.and_then(|m| m.get("pricePerUnit")) {
        Some(n @ Value::Number(_)) if as_f64(Some(n), -1.0) >= 0.0 => n.clone(),
        _ => Value::Null,
    };
    let free = (as_f64(s.and_then(|m| m.get("freeAllowance")), 10.0).floor() as i64).clamp(0, 20);
    let low = (as_f64(s.and_then(|m| m.get("lowBalanceThreshold")), 10.0).floor() as i64).max(0);
    let mode = match expiry.map(|m| as_string(m.get("mode"))) {
        Some("FIXED_DAYS") => "FIXED_DAYS",
        Some("END_OF_PERIOD") => "END_OF_PERIOD",
        _ => "NONE",
    };
    let days = (as_f64(expiry.and_then(|m| m.get("days")), 90.0).floor() as i64).max(1);
    let warn = (as_f64(expiry.and_then(|m| m.get("warnDays")), 7.0).floor() as i64).max(0);
    json!({
        "unit": unit, "pricePerUnit": price, "freeAllowance": free,
        "lowBalanceThreshold": low,
        "expiry": { "mode": mode, "days": days, "warnDays": warn },
    })
}

/// Stored SMS gateway config (decrypted apiKey in memory only).
pub struct SmsStored {
    pub provider: Option<String>,
    pub api_key: Option<String>,
    pub username: Option<String>,
    pub sender_id: Option<String>,
    pub endpoint: Option<String>,
}

pub fn sms_stored(rows: &Rows) -> SmsStored {
    let s = row(rows, "sms_gateway");
    let pick = |k: &str| {
        let v = as_string(s.and_then(|m| m.get(k)));
        (!v.is_empty()).then(|| v.to_string())
    };
    let provider = pick("provider").filter(|p| super::dto::SMS_PROVIDERS.contains(&p.as_str()));
    SmsStored {
        provider,
        api_key: pick("apiKey"),
        username: pick("username"),
        sender_id: pick("senderId"),
        endpoint: pick("endpoint"),
    }
}

pub fn sms_configured(provider: Option<&str>, cfg: &SmsStored) -> bool {
    let has = |v: &Option<String>| v.as_deref().is_some_and(|s| !s.trim().is_empty());
    match provider {
        Some("mimsms") => has(&cfg.api_key) && has(&cfg.username) && has(&cfg.sender_id),
        Some("bulksmsbd") => has(&cfg.api_key) && has(&cfg.sender_id),
        Some("automas") => has(&cfg.api_key) && has(&cfg.sender_id) && has(&cfg.endpoint),
        _ => false,
    }
}

pub fn sms_public(rows: &Rows, env: Env) -> Value {
    let cfg = sms_stored(rows);
    let overrides: Vec<&str> = [
        ("provider", "SMS_PROVIDER"),
        ("apiKey", "SMS_API_KEY"),
        ("username", "SMS_USERNAME"),
        ("senderId", "SMS_SENDER_ID"),
        ("endpoint", "SMS_ENDPOINT"),
    ]
    .iter()
    .filter(|(_, var)| !env_trim(env, var).is_empty())
    .map(|(field, _)| *field)
    .collect();
    json!({
        "provider": cfg.provider,
        "hasApiKey": cfg.api_key.as_deref().is_some_and(|s| !s.trim().is_empty()),
        "hasUsername": cfg.username.as_deref().is_some_and(|s| !s.trim().is_empty()),
        "senderId": cfg.sender_id,
        "endpoint": cfg.endpoint,
        "configured": sms_configured(cfg.provider.as_deref(), &cfg),
        "envOverrides": overrides,
    })
}

/// Central auth host `auth.<appDomain ?? primaryDomain>` from the
/// stored domains row merged over env bootstrap (Node
/// DomainConfigService derivation, minimal slice).
pub fn domain_parts(rows: &Rows, env: Env) -> (String, String, String) {
    // (primaryDomain, appDomain or "", landingUrl)
    let stored = row(rows, "domains");
    let norm = |s: &str| {
        let h = s
            .trim()
            .to_lowercase()
            .trim_start_matches("https://")
            .trim_start_matches("http://")
            .split('/')
            .next()
            .unwrap_or("")
            .to_string();
        h.strip_prefix("www.").unwrap_or(&h).to_string()
    };
    let valid = |h: &str| {
        h.contains('.')
            && h.split('.').all(|l| {
                !l.is_empty()
                    && l.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                    && !l.starts_with('-')
                    && !l.ends_with('-')
            })
    };
    let env_primary = norm(&env_trim(env, "SAAS_PRIMARY_DOMAIN"));
    let mut primary = env_primary;
    if let Some(p) = stored.map(|m| norm(as_string(m.get("primaryDomain"))))
        && !p.is_empty()
    {
        primary = p;
    }
    let env_app = norm(&env_trim(env, "SAAS_APP_DOMAIN"));
    let mut app = if valid(&env_app) {
        env_app
    } else {
        String::new()
    };
    if let Some(m) = stored {
        let stored_app = norm(as_string(m.get("appDomain")));
        app = if valid(&stored_app) {
            stored_app
        } else {
            String::new()
        };
    }
    let landing_host = {
        let env_host = norm(&env_trim(env, "PLATFORM_LANDING_HOST"));
        if valid(&env_host) {
            env_host
        } else if primary.is_empty() {
            String::new()
        } else {
            format!("www.{primary}")
        }
    };
    let stored_url = stored.map(|m| as_string(m.get("landingUrl")).trim().to_string());
    let landing_url = match stored_url {
        Some(u) if is_https_url(&u) || u.starts_with("http://") => {
            u.trim_end_matches('/').to_string()
        }
        _ => {
            let env_url = env_trim(env, "PLATFORM_LANDING_URL");
            if stored.is_none() && (is_https_url(&env_url) || env_url.starts_with("http://")) {
                env_url.trim_end_matches('/').to_string()
            } else if landing_host.is_empty() {
                String::new()
            } else {
                format!("https://{landing_host}")
            }
        }
    };
    (primary, app, landing_url)
}

pub fn central_auth_host(rows: &Rows, env: Env) -> String {
    let (primary, app, _) = domain_parts(rows, env);
    let base = if app.is_empty() { primary } else { app };
    if base.is_empty() {
        String::new()
    } else {
        format!("auth.{base}")
    }
}

/// Domains section for getAll: effective domain config (same
/// derivation as GET /api/domains/config). Node getAll() has no
/// `domains` key in the evidence copy, but the console shell
/// reads settings.domains.* — an absent section is an undefined
/// dereference crash, an extra section is harmless. appDomain /
/// fallbackDomain are explicit nulls here (never absent).
pub fn domains_view(rows: &Rows) -> Value {
    let mut cfg = crate::domains::config::load(rows.get("domains"));
    if let Some(map) = cfg.as_object_mut() {
        map.entry("appDomain".to_string()).or_insert(Value::Null);
        map.entry("fallbackDomain".to_string())
            .or_insert(Value::Null);
        if !matches!(map.get("baseDomains"), Some(Value::Array(_))) {
            map.insert("baseDomains".into(), Value::Array(Vec::new()));
        }
        if !matches!(map.get("platformHosts"), Some(Value::Object(_))) {
            map.insert("platformHosts".into(), json!({}));
        }
    }
    cfg
}

/// GET /api/settings — Node getAll() shape + domains section.
pub fn all_settings(rows: &Rows, env: Env) -> Value {
    json!({
        "domains": domains_view(rows),
        "smtp": smtp_public(rows, env),
        "trial": trial_view(rows),
        "tax": tax_view(rows),
        "branding": branding_view(rows),
        "maintenance": maintenance_view(rows),
        "landing": landing_view(rows, env),
        "saasSmtp": saas_view(rows, "saas_smtp"),
        "smsGateway": sms_public(rows, env),
        "saasSms": saas_view(rows, "saas_sms"),
        "oauth": super::apps::oauth_public(rows, env),
        "shopifyOAuth": super::apps::shopify_public(rows),
        "inboxChannelApps": super::apps::inbox_public(rows, env),
        "marketingAttributionApps": super::apps::marketing_public(rows, env),
        "adTracking": super::apps::ad_tracking_public(rows),
        "organizationLimit": super::apps::org_limit_view(rows),
        "billing": billing_view(rows),
        "retention": retention_view(rows),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn no_env(_: &str) -> Option<String> {
        None
    }

    #[test]
    fn defaults_and_secret_presence_only() {
        let mut rows = Rows::new();
        rows.insert(
            "oauth".into(),
            json!({"google": {"enabled": true, "clientId": "id", "clientSecret": "shh"}}),
        );
        rows.insert(
            "sms_gateway".into(),
            json!({"provider": "bulksmsbd", "apiKey": "k", "senderId": "S"}),
        );
        let all = all_settings(&rows, &no_env);
        assert_eq!(all["trial"]["trialDays"], 14);
        assert_eq!(all["billing"]["minDepositBdt"], 2000);
        assert_eq!(all["oauth"]["providers"]["google"]["configured"], true);
        assert_eq!(all["smsGateway"]["configured"], true);
        let text = all.to_string();
        assert!(!text.contains("shh"));
        assert_eq!(all["adTracking"]["tiktok"]["eventName"], "SubmitForm");
        assert_eq!(all["organizationLimit"]["limit"], 5);
        assert!(all["domains"]["primaryDomain"].is_string());
        assert!(all["domains"]["baseDomains"].is_array());
        assert!(all["domains"]["platformHosts"].is_object());
        assert!(all["domains"].get("appDomain").is_some());
    }

    #[test]
    fn split_from_legacy() {
        assert_eq!(
            split_from("\"EcoMate\" <a@b.co>"),
            ("EcoMate".into(), "a@b.co".into())
        );
        assert_eq!(split_from("a@b.co"), (String::new(), "a@b.co".into()));
    }
}
