//! Cookie issuance/parsing: host-only, SameSite=Lax, HttpOnly, Secure,
//! `__Secure-better-auth.*` names (AUTH-DESIGN §4).

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as BASE64URL_NOPAD;
use serde_json::{Value, json};

use crate::config::COOKIE_CACHE_MAX_AGE_SECS;
use crate::formats::{
    FormatError, cookie_cache_signature, sign_cookie_value, verify_cookie_cache_signature,
    verify_signed_cookie_value,
};
use crate::model::{SessionRow, UserRow, iso_ms};

/// Session token cookie name (secure prefix).
pub const SESSION_COOKIE: &str = "__Secure-better-auth.session_token";
/// cookieCache cookie name.
pub const SESSION_DATA_COOKIE: &str = "__Secure-better-auth.session_data";
/// Two-factor challenge cookie.
pub const TWO_FACTOR_COOKIE: &str = "__Secure-better-auth.two_factor";
/// Trust-device cookie (plugin constant, no prefix in EcoMate hook).
pub const TRUST_DEVICE_COOKIE: &str = "trust_device";
/// Dont-remember cookie (signed inner value "true").
pub const DONT_REMEMBER_COOKIE: &str = "__Secure-better-auth.dont_remember";
/// OAuth state cookie (BA createAuthCookie("state"), signed, 300 s).
pub const STATE_COOKIE: &str = "__Secure-better-auth.state";
/// Admin-session cookie (impersonation consume, signed).
pub const ADMIN_SESSION_COOKIE: &str = "__Secure-better-auth.admin_session";

/// Signed cookie value as it appears on the wire (`value.signature`,
/// percent-encoded) — app-exchange returns this, never the raw token.
pub fn signed_cookie_wire_value(value: &str, secret: &str) -> Result<String, FormatError> {
    Ok(percent_encode(&sign_cookie_value(value, secret)?))
}

fn percent_encode(s: &str) -> String {
    // encodeURIComponent: unreserved A-Za-z0-9 - _ . ! ~ * ' ( )
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16)
        {
            out.push(v);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn set_cookie(name: &str, value: &str, max_age: i64) -> String {
    format!("{name}={value}; Max-Age={max_age}; Path=/; HttpOnly; Secure; SameSite=Lax")
}

/// Session cookie (no Max-Age) — BA dontRememberMe attributes.
fn set_session_cookie(name: &str, value: &str) -> String {
    format!("{name}={value}; Path=/; HttpOnly; Secure; SameSite=Lax")
}

/// Session-token Set-Cookie without Max-Age (dontRememberMe).
pub fn session_cookie_no_max_age(token: &str, secret: &str) -> Result<String, FormatError> {
    let signed = sign_cookie_value(token, secret)?;
    Ok(set_session_cookie(SESSION_COOKIE, &percent_encode(&signed)))
}

/// Signed generic session cookie (dont_remember="true").
pub fn signed_session_cookie(name: &str, value: &str, secret: &str) -> Result<String, FormatError> {
    let signed = sign_cookie_value(value, secret)?;
    Ok(set_session_cookie(name, &percent_encode(&signed)))
}

/// Extract a signed cookie's inner value by name suffix.
pub fn signed_cookie_value(header: &str, name_suffix: &str, secret: &str) -> Option<String> {
    for (name, value) in parse_cookies(header) {
        if name.ends_with(name_suffix) {
            return verify_signed_cookie_value(&value, secret).ok();
        }
    }
    None
}

/// Session token Set-Cookie (signed, percent-encoded).
pub fn session_cookie(token: &str, secret: &str, max_age: i64) -> Result<String, FormatError> {
    let signed = sign_cookie_value(token, secret)?;
    Ok(set_cookie(
        SESSION_COOKIE,
        &percent_encode(&signed),
        max_age,
    ))
}

/// Expired-cookie clearing header.
pub fn clear_cookie(name: &str) -> String {
    set_cookie(name, "", 0)
}

/// cookieCache compact Set-Cookie. sessionData insertion order
/// `{session,user,updatedAt,version}` — serde_json preserve_order is
/// NOT assumed; the JSON is built as a string in exact order.
pub fn session_data_cookie(
    session: &SessionRow,
    user: &UserRow,
    secret: &str,
    now_ms: i64,
) -> Result<String, FormatError> {
    session_data_cookie_inner(session, user, secret, now_ms, true)
}

/// cookieCache cookie without Max-Age (dontRememberMe).
pub fn session_data_cookie_no_max_age(
    session: &SessionRow,
    user: &UserRow,
    secret: &str,
    now_ms: i64,
) -> Result<String, FormatError> {
    session_data_cookie_inner(session, user, secret, now_ms, false)
}

fn session_data_cookie_inner(
    session: &SessionRow,
    user: &UserRow,
    secret: &str,
    now_ms: i64,
    max_age: bool,
) -> Result<String, FormatError> {
    let expires_at = now_ms + COOKIE_CACHE_MAX_AGE_SECS * 1000;
    let session_data = format!(
        "{{\"session\":{},\"user\":{},\"updatedAt\":{},\"version\":\"1\"}}",
        session.to_json(),
        user.to_json(),
        now_ms
    );
    let sign_input = format!(
        "{{\"session\":{},\"user\":{},\"updatedAt\":{},\"version\":\"1\",\"expiresAt\":{}}}",
        session.to_json(),
        user.to_json(),
        now_ms,
        expires_at
    );
    let signature = cookie_cache_signature(&sign_input, secret)?;
    let payload = format!(
        "{{\"session\":{session_data},\"expiresAt\":{expires_at},\"signature\":\"{signature}\"}}"
    );
    let encoded = BASE64URL_NOPAD.encode(payload.as_bytes());
    if max_age {
        Ok(set_cookie(
            SESSION_DATA_COOKIE,
            &encoded,
            COOKIE_CACHE_MAX_AGE_SECS,
        ))
    } else {
        Ok(set_session_cookie(SESSION_DATA_COOKIE, &encoded))
    }
}

/// Parsed cookieCache payload.
pub struct CookieCache {
    /// sessionData.session JSON
    pub session: Value,
    /// sessionData.user JSON
    pub user: Value,
}

/// Verify + parse cookieCache compact value. Key order in the stored
/// JSON is preserved by re-serializing from the raw string segments:
/// signature input is rebuilt from the raw `session` object text.
pub fn parse_session_data_cookie(
    raw: &str,
    secret: &str,
    now_ms: i64,
) -> Result<Option<CookieCache>, FormatError> {
    let decoded = BASE64URL_NOPAD
        .decode(raw.trim())
        .map_err(|_| FormatError::InvalidEncoding)?;
    let text = String::from_utf8(decoded).map_err(|_| FormatError::NotUtf8)?;
    let outer: Value = serde_json::from_str(&text).map_err(|_| FormatError::InvalidEncoding)?;
    let expires_at = outer
        .get("expiresAt")
        .and_then(Value::as_i64)
        .ok_or(FormatError::InvalidEncoding)?;
    if expires_at <= now_ms {
        return Ok(None);
    }
    let signature = outer
        .get("signature")
        .and_then(Value::as_str)
        .ok_or(FormatError::InvalidEncoding)?;
    // Rebuild sign input from raw session-object text to keep JS
    // insertion order bit-exact: {"session":<raw>,"expiresAt":N}
    // payload is {"session":<sessionData>,"expiresAt":N,"signature":"…"}
    let raw_session = extract_raw_session(&text).ok_or(FormatError::InvalidEncoding)?;
    // sign input = {...sessionData, expiresAt}: sessionData text with
    // expiresAt appended before closing brace.
    let inner = raw_session.trim_end_matches('}');
    let sign_input = format!("{inner},\"expiresAt\":{expires_at}}}");
    if !verify_cookie_cache_signature(&sign_input, signature, secret)? {
        return Err(FormatError::SignatureMismatch);
    }
    let data = outer.get("session").ok_or(FormatError::InvalidEncoding)?;
    Ok(Some(CookieCache {
        session: data.get("session").cloned().unwrap_or(Value::Null),
        user: data.get("user").cloned().unwrap_or(Value::Null),
    }))
}

fn extract_raw_session(text: &str) -> Option<&str> {
    let start = text.find("\"session\":")? + "\"session\":".len();
    let rest = &text[start..];
    // sessionData object ends where ,"expiresAt": begins at depth 1.
    let mut depth = 0i32;
    let mut in_str = false;
    let mut escaped = false;
    for (i, c) in rest.char_indices() {
        if in_str {
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                in_str = false;
            }
            continue;
        }
        match c {
            '"' => in_str = true,
            '{' | '[' => depth += 1,
            '}' | ']' => {
                depth -= 1;
                if depth == 0 {
                    return Some(&rest[..=i]);
                }
            }
            _ => {}
        }
    }
    None
}

