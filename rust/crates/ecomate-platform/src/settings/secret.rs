//! Secret field encryption at rest (Node EncryptionService +
//! SettingsService.store/read*Stored): AES-256-GCM, stored
//! `enc:v1:<ivHex>:<tagHex>:<cipherHex>`, key from
//! APP_ENCRYPTION_KEY else LICENSE_ENCRYPTION_KEY, fail closed.
//! The cipher body is ecomate-integrations AppCipher (same Node
//! format without the platform prefix, added/stripped here).
//! Plaintext secrets exist only in memory inside this module;
//! they are never returned, logged, or put in audit payloads
//! (the platform audit sink sees purpose/operator only).

use ecomate_integrations::seams::AppCipher;
use serde_json::{Map, Value};

use super::dto::{AD_PLATFORMS, secret_fields};
use crate::error::ApiError;
use ecomate_core::error::HttpError;

const PREFIX: &str = "enc:v1:";

/// Configured cipher, or None when the key is absent/invalid
/// (Node isConfigured()). Callers fail closed on writes that
/// would store a secret and on reads of undecryptable rows.
pub fn cipher() -> Option<AppCipher> {
    AppCipher::from_env().ok()
}

fn is_encrypted(v: &str) -> bool {
    v.starts_with(PREFIX)
}

/// (section, field) pairs for a key, ad_tracking expanded.
fn fields(key: &str) -> Vec<(String, &'static str)> {
    if key == "ad_tracking" {
        return AD_PLATFORMS
            .iter()
            .map(|(p, _)| (p.to_string(), "accessToken"))
            .collect();
    }
    secret_fields(key)
        .iter()
        .map(|(s, f)| (s.to_string(), *f))
        .collect()
}

fn get_mut<'a>(
    root: &'a mut Map<String, Value>,
    section: &str,
) -> Option<&'a mut Map<String, Value>> {
    if section.is_empty() {
        return Some(root);
    }
    root.get_mut(section).and_then(Value::as_object_mut)
}

/// Decrypt secret fields of a stored row in place (plaintext in
/// memory only). Node fail-closed semantics per key: an
/// undecryptable secret disables its section (smtp host cleared,
/// sms provider cleared, oauth/shopify/inbox/marketing section
/// disabled, ad token dropped) and is never exposed. Legacy
/// plaintext rows pass through; the next write re-encrypts them
/// (Node lazily migrates at boot — here migration happens on the
/// next operator write, reads stay read-only).
pub fn decrypt_row(key: &str, value: &mut Value, cipher: Option<&AppCipher>) {
    let Some(root) = value.as_object_mut() else {
        return;
    };
    for (section, field) in fields(key) {
        let Some(map) = get_mut(root, &section) else {
            continue;
        };
        let Some(raw) = map.get(field).and_then(Value::as_str).map(str::to_string) else {
            continue;
        };
        if raw.is_empty() || !is_encrypted(&raw) {
            continue;
        }
        let plain = cipher.and_then(|c| c.decrypt(raw.strip_prefix(PREFIX).unwrap_or(&raw)).ok());
        match plain {
            Some(p) => {
                map.insert(field.to_string(), Value::String(p));
            }
            None => {
                tracing::error!(
                    setting = key,
                    section = %section,
                    "stored secret cannot be decrypted (APP_ENCRYPTION_KEY missing or rotated); section disabled until re-entered"
                );
                map.remove(field);
                match key {
                    "smtp" => {
                        map.insert("host".into(), Value::String(String::new()));
                    }
                    "sms_gateway" => {
                        map.insert("provider".into(), Value::Null);
                    }
                    "ad_tracking" => {}
                    _ => {
                        map.insert("enabled".into(), Value::Bool(false));
                    }
                }
            }
        }
    }
}

/// Encrypt secret fields before storage. Already-encrypted values
/// are left alone (Node store()). A plaintext secret with no
/// configured key is a loud 500, never a plaintext write.
pub fn encrypt_row(
    key: &str,
    value: &mut Value,
    cipher: Option<&AppCipher>,
) -> Result<(), ApiError> {
    let Some(root) = value.as_object_mut() else {
        return Ok(());
    };
    for (section, field) in fields(key) {
        let Some(map) = get_mut(root, &section) else {
            continue;
        };
        let Some(raw) = map.get(field).and_then(Value::as_str).map(str::to_string) else {
            continue;
        };
        if raw.is_empty() || is_encrypted(&raw) {
            continue;
        }
        let Some(c) = cipher else {
            return Err(ApiError(HttpError::new(
                500,
                "APP_ENCRYPTION_KEY is not set. It protects stored platform secrets at rest, and has no safe default. Generate one with `openssl rand -hex 32` and set it in the environment.",
            )));
        };
        let sealed = c
            .encrypt(&raw)
            .map_err(|_| ApiError(HttpError::internal()))?;
        map.insert(
            field.to_string(),
            Value::String(format!("{PREFIX}{sealed}")),
        );
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use serde_json::json;

    fn test_cipher() -> AppCipher {
        AppCipher::from_hex(&"ab".repeat(32)).unwrap()
    }

    #[test]
    fn round_trip_and_prefix() {
        let c = test_cipher();
        let mut v = json!({"host": "h", "pass": "s3cret"});
        encrypt_row("smtp", &mut v, Some(&c)).unwrap();
        let stored = v["pass"].as_str().unwrap().to_string();
        assert!(stored.starts_with("enc:v1:"));
        assert!(!stored.contains("s3cret"));
        decrypt_row("smtp", &mut v, Some(&c));
        assert_eq!(v["pass"], "s3cret");
    }

    #[test]
    fn undecryptable_fails_closed() {
        let mut v = json!({"host": "h", "pass": "enc:v1:00:00:00"});
        decrypt_row("smtp", &mut v, None);
        assert_eq!(v["host"], "");
        assert!(v.get("pass").is_none());
        let mut o = json!({"google": {"enabled": true, "clientSecret": "enc:v1:00:00:00"}});
        decrypt_row("oauth", &mut o, None);
        assert_eq!(o["google"]["enabled"], false);
        assert!(o["google"].get("clientSecret").is_none());
    }

    #[test]
    fn plaintext_write_without_key_refused() {
        let mut v = json!({"provider": "mimsms", "apiKey": "k"});
        assert!(encrypt_row("sms_gateway", &mut v, None).is_err());
    }
}