/// Parse a Cookie header into (name, percent-decoded value) pairs.
pub fn parse_cookies(header: &str) -> Vec<(String, String)> {
    header
        .split(';')
        .filter_map(|part| {
            let (name, value) = part.trim().split_once('=')?;
            Some((name.trim().to_string(), percent_decode(value.trim())))
        })
        .collect()
}

/// Extract + verify the session token from a Cookie header. Accepts
/// `__Secure-` prefixed and bare names (server.ts endsWith match).
pub fn session_token_from_cookies(header: &str, secret: &str) -> Option<String> {
    for (name, value) in parse_cookies(header) {
        if name.ends_with("better-auth.session_token") {
            return verify_signed_cookie_value(&value, secret).ok();
        }
    }
    None
}

/// Raw session_data cookie value (chunked .0/.1 joined when present).
pub fn session_data_from_cookies(header: &str) -> Option<String> {
    let cookies = parse_cookies(header);
    for (name, value) in &cookies {
        if name.ends_with("better-auth.session_data") {
            return Some(value.clone());
        }
    }
    let mut chunks: Vec<(usize, String)> = cookies
        .iter()
        .filter_map(|(name, value)| {
            let idx = name
                .strip_suffix(|c: char| c.is_ascii_digit())
                .and_then(|_| name.rsplit('.').next())
                .and_then(|n| n.parse::<usize>().ok())?;
            if name.contains("better-auth.session_data.") {
                Some((idx, value.clone()))
            } else {
                None
            }
        })
        .collect();
    if chunks.is_empty() {
        return None;
    }
    chunks.sort_by_key(|(i, _)| *i);
    Some(chunks.into_iter().map(|(_, v)| v).collect())
}

/// Signed generic cookie (two_factor challenge / trust_device).
pub fn signed_cookie(
    name: &str,
    value: &str,
    secret: &str,
    max_age: i64,
) -> Result<String, FormatError> {
    let signed = sign_cookie_value(value, secret)?;
    Ok(set_cookie(name, &percent_encode(&signed), max_age))
}

/// get-session JSON body from rows.
pub fn session_user_json(session: &SessionRow, user: &UserRow) -> Value {
    json!({ "session": session.to_json(), "user": user.to_json() })
}

/// Freshness gate: session created within freshAge.
pub fn is_fresh(session: &SessionRow, now: time::OffsetDateTime) -> bool {
    (now - session.created_at).whole_seconds() < crate::config::SESSION_UPDATE_AGE_SECS
}

/// ISO helper re-export for handlers.
pub fn iso(t: time::OffsetDateTime) -> String {
    iso_ms(t)
}
