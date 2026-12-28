//! Slice B port: Shopify app domain logic, faithful to the Node sources
//! `app/lib/{config,events,guards,attribution,thankyou,districts}.mjs`.
//!
//! Everything is `serde_json::Value`-based: JS objects become JSON objects,
//! JS `undefined` object fields are OMITTED (as `JSON.stringify` drops them),
//! JS `null` stays `Value::Null`, and JS `throw` becomes `Err(String)` with
//! the same message. Optional JS arguments are `Option<&Value>` (`None` =
//! `undefined`). Dependencies: serde / serde_json / sha2 only.
//!
//! Private helpers reproduce the two cross-module dependencies these files
//! import (`settings.mjs`: normalizeSettings/publicSettings/
//! trackingEffective with default env; `phone.mjs`: normalizeBdPhone/
//! phoneVariants) so the module is self-contained; if those slices land as
//! their own modules, delete the duplicates and call theirs.
//!
//! Known approximations (see also per-function notes): JS `Date.parse`
//! accepts far more formats than the ISO-8601 subset parsed here; `new URL`
//! normalisation is approximated; string slicing is by UTF-16 code unit
//! like JS, but a lone surrogate at the cut becomes U+FFFD instead of a
//! lone surrogate; object key ORDER in returned `Value`s follows
//! serde_json's map (sorted unless `preserve_order` is enabled) — the two
//! places that emit JSON *strings* (`pixel_settings`, the cart-attribution
//! blob) build them manually in JS insertion order.

use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::time::{SystemTime, UNIX_EPOCH};

// ---------------------------------------------------------------------------
// JS semantics helpers
// ---------------------------------------------------------------------------

/// `obj[key]` where a missing key / non-object is JS `undefined` (`None`).
fn get<'a>(v: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    v.and_then(|v| v.as_object()).and_then(|o| o.get(key))
}

/// JS `typeof v === 'object' && v !== null` (arrays included).
fn is_js_object(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::Object(_)) | Some(Value::Array(_)))
}

/// JS truthiness.
fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

/// JS `a ?? b`: `a` unless null/undefined.
fn nullish<'a>(a: Option<&'a Value>, b: Option<&'a Value>) -> Option<&'a Value> {
    match a {
        Some(Value::Null) | None => b,
        some => some,
    }
}

/// JS `Number(v)`; `None` is `undefined` -> NaN.
fn js_number(v: Option<&Value>) -> f64 {
    match v {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => parse_js_number_str(s),
        Some(Value::Array(a)) => {
            // Number([]) = 0, Number([x]) = Number(String(x)), else NaN.
            match a.len() {
                0 => 0.0,
                1 => parse_js_number_str(&js_string(a.first())),
                _ => f64::NAN,
            }
        }
        Some(Value::Object(_)) => f64::NAN,
    }
}

fn parse_js_number_str(s: &str) -> f64 {
    let t = s.trim();
    if t.is_empty() {
        return 0.0;
    }
    match t {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    // 0x / 0b / 0o integer literals (no sign allowed by Number()).
    for (prefix, radix) in [
        ("0x", 16u32),
        ("0X", 16),
        ("0b", 2),
        ("0B", 2),
        ("0o", 8),
        ("0O", 8),
    ] {
        if let Some(rest) = t.strip_prefix(prefix) {
            if rest.is_empty() {
                return f64::NAN;
            }
            return i64::from_str_radix(rest, radix).map_or(f64::NAN, |n| n as f64);
        }
    }
    // Rust's parser accepts "inf"/"NaN"/underscores? No underscores; but it
    // does accept "inf" — JS does not. Reject anything with letters other
    // than a single exponent marker by pre-validating the shape.
    if !valid_js_decimal(t) {
        return f64::NAN;
    }
    t.parse::<f64>().unwrap_or(f64::NAN)
}

fn valid_js_decimal(t: &str) -> bool {
    let b = t.as_bytes();
    let mut i = 0;
    if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
        i += 1;
    }
    let mut digits = 0;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
        digits += 1;
    }
    if i < b.len() && b[i] == b'.' {
        i += 1;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
            digits += 1;
        }
    }
    if digits == 0 {
        return false;
    }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        i += 1;
        if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
            i += 1;
        }
        let mut exp_digits = 0;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
            exp_digits += 1;
        }
        if exp_digits == 0 {
            return false;
        }
    }
    i == b.len()
}

/// JS `String(v)`; `None` is `undefined`.
fn js_string(v: Option<&Value>) -> String {
    match v {
        None => "undefined".to_string(),
        Some(Value::Null) => "null".to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => n.as_f64().map_or_else(|| n.to_string(), js_num_string),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a
            .iter()
            .map(|el| match el {
                Value::Null => String::new(),
                other => js_string(Some(other)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_string(),
    }
}

/// JS `String(number)`: integers plain, exponent form outside [1e-6, 1e21).
fn js_num_string(n: f64) -> String {
    if n.is_nan() {
        return "NaN".to_string();
    }
    if n.is_infinite() {
        return if n > 0.0 { "Infinity" } else { "-Infinity" }.to_string();
    }
    if n == 0.0 {
        return "0".to_string(); // String(-0) === "0"
    }
    let a = n.abs();
    if (1e-6..1e21).contains(&a) {
        if n.fract() == 0.0 {
            format!("{n:.0}")
        } else {
            // Rust Display is shortest-round-trip like JS for this range.
            let s = format!("{n}");
            s
        }
    } else {
        // JS: 1e+21, 1.5e-7 (no leading zero in exponent, sign always).
        let s = format!("{n:e}"); // e.g. "1e21", "1.5e-7"
        match s.split_once('e') {
            Some((mantissa, exp)) => {
                let exp: i64 = exp.parse().unwrap_or(0);
                format!(
                    "{mantissa}e{}{}",
                    if exp < 0 { "-" } else { "+" },
                    exp.abs()
                )
            }
            None => s,
        }
    }
}

/// JSON number for an f64 the way JS would serialise it: integral values
/// become integers (1100, not 1100.0); non-finite becomes null (as
/// `JSON.stringify` emits for Infinity/NaN).
fn num(n: f64) -> Value {
    if !n.is_finite() {
        return Value::Null;
    }
    if n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_992.0 {
        json!(n as i64)
    } else {
        serde_json::Number::from_f64(n).map_or(Value::Null, Value::Number)
    }
}

/// JS `str.slice(0, n)` — UTF-16 code units.
fn slice_units(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

/// Build a JSON object omitting `None` (JS `undefined`) fields.
fn obj(fields: Vec<(&str, Option<Value>)>) -> Value {
    let mut map = Map::new();
    for (k, v) in fields {
        if let Some(v) = v {
            map.insert(k.to_string(), v);
        }
    }
    Value::Object(map)
}

fn some(v: Value) -> Option<Value> {
    Some(v)
}

/// `JSON.stringify` of one value (for hand-ordered JSON strings).
fn stringify(v: &Value) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| "null".to_string())
}

/// Ordered JSON object string: `None` fields omitted (JS undefined).
fn stringify_obj(fields: Vec<(&str, Option<Value>)>) -> String {
    let mut parts = Vec::new();
    for (k, v) in fields {
        if let Some(v) = v {
            parts.push(format!("{}:{}", stringify(&json!(k)), stringify(&v)));
        }
    }
    format!("{{{}}}", parts.join(","))
}

// ---------------------------------------------------------------------------
// Time (no chrono): epoch <-> ISO-8601 UTC
// ---------------------------------------------------------------------------

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

/// Days from civil date (Howard Hinnant's algorithm).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// `new Date(ms).toISOString()` -> `YYYY-MM-DDTHH:MM:SS.mmmZ`.
fn iso_from_ms(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    let (y, mo, d) = civil_from_days(days);
    let (h, mi, s, milli) = (
        rem / 3_600_000,
        (rem % 3_600_000) / 60_000,
        (rem % 60_000) / 1000,
        rem % 1000,
    );
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}.{milli:03}Z")
}

/// `Date.parse` for the ISO-8601 subset EcoMate/Shopify emit:
/// `YYYY-MM-DD[THH:MM[:SS[.fff]]][Z|±HH:MM|±HHMM|±HH]`. Date-only is UTC
/// midnight (JS semantics). Anything else -> NaN like an unparseable date.
fn date_parse_ms(s: &str) -> f64 {
    let bad = f64::NAN;
    let s = s.trim();
    let b = s.as_bytes();
    let digits = |from: usize, len: usize| -> Option<i64> {
        let part = s.get(from..from + len)?;
        if part.bytes().all(|c| c.is_ascii_digit()) {
            part.parse().ok()
        } else {
            None
        }
    };
    if b.len() < 10 || b.get(4) != Some(&b'-') || b.get(7) != Some(&b'-') {
        return bad;
    }
    let (Some(y), Some(mo), Some(d)) = (digits(0, 4), digits(5, 2), digits(8, 2)) else {
        return bad;
    };
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) {
        return bad;
    }
    let mut ms = days_from_civil(y, mo, d) * 86_400_000;
    if b.len() == 10 {
        return ms as f64;
    }
    if b.get(10) != Some(&b'T') && b.get(10) != Some(&b' ') {
        return bad;
    }
    let (Some(h), Some(mi)) = (digits(11, 2), digits(14, 2)) else {
        return bad;
    };
    if b.get(13) != Some(&b':') || h > 24 || mi > 59 {
        return bad;
    }
    ms += h * 3_600_000 + mi * 60_000;
    let mut i = 16;
    if b.get(i) == Some(&b':') {
        let Some(sec) = digits(i + 1, 2) else {
            return bad;
        };
        if sec > 60 {
            return bad;
        }
        ms += sec * 1000;
        i += 3;
        if b.get(i) == Some(&b'.') {
            let start = i + 1;
            let mut end = start;
            while end < b.len() && b[end].is_ascii_digit() {
                end += 1;
            }
            if end == start {
                return bad;
            }
            let frac = &s[start..end];
            let milli: i64 = format!("{frac:0<3}")
                .get(..3)
                .and_then(|p| p.parse().ok())
                .unwrap_or(0);
            ms += milli;
            i = end;
        }
    }
    match b.get(i) {
        None => ms as f64, // no offset: JS reads as local time; UTC assumed
        Some(b'Z') | Some(b'z') if i + 1 == b.len() => ms as f64,
        Some(sign @ (b'+' | b'-')) => {
            let rest = &s[i + 1..];
            let rest = rest.strip_suffix('Z').unwrap_or(rest);
            let (oh, om) = if let Some((hh, mm)) = rest.split_once(':') {
                (hh.parse::<i64>(), mm.parse::<i64>())
            } else if rest.len() == 4 {
                (
                    rest.get(..2).unwrap_or("").parse::<i64>(),
                    rest.get(2..).unwrap_or("").parse::<i64>(),
                )
            } else if rest.len() == 2 {
                (rest.parse::<i64>(), Ok(0))
            } else {
                return bad;
            };
            let (Ok(oh), Ok(om)) = (oh, om) else {
                return bad;
            };
            let offset = (oh * 60 + om) * 60_000;
            if *sign == b'+' {
                (ms - offset) as f64
            } else {
                (ms + offset) as f64
            }
        }
        _ => bad,
    }
}

// ---------------------------------------------------------------------------
// URL helpers (approximating WHATWG URL for the shapes used here)
// ---------------------------------------------------------------------------

struct ParsedUrl {
    scheme: String,
    host: String,
    port: Option<String>,
    path: String,
    query: Option<String>,
    fragment: Option<String>,
}

/// Parse `scheme://authority/path?query#fragment`. Returns None where
/// `new URL` would throw for the inputs these modules see (no scheme,
/// whitespace in scheme/authority, empty host for special schemes).
fn parse_url(s: &str) -> Option<ParsedUrl> {
    let (scheme, rest) = s.split_once("://")?;
    if scheme.is_empty()
        || !scheme
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic())
        || !scheme
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
    {
        return None;
    }
    let scheme = scheme.to_lowercase();
    // Authority ends at first /, ? or #.
    let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..auth_end];
    if authority.is_empty()
        || authority
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
    {
        return None;
    }
    // Strip userinfo.
    let hostport = authority.rsplit('@').next().unwrap_or(authority);
    let (host, port) = if let Some(stripped) = hostport.strip_prefix('[') {
        // IPv6 literal.
        let close = stripped.find(']')?;
        let host = format!("[{}]", &stripped[..close]);
        let port = stripped[close + 1..].strip_prefix(':').map(str::to_string);
        (host, port)
    } else if let Some((h, p)) = hostport.rsplit_once(':') {
        if p.is_empty() {
            (h.to_string(), None)
        } else if p.bytes().all(|c| c.is_ascii_digit()) {
            (h.to_string(), Some(p.to_string()))
        } else {
            return None;
        }
    } else {
        (hostport.to_string(), None)
    };
    if host.is_empty() {
        return None;
    }
    let tail = &rest[auth_end..];
    let (before_frag, fragment) = match tail.split_once('#') {
        Some((a, f)) => (a, Some(f.to_string())),
        None => (tail, None),
    };
    let (path, query) = match before_frag.split_once('?') {
        Some((p, q)) => (p.to_string(), Some(q.to_string())),
        None => (before_frag.to_string(), None),
    };
    Some(ParsedUrl {
        scheme,
        host: host.to_lowercase(),
        port,
        path,
        query,
        fragment,
    })
}

impl ParsedUrl {
    fn origin(&self) -> String {
        let default_port = match self.scheme.as_str() {
            "https" => Some("443"),
            "http" => Some("80"),
            _ => None,
        };
        match &self.port {
            Some(p) if Some(p.as_str()) != default_port => {
                format!("{}://{}:{}", self.scheme, self.host, p)
            }
            _ => format!("{}://{}", self.scheme, self.host),
        }
    }
    /// `u.toString()`: default port dropped, empty path becomes "/".
    fn to_string_normalized(&self) -> String {
        let default_port = match self.scheme.as_str() {
            "https" => Some("443"),
            "http" => Some("80"),
            _ => None,
        };
        let mut out = format!("{}://{}", self.scheme, self.host);
        if let Some(p) = &self.port {
            if Some(p.as_str()) != default_port {
                out.push(':');
                out.push_str(p);
            }
        }
        out.push_str(if self.path.is_empty() {
            "/"
        } else {
            &self.path
        });
        if let Some(q) = &self.query {
            out.push('?');
            out.push_str(q);
        }
        if let Some(f) = &self.fragment {
            out.push('#');
            out.push_str(f);
        }
        out
    }
    /// `u.searchParams.get(key)`: first match, form-decoded.
    fn search_param(&self, key: &str) -> Option<String> {
        let query = self.query.as_deref()?;
        for pair in query.split('&') {
            let (k, v) = match pair.split_once('=') {
                Some((k, v)) => (k, v),
                None => (pair, ""),
            };
            if form_decode(k) == key {
                return Some(form_decode(v));
            }
        }
        None
    }
}

fn hex_val(c: u8) -> Option<u8> {
    match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        b'A'..=b'F' => Some(c - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(s: &str, plus_as_space: bool) -> String {
    let b = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' if i + 2 < b.len() => match (hex_val(b[i + 1]), hex_val(b[i + 2])) {
                (Some(h), Some(l)) => {
                    out.push(h * 16 + l);
                    i += 3;
                }
                _ => {
                    out.push(b[i]);
                    i += 1;
                }
            },
            b'+' if plus_as_space => {
                out.push(b' ');
                i += 1;
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn form_decode(s: &str) -> String {
    percent_decode(s, true)
}

/// JS `encodeURIComponent`.
fn encode_uri_component(s: &str) -> String {
    let mut out = String::new();
    for &byte in s.as_bytes() {
        match byte {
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
            | b')' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// `URLSearchParams` serialisation (application/x-www-form-urlencoded).
fn form_encode(s: &str) -> String {
    let mut out = String::new();
    for &byte in s.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'*' | b'-' | b'.' | b'_' => {
                out.push(byte as char)
            }
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// sha256 hex (the phone-blocklist hash form; Node tests' `sha256Hex`).
pub fn sha256_hex(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

// ---------------------------------------------------------------------------
// phone.mjs (private dependency of guards.mjs — see module note)
// ---------------------------------------------------------------------------

fn ascii_digits(raw: &str) -> String {
    raw.chars()
        .map(|c| match c {
            '\u{09e6}'..='\u{09ef}' => char::from_digit(c as u32 - 0x09e6, 10).unwrap_or(c),
            '\u{0660}'..='\u{0669}' => char::from_digit(c as u32 - 0x0660, 10).unwrap_or(c),
            _ => c,
        })
        .collect()
}

fn clean_phone(raw: Option<&Value>) -> String {
    let s = match raw {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => js_num_string(n.as_f64().unwrap_or(f64::NAN)),
        _ => return String::new(),
    };
    let s: String = ascii_digits(&s)
        .chars()
        .filter(|c| !c.is_whitespace() && !matches!(c, '-' | '(' | ')'))
        .collect();
    if let Some(rest) = s.strip_prefix('+') {
        format!(
            "+{}",
            rest.chars()
                .filter(|c| c.is_ascii_digit())
                .collect::<String>()
        )
    } else {
        s.chars().filter(|c| c.is_ascii_digit()).collect()
    }
}

/// `normalizeBdPhone`: canonical `+8801XXXXXXXXX` or None.
fn normalize_bd_phone(raw: Option<&Value>) -> Option<String> {
    let cleaned = clean_phone(raw);
    let mut s = cleaned.strip_prefix('+').unwrap_or(&cleaned).to_string();
    if let Some(rest) = s.strip_prefix("00880") {
        s = format!("0{rest}");
    } else if let Some(rest) = s.strip_prefix("880") {
        s = format!("0{rest}");
    }
    let b = s.as_bytes();
    let valid = b.len() == 11
        && b[0] == b'0'
        && b[1] == b'1'
        && (b'3'..=b'9').contains(&b[2])
        && b.iter().all(|c| c.is_ascii_digit());
    if valid { Some(format!("+88{s}")) } else { None }
}

fn phone_variants(raw: Option<&Value>) -> Vec<String> {
    let Some(n) = normalize_bd_phone(raw) else {
        return Vec::new();
    };
    let local = format!("0{}", &n[4..]); // 01XXXXXXXXX
    let mut out: Vec<String> = Vec::new();
    for v in [
        n.clone(),
        n[1..].to_string(),
        local.clone(),
        local[1..].to_string(),
    ] {
        if !out.contains(&v) {
            out.push(v);
        }
    }
    out
}

// ---------------------------------------------------------------------------
// thankyou.mjs
// ---------------------------------------------------------------------------

const TY_MAX_TEXT: usize = 500;
const TY_MAX_UPSELLS: usize = 4;

fn ty_text(v: Option<&Value>, max: usize) -> String {
    match v {
        Some(Value::String(s)) => slice_units(s.trim(), max),
        _ => String::new(),
    }
}

/// `safeUrl`: https absolute URL (normalised like `URL.toString()`), or a
/// same-shop relative path (`/x`, not `//x`). Anything else: "".
pub fn safe_url(v: Option<&Value>) -> String {
    let s = ty_text(v, 1000);
    if s.is_empty() {
        return String::new();
    }
    if s.starts_with('/') && !s.starts_with("//") {
        return s;
    }
    match parse_url(&s) {
        Some(u) if u.scheme == "https" => u.to_string_normalized(),
        _ => String::new(),
    }
}

fn normalize_upsell(raw: Option<&Value>) -> Option<Value> {
    if !is_js_object(raw) {
        return None;
    }
    let title = ty_text(get(raw, "title"), 160);
    let url = safe_url(get(raw, "url"));
    if title.is_empty() || url.is_empty() {
        return None;
    }
    let price = js_number(get(raw, "price"));
    let compare = js_number(get(raw, "compareAtPrice"));
    let image = safe_url(get(raw, "imageUrl"));
    let variant = ty_text(get(raw, "variantId"), 64);
    Some(obj(vec![
        ("title", some(json!(title))),
        ("url", some(json!(url))),
        (
            "price",
            some(if price.is_finite() && price > 0.0 {
                num(price)
            } else {
                Value::Null
            }),
        ),
        (
            "compareAtPrice",
            some(if compare > 0.0 {
                num(compare)
            } else {
                Value::Null
            }),
        ),
        (
            "imageUrl",
            some(if image.is_empty() {
                Value::Null
            } else {
                json!(image)
            }),
        ),
        (
            "variantId",
            some(if variant.is_empty() {
                Value::Null
            } else {
                json!(variant)
            }),
        ),
    ]))
}

fn valid_support_email(s: &str) -> bool {
    // /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    if s.chars().any(|c| c.is_whitespace()) {
        return false;
    }
    let Some((local, domain)) = s.split_once('@') else {
        return false;
    };
    if local.is_empty() || domain.contains('@') {
        return false;
    }
    match domain.rsplit_once('.') {
        Some((before, after)) => !before.is_empty() && !after.is_empty(),
        None => false,
    }
}

/// `normalizeThankYouConfig(raw)`.
pub fn normalize_thank_you_config(raw: Option<&Value>) -> Value {
    let r = if is_js_object(raw) { raw } else { None };
    let upsell_src = match get(r, "upsells") {
        Some(Value::Array(a)) => Some(a.clone()),
        _ => match get(r, "upsellProducts") {
            Some(Value::Array(a)) => Some(a.clone()),
            _ => None,
        },
    };
    let upsells: Vec<Value> = upsell_src
        .unwrap_or_default()
        .iter()
        .filter_map(|u| normalize_upsell(Some(u)))
        .take(TY_MAX_UPSELLS)
        .collect();
    let tracking_template = ty_text(
        nullish(get(r, "trackingUrlTemplate"), get(r, "trackingUrl")),
        1000,
    );
    let probe = tracking_template
        .replace("{order}", "x")
        .replace("{confirmation}", "x")
        .replace("{shop}", "x");
    let tracking_ok = probe.len() > "https://".len()
        && probe
            .get(..8)
            .is_some_and(|p| p.eq_ignore_ascii_case("https://"))
        && !probe[8..].chars().any(|c| c.is_whitespace());
    let cod_message = ty_text(get(r, "codMessage"), TY_MAX_TEXT);
    let cod_reminder = ty_text(get(r, "codReminder"), TY_MAX_TEXT);
    let email = ty_text(get(r, "supportEmail"), 160);
    let tracking_label = ty_text(get(r, "trackingLabel"), 80);
    let upsell_heading = ty_text(get(r, "upsellHeading"), 120);
    obj(vec![
        (
            "enabled",
            some(json!(get(r, "enabled") != Some(&json!(false)))),
        ),
        ("heading", some(json!(ty_text(get(r, "heading"), 120)))),
        (
            "showCodAmount",
            some(json!(get(r, "showCodAmount") != Some(&json!(false)))),
        ),
        (
            "codMessage",
            some(json!(if cod_message.is_empty() {
                "Please keep {amount} {currency} ready — pay in cash when your order is delivered."
                    .to_string()
            } else {
                cod_message
            })),
        ),
        (
            "codReminder",
            some(json!(if cod_reminder.is_empty() {
                "Cash on delivery: please keep the order amount ready for the delivery agent."
                    .to_string()
            } else {
                cod_reminder
            })),
        ),
        (
            "manualPaymentIsCod",
            some(json!(get(r, "manualPaymentIsCod") != Some(&json!(false)))),
        ),
        (
            "deliveryGuidance",
            some(json!(ty_text(
                nullish(get(r, "deliveryGuidance"), get(r, "deliveryMessage")),
                TY_MAX_TEXT
            ))),
        ),
        (
            "supportPhone",
            some(json!(ty_text(get(r, "supportPhone"), 32))),
        ),
        (
            "supportWhatsapp",
            some(json!(ty_text(
                nullish(get(r, "supportWhatsapp"), get(r, "whatsapp")),
                32
            ))),
        ),
        (
            "supportEmail",
            some(json!(if valid_support_email(&email) {
                email
            } else {
                String::new()
            })),
        ),
        (
            "supportHours",
            some(json!(ty_text(get(r, "supportHours"), 120))),
        ),
        (
            "trackingUrlTemplate",
            some(json!(if tracking_ok {
                tracking_template
            } else {
                String::new()
            })),
        ),
        (
            "trackingLabel",
            some(json!(if tracking_label.is_empty() {
                "Track your order".to_string()
            } else {
                tracking_label
            })),
        ),
        (
            "upsellHeading",
            some(json!(if upsell_heading.is_empty() {
                "You may also like".to_string()
            } else {
                upsell_heading
            })),
        ),
        ("upsells", some(Value::Array(upsells))),
    ])
}

/// `mergeThankYouConfig(localRaw, bridgeRaw)`: bridge wins field-wise;
/// booleans only when the key was actually sent in `bridgeRaw`.
pub fn merge_thank_you_config(local_raw: Option<&Value>, bridge_raw: Option<&Value>) -> Value {
    let local = normalize_thank_you_config(local_raw);
    if !is_js_object(bridge_raw) {
        return local;
    }
    let bridge = normalize_thank_you_config(bridge_raw);
    let mut merged = match local {
        Value::Object(m) => m,
        _ => Map::new(),
    };
    if let Value::Object(bridge_map) = bridge {
        for (k, v) in bridge_map {
            let meaningful = match &v {
                Value::Array(a) => !a.is_empty(),
                Value::String(s) => !s.is_empty(),
                Value::Null => false,
                _ => true,
            };
            if let Value::Bool(_) = v {
                if get(bridge_raw, &k).is_some() {
                    merged.insert(k, v);
                }
            } else if meaningful {
                merged.insert(k, v);
            }
        }
    }
    Value::Object(merged)
}

/// `/cash on delivery|\bcod\b/i` with JS `\b` (ASCII word chars).
fn is_cod_text(s: &str) -> bool {
    let lower = s.to_lowercase();
    if lower.contains("cash on delivery") {
        return true;
    }
    let b = lower.as_bytes();
    let word = |c: u8| c.is_ascii_alphanumeric() || c == b'_';
    let mut i = 0;
    while i + 3 <= b.len() {
        if &b[i..i + 3] == b"cod" {
            let before_ok = i == 0 || !word(b[i - 1]);
            let after_ok = i + 3 == b.len() || !word(b[i + 3]);
            if before_ok && after_ok {
                return true;
            }
        }
        i += 1;
    }
    false
}

/// `isCodPayment({paymentTypes, gatewayNames, config})`.
pub fn is_cod_payment(opts: &Value) -> bool {
    let o = Some(opts);
    let cfg = normalize_thank_you_config(get(o, "config"));
    let types: Vec<String> = match get(o, "paymentTypes") {
        Some(Value::Array(a)) => a
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect(),
        _ => Vec::new(),
    };
    if types.iter().any(|t| t == "paymentOnDelivery") {
        return true;
    }
    if get(Some(&cfg), "manualPaymentIsCod") == Some(&json!(true))
        && types.iter().any(|t| t == "manualPayment")
    {
        return true;
    }
    match get(o, "gatewayNames") {
        Some(Value::Array(a)) => a.iter().any(|g| is_cod_text(&js_string(Some(g)))),
        _ => false,
    }
}

/// `formatAmount(amount, currency = 'BDT')`: en-US grouping, 0–2 fraction
/// digits. `currency` None = JS undefined (default BDT); an explicit empty
/// string drops the suffix; other values stringify like JS.
pub fn format_amount(amount: Option<&Value>, currency: Option<&Value>) -> String {
    let n = js_number(amount);
    if !n.is_finite() {
        return String::new();
    }
    let formatted = format_en_us(n);
    let currency_str = match currency {
        None => "BDT".to_string(),
        Some(v) if truthy(Some(v)) => js_string(Some(v)),
        Some(_) => String::new(),
    };
    if currency_str.is_empty() {
        formatted
    } else {
        format!("{formatted} {currency_str}")
    }
}

/// `n.toLocaleString('en-US', {minimumFractionDigits:0, maximumFractionDigits:2})`.
fn format_en_us(n: f64) -> String {
    // Round to 2dp like Intl (half away from zero on the decimal value;
    // binary-float edge cases may differ in the last cent).
    let rounded = (n * 100.0).round() / 100.0;
    let negative = rounded < 0.0 || (rounded == 0.0 && n.is_sign_negative() && n != 0.0);
    let a = rounded.abs();
    let int_part = a.trunc() as u128;
    let frac = ((a - a.trunc()) * 100.0).round() as u32;
    let (int_part, frac) = if frac == 100 {
        (int_part + 1, 0)
    } else {
        (int_part, frac)
    };
    let digits = int_part.to_string();
    let mut grouped = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            grouped.push(',');
        }
        grouped.push(c);
    }
    let mut out = if negative && (int_part > 0 || frac > 0) {
        format!("-{grouped}")
    } else {
        grouped
    };
    if frac > 0 {
        if frac % 10 == 0 {
            out.push_str(&format!(".{}", frac / 10));
        } else {
            out.push_str(&format!(".{frac:02}"));
        }
    }
    out
}

/// `trackingUrl(config, {orderName, confirmationNumber, shop})`.
pub fn tracking_url(config: Option<&Value>, opts: &Value) -> String {
    let cfg = normalize_thank_you_config(config);
    let template = get(Some(&cfg), "trackingUrlTemplate")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if template.is_empty() {
        return String::new();
    }
    let o = Some(opts);
    let order = js_string_or_empty(get(o, "orderName"));
    let order = order.strip_prefix('#').unwrap_or(&order).to_string();
    let filled = template
        .replace("{order}", &encode_uri_component(&order))
        .replace(
            "{confirmation}",
            &encode_uri_component(&js_string_or_empty(get(o, "confirmationNumber"))),
        )
        .replace(
            "{shop}",
            &encode_uri_component(&js_string_or_empty(get(o, "shop"))),
        );
    safe_url(Some(&json!(filled)))
}

/// JS destructuring default `= ''` then `String(...)`: undefined -> "",
/// null -> "null".
fn js_string_or_empty(v: Option<&Value>) -> String {
    match v {
        None => String::new(),
        some => js_string(some),
    }
}

fn whatsapp_url(phone: &str) -> String {
    let digits: String = phone.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.len() < 10 {
        return String::new();
    }
    let intl = if digits.starts_with("880") {
        digits
    } else if digits.starts_with('0') {
        format!("88{digits}")
    } else {
        digits
    };
    format!("https://wa.me/{intl}")
}

/// `buildThankYouModel({config, surface, totalAmount, currency,
/// paymentTypes, gatewayNames, orderName, confirmationNumber, shop})`.
pub fn build_thank_you_model(opts: &Value) -> Value {
    let o = Some(opts);
    let cfg = normalize_thank_you_config(get(o, "config"));
    let c = Some(&cfg);
    if get(c, "enabled") != Some(&json!(true)) {
        return obj(vec![("visible", some(json!(false)))]);
    }
    let surface = match get(o, "surface") {
        None => "thank-you".to_string(),
        v => js_string(v),
    };
    let currency_value = match get(o, "currency") {
        None => json!("BDT"),
        Some(v) => v.clone(),
    };
    let currency = js_string(Some(&currency_value));
    let total = js_number(get(o, "totalAmount"));
    let cod = if surface == "thank-you"
        && get(c, "showCodAmount") == Some(&json!(true))
        && is_cod_payment(&obj(vec![
            ("paymentTypes", get(o, "paymentTypes").cloned()),
            ("gatewayNames", get(o, "gatewayNames").cloned()),
            ("config", some(cfg.clone())),
        ]))
        && total.is_finite()
        && total > 0.0
    {
        let message = get(c, "codMessage")
            .and_then(Value::as_str)
            .unwrap_or("")
            .replace(
                "{amount}",
                &format_amount(get(o, "totalAmount"), Some(&json!(""))),
            )
            .replace("{currency}", &currency);
        obj(vec![
            ("amount", some(num(total))),
            ("currency", some(currency_value.clone())),
            (
                "formatted",
                some(json!(format_amount(
                    get(o, "totalAmount"),
                    Some(&currency_value)
                ))),
            ),
            ("message", some(json!(message))),
        ])
    } else {
        Value::Null
    };
    let support_phone = get(c, "supportPhone").and_then(Value::as_str).unwrap_or("");
    let support_whatsapp = get(c, "supportWhatsapp")
        .and_then(Value::as_str)
        .unwrap_or("");
    let wa_source = if support_whatsapp.is_empty() {
        support_phone
    } else {
        support_whatsapp
    };
    let support = obj(vec![
        ("phone", some(json!(support_phone))),
        (
            "phoneUrl",
            some(json!(if support_phone.is_empty() {
                String::new()
            } else {
                format!(
                    "tel:{}",
                    support_phone
                        .chars()
                        .filter(|ch| ch.is_ascii_digit() || *ch == '+')
                        .collect::<String>()
                )
            })),
        ),
        ("whatsappUrl", some(json!(whatsapp_url(wa_source)))),
        ("email", get(c, "supportEmail").cloned()),
        ("hours", get(c, "supportHours").cloned()),
    ]);
    let has_support = !support_phone.is_empty()
        || get(c, "supportEmail")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
        || !whatsapp_url(wa_source).is_empty();
    let track = tracking_url(
        Some(&cfg),
        &obj(vec![
            ("orderName", get(o, "orderName").cloned()),
            ("confirmationNumber", get(o, "confirmationNumber").cloned()),
            ("shop", get(o, "shop").cloned()),
        ]),
    );
    let delivery_guidance = get(c, "deliveryGuidance")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let upsells: Vec<Value> = match get(c, "upsells") {
        Some(Value::Array(a)) => a
            .iter()
            .map(|u| {
                let mut m = match u {
                    Value::Object(m) => m.clone(),
                    _ => Map::new(),
                };
                let formatted = match get(Some(u), "price") {
                    Some(Value::Null) | None => String::new(),
                    p => format_amount(p, Some(&currency_value)),
                };
                m.insert("formattedPrice".to_string(), json!(formatted));
                Value::Object(m)
            })
            .collect(),
        _ => Vec::new(),
    };
    let visible = cod != Value::Null
        || !delivery_guidance.is_empty()
        || has_support
        || !track.is_empty()
        || !upsells.is_empty();
    obj(vec![
        ("visible", some(json!(visible))),
        ("heading", get(c, "heading").cloned()),
        ("cod", some(cod)),
        (
            "codReminder",
            some(json!(
                if surface == "order-status" && !delivery_guidance.is_empty() {
                    get(c, "codReminder")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string()
                } else {
                    String::new()
                }
            )),
        ),
        ("deliveryGuidance", some(json!(delivery_guidance))),
        (
            "support",
            some(if has_support { support } else { Value::Null }),
        ),
        (
            "tracking",
            some(if track.is_empty() {
                Value::Null
            } else {
                obj(vec![
                    ("url", some(json!(track))),
                    ("label", get(c, "trackingLabel").cloned()),
                ])
            }),
        ),
        ("upsellHeading", get(c, "upsellHeading").cloned()),
        ("upsells", some(Value::Array(upsells))),
    ])
}

// ---------------------------------------------------------------------------
// settings.mjs (private dependency of config.mjs, default env — module note)
// ---------------------------------------------------------------------------

fn settings_bool(v: Option<&Value>, fallback: bool) -> bool {
    match v {
        Some(Value::Bool(b)) => *b,
        _ => fallback,
    }
}

/// `normalizeSettings(raw)` with `env = {}` (codMode 'both', failMode
/// 'open'); enforces tracking-never-on-without-confirmation.
fn normalize_settings(raw: Option<&Value>) -> Value {
    let s = if is_js_object(raw) { raw } else { None };
    let tracking = get(s, "tracking");
    let confirmed = settings_bool(get(tracking, "builtInDataSharingOffConfirmed"), false);
    let mut enabled = settings_bool(get(tracking, "enabled"), false);
    if !confirmed {
        enabled = false;
    }
    let guard = |k: &str| settings_bool(get(get(s, "guards"), k), true);
    let cod_mode = match get(s, "codMode").and_then(Value::as_str) {
        Some(m @ ("popup" | "native" | "both")) => m,
        _ => "both",
    };
    let fail_mode = match get(s, "failMode").and_then(Value::as_str) {
        Some(m @ ("open" | "closed")) => m,
        _ => "open",
    };
    let confirmed_by = match get(tracking, "confirmedBy") {
        Some(Value::String(v)) => json!(slice_units(v, 128)),
        _ => Value::Null,
    };
    let thank_you_src = nullish(get(s, "thankYou"), None);
    obj(vec![
        ("codMode", some(json!(cod_mode))),
        ("failMode", some(json!(fail_mode))),
        (
            "guards",
            some(obj(vec![
                ("phoneValidation", some(json!(guard("phoneValidation")))),
                ("blocklist", some(json!(guard("blocklist")))),
                ("orderRestriction", some(json!(guard("orderRestriction")))),
                ("codCeiling", some(json!(guard("codCeiling")))),
                ("incompleteCapture", some(json!(guard("incompleteCapture")))),
            ])),
        ),
        (
            "tracking",
            some(obj(vec![
                ("enabled", some(json!(enabled))),
                ("builtInDataSharingOffConfirmed", some(json!(confirmed))),
                (
                    "confirmedAt",
                    some(match get(tracking, "confirmedAt") {
                        Some(Value::String(v)) => json!(v),
                        _ => Value::Null,
                    }),
                ),
                ("confirmedBy", some(confirmed_by)),
            ])),
        ),
        (
            "thankYou",
            some(normalize_thank_you_config(match thank_you_src {
                Some(v) => Some(v),
                // defaultSettings().thankYou = normalize({enabled:true}),
                // which normalising again leaves unchanged.
                None => None,
            })),
        ),
    ])
}

fn tracking_effective(settings: Option<&Value>) -> bool {
    let s = normalize_settings(settings);
    let t = get(Some(&s), "tracking");
    get(t, "enabled") == Some(&json!(true))
        && get(t, "builtInDataSharingOffConfirmed") == Some(&json!(true))
}

/// `publicSettings(settings)`.
fn public_settings(settings: Option<&Value>) -> Value {
    let s = normalize_settings(settings);
    obj(vec![
        ("codMode", get(Some(&s), "codMode").cloned()),
        ("failMode", get(Some(&s), "failMode").cloned()),
        ("guards", get(Some(&s), "guards").cloned()),
        ("trackingEnabled", some(json!(tracking_effective(Some(&s))))),
    ])
}

// ---------------------------------------------------------------------------
// config.mjs
// ---------------------------------------------------------------------------

/// Pre-purchase Google Ads label keys; anything else (above all a purchase
/// label) is dropped, never fired.
pub const GOOGLE_ADS_LABEL_KEYS: [&str; 6] = [
    "page_view",
    "view_content",
    "add_to_cart",
    "initiate_checkout",
    "add_payment_info",
    "search",
];

/// `sanitizeGoogleAdsLabels(labels)`.
pub fn sanitize_google_ads_labels(labels: Option<&Value>) -> Value {
    let mut out = Map::new();
    if is_js_object(labels) {
        for k in GOOGLE_ADS_LABEL_KEYS {
            if let Some(Value::String(v)) = get(labels, k) {
                let trimmed = v.trim();
                if !trimmed.is_empty() {
                    out.insert(k.to_string(), json!(slice_units(trimmed, 128)));
                }
            }
        }
    }
    Value::Object(out)
}

pub const PHONE_BLOCKLIST_MAX: usize = 2000;

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

/// `normalizePhoneBlocklist(raw)`: only sha256 hashes of canonical +880
/// numbers, expiry preserved exactly, malformed -> Null (fail-open).
pub fn normalize_phone_blocklist(raw: Option<&Value>) -> Value {
    if !is_js_object(raw) {
        return Value::Null;
    }
    if get(raw, "algorithm").and_then(Value::as_str) != Some("sha256")
        || js_number(get(raw, "version")) != 1.0
        || !matches!(get(raw, "version"), Some(Value::Number(_)))
    {
        return Value::Null;
    }
    let expires_at = match get(raw, "expiresAt") {
        Some(Value::String(s)) if date_parse_ms(s).is_finite() => s.clone(),
        _ => return Value::Null,
    };
    let Some(Value::Array(hashes)) = get(raw, "phoneHashes") else {
        return Value::Null;
    };
    let mut seen: HashSet<String> = HashSet::new();
    let mut phone_hashes: Vec<Value> = Vec::new();
    for h in hashes {
        if let Value::String(s) = h {
            if is_sha256_hex(s) && seen.insert(s.clone()) {
                phone_hashes.push(json!(s));
            }
        }
    }
    phone_hashes.truncate(PHONE_BLOCKLIST_MAX);
    if !hashes.is_empty() && phone_hashes.is_empty() {
        return Value::Null;
    }
    obj(vec![
        ("version", some(json!(1))),
        ("algorithm", some(json!("sha256"))),
        (
            "generatedAt",
            some(match get(raw, "generatedAt") {
                Some(Value::String(s)) => json!(s),
                _ => Value::Null,
            }),
        ),
        ("expiresAt", some(json!(expires_at))),
        ("phoneHashes", some(Value::Array(phone_hashes))),
        (
            "truncated",
            some(json!(
                get(raw, "truncated") == Some(&json!(true)) || hashes.len() > PHONE_BLOCKLIST_MAX
            )),
        ),
    ])
}

/// `phoneBlocklistStatus(config, now = Date.now())`; `now_ms` None = now.
pub fn phone_blocklist_status(config: Option<&Value>, now: Option<i64>) -> Value {
    let snap = get(config, "phoneBlocklist");
    if !truthy(snap) {
        return obj(vec![
            ("synced", some(json!(false))),
            ("reason", some(json!("no_snapshot_from_ecomate"))),
        ]);
    }
    let expires = get(snap, "expiresAt").and_then(Value::as_str).unwrap_or("");
    let stale = date_parse_ms(expires) <= now.unwrap_or_else(now_ms) as f64;
    let count = match get(snap, "phoneHashes") {
        Some(Value::Array(a)) => a.len(),
        _ => 0,
    };
    obj(vec![
        ("synced", some(json!(true))),
        ("count", some(json!(count))),
        ("generatedAt", get(snap, "generatedAt").cloned()),
        ("expiresAt", get(snap, "expiresAt").cloned()),
        ("truncated", get(snap, "truncated").cloned()),
        ("stale", some(json!(stale))),
        ("guardActive", some(json!(!stale))),
    ])
}

/// `normalizeServerTokens(raw)`: canonical `serverCredentials` or legacy
/// flat `serverTokens` -> internal shape, or Null.
pub fn normalize_server_tokens(raw: &Value) -> Value {
    let r = Some(raw);
    let sc = get(r, "serverCredentials");
    if is_js_object(sc) {
        let meta_destinations: Vec<Value> = match get(sc, "meta") {
            Some(Value::Array(a)) => a
                .iter()
                .filter(|d| truthy(get(Some(d), "pixelId")) && truthy(get(Some(d), "accessToken")))
                .map(|d| {
                    obj(vec![
                        ("pixelId", some(json!(js_string(get(Some(d), "pixelId"))))),
                        (
                            "accessToken",
                            some(json!(js_string(get(Some(d), "accessToken")))),
                        ),
                    ])
                })
                .collect(),
            _ => Vec::new(),
        };
        let tiktok = nullish(get(get(sc, "tiktok"), "accessToken"), None).cloned();
        let ga4 = nullish(get(get(sc, "ga4"), "apiSecret"), None).cloned();
        let has = !meta_destinations.is_empty() || truthy(tiktok.as_ref()) || truthy(ga4.as_ref());
        if !has {
            return Value::Null;
        }
        return obj(vec![
            ("metaDestinations", some(Value::Array(meta_destinations))),
            ("tiktokAccessToken", some(tiktok.unwrap_or(Value::Null))),
            ("ga4ApiSecret", some(ga4.unwrap_or(Value::Null))),
        ]);
    }
    let legacy = get(r, "serverTokens");
    if is_js_object(legacy) {
        let meta_access = get(legacy, "metaAccessToken");
        let meta_destinations: Vec<Value> = if truthy(meta_access) {
            match get(get(get(r, "platforms"), "meta"), "pixelIds") {
                Some(Value::Array(ids)) => ids
                    .iter()
                    .map(|pixel_id| {
                        obj(vec![
                            ("pixelId", some(pixel_id.clone())),
                            ("accessToken", meta_access.cloned()),
                        ])
                    })
                    .collect(),
                _ => Vec::new(),
            }
        } else {
            Vec::new()
        };
        return obj(vec![
            ("metaDestinations", some(Value::Array(meta_destinations))),
            (
                "tiktokAccessToken",
                some(
                    nullish(get(legacy, "tiktokAccessToken"), None)
                        .cloned()
                        .unwrap_or(Value::Null),
                ),
            ),
            (
                "ga4ApiSecret",
                some(
                    nullish(get(legacy, "ga4ApiSecret"), None)
                        .cloned()
                        .unwrap_or(Value::Null),
                ),
            ),
        ]);
    }
    Value::Null
}

pub const COD_MODES: [&str; 3] = ["cod_popup", "native", "both"];

/// `normalizeCodMode(raw, fallback = 'both')`.
pub fn normalize_cod_mode(raw: Option<&Value>, fallback: &str) -> String {
    let raw_str = match raw {
        None | Some(Value::Null) => String::new(),
        v => js_string(v),
    };
    let lowered = raw_str.trim().to_lowercase();
    // replace(/[\s-]+/g, '_')
    let mut m = String::new();
    let mut in_run = false;
    for c in lowered.chars() {
        if c.is_whitespace() || c == '-' {
            if !in_run {
                m.push('_');
                in_run = true;
            }
        } else {
            m.push(c);
            in_run = false;
        }
    }
    match m.as_str() {
        "popup" | "cod" | "cod_popup" => "cod_popup".to_string(),
        "native" | "shopify" | "native_checkout" => "native".to_string(),
        "both" => "both".to_string(),
        _ => fallback.to_string(),
    }
}

/// `normalizeFieldMode(raw, fallback = 'optional')`.
pub fn normalize_field_mode(raw: Option<&Value>, fallback: &str) -> String {
    let raw_str = match raw {
        None | Some(Value::Null) => String::new(),
        v => js_string(v),
    };
    let m = raw_str.trim().to_lowercase();
    if matches!(m.as_str(), "required" | "optional" | "disabled") {
        return m;
    }
    match raw {
        Some(Value::Bool(true)) => "required".to_string(),
        Some(Value::Bool(false)) => "disabled".to_string(),
        _ => fallback.to_string(),
    }
}

/// `normalizeCodConfig(raw = {})`.
pub fn normalize_cod_config(raw: &Value) -> Value {
    let r = if is_js_object(Some(raw)) {
        Some(raw)
    } else {
        None
    };
    let fallback = if get(r, "enabled") == Some(&json!(false)) {
        "native"
    } else {
        "both"
    };
    let mode = normalize_cod_mode(nullish(get(r, "mode"), get(r, "checkoutMode")), fallback);
    let upsell = get(r, "upsell");
    obj(vec![
        ("mode", some(json!(mode.clone()))),
        ("popupEnabled", some(json!(mode != "native"))),
        ("nativeEnabled", some(json!(mode != "cod_popup"))),
        (
            "failClosed",
            some(json!(get(r, "failClosed") == Some(&json!(true)))),
        ),
        (
            "districtField",
            some(json!(normalize_field_mode(
                nullish(get(r, "districtField"), get(r, "district")),
                "optional"
            ))),
        ),
        (
            "thanaField",
            some(json!(normalize_field_mode(
                nullish(get(r, "thanaField"), get(r, "thana")),
                "optional"
            ))),
        ),
        (
            "upsell",
            some(obj(vec![
                (
                    "enabled",
                    some(json!(get(upsell, "enabled") == Some(&json!(true)))),
                ),
                (
                    "variantId",
                    some(if truthy(get(upsell, "variantId")) {
                        json!(js_string(get(upsell, "variantId")))
                    } else {
                        Value::Null
                    }),
                ),
                (
                    "label",
                    some(json!(match get(upsell, "label") {
                        Some(Value::String(s)) => slice_units(s, 120),
                        _ => String::new(),
                    })),
                ),
            ])),
        ),
    ])
}

/// `normalizeBridgeConfig(raw = {})`: EcoMate bridge /config projection ->
/// app config. `fetchedAt` is stamped now, like the Node original.
pub fn normalize_bridge_config(raw: &Value) -> Value {
    let r = Some(raw);
    let p = nullish(get(r, "platforms"), None);
    let companion = nullish(
        nullish(get(r, "shopifyCompanion"), get(r, "companion")),
        get(r, "wordpressCompanion"),
    );
    let platform = |name: &str| get(p, name);
    let entitled_enabled = |name: &str| {
        (
            truthy(get(platform(name), "entitled")),
            truthy(get(platform(name), "enabled")),
        )
    };
    let (meta_ent, meta_en) = entitled_enabled("meta");
    let pixel_ids: Vec<Value> = match get(platform("meta"), "pixelIds") {
        Some(Value::Array(a)) => a.iter().filter(|v| truthy(Some(v))).cloned().collect(),
        _ => Vec::new(),
    };
    let (tt_ent, tt_en) = entitled_enabled("tiktok");
    let (ga_ent, ga_en) = entitled_enabled("ga4");
    let (cl_ent, cl_en) = entitled_enabled("clarity");
    let (ads_ent, ads_en) = entitled_enabled("googleAds");
    let ads_labels_src = {
        let labels = get(platform("googleAds"), "labels");
        if is_js_object(labels) {
            labels
        } else {
            get(get(get(r, "serverCredentials"), "googleAds"), "labels")
        }
    };
    let cod_src = nullish(
        nullish(get(companion, "cod"), get(companion, "codPopup")),
        get(r, "cod"),
    )
    .cloned()
    .unwrap_or_else(|| json!({}));
    let restriction = get(companion, "orderRestriction");
    let num_or = |v: Option<&Value>, fallback: f64| {
        let n = js_number(v);
        if n == 0.0 || n.is_nan() { fallback } else { n }
    };
    let thank_you_src = nullish(get(companion, "thankYou"), get(r, "thankYou"));
    let thank_you = if truthy(thank_you_src) {
        // {supportPhone: companion.orderRestriction?.supportPhone ?? '',
        //  ...thankYou} — a supportPhone key in thankYou itself wins.
        let mut merged = Map::new();
        merged.insert(
            "supportPhone".to_string(),
            nullish(get(restriction, "supportPhone"), None)
                .cloned()
                .unwrap_or_else(|| json!("")),
        );
        if let Some(Value::Object(src)) = thank_you_src {
            for (k, v) in src {
                merged.insert(k.clone(), v.clone());
            }
        }
        normalize_thank_you_config(Some(&Value::Object(merged)))
    } else {
        Value::Null
    };
    obj(vec![
        (
            "version",
            some(
                nullish(get(r, "version"), None)
                    .cloned()
                    .unwrap_or_else(|| json!(1)),
            ),
        ),
        ("storeId", get(r, "storeId").cloned()),
        (
            "currency",
            some(if truthy(get(r, "currency")) {
                get(r, "currency").cloned().unwrap_or_else(|| json!("BDT"))
            } else {
                json!("BDT")
            }),
        ),
        (
            "platforms",
            some(obj(vec![
                (
                    "meta",
                    some(obj(vec![
                        ("entitled", some(json!(meta_ent))),
                        ("enabled", some(json!(meta_en))),
                        ("pixelIds", some(Value::Array(pixel_ids))),
                    ])),
                ),
                (
                    "tiktok",
                    some(obj(vec![
                        ("entitled", some(json!(tt_ent))),
                        ("enabled", some(json!(tt_en))),
                        (
                            "pixelCode",
                            some(
                                nullish(get(platform("tiktok"), "pixelCode"), None)
                                    .cloned()
                                    .unwrap_or(Value::Null),
                            ),
                        ),
                    ])),
                ),
                (
                    "ga4",
                    some(obj(vec![
                        ("entitled", some(json!(ga_ent))),
                        ("enabled", some(json!(ga_en))),
                        (
                            "measurementId",
                            some(
                                nullish(get(platform("ga4"), "measurementId"), None)
                                    .cloned()
                                    .unwrap_or(Value::Null),
                            ),
                        ),
                        (
                            "serverEvents",
                            some(json!(truthy(get(platform("ga4"), "serverEvents")))),
                        ),
                    ])),
                ),
                (
                    "clarity",
                    some(obj(vec![
                        ("entitled", some(json!(cl_ent))),
                        ("enabled", some(json!(cl_en))),
                        (
                            "projectId",
                            some(
                                nullish(get(platform("clarity"), "projectId"), None)
                                    .cloned()
                                    .unwrap_or(Value::Null),
                            ),
                        ),
                    ])),
                ),
                (
                    "googleAds",
                    some(obj(vec![
                        ("entitled", some(json!(ads_ent))),
                        ("enabled", some(json!(ads_en))),
                        (
                            "conversionId",
                            some(
                                nullish(
                                    get(platform("googleAds"), "conversionId"),
                                    get(
                                        get(get(r, "serverCredentials"), "googleAds"),
                                        "conversionId",
                                    ),
                                )
                                .cloned()
                                .unwrap_or(Value::Null),
                            ),
                        ),
                        ("labels", some(sanitize_google_ads_labels(ads_labels_src))),
                    ])),
                ),
            ])),
        ),
        (
            "consentRequired",
            some(json!(truthy(get(get(r, "consent"), "required")))),
        ),
        (
            "blockingMessages",
            some(obj(vec![
                (
                    "orderBlockPhone",
                    some(
                        nullish(
                            get(get(get(r, "blocking"), "messages"), "orderBlockPhone"),
                            None,
                        )
                        .cloned()
                        .unwrap_or(Value::Null),
                    ),
                ),
                (
                    "orderBlockIp",
                    some(
                        nullish(
                            get(get(get(r, "blocking"), "messages"), "orderBlockIp"),
                            None,
                        )
                        .cloned()
                        .unwrap_or(Value::Null),
                    ),
                ),
            ])),
        ),
        ("cod", some(normalize_cod_config(&cod_src))),
        (
            "phoneBlocklist",
            some(normalize_phone_blocklist(get(
                get(r, "blocking"),
                "phoneBlocklist",
            ))),
        ),
        (
            "guards",
            some(obj(vec![
                (
                    "orderRestriction",
                    some(obj(vec![
                        ("enabled", some(json!(truthy(get(restriction, "enabled"))))),
                        (
                            "mode",
                            some(json!(if get(restriction, "mode").and_then(Value::as_str)
                                == Some("site_only")
                            {
                                "site_only"
                            } else {
                                "global"
                            })),
                        ),
                        (
                            "maxOrders",
                            some(num(num_or(get(restriction, "maxOrders"), 1.0))),
                        ),
                        (
                            "timeWindowMinutes",
                            some(num(num_or(get(restriction, "timeWindowMinutes"), 1440.0))),
                        ),
                        (
                            "message",
                            some(
                                nullish(get(restriction, "message"), None)
                                    .cloned()
                                    .unwrap_or_else(|| json!("")),
                            ),
                        ),
                        (
                            "supportPhone",
                            some(
                                nullish(get(restriction, "supportPhone"), None)
                                    .cloned()
                                    .unwrap_or_else(|| json!("")),
                            ),
                        ),
                    ])),
                ),
                (
                    "incompleteCapture",
                    some(obj(vec![(
                        "enabled",
                        some(json!(
                            get(get(companion, "incompleteCapture"), "enabled")
                                != Some(&json!(false))
                        )),
                    )])),
                ),
                (
                    "phoneValidation",
                    some(obj(vec![(
                        "enabled",
                        some(json!(
                            get(get(companion, "phoneValidation"), "enabled")
                                != Some(&json!(false))
                        )),
                    )])),
                ),
                (
                    "codCeiling",
                    some(obj(vec![
                        (
                            "enabled",
                            some(json!(truthy(get(get(companion, "codCeiling"), "enabled")))),
                        ),
                        (
                            "maxAmount",
                            some(num(num_or(
                                get(get(companion, "codCeiling"), "maxAmount"),
                                0.0,
                            ))),
                        ),
                    ])),
                ),
            ])),
        ),
        (
            "externalTracking",
            some(
                nullish(get(r, "externalTracking"), None)
                    .cloned()
                    .unwrap_or(Value::Null),
            ),
        ),
        ("thankYou", some(thank_you)),
        ("serverTokens", some(normalize_server_tokens(raw))),
        ("fetchedAt", some(json!(iso_from_ms(now_ms())))),
    ])
}

/// `pixelSettings(config, {appServerUrl, shop, settings})` -> JSON string
/// stored on the web pixel. No platform ids until tracking is effective.
pub fn pixel_settings(config: &Value, opts: &Value) -> String {
    let c = Some(config);
    let o = Some(opts);
    let settings = get(o, "settings");
    let tracking_on = if truthy(settings) {
        tracking_effective(settings)
    } else {
        true
    };
    let platforms = get(c, "platforms");
    let enabled =
        |name: &str| tracking_on && get(get(platforms, name), "enabled") == Some(&json!(true));
    let google_ads =
        if enabled("googleAds") && truthy(get(get(platforms, "googleAds"), "conversionId")) {
            obj(vec![
                (
                    "conversionId",
                    get(get(platforms, "googleAds"), "conversionId").cloned(),
                ),
                (
                    "labels",
                    get(get(platforms, "googleAds"), "labels").cloned(),
                ),
            ])
        } else {
            Value::Null
        };
    stringify_obj(vec![
        ("appServerUrl", get(o, "appServerUrl").cloned()),
        ("shop", get(o, "shop").cloned()),
        ("currency", get(c, "currency").cloned()),
        ("consentRequired", get(c, "consentRequired").cloned()),
        ("trackingEnabled", some(json!(tracking_on))),
        (
            "metaPixelIds",
            some(if enabled("meta") {
                get(get(platforms, "meta"), "pixelIds")
                    .cloned()
                    .unwrap_or_else(|| json!([]))
            } else {
                json!([])
            }),
        ),
        (
            "tiktokPixelCode",
            some(if enabled("tiktok") {
                get(get(platforms, "tiktok"), "pixelCode")
                    .cloned()
                    .unwrap_or(Value::Null)
            } else {
                Value::Null
            }),
        ),
        (
            "ga4MeasurementId",
            some(if enabled("ga4") {
                get(get(platforms, "ga4"), "measurementId")
                    .cloned()
                    .unwrap_or(Value::Null)
            } else {
                Value::Null
            }),
        ),
        ("googleAds", some(google_ads)),
    ])
}

/// `functionConfig(config, settings)`: shop metafield `ecomate.guards`.
pub fn function_config(config: &Value, settings: Option<&Value>) -> Value {
    let c = Some(config);
    let toggles = if truthy(settings) {
        let s = normalize_settings(settings);
        get(Some(&s), "guards").cloned()
    } else {
        None
    };
    let toggle_off = |k: &str| {
        toggles
            .as_ref()
            .is_some_and(|t| get(Some(t), k) == Some(&json!(false)))
    };
    let cod_ceiling: Option<Value> = if toggle_off("codCeiling") {
        // {...config.guards.codCeiling, enabled: false}
        let mut m = match get(get(c, "guards"), "codCeiling") {
            Some(Value::Object(m)) => m.clone(),
            _ => Map::new(),
        };
        m.insert("enabled".to_string(), json!(false));
        Some(Value::Object(m))
    } else {
        get(get(c, "guards"), "codCeiling").cloned()
    };
    obj(vec![
        ("codCeiling", cod_ceiling),
        (
            "phoneValidation",
            if toggle_off("phoneValidation") {
                some(obj(vec![("enabled", some(json!(false)))]))
            } else {
                get(get(c, "guards"), "phoneValidation").cloned()
            },
        ),
        (
            "phoneBlocklist",
            some(if toggle_off("orderRestriction") {
                Value::Null
            } else {
                nullish(get(c, "phoneBlocklist"), None)
                    .cloned()
                    .unwrap_or(Value::Null)
            }),
        ),
        (
            "blockMessage",
            some(
                nullish(get(get(c, "blockingMessages"), "orderBlockPhone"), None)
                    .cloned()
                    .unwrap_or(Value::Null),
            ),
        ),
    ])
}

/// `publicConfig(config, settings)`: checkout/theme surface, no secrets.
pub fn public_config(config: &Value, settings: Option<&Value>) -> Value {
    let c = Some(config);
    let s = if truthy(settings) {
        Some(normalize_settings(settings))
    } else {
        None
    };
    let clarity_on = (s.is_none() || tracking_effective(s.as_ref()))
        && get(get(get(c, "platforms"), "clarity"), "enabled") == Some(&json!(true));
    let mut fields: Vec<(&str, Option<Value>)> = vec![
        ("currency", get(c, "currency").cloned()),
        ("consentRequired", get(c, "consentRequired").cloned()),
        (
            "cod",
            some(
                nullish(get(c, "cod"), None)
                    .cloned()
                    .unwrap_or_else(|| normalize_cod_config(&json!({}))),
            ),
        ),
        ("guards", get(c, "guards").cloned()),
        ("blockingMessages", get(c, "blockingMessages").cloned()),
        (
            "clarityProjectId",
            some(if clarity_on {
                get(get(get(c, "platforms"), "clarity"), "projectId")
                    .cloned()
                    .unwrap_or(Value::Null)
            } else {
                Value::Null
            }),
        ),
        ("fetchedAt", get(c, "fetchedAt").cloned()),
    ];
    if let Some(sv) = &s {
        fields.push(("settings", some(public_settings(Some(sv)))));
    }
    fields.push((
        "thankYou",
        some(merge_thank_you_config(
            s.as_ref().and_then(|sv| get(Some(sv), "thankYou")),
            get(c, "thankYou"),
        )),
    ));
    obj(fields)
}

/// `thankYouMetafieldConfig(config, settings)`: shop metafield
/// `ecomate.thank_you`.
pub fn thank_you_metafield_config(config: Option<&Value>, settings: Option<&Value>) -> Value {
    let s = if truthy(settings) {
        Some(normalize_settings(settings))
    } else {
        None
    };
    obj(vec![
        (
            "currency",
            some(
                nullish(get(config, "currency"), None)
                    .cloned()
                    .unwrap_or_else(|| json!("BDT")),
            ),
        ),
        (
            "thankYou",
            some(merge_thank_you_config(
                s.as_ref().and_then(|sv| get(Some(sv), "thankYou")),
                get(config, "thankYou"),
            )),
        ),
    ])
}

// ---------------------------------------------------------------------------
// events.mjs
// ---------------------------------------------------------------------------

/// Shopify standard customer event -> canonical event. `checkout_completed`
/// is deliberately ABSENT: it is Purchase, EcoMate-only.
pub const SHOPIFY_EVENT_MAP: [(&str, &str); 10] = [
    ("page_viewed", "PageView"),
    ("product_viewed", "ViewContent"),
    ("collection_viewed", "ViewContent"),
    ("search_submitted", "Search"),
    ("product_added_to_cart", "AddToCart"),
    ("cart_viewed", "ViewContent"),
    ("checkout_started", "InitiateCheckout"),
    ("checkout_contact_info_submitted", "InitiateCheckout"),
    ("checkout_address_info_submitted", "AddPaymentInfo"),
    ("payment_info_submitted", "AddPaymentInfo"),
];

pub fn shopify_event_map() -> Value {
    Value::Object(
        SHOPIFY_EVENT_MAP
            .iter()
            .map(|(k, v)| (k.to_string(), json!(v)))
            .collect(),
    )
}

/// Events this app must never send (Purchase is EcoMate-only).
pub const NEVER_SEND: [&str; 5] = [
    "Purchase",
    "purchase",
    "checkout_completed",
    "Refund",
    "refund",
];

fn never_send(name: Option<&str>) -> bool {
    name.is_some_and(|n| NEVER_SEND.contains(&n))
}

/// `canonicalEvent(shopifyEventName)`.
pub fn canonical_event(shopify_event_name: Option<&str>) -> Option<&'static str> {
    if never_send(shopify_event_name) {
        return None;
    }
    SHOPIFY_EVENT_MAP
        .iter()
        .find(|(k, _)| Some(*k) == shopify_event_name)
        .map(|(_, v)| *v)
}

/// Canonical event -> snake_case name the EcoMate bridge accepts.
pub const BRIDGE_EVENT_NAME: [(&str, &str); 9] = [
    ("PageView", "page_view"),
    ("ViewContent", "view_content"),
    ("AddToCart", "add_to_cart"),
    ("AddToWishlist", "add_to_wishlist"),
    ("InitiateCheckout", "initiate_checkout"),
    ("AddPaymentInfo", "add_payment_info"),
    ("Search", "search"),
    ("Lead", "lead"),
    ("CompleteRegistration", "complete_registration"),
];

pub fn bridge_event_name_map() -> Value {
    Value::Object(
        BRIDGE_EVENT_NAME
            .iter()
            .map(|(k, v)| (k.to_string(), json!(v)))
            .collect(),
    )
}

/// `contentId({sku, variantId, productId})`: SKU first, then namespaced
/// Shopify-id fallback (never a bare numeric id).
pub fn content_id(item: &Value) -> Option<String> {
    let i = Some(item);
    if let Some(Value::String(sku)) = get(i, "sku") {
        let s = sku.trim();
        if !s.is_empty() {
            return Some(s.to_string());
        }
    }
    if truthy(get(i, "variantId")) {
        let v = js_string(get(i, "variantId"));
        return Some(format!(
            "shopify-variant:{}",
            v.rsplit('/').next().unwrap_or("")
        ));
    }
    if truthy(get(i, "productId")) {
        let v = js_string(get(i, "productId"));
        return Some(format!(
            "shopify-product:{}",
            v.rsplit('/').next().unwrap_or("")
        ));
    }
    None
}

/// `normalizeItems(items = [])` -> [{contentId, quantity, price?, name?,
/// skuMissing}], capped at 100, id-less items dropped.
pub fn normalize_items(items: Option<&Value>) -> Value {
    let empty: Vec<Value> = Vec::new();
    let list = match items {
        Some(Value::Array(a)) => a,
        _ => &empty,
    };
    let mut out = Vec::new();
    for it in list.iter().take(100) {
        let Some(id) = content_id(it) else { continue };
        let i = Some(it);
        let qty_raw = js_number(get(i, "quantity"));
        let qty_base = if qty_raw == 0.0 || qty_raw.is_nan() {
            1.0
        } else {
            qty_raw
        };
        let quantity = qty_base.floor().max(1.0);
        let price = js_number(get(i, "price"));
        out.push(obj(vec![
            ("contentId", some(json!(id))),
            ("quantity", some(num(quantity))),
            (
                "price",
                if price.is_finite() {
                    some(num(price))
                } else {
                    None
                },
            ),
            (
                "name",
                match get(i, "name") {
                    Some(Value::String(s)) => some(json!(slice_units(s, 256))),
                    _ => None,
                },
            ),
            (
                "skuMissing",
                some(json!(
                    !matches!(get(i, "sku"), Some(Value::String(s)) if !s.trim().is_empty())
                )),
            ),
        ]));
    }
    Value::Array(out)
}

/// `eventValue(items, fallback)`: rounded line sum when positive, else the
/// finite fallback, else None (JS undefined).
pub fn event_value(items: &Value, fallback: Option<&Value>) -> Option<f64> {
    let mut sum = 0.0;
    if let Value::Array(list) = items {
        for i in list {
            let price = match get(Some(i), "price") {
                None | Some(Value::Null) => 0.0,
                p => js_number(p),
            };
            sum += price * js_number(get(Some(i), "quantity"));
        }
    }
    if sum > 0.0 {
        return Some((sum * 100.0).round() / 100.0);
    }
    let fb = js_number(fallback);
    if fb.is_finite() { Some(fb) } else { None }
}

fn valid_event_id(id: &str) -> bool {
    // /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
    let b = id.as_bytes();
    !b.is_empty()
        && b.len() <= 128
        && b[0].is_ascii_alphanumeric()
        && b[1..]
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b':' | b'-'))
}

/// `buildEvent({...})`. Throws (Err) on Purchase/unknown event and on a
/// missing/invalid eventId — defence in depth.
pub fn build_event(opts: &Value) -> Result<Value, String> {
    let o = Some(opts);
    let shopify_name = get(o, "shopifyEventName");
    let name = canonical_event(shopify_name.and_then(Value::as_str));
    let Some(name) = name else {
        return Err(format!(
            "Refusing to build event for {} (Purchase is EcoMate-only / unknown event)",
            js_string(shopify_name)
        ));
    };
    let event_id = get(o, "eventId");
    if !truthy(event_id) || !valid_event_id(&js_string(event_id)) {
        return Err(
            "eventId required (browser/server dedupe) and must match bridge EVENT_ID_RE"
                .to_string(),
        );
    }
    let norm = normalize_items(get(o, "items"));
    let norm_list: Vec<Value> = match &norm {
        Value::Array(a) => a.clone(),
        _ => Vec::new(),
    };
    let bridge_name = BRIDGE_EVENT_NAME
        .iter()
        .find(|(k, _)| *k == name)
        .map(|(_, v)| *v);
    let currency = if truthy(get(o, "currency")) {
        js_string(get(o, "currency")).to_uppercase()
    } else {
        "BDT".to_string()
    };
    let contents: Vec<Value> = norm_list
        .iter()
        .map(|i| {
            obj(vec![
                ("id", get(Some(i), "contentId").cloned()),
                ("quantity", get(Some(i), "quantity").cloned()),
                ("item_price", get(Some(i), "price").cloned()),
            ])
        })
        .collect();
    let num_items: f64 = norm_list
        .iter()
        .map(|i| js_number(get(Some(i), "quantity")))
        .sum();
    Ok(obj(vec![
        ("eventName", some(json!(name))),
        ("bridgeEventName", bridge_name.map(|b| json!(b))),
        ("eventId", event_id.cloned()),
        (
            "eventTime",
            some(
                nullish(get(o, "eventTime"), None)
                    .cloned()
                    .unwrap_or_else(|| json!(now_ms() / 1000)),
            ),
        ),
        ("currency", some(json!(currency))),
        ("value", event_value(&norm, get(o, "value")).map(num)),
        (
            "contentIds",
            some(Value::Array(
                norm_list
                    .iter()
                    .map(|i| get(Some(i), "contentId").cloned().unwrap_or(Value::Null))
                    .collect(),
            )),
        ),
        ("contents", some(Value::Array(contents))),
        (
            "numItems",
            if num_items == 0.0 || num_items.is_nan() {
                None
            } else {
                some(num(num_items))
            },
        ),
        (
            "searchString",
            if truthy(get(o, "searchString")) {
                some(json!(slice_units(&js_string(get(o, "searchString")), 256)))
            } else {
                None
            },
        ),
        ("url", get(o, "url").cloned()),
        (
            "userData",
            some(
                nullish(get(o, "userData"), None)
                    .cloned()
                    .unwrap_or_else(|| json!({})),
            ),
        ),
        (
            "consent",
            some(
                nullish(get(o, "consent"), None)
                    .cloned()
                    .unwrap_or_else(|| json!({})),
            ),
        ),
        ("ctxId", get(o, "ctxId").cloned()),
        (
            "skuMissingCount",
            some(json!(
                norm_list
                    .iter()
                    .filter(|i| get(Some(i), "skuMissing") == Some(&json!(true)))
                    .count()
            )),
        ),
    ]))
}

fn refuse_purchase(ev: &Value) -> Result<(), String> {
    if never_send(get(Some(ev), "eventName").and_then(Value::as_str)) {
        Err("Never send Purchase from Shopify app".to_string())
    } else {
        Ok(())
    }
}

/// Conditional spread helper: `...(cond ? {k: v} : {})`.
fn spread_if(
    fields: &mut Vec<(&'static str, Option<Value>)>,
    key: &'static str,
    v: Option<&Value>,
) {
    if truthy(v) {
        fields.push((key, v.cloned()));
    }
}

/// `metaCapiPayload(ev, {fbp, fbc, clientIp, userAgent, emailHash, phoneHash})`.
pub fn meta_capi_payload(ev: &Value, opts: &Value) -> Result<Value, String> {
    refuse_purchase(ev)?;
    let e = Some(ev);
    let o = Some(opts);
    let mut user_data: Vec<(&str, Option<Value>)> = Vec::new();
    spread_if(&mut user_data, "fbp", get(o, "fbp"));
    spread_if(&mut user_data, "fbc", get(o, "fbc"));
    spread_if(&mut user_data, "client_ip_address", get(o, "clientIp"));
    spread_if(&mut user_data, "client_user_agent", get(o, "userAgent"));
    if truthy(get(o, "emailHash")) {
        user_data.push((
            "em",
            Some(json!([get(o, "emailHash").cloned().unwrap_or(Value::Null)])),
        ));
    }
    if truthy(get(o, "phoneHash")) {
        user_data.push((
            "ph",
            Some(json!([get(o, "phoneHash").cloned().unwrap_or(Value::Null)])),
        ));
    }
    let mut custom_data: Vec<(&str, Option<Value>)> = vec![
        ("currency", get(e, "currency").cloned()),
        ("value", get(e, "value").cloned()),
        ("content_ids", get(e, "contentIds").cloned()),
        ("content_type", some(json!("product"))),
        ("contents", get(e, "contents").cloned()),
        ("num_items", get(e, "numItems").cloned()),
    ];
    spread_if(&mut custom_data, "search_string", get(e, "searchString"));
    Ok(obj(vec![(
        "data",
        some(Value::Array(vec![obj(vec![
            ("event_name", get(e, "eventName").cloned()),
            ("event_time", get(e, "eventTime").cloned()),
            ("event_id", get(e, "eventId").cloned()),
            ("action_source", some(json!("website"))),
            ("event_source_url", get(e, "url").cloned()),
            ("user_data", some(obj(user_data))),
            ("custom_data", some(obj(custom_data))),
        ])])),
    )]))
}

fn map_contents(ev: &Value, id_key: &str, price_key: &str) -> Value {
    match get(Some(ev), "contents") {
        Some(Value::Array(list)) => Value::Array(
            list.iter()
                .map(|c| {
                    obj(vec![
                        (id_key, get(Some(c), "id").cloned()),
                        ("quantity", get(Some(c), "quantity").cloned()),
                        (price_key, get(Some(c), "item_price").cloned()),
                    ])
                })
                .collect(),
        ),
        _ => Value::Array(Vec::new()),
    }
}

/// `tiktokPayload(ev, {pixelCode, ttclid, clientIp, userAgent, emailHash, phoneHash})`.
pub fn tiktok_payload(ev: &Value, opts: &Value) -> Result<Value, String> {
    refuse_purchase(ev)?;
    let e = Some(ev);
    let o = Some(opts);
    let name = match get(e, "eventName").and_then(Value::as_str) {
        Some(
            n @ ("ViewContent" | "AddToCart" | "InitiateCheckout" | "AddPaymentInfo" | "Search"
            | "PageView"),
        ) => Some(json!(n)),
        _ => get(e, "eventName").cloned(),
    };
    let mut user: Vec<(&str, Option<Value>)> = Vec::new();
    spread_if(&mut user, "ttclid", get(o, "ttclid"));
    spread_if(&mut user, "ip", get(o, "clientIp"));
    spread_if(&mut user, "user_agent", get(o, "userAgent"));
    spread_if(&mut user, "email", get(o, "emailHash"));
    spread_if(&mut user, "phone_number", get(o, "phoneHash"));
    let mut properties: Vec<(&str, Option<Value>)> = vec![
        ("currency", get(e, "currency").cloned()),
        ("value", get(e, "value").cloned()),
        ("contents", some(map_contents(ev, "content_id", "price"))),
    ];
    spread_if(&mut properties, "search_string", get(e, "searchString"));
    Ok(obj(vec![
        ("event_source", some(json!("web"))),
        ("event_source_id", get(o, "pixelCode").cloned()),
        (
            "data",
            some(Value::Array(vec![obj(vec![
                ("event", name),
                ("event_time", get(e, "eventTime").cloned()),
                ("event_id", get(e, "eventId").cloned()),
                ("user", some(obj(user))),
                ("page", some(obj(vec![("url", get(e, "url").cloned())]))),
                ("properties", some(obj(properties))),
            ])])),
        ),
    ]))
}

/// `ga4Payload(ev, {clientId})`.
pub fn ga4_payload(ev: &Value, opts: &Value) -> Result<Value, String> {
    refuse_purchase(ev)?;
    let e = Some(ev);
    let name = match get(e, "eventName").and_then(Value::as_str) {
        Some("PageView") => "page_view",
        Some("ViewContent") => "view_item",
        Some("AddToCart") => "add_to_cart",
        Some("InitiateCheckout") => "begin_checkout",
        Some("AddPaymentInfo") => "add_payment_info",
        Some("Search") => "search",
        _ => "page_view",
    };
    let client_id = if truthy(get(Some(opts), "clientId")) {
        get(Some(opts), "clientId").cloned()
    } else if truthy(get(e, "ctxId")) {
        get(e, "ctxId").cloned()
    } else {
        get(e, "eventId").cloned()
    };
    let mut params: Vec<(&str, Option<Value>)> = vec![
        ("currency", get(e, "currency").cloned()),
        ("value", get(e, "value").cloned()),
        ("items", some(map_contents(ev, "item_id", "price"))),
    ];
    spread_if(&mut params, "search_term", get(e, "searchString"));
    params.push(("engagement_time_msec", some(json!(1))));
    Ok(obj(vec![
        ("client_id", client_id),
        (
            "events",
            some(Value::Array(vec![obj(vec![
                ("name", some(json!(name))),
                ("params", some(obj(params))),
            ])])),
        ),
    ]))
}

/// Canonical event -> Google Ads pre-purchase label key.
pub const GOOGLE_ADS_LABEL_KEY: [(&str, &str); 6] = [
    ("PageView", "page_view"),
    ("ViewContent", "view_content"),
    ("AddToCart", "add_to_cart"),
    ("InitiateCheckout", "initiate_checkout"),
    ("AddPaymentInfo", "add_payment_info"),
    ("Search", "search"),
];

pub fn google_ads_label_key_map() -> Value {
    Value::Object(
        GOOGLE_ADS_LABEL_KEY
            .iter()
            .map(|(k, v)| (k.to_string(), json!(v)))
            .collect(),
    )
}

/// `googleAdsConversionUrl(ev, googleAds)`: label-gated browser conversion
/// beacon; the Purchase label is never accepted here.
pub fn google_ads_conversion_url(
    ev: &Value,
    google_ads: Option<&Value>,
) -> Result<Option<String>, String> {
    refuse_purchase(ev)?;
    let e = Some(ev);
    let label_key = get(e, "eventName").and_then(Value::as_str).and_then(|n| {
        GOOGLE_ADS_LABEL_KEY
            .iter()
            .find(|(k, _)| *k == n)
            .map(|(_, v)| *v)
    });
    let label = label_key.and_then(|k| get(get(google_ads, "labels"), k));
    let raw_id = match get(google_ads, "conversionId") {
        None | Some(Value::Null) => String::new(),
        v => js_string(v),
    };
    let id = if raw_id
        .get(..3)
        .is_some_and(|p| p.eq_ignore_ascii_case("AW-"))
    {
        raw_id[3..].to_string()
    } else {
        raw_id
    };
    if !truthy(label) || id.is_empty() || !id.bytes().all(|c| c.is_ascii_digit()) {
        return Ok(None);
    }
    let mut pairs: Vec<(String, String)> = vec![
        ("label".to_string(), js_string(label)),
        ("guid".to_string(), "ON".to_string()),
        ("script".to_string(), "0".to_string()),
        ("oid".to_string(), js_string(get(e, "eventId"))),
    ];
    if truthy(get(e, "value")) {
        pairs.push(("value".to_string(), js_string(get(e, "value"))));
        pairs.push(("currency_code".to_string(), js_string(get(e, "currency"))));
    }
    let query = pairs
        .iter()
        .map(|(k, v)| format!("{}={}", form_encode(k), form_encode(v)))
        .collect::<Vec<_>>()
        .join("&");
    Ok(Some(format!(
        "https://www.googleadservices.com/pagead/conversion/{id}/?{query}"
    )))
}

/// `serverMode(config, envMode)`: 'direct' | 'direct-unconfigured' |
/// 'bridge' (explicit opt-in only) | 'off'.
pub fn server_mode(config: Option<&Value>, env_mode: Option<&str>) -> &'static str {
    if env_mode == Some("bridge") {
        return "bridge";
    }
    if env_mode == Some("off") {
        return "off";
    }
    let t = get(config, "serverTokens");
    let meta_len = match get(t, "metaDestinations") {
        Some(Value::Array(a)) => a.len(),
        Some(Value::String(s)) => s.encode_utf16().count(),
        _ => 0,
    };
    let has = truthy(t)
        && (meta_len > 0 || truthy(get(t, "tiktokAccessToken")) || truthy(get(t, "ga4ApiSecret")));
    if has { "direct" } else { "direct-unconfigured" }
}

// ---------------------------------------------------------------------------
// guards.mjs
// ---------------------------------------------------------------------------

/// `consentAllows(c)`: explicit decline always wins; consent not required
/// (BD default) lets events flow.
pub fn consent_allows(c: &Value) -> bool {
    let c = Some(c);
    if truthy(get(c, "optedOut")) {
        return false;
    }
    if !truthy(get(c, "required")) {
        return true;
    }
    get(c, "marketingAllowed") == Some(&json!(true))
        || get(c, "analyticsAllowed") == Some(&json!(true))
}

/// `codAllowed(total, codCeiling)`.
pub fn cod_allowed(total: Option<&Value>, cod_ceiling: Option<&Value>) -> bool {
    if !truthy(get(cod_ceiling, "enabled")) {
        return true;
    }
    let max_raw = js_number(get(cod_ceiling, "maxAmount"));
    let max = if max_raw == 0.0 || max_raw.is_nan() {
        0.0
    } else {
        max_raw
    };
    if max <= 0.0 {
        return true;
    }
    js_number(total) <= max
}

/// `isCodGateway(name)`.
pub fn is_cod_gateway(name: Option<&Value>) -> bool {
    let s = match name {
        None => String::new(),
        v => js_string(v),
    };
    is_cod_text(&s)
}

/// `siteOnlyRestriction({orders, phone, maxOrders, timeWindowMinutes, now})`.
pub fn site_only_restriction(opts: &Value) -> Value {
    let o = Some(opts);
    let variants: HashSet<String> = phone_variants(get(o, "phone")).into_iter().collect();
    if variants.is_empty() {
        return obj(vec![
            ("allowed", some(json!(true))),
            ("count", some(json!(0))),
        ]);
    }
    let now = match get(o, "now") {
        None => now_ms() as f64,
        v => js_number(v),
    };
    let window_raw = js_number(get(o, "timeWindowMinutes"));
    let window = if window_raw == 0.0 || window_raw.is_nan() {
        1440.0
    } else {
        window_raw
    };
    let since = now - window * 60_000.0;
    let mut count = 0usize;
    if let Some(Value::Array(orders)) = get(o, "orders") {
        for order in orders {
            let ord = Some(order);
            let created_raw = nullish(get(ord, "createdAt"), get(ord, "created_at"));
            let created = date_parse_ms(&js_string_or_empty(created_raw));
            if !created.is_finite() || created < since {
                continue;
            }
            let phones = [
                get(ord, "phone"),
                get(get(ord, "customer"), "phone"),
                get(get(ord, "shippingAddress"), "phone"),
                get(get(ord, "billingAddress"), "phone"),
            ];
            let matched = phones
                .into_iter()
                .filter(|p| truthy(*p))
                .flat_map(|p| phone_variants(p))
                .any(|p| variants.contains(&p));
            if matched {
                count += 1;
            }
        }
    }
    let max_raw = js_number(get(o, "maxOrders"));
    let max = if max_raw == 0.0 || max_raw.is_nan() {
        1.0
    } else {
        max_raw
    };
    obj(vec![
        ("allowed", some(json!((count as f64) < max))),
        ("count", some(json!(count))),
    ])
}

/// `checkoutDecision({contact, restriction, phoneValid, bridgeError,
/// failClosed, messages})`. Fail-open by default.
pub fn checkout_decision(opts: &Value) -> Value {
    let o = Some(opts);
    let messages = get(o, "messages");
    let msg = |key: &str, fallback: &str| -> String {
        let v = get(messages, key);
        if truthy(v) {
            js_string(v)
        } else {
            fallback.to_string()
        }
    };
    if get(o, "phoneValid") == Some(&json!(false)) {
        return obj(vec![
            ("allowed", some(json!(false))),
            ("reason", some(json!("invalid_phone"))),
            (
                "message",
                some(json!(msg(
                    "invalidPhone",
                    "Please enter a valid Bangladeshi mobile number (01XXXXXXXXX)."
                ))),
            ),
        ]);
    }
    if truthy(get(o, "bridgeError")) {
        return if truthy(get(o, "failClosed")) {
            obj(vec![
                ("allowed", some(json!(false))),
                ("reason", some(json!("bridge_unavailable"))),
                (
                    "message",
                    some(json!(msg(
                        "unavailable",
                        "Checkout is temporarily unavailable. Please try again shortly."
                    ))),
                ),
            ])
        } else {
            obj(vec![
                ("allowed", some(json!(true))),
                ("reason", some(json!("bridge_unavailable_fail_open"))),
            ])
        };
    }
    let contact = get(o, "contact");
    if truthy(get(contact, "blocked")) {
        let reason = match get(contact, "reasons") {
            Some(Value::Array(a)) if !a.is_empty() => nullish(a.first(), None)
                .cloned()
                .unwrap_or_else(|| json!("phone_blocked")),
            _ => json!("phone_blocked"),
        };
        let reason_str = js_string(Some(&reason));
        let message = {
            let by_reason = get(messages, &reason_str);
            if truthy(by_reason) {
                js_string(by_reason)
            } else {
                msg(
                    "orderBlockPhone",
                    "This order cannot be placed. Please contact the store.",
                )
            }
        };
        return obj(vec![
            ("allowed", some(json!(false))),
            ("reason", some(reason)),
            ("message", some(json!(message))),
        ]);
    }
    let restriction = get(o, "restriction");
    if truthy(restriction) && get(restriction, "allowed") == Some(&json!(false)) {
        let message = if truthy(get(restriction, "message")) {
            js_string(get(restriction, "message"))
        } else {
            msg(
                "orderRestriction",
                "You have placed an order recently. Please wait before ordering again.",
            )
        };
        return obj(vec![
            ("allowed", some(json!(false))),
            (
                "reason",
                some(
                    nullish(get(restriction, "reason"), None)
                        .cloned()
                        .unwrap_or_else(|| json!("order_restriction")),
                ),
            ),
            ("message", some(json!(message))),
            ("supportPhone", get(restriction, "supportPhone").cloned()),
        ]);
    }
    obj(vec![
        ("allowed", some(json!(true))),
        (
            "deferToSite",
            some(json!(get(restriction, "deferToSite") == Some(&json!(true)))),
        ),
        ("restriction", restriction.cloned()),
    ])
}

/// `validPhoneForCheckout(phone, phoneValidation)`: empty field never blocks.
pub fn valid_phone_for_checkout(phone: Option<&Value>, phone_validation: Option<&Value>) -> bool {
    if get(phone_validation, "enabled") == Some(&json!(false)) {
        return true;
    }
    if !truthy(phone) {
        return true;
    }
    normalize_bd_phone(phone).is_some()
}

/// `clientIpFrom({bodyIp, forwardedFor, remoteAddress})`: explicit body IP
/// wins, then x-forwarded-for first hop, then socket address; "" unknown.
pub fn client_ip_from(opts: &Value) -> String {
    let o = Some(opts);
    let clean = |v: Option<&Value>| -> String {
        let s = js_string_or_empty(v);
        let s = s.trim();
        let s = s.strip_prefix("::ffff:").unwrap_or(s);
        if (3..=45).contains(&s.len())
            && s.bytes()
                .all(|c| c.is_ascii_hexdigit() || c == b'.' || c == b':')
        {
            s.to_string()
        } else {
            String::new()
        }
    };
    let forwarded = js_string_or_empty(get(o, "forwardedFor"));
    let first_hop = forwarded.split(',').next().unwrap_or("");
    let body = clean(get(o, "bodyIp"));
    if !body.is_empty() {
        return body;
    }
    let hop = clean(Some(&json!(first_hop)));
    if !hop.is_empty() {
        return hop;
    }
    clean(get(o, "remoteAddress"))
}

/// `duplicateWarnings({webPixels, scriptTags, ownAppId})`: heuristic
/// duplicate-source detection + mandatory manual built-in-sharing check.
pub fn duplicate_warnings(opts: &Value) -> Value {
    let o = Some(opts);
    let own_app_id = get(o, "ownAppId");
    let mut warnings: Vec<Value> = Vec::new();
    if let Some(Value::Array(pixels)) = get(o, "webPixels") {
        for px in pixels {
            let app_id = nullish(get(get(Some(px), "app"), "id"), get(Some(px), "appId"));
            if truthy(own_app_id) && js_string(app_id) == js_string(own_app_id) {
                continue;
            }
            let title = nullish(get(get(Some(px), "app"), "title"), nullish(app_id, None));
            let title_str = match title {
                None => "unknown app".to_string(),
                v => js_string(v),
            };
            warnings.push(obj(vec![
                ("code", some(json!("other_web_pixel"))),
                (
                    "message",
                    some(json!(format!(
                        "Another web pixel is active ({title_str}). Duplicate events will double-count; remove it or turn its data sharing off."
                    ))),
                ),
            ]));
        }
    }
    if let Some(Value::Array(tags)) = get(o, "scriptTags") {
        for st in tags {
            let src = js_string_or_empty(get(Some(st), "src"));
            let lower = src.to_lowercase();
            // JS regex dots are wildcards: /connect\.facebook\.net|.../i
            let dot_match = |pattern: &str| {
                let p: Vec<char> = pattern.chars().collect();
                let text: Vec<char> = lower.chars().collect();
                !p.is_empty()
                    && text.len() >= p.len()
                    && (0..=text.len() - p.len()).any(|start| {
                        p.iter()
                            .enumerate()
                            .all(|(i, pc)| *pc == '.' || *pc == text[start + i])
                    })
            };
            if [
                "connect.facebook.net",
                "analytics.tiktok.com",
                "googletagmanager.com",
                "clarity.ms",
            ]
            .iter()
            .any(|needle| dot_match(needle))
            {
                warnings.push(obj(vec![
                    ("code", some(json!("pixel_script_tag"))),
                    (
                        "message",
                        some(json!(format!(
                            "Theme/script-tag pixel loader detected ({}). Remove it — EcoMate sends these events.",
                            slice_units(&src, 120)
                        ))),
                    ),
                ]));
            }
        }
    }
    warnings.push(obj(vec![
        ("code", some(json!("builtin_data_sharing_manual_check"))),
        (
            "message",
            some(json!(
                "Manual check required: Shopify Settings → Customer events / Facebook & Instagram / Google & YouTube / TikTok channels — built-in data sharing must be OFF, otherwise Shopify fires its own Purchase outside EcoMate control. Shopify does not expose this toggle via API."
            )),
        ),
    ]));
    Value::Array(warnings)
}

// ---------------------------------------------------------------------------
// attribution.mjs
// ---------------------------------------------------------------------------

pub const ATTRIBUTION_KEYS: [&str; 15] = [
    "fbp",
    "fbc",
    "fbclid",
    "ttclid",
    "gclid",
    "gbraid",
    "wbraid",
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_content",
    "utm_term",
    "ctx_id",
    "landing_url",
    "referrer",
];

const ATTRIBUTION_MAX_LEN: usize = 512;

/// `sanitizeAttribution(raw = {})`; synthesises fbc from fbclid when the
/// _fbc cookie is absent (Meta format `fb.1.<ms>.<fbclid>`).
pub fn sanitize_attribution(raw: Option<&Value>) -> Value {
    let mut out: Vec<(&str, String)> = Vec::new();
    for k in ATTRIBUTION_KEYS {
        if let Some(Value::String(v)) = get(raw, k) {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                out.push((k, slice_units(trimmed, ATTRIBUTION_MAX_LEN)));
            }
        }
    }
    let has_fbc = out.iter().any(|(k, _)| *k == "fbc");
    let fbclid = out
        .iter()
        .find(|(k, _)| *k == "fbclid")
        .map(|(_, v)| v.clone());
    if !has_fbc {
        if let Some(fbclid) = fbclid {
            out.push(("fbc", format!("fb.1.{}.{fbclid}", now_ms())));
        }
    }
    Value::Object(
        out.into_iter()
            .map(|(k, v)| (k.to_string(), json!(v)))
            .collect(),
    )
}

/// `attributionFromUrl(url)`: query attribution + origin/path landing_url;
/// unparseable -> {}.
pub fn attribution_from_url(url: &str) -> Value {
    let Some(u) = parse_url(url) else {
        return json!({});
    };
    let mut raw = Map::new();
    for k in ATTRIBUTION_KEYS {
        if let Some(v) = u.search_param(k) {
            if !v.is_empty() {
                raw.insert(k.to_string(), json!(v));
            }
        }
    }
    raw.insert(
        "landing_url".to_string(),
        json!(format!(
            "{}{}",
            u.origin(),
            if u.path.is_empty() { "/" } else { &u.path }
        )),
    );
    sanitize_attribution(Some(&Value::Object(raw)))
}

/// `mergeAttribution(existing, incoming)`: first-touch wins for click
/// ids/UTMs; fbp/fbc refresh to the latest cookie.
pub fn merge_attribution(existing: Option<&Value>, incoming: Option<&Value>) -> Value {
    let mut out = Map::new();
    if let Value::Object(m) = sanitize_attribution(incoming) {
        out.extend(m);
    }
    if let Value::Object(m) = sanitize_attribution(existing) {
        out.extend(m);
    }
    for k in ["fbp", "fbc"] {
        if truthy(get(incoming, k)) {
            out.insert(
                k.to_string(),
                json!(slice_units(
                    &js_string(get(incoming, k)),
                    ATTRIBUTION_MAX_LEN
                )),
            );
        }
    }
    sanitize_attribution(Some(&Value::Object(out)))
}

/// `cartAttributes(attr)`: one `_ecomate_<key>` per identifier (the shape
/// EcoMate ingest reads) plus the `_ecomate_attribution` JSON blob.
pub fn cart_attributes(attr: Option<&Value>) -> Value {
    let clean = sanitize_attribution(attr);
    let Value::Object(clean_map) = &clean else {
        return json!({});
    };
    if clean_map.is_empty() {
        return json!({});
    }
    // Blob string in JS insertion order: ATTRIBUTION_KEYS order, with a
    // synthesised fbc appended last (matching sanitizeAttribution).
    let mut ordered: Vec<(&str, Option<Value>)> = Vec::new();
    for k in ATTRIBUTION_KEYS {
        if let Some(v) = clean_map.get(k) {
            if k == "fbc"
                && get(attr, "fbc")
                    .and_then(Value::as_str)
                    .is_none_or(|s| s.trim().is_empty())
            {
                continue; // synthesised: appended after the loop in JS
            }
            ordered.push((k, Some(v.clone())));
        }
    }
    if let Some(v) = clean_map.get("fbc") {
        if get(attr, "fbc")
            .and_then(Value::as_str)
            .is_none_or(|s| s.trim().is_empty())
        {
            ordered.push(("fbc", Some(v.clone())));
        }
    }
    let mut out = Map::new();
    out.insert(
        "_ecomate_attribution".to_string(),
        json!(stringify_obj(ordered)),
    );
    for (k, v) in clean_map {
        out.insert(format!("_ecomate_{k}"), v.clone());
    }
    Value::Object(out)
}

/// `attributionFromNoteAttributes(noteAttributes = [])`: per-key entries
/// merged under the JSON blob (blob wins, ctx_id falls back to per-key).
pub fn attribution_from_note_attributes(note_attributes: Option<&Value>) -> Value {
    let mut map: Map<String, Value> = Map::new();
    if let Some(Value::Array(list)) = note_attributes {
        for na in list {
            let name = get(Some(na), "name");
            if truthy(name) {
                if let Some(Value::String(v)) = get(Some(na), "value") {
                    map.insert(js_string(name), json!(v));
                }
            }
        }
    }
    let mut per_key = Map::new();
    for k in ATTRIBUTION_KEYS {
        if let Some(v) = map.get(&format!("_ecomate_{k}")) {
            if truthy(Some(v)) {
                per_key.insert(k.to_string(), v.clone());
                continue;
            }
        }
        if let Some(v) = map.get(k) {
            if truthy(Some(v)) {
                per_key.insert(k.to_string(), v.clone());
            }
        }
    }
    let blob = map.get("_ecomate_attribution").and_then(Value::as_str);
    let parsed: Option<Value> = match blob {
        Some(s) if !s.is_empty() => match serde_json::from_str::<Value>(s) {
            Ok(v) => Some(v),
            Err(_) => {
                return sanitize_attribution(Some(&Value::Object(per_key)));
            }
        },
        _ => Some(json!({})),
    };
    match parsed {
        // {...perKey, ...null} is fine in JS but parsed.ctx_id throws ->
        // catch -> per-key only.
        Some(Value::Null) | None => sanitize_attribution(Some(&Value::Object(per_key))),
        Some(parsed) => {
            let mut merged = per_key.clone();
            if let Value::Object(p) = &parsed {
                for (k, v) in p {
                    merged.insert(k.clone(), v.clone());
                }
            }
            let ctx = nullish(get(Some(&parsed), "ctx_id"), per_key.get("ctx_id"));
            match ctx {
                Some(v) => {
                    merged.insert("ctx_id".to_string(), v.clone());
                }
                None => {
                    merged.remove("ctx_id");
                }
            }
            sanitize_attribution(Some(&Value::Object(merged)))
        }
    }
}

/// `hasAttribution(attr)`.
pub fn has_attribution(attr: Option<&Value>) -> bool {
    matches!(sanitize_attribution(attr), Value::Object(m) if !m.is_empty())
}

// ---------------------------------------------------------------------------
// districts.mjs — Bangladesh districts/thanas (64 districts; upazilas +
// metropolitan thanas, source credited in the Node original:
// @bangladeshi/bangladesh-address v3.1.0, MIT). Pipe-joined thana lists.
// ---------------------------------------------------------------------------

pub const DISTRICT_THANAS: [(&str, &str); 64] = [
    (
        "Dhaka",
        "Mirpur|Uttara|Mohammadpur|Dhanmondi|Gulshan|Banani|Badda|Motijheel|Jatrabari|Tejgaon|Rampura|Khilgaon|Pallabi|Kafrul|Shyampur|Demra|Hazaribagh|Lalbagh|Wari|Kotwali|Ramna|Shahbagh|Airport|Cantonment|Khilkhet|Vatara|Adabor|Sher-e-Bangla Nagar|Sutrapur|Sabujbagh|Dhamrai|Dohar|Keraniganj|Nawabganj|Savar",
    ),
    (
        "Bagerhat",
        "Bagerhat Sadar|Chitalmari|Fakirhat|Kachua|Mollahat|Mongla|Morrelganj|Rampal|Sarankhola",
    ),
    (
        "Bandarban",
        "Bandarban Sadar|Alikadam|Lama|Naikhongchhari|Rowangchhari|Ruma|Thanchi",
    ),
    (
        "Barguna",
        "Barguna Sadar|Amtali|Bamna|Betagi|Patharghata|Taltali",
    ),
    (
        "Barishal",
        "Barishal Sadar|Agailjhara|Babuganj|Bakerganj|Banaripara|Gaurnadi|Hizla|Mehendiganj|Muladi|Wazirpur",
    ),
    (
        "Bhola",
        "Bhola Sadar|Burhanuddin|Char Fasson|Daulatkhan|Lalmohan|Manpura|Tazumuddin",
    ),
    (
        "Bogura",
        "Bogura Sadar|Adamdighi|Dhunat|Dhupchanchia|Gabtali|Kahaloo|Mokamtola|Nandigram|Sariakandi|Shajahanpur|Sherpur|Shibganj|Sonatala",
    ),
    (
        "Brahmanbaria",
        "Brahmanbaria Sadar|Akhaura|Ashuganj|Bancharampur|Bijoynagar|Kasba|Nabinagar|Nasirnagar|Sarail",
    ),
    (
        "Chandpur",
        "Chandpur Sadar|Faridganj|Haimchar|Haziganj|Kachua|Matlab Dakkhin|Matlab Uttar|Shahrasti",
    ),
    (
        "Chapainawabganj",
        "Chapainawabganj Sadar|Bholahat|Gomastapur|Nachole|Shibganj",
    ),
    (
        "Chattogram",
        "Kotwali|Pahartali|Double Mooring|Panchlaish|Chandgaon|Bayazid|Halishahar|Patenga|Bakalia|Chawkbazar|Khulshi|Akbar Shah|Sadarghat|Bandar|EPZ|Anwara|Banshkhali|Boalkhali|Chandanaish|Fatikchhari|Hathazari|Lohagara|Mirsharai|Patiya|Rangunia|Raozan|Sandwip|Satkania|Sitakunda|Karnaphuli",
    ),
    (
        "Chuadanga",
        "Chuadanga Sadar|Alamdanga|Damurhuda|Jibannagar",
    ),
    (
        "Cox's Bazar",
        "Cox's Bazar Sadar|Chakaria|Eidgaon|Kutubdia|Maheshkhali|Pekua|Ramu|Teknaf|Ukhia",
    ),
    (
        "Cumilla",
        "Cumilla Sadar|Barura|Brahmanpara|Burichang|Chandina|Chauddagram|Cumilla Sadar Dakshin|Daudkandi|Debidwar|Homna|Laksam|Lalmai|Meghna|Monohorgonj|Muradnagar|Nangalkot|Titas",
    ),
    (
        "Dinajpur",
        "Dinajpur Sadar|Biral|Birampur|Birganj|Bochaganj|Chirirbandar|Ghoraghat|Hakimpur|Kaharole|Khansama|Nawabganj|Parbatipur|Phulbari",
    ),
    (
        "Faridpur",
        "Faridpur Sadar|Alfadanga|Bhanga|Boalmari|Charbhadrasan|Madhukhali|Nagarkanda|Sadarpur|Shaltha",
    ),
    (
        "Feni",
        "Feni Sadar|Chagalnaiya|Daganbhuiyan|Fulgazi|Parshuram|Sonagazi",
    ),
    (
        "Gaibandha",
        "Gaibandha Sadar|Fulchhari|Gobindaganj|Palashbari|Sadullapur|Saghata|Sundarganj",
    ),
    (
        "Gazipur",
        "Gazipur Sadar|Kaliakair|Kaliganj|Kapasia|Sreepur|Tongi East|Tongi West",
    ),
    (
        "Gopalganj",
        "Gopalganj Sadar|Kashiani|Kotalipara|Muksudpur|Tungipara",
    ),
    (
        "Habiganj",
        "Habiganj Sadar|Ajmiriganj|Bahubal|Baniachang|Chunarughat|Lakhai|Madhabpur|Nabiganj|Shayestaganj",
    ),
    (
        "Jamalpur",
        "Jamalpur Sadar|Baksiganj|Dewanganj|Islampur|Madarganj|Melandaha|Sarishabari",
    ),
    (
        "Jashore",
        "Jashore Sadar|Abhaynagar|Bagherpara|Chaugachha|Jhikargachha|Keshabpur|Manirampur|Sharsha",
    ),
    ("Jhalokati", "Jhalokati Sadar|Kathalia|Nalchity|Rajapur"),
    (
        "Jhenaidah",
        "Jhenaidah Sadar|Harinakunda|Kaliganj|Kotchandpur|Maheshpur|Shailkupa",
    ),
    (
        "Joypurhat",
        "Joypurhat Sadar|Akkelpur|Kalai|Khetlal|Panchbibi",
    ),
    (
        "Khagrachhari",
        "Khagrachhari Sadar|Dighinala|Guimara|Lakshmichhari|Mahalchhari|Manikchhari|Matiranga|Panchhari|Ramgarh",
    ),
    (
        "Khulna",
        "Khulna Sadar|Aranghata|Batiaghata|Dacope|Daulatpur|Dighalia|Dumuria|Harintana|Khalishpur|Khan Jahan Ali|Koyra|Labanchora|Paikgachha|Phultala|Rupsa|Sonadanga|Terokhada",
    ),
    (
        "Kishoreganj",
        "Kishoreganj Sadar|Astagram|Bajitpur|Bhairab|Hossainpur|Itna|Karimganj|Katiadi|Kuliarchar|Mithamain|Nikli|Pakundia|Tarail",
    ),
    (
        "Kurigram",
        "Kurigram Sadar|Bhurungamari|Char Rajibpur|Chilmari|Nageshwari|Phulbari|Rajarhat|Rowmari|Ulipur",
    ),
    (
        "Kushtia",
        "Kushtia Sadar|Bheramara|Daulatpur|Khoksa|Kumarkhali|Mirpur",
    ),
    (
        "Lakshmipur",
        "Lakshmipur Sadar|Kamalnagar|Raipur|Ramganj|Ramgati",
    ),
    (
        "Lalmonirhat",
        "Lalmonirhat Sadar|Aditmari|Hatibandha|Kaliganj|Patgram",
    ),
    ("Madaripur", "Madaripur Sadar|Dasar|Kalkini|Rajoir|Shibchar"),
    ("Magura", "Magura Sadar|Mohammadpur|Shalikha|Sreepur"),
    (
        "Manikganj",
        "Manikganj Sadar|Daulatpur|Ghior|Harirampur|Saturia|Shibalaya|Singair",
    ),
    ("Meherpur", "Meherpur Sadar|Gangni|Mujibnagar"),
    (
        "Moulvibazar",
        "Moulvibazar Sadar|Barlekha|Juri|Kamalganj|Kulaura|Rajnagar|Sreemangal",
    ),
    (
        "Munshiganj",
        "Munshiganj Sadar|Gazaria|Lohajang|Sirajdikhan|Sreenagar|Tongibari",
    ),
    (
        "Mymensingh",
        "Mymensingh Sadar|Bhaluka|Dhobaura|Fulbaria|Gaffargaon|Gauripur|Haluaghat|Ishwarganj|Muktagachha|Nandail|Phulpur|Tarakanda|Trishal",
    ),
    (
        "Naogaon",
        "Naogaon Sadar|Atrai|Badalgachhi|Dhamoirhat|Manda|Mohadevpur|Niamatpur|Patnitala|Porsha|Raninagar|Sapahar",
    ),
    ("Narail", "Narail Sadar|Kalia|Lohagara"),
    (
        "Narayanganj",
        "Narayanganj Sadar|Araihazar|Bandar|Fatullah|Rupganj|Siddhirganj|Sonargaon",
    ),
    (
        "Narsingdi",
        "Narsingdi Sadar|Belabo|Monohardi|Palash|Raipura|Shibpur",
    ),
    (
        "Natore",
        "Natore Sadar|Bagatipara|Baraigram|Gurudaspur|Lalpur|Naldanga|Singra",
    ),
    (
        "Netrokona",
        "Netrokona Sadar|Atpara|Barhatta|Durgapur|Kalmakanda|Kendua|Khaliajuri|Madan|Mohanganj|Purbadhala",
    ),
    (
        "Nilphamari",
        "Nilphamari Sadar|Dimla|Domar|Jaldhaka|Kishoreganj|Saidpur",
    ),
    (
        "Noakhali",
        "Noakhali Sadar|Begumganj|Chatkhil|Companyganj|Hatia|Kabirhat|Senbagh|Sonaimuri|Subarnachar",
    ),
    (
        "Pabna",
        "Pabna Sadar|Atgharia|Bera|Bhangura|Chatmohar|Faridpur|Ishwardi|Santhia|Sujanagar",
    ),
    (
        "Panchagarh",
        "Panchagarh Sadar|Atwari|Boda|Debiganj|Tetulia",
    ),
    (
        "Patuakhali",
        "Patuakhali Sadar|Bauphal|Dashmina|Dumki|Galachipa|Kalapara|Mirzaganj|Rangabali",
    ),
    (
        "Pirojpur",
        "Pirojpur Sadar|Bhandaria|Kaukhali|Mathbaria|Nazirpur|Nesarabad|Zianagar",
    ),
    (
        "Rajbari",
        "Rajbari Sadar|Baliakandi|Goalandaghat|Kalukhali|Pangsha",
    ),
    (
        "Rajshahi",
        "Bagha|Bagmara|Boalia|Charghat|Durgapur|Godagari|Mohanpur|Motihar|Paba|Puthia|Rajpara|Shah Makhdum|Tanore",
    ),
    (
        "Rangamati",
        "Rangamati Sadar|Bagaichhari|Barkal|Belaichhari|Juraichhari|Kaptai|Kaukhali|Langadu|Nannerchar|Rajasthali",
    ),
    (
        "Rangpur",
        "Rangpur Sadar|Badarganj|Gangachara|Kaunia|Mithapukur|Pirgachha|Pirganj|Taraganj",
    ),
    (
        "Satkhira",
        "Satkhira Sadar|Assasuni|Debhata|Kalaroa|Kaliganj|Shyamnagar|Tala",
    ),
    (
        "Shariatpur",
        "Shariatpur Sadar|Bhedarganj|Damudya|Gosairhat|Jajira|Naria",
    ),
    (
        "Sherpur",
        "Sherpur Sadar|Jhenaigati|Nakla|Nalitabari|Sreebardi",
    ),
    (
        "Sirajganj",
        "Sirajganj Sadar|Belkuchi|Chauhali|Kamarkhanda|Kazipur|Raiganj|Shahjadpur|Tarash|Ullahpara",
    ),
    (
        "Sunamganj",
        "Sunamganj Sadar|Bishwambharpur|Chhatak|Derai|Dharmapasha|Dowarabazar|Jagannathpur|Jamalganj|Madhyanagar|Shantiganj|Sulla|Tahirpur",
    ),
    (
        "Sylhet",
        "Sylhet Sadar|Balaganj|Beanibazar|Bishwanath|Companiganj|Dakshin Surma|Fenchuganj|Golapganj|Gowainghat|Jaintiapur|Kanaighat|Osmaninagar|Zakiganj",
    ),
    (
        "Tangail",
        "Tangail Sadar|Basail|Bhuapur|Delduar|Dhanbari|Ghatail|Gopalpur|Kalihati|Madhupur|Mirzapur|Nagarpur|Sakhipur",
    ),
    (
        "Thakurgaon",
        "Thakurgaon Sadar|Baliadangi|Haripur|Pirganj|Ranisankail",
    ),
];

pub const DISTRICTS: [&str; 64] = [
    "Dhaka",
    "Bagerhat",
    "Bandarban",
    "Barguna",
    "Barishal",
    "Bhola",
    "Bogura",
    "Brahmanbaria",
    "Chandpur",
    "Chapainawabganj",
    "Chattogram",
    "Chuadanga",
    "Cox's Bazar",
    "Cumilla",
    "Dinajpur",
    "Faridpur",
    "Feni",
    "Gaibandha",
    "Gazipur",
    "Gopalganj",
    "Habiganj",
    "Jamalpur",
    "Jashore",
    "Jhalokati",
    "Jhenaidah",
    "Joypurhat",
    "Khagrachhari",
    "Khulna",
    "Kishoreganj",
    "Kurigram",
    "Kushtia",
    "Lakshmipur",
    "Lalmonirhat",
    "Madaripur",
    "Magura",
    "Manikganj",
    "Meherpur",
    "Moulvibazar",
    "Munshiganj",
    "Mymensingh",
    "Naogaon",
    "Narail",
    "Narayanganj",
    "Narsingdi",
    "Natore",
    "Netrokona",
    "Nilphamari",
    "Noakhali",
    "Pabna",
    "Panchagarh",
    "Patuakhali",
    "Pirojpur",
    "Rajbari",
    "Rajshahi",
    "Rangamati",
    "Rangpur",
    "Satkhira",
    "Shariatpur",
    "Sherpur",
    "Sirajganj",
    "Sunamganj",
    "Sylhet",
    "Tangail",
    "Thakurgaon",
];

pub fn district_thanas_map() -> Value {
    Value::Object(
        DISTRICT_THANAS
            .iter()
            .map(|(k, v)| (k.to_string(), json!(v)))
            .collect(),
    )
}

fn district_norm(v: Option<&Value>) -> String {
    // String(v ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
    let s = js_string_or_empty(v);
    s.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// `canonicalDistrict(raw)`: canonical spelling or None, case/space-insensitive.
pub fn canonical_district(raw: Option<&Value>) -> Option<&'static str> {
    let wanted = district_norm(raw);
    if wanted.is_empty() {
        return None;
    }
    DISTRICTS
        .iter()
        .find(|d| district_norm(Some(&json!(d))) == wanted)
        .copied()
}

/// `thanasForDistrict(district)`.
pub fn thanas_for_district(district: Option<&Value>) -> Vec<&'static str> {
    match canonical_district(district) {
        Some(d) => DISTRICT_THANAS
            .iter()
            .find(|(k, _)| *k == d)
            .map(|(_, v)| v.split('|').collect())
            .unwrap_or_default(),
        None => Vec::new(),
    }
}

/// `canonicalThana(district, thana)`: canonical spelling or None when the
/// thana is not in that district's list.
pub fn canonical_thana(district: Option<&Value>, thana: Option<&Value>) -> Option<&'static str> {
    let wanted = district_norm(thana);
    if wanted.is_empty() {
        return None;
    }
    thanas_for_district(district)
        .into_iter()
        .find(|t| district_norm(Some(&json!(t))) == wanted)
}

/// `districtsPayload()`: wire shape for the COD popup selects.
pub fn districts_payload() -> Value {
    Value::Object(
        DISTRICTS
            .iter()
            .map(|d| {
                (
                    d.to_string(),
                    Value::Array(
                        thanas_for_district(Some(&json!(d)))
                            .into_iter()
                            .map(|t| json!(t))
                            .collect(),
                    ),
                )
            })
            .collect(),
    )
}

// ---------------------------------------------------------------------------
// Tests — mirror the Node suites for these modules (app.test.mjs events /
// server-mode / attribution / guards / config / google-ads / blocklist,
// cod.test.mjs districts / cod-config, thankyou-admin.test.mjs thank-you
// model / pixel+function toggles) plus coverage for exported helpers the
// Node suites do not reach. tracking.test.mjs covers tracking.mjs (another
// slice); only its sha256 vector shape is mirrored here via sha256_hex.
// ---------------------------------------------------------------------------

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    fn at<'a>(v: &'a Value, path: &[&str]) -> Option<&'a Value> {
        let mut cur = Some(v);
        for k in path {
            cur = get(cur, k);
        }
        cur
    }

    #[test]
    fn events_checkout_completed_never_maps_sku_content_id() {
        assert_eq!(canonical_event(Some("checkout_completed")), None);
        assert_eq!(canonical_event(Some("Purchase")), None);
        assert_eq!(canonical_event(Some("product_viewed")), Some("ViewContent"));
        assert_eq!(
            content_id(&json!({"sku": " ABC-1 "})).as_deref(),
            Some("ABC-1")
        );
        assert_eq!(
            content_id(&json!({"variantId": "gid://shopify/ProductVariant/42"})).as_deref(),
            Some("shopify-variant:42")
        );
        assert_eq!(
            content_id(&json!({"productId": "gid://shopify/Product/7"})).as_deref(),
            Some("shopify-product:7")
        );
        assert_eq!(content_id(&json!({})), None);
        let err = build_event(&json!({"shopifyEventName": "checkout_completed", "eventId": "e1"}))
            .unwrap_err();
        assert!(err.contains("Purchase is EcoMate-only"), "{err}");
        let ev = build_event(&json!({
            "shopifyEventName": "product_added_to_cart", "eventId": "evt-1", "currency": "bdt",
            "items": [{"sku": "SKU1", "quantity": 2, "price": 500},
                      {"variantId": "9", "quantity": 1, "price": 100}],
        }))
        .unwrap();
        assert_eq!(
            at(&ev, &["contentIds"]),
            Some(&json!(["SKU1", "shopify-variant:9"]))
        );
        assert_eq!(at(&ev, &["value"]), Some(&json!(1100)));
        assert_eq!(at(&ev, &["skuMissingCount"]), Some(&json!(1)));
        assert_eq!(at(&ev, &["currency"]), Some(&json!("BDT")));
        assert_eq!(at(&ev, &["bridgeEventName"]), Some(&json!("add_to_cart")));
        let meta = meta_capi_payload(&ev, &json!({"fbp": "fb.1.2.3"})).unwrap();
        assert_eq!(
            at(&meta, &["data"])
                .and_then(|d| d.get(0))
                .and_then(|d| get(Some(d), "event_name")),
            Some(&json!("AddToCart"))
        );
        let tt = tiktok_payload(&ev, &json!({"pixelCode": "P"})).unwrap();
        assert_eq!(
            tt.pointer("/data/0/properties/contents/0/content_id"),
            Some(&json!("SKU1"))
        );
        let ga = ga4_payload(&ev, &json!({})).unwrap();
        assert_eq!(ga.pointer("/events/0/name"), Some(&json!("add_to_cart")));
        let err = meta_capi_payload(&json!({"eventName": "Purchase"}), &json!({})).unwrap_err();
        assert!(err.contains("Never send Purchase"), "{err}");
        assert!(tiktok_payload(&json!({"eventName": "refund"}), &json!({})).is_err());
        assert!(ga4_payload(&json!({"eventName": "purchase"}), &json!({})).is_err());
    }

    #[test]
    fn events_build_validation_items_and_value() {
        assert!(build_event(&json!({"shopifyEventName": "page_viewed"})).is_err());
        assert!(
            build_event(&json!({"shopifyEventName": "page_viewed", "eventId": "bad id!"})).is_err()
        );
        assert!(
            build_event(&json!({"shopifyEventName": "unknown_thing", "eventId": "e1"})).is_err()
        );
        let items = normalize_items(Some(&json!([
            {"sku": "A", "quantity": 0, "price": null, "name": "x"},
            {"quantity": 2},
            {"variantId": "5", "quantity": 2.9, "price": "12.5"},
        ])));
        // quantity 0 -> 1; price null -> Number(null) = 0 (present);
        // id-less item dropped; 2.9 floors to 2; string price coerces.
        assert_eq!(items.as_array().map(Vec::len), Some(2));
        assert_eq!(items.pointer("/0/quantity"), Some(&json!(1)));
        assert_eq!(items.pointer("/0/price"), Some(&json!(0)));
        assert_eq!(items.pointer("/1/quantity"), Some(&json!(2)));
        assert_eq!(items.pointer("/1/price"), Some(&json!(12.5)));
        assert_eq!(event_value(&items, None), Some(25.0));
        assert_eq!(event_value(&json!([]), Some(&json!(42))), Some(42.0));
        assert_eq!(event_value(&json!([]), None), None);
        assert_eq!(event_value(&json!([]), Some(&Value::Null)), Some(0.0));
    }

    #[test]
    fn server_mode_direct_needs_tokens_bridge_only_when_explicit() {
        assert_eq!(server_mode(Some(&json!({})), None), "direct-unconfigured");
        assert_eq!(
            server_mode(Some(&json!({"serverTokens": {}})), None),
            "direct-unconfigured"
        );
        assert_eq!(
            server_mode(
                Some(
                    &json!({"serverTokens": {"metaDestinations": [{"pixelId": "1", "accessToken": "t"}]}})
                ),
                None
            ),
            "direct"
        );
        assert_eq!(
            server_mode(
                Some(&json!({"serverTokens": {"tiktokAccessToken": "t"}})),
                None
            ),
            "direct"
        );
        assert_eq!(server_mode(Some(&json!({})), Some("bridge")), "bridge");
        assert_eq!(
            server_mode(
                Some(&json!({"serverTokens": {"ga4ApiSecret": "s"}})),
                Some("off")
            ),
            "off"
        );
        assert_eq!(server_mode(None, None), "direct-unconfigured");
    }

    #[test]
    fn attribution_fbc_synthesis_first_touch_merge_note_round_trip() {
        let synth = sanitize_attribution(Some(&json!({"fbclid": "abc"})));
        let fbc = at(&synth, &["fbc"]).and_then(Value::as_str).unwrap_or("");
        assert!(fbc.starts_with("fb.1.") && fbc.ends_with(".abc"), "{fbc}");
        let merged = merge_attribution(
            Some(&json!({"utm_source": "fb", "fbp": "old"})),
            Some(&json!({"utm_source": "google", "fbp": "new"})),
        );
        assert_eq!(at(&merged, &["utm_source"]), Some(&json!("fb")));
        assert_eq!(at(&merged, &["fbp"]), Some(&json!("new")));
        let attrs = cart_attributes(Some(&json!({
            "fbp": "fb.1.1.1", "fbc": "fb.1.2.c", "gclid": "g1", "ctx_id": "ctx_1",
        })));
        assert_eq!(at(&attrs, &["_ecomate_fbp"]), Some(&json!("fb.1.1.1")));
        assert_eq!(at(&attrs, &["_ecomate_fbc"]), Some(&json!("fb.1.2.c")));
        assert_eq!(at(&attrs, &["_ecomate_gclid"]), Some(&json!("g1")));
        assert_eq!(at(&attrs, &["_ecomate_ctx_id"]), Some(&json!("ctx_1")));
        let note: Vec<Value> = attrs
            .as_object()
            .map(|m| {
                m.iter()
                    .map(|(name, value)| json!({"name": name, "value": value}))
                    .collect()
            })
            .unwrap_or_default();
        let back = attribution_from_note_attributes(Some(&Value::Array(note)));
        assert_eq!(at(&back, &["fbp"]), Some(&json!("fb.1.1.1")));
        assert_eq!(at(&back, &["ctx_id"]), Some(&json!("ctx_1")));
        assert_eq!(cart_attributes(Some(&json!({}))), json!({}));
        assert!(!has_attribution(Some(&json!({"nope": "x"}))));
        assert!(has_attribution(Some(&json!({"gclid": "g"}))));
    }

    #[test]
    fn attribution_url_parsing() {
        let a = attribution_from_url(
            "https://shop.example/products/x?utm_source=fb&gclid=g1&fbclid=click1&empty=&other=1",
        );
        assert_eq!(at(&a, &["utm_source"]), Some(&json!("fb")));
        assert_eq!(at(&a, &["gclid"]), Some(&json!("g1")));
        assert_eq!(
            at(&a, &["landing_url"]),
            Some(&json!("https://shop.example/products/x"))
        );
        assert!(
            at(&a, &["fbc"])
                .and_then(Value::as_str)
                .is_some_and(|s| s.ends_with(".click1"))
        );
        assert_eq!(attribution_from_url("not a url"), json!({}));
        // Blob wins over per-key, ctx_id falls back; broken blob -> per-key.
        let back = attribution_from_note_attributes(Some(&json!([
            {"name": "_ecomate_ctx_id", "value": "ctx_per_key"},
            {"name": "_ecomate_attribution", "value": "{\"utm_source\":\"blob\"}"},
        ])));
        assert_eq!(at(&back, &["utm_source"]), Some(&json!("blob")));
        assert_eq!(at(&back, &["ctx_id"]), Some(&json!("ctx_per_key")));
        let back = attribution_from_note_attributes(Some(&json!([
            {"name": "_ecomate_gclid", "value": "g9"},
            {"name": "_ecomate_attribution", "value": "not-json"},
        ])));
        assert_eq!(at(&back, &["gclid"]), Some(&json!("g9")));
    }

    #[test]
    fn guards_consent_cod_ceiling_site_only_decision_duplicates() {
        assert!(!consent_allows(
            &json!({"required": true, "marketingAllowed": false, "analyticsAllowed": false})
        ));
        assert!(consent_allows(&json!({"required": false})));
        assert!(!consent_allows(
            &json!({"required": false, "optedOut": true})
        ));
        assert!(consent_allows(
            &json!({"required": true, "analyticsAllowed": true})
        ));
        assert!(!cod_allowed(
            Some(&json!(5000)),
            Some(&json!({"enabled": true, "maxAmount": 3000}))
        ));
        assert!(cod_allowed(
            Some(&json!(2000)),
            Some(&json!({"enabled": true, "maxAmount": 3000}))
        ));
        assert!(cod_allowed(
            Some(&json!(99999)),
            Some(&json!({"enabled": false, "maxAmount": 1}))
        ));
        let now = date_parse_ms("2026-12-14T00:00:00Z");
        let orders = json!([
            {"createdAt": "2026-12-13T23:00:00Z", "phone": "01712345678"},
            {"createdAt": "2026-12-12T00:00:00Z", "phone": "+8801712345678"},
        ]);
        let r = site_only_restriction(&json!({
            "orders": orders, "phone": "+8801712345678",
            "maxOrders": 1, "timeWindowMinutes": 1440, "now": now,
        }));
        assert_eq!(r, json!({"allowed": false, "count": 1}));
        assert_eq!(
            at(
                &checkout_decision(&json!({"bridgeError": true})),
                &["allowed"]
            ),
            Some(&json!(true)),
            "fail-open default"
        );
        assert_eq!(
            at(
                &checkout_decision(&json!({"bridgeError": true, "failClosed": true})),
                &["allowed"]
            ),
            Some(&json!(false))
        );
        assert_eq!(
            at(
                &checkout_decision(
                    &json!({"contact": {"blocked": true, "reasons": ["phone_blocked"]}})
                ),
                &["allowed"]
            ),
            Some(&json!(false))
        );
        let warnings = duplicate_warnings(&json!({
            "webPixels": [{"app": {"id": "other", "title": "Other Pixel"}}],
            "scriptTags": [{"src": "https://connect.facebook.net/en_US/fbevents.js"}],
        }));
        assert_eq!(warnings.as_array().map(Vec::len), Some(3));
        // Own pixel is not a duplicate; manual check always present.
        let warnings = duplicate_warnings(&json!({
            "webPixels": [{"app": {"id": "mine", "title": "EcoMate"}}],
            "ownAppId": "mine",
        }));
        assert_eq!(warnings.as_array().map(Vec::len), Some(1));
    }

    #[test]
    fn guards_phone_gateway_decision_branches() {
        assert!(is_cod_gateway(Some(&json!("Cash on Delivery (COD)"))));
        assert!(is_cod_gateway(Some(&json!("cod"))));
        assert!(!is_cod_gateway(Some(&json!("bKash"))));
        assert!(!is_cod_gateway(Some(&json!("encode"))));
        assert!(valid_phone_for_checkout(
            Some(&json!("01712345678")),
            Some(&json!({}))
        ));
        assert!(
            valid_phone_for_checkout(Some(&json!("")), Some(&json!({}))),
            "empty never blocks"
        );
        assert!(!valid_phone_for_checkout(
            Some(&json!("01212345678")),
            Some(&json!({}))
        ));
        assert!(valid_phone_for_checkout(
            Some(&json!("01212345678")),
            Some(&json!({"enabled": false}))
        ));
        let d = checkout_decision(&json!({"phoneValid": false}));
        assert_eq!(at(&d, &["reason"]), Some(&json!("invalid_phone")));
        let d = checkout_decision(&json!({
            "restriction": {"allowed": false, "reason": "order_restriction",
                            "message": "wait", "supportPhone": "0171"},
        }));
        assert_eq!(at(&d, &["message"]), Some(&json!("wait")));
        assert_eq!(at(&d, &["supportPhone"]), Some(&json!("0171")));
        let d = checkout_decision(&json!({"restriction": {"allowed": true, "deferToSite": true}}));
        assert_eq!(at(&d, &["allowed"]), Some(&json!(true)));
        assert_eq!(at(&d, &["deferToSite"]), Some(&json!(true)));
    }

    #[test]
    fn config_normalisation_from_staging_bridge_shape() {
        let hash = sha256_hex("+8801712345678");
        let cfg = normalize_bridge_config(&json!({
            "version": 1, "storeId": "s1", "currency": "BDT",
            "platforms": {
                "meta": {"entitled": true, "enabled": true, "pixelIds": ["111"]},
                "tiktok": {"entitled": true, "enabled": false, "pixelCode": null},
                "ga4": {"entitled": true, "enabled": true, "measurementId": "G-1", "serverEvents": true},
                "clarity": {"entitled": true, "enabled": true, "projectId": "abc"},
                "googleAds": {"entitled": true, "enabled": true, "conversionId": "AW-123",
                              "conversionLabel": "PURCHASE-LABEL",
                              "labels": {"add_to_cart": "ATC-LABEL", "purchase": "PURCHASE-LABEL"}},
            },
            "externalTracking": {"model": "direct_pre_purchase_ecomate_purchase",
                                 "suppressPurchaseOnSite": true, "contentId": "sku"},
            "serverCredentials": {
                "meta": [{"pixelId": "111", "accessToken": "META-T"},
                         {"pixelId": "222", "accessToken": "META-T2"}],
                "tiktok": null,
                "ga4": {"measurementId": "G-1", "apiSecret": "GA4-S"},
                "googleAds": {"conversionId": "AW-123", "conversionLabel": "PURCHASE-LABEL", "labels": {}},
            },
            "consent": {"required": false},
            "blocking": {
                "messages": {"orderBlockPhone": "Blocked msg"},
                "phoneBlocklist": {
                    "version": 1, "algorithm": "sha256",
                    "generatedAt": "2026-12-13T00:00:00.000Z",
                    "expiresAt": "2026-12-16T00:00:00.000Z",
                    "phoneHashes": [hash],
                    "truncated": false,
                },
            },
            "wordpressCompanion": {
                "orderRestriction": {"enabled": true, "mode": "site_only", "maxOrders": 2, "timeWindowMinutes": 720},
                "incompleteCapture": {"enabled": true},
                "phoneValidation": {"enabled": true},
                "codCeiling": {"enabled": true, "maxAmount": 5000},
            },
        }));
        assert_eq!(
            cfg.pointer("/guards/orderRestriction/mode"),
            Some(&json!("site_only"))
        );
        assert_eq!(
            cfg.pointer("/guards/codCeiling/maxAmount"),
            Some(&json!(5000))
        );
        let pixel: Value = serde_json::from_str(&pixel_settings(
            &cfg,
            &json!({"appServerUrl": "https://app", "shop": "x.myshopify.com"}),
        ))
        .unwrap();
        assert_eq!(at(&pixel, &["metaPixelIds"]), Some(&json!(["111"])));
        assert_eq!(at(&pixel, &["tiktokPixelCode"]), Some(&Value::Null));
        assert_eq!(
            function_config(&cfg, None).pointer("/codCeiling/maxAmount"),
            Some(&json!(5000))
        );
        assert_eq!(
            cfg.pointer("/serverTokens/metaDestinations"),
            Some(&json!([
                {"pixelId": "111", "accessToken": "META-T"},
                {"pixelId": "222", "accessToken": "META-T2"},
            ]))
        );
        assert_eq!(
            cfg.pointer("/serverTokens/ga4ApiSecret"),
            Some(&json!("GA4-S"))
        );
        assert_eq!(
            cfg.pointer("/serverTokens/tiktokAccessToken"),
            Some(&Value::Null)
        );
        assert_eq!(
            cfg.pointer("/platforms/googleAds/conversionId"),
            Some(&json!("AW-123"))
        );
        assert_eq!(
            cfg.pointer("/platforms/googleAds/labels"),
            Some(&json!({"add_to_cart": "ATC-LABEL"})),
            "only pre-purchase labels survive; purchase label dropped"
        );
        assert_eq!(
            at(&pixel, &["googleAds"]),
            Some(&json!({"conversionId": "AW-123", "labels": {"add_to_cart": "ATC-LABEL"}}))
        );
        assert!(!pixel.to_string().contains("PURCHASE-LABEL"));
        assert_eq!(
            cfg.pointer("/externalTracking/suppressPurchaseOnSite"),
            Some(&json!(true))
        );
        assert_eq!(server_mode(Some(&cfg), None), "direct");
        assert_eq!(
            at(
                &normalize_bridge_config(&json!({"platforms": {}})),
                &["serverTokens"]
            ),
            Some(&Value::Null)
        );
        assert_eq!(at(&cfg, &["thankYou"]), Some(&Value::Null));
        assert!(
            at(&cfg, &["fetchedAt"])
                .and_then(Value::as_str)
                .is_some_and(|s| s.ends_with('Z'))
        );
    }

    #[test]
    fn google_ads_beacon_label_gated_purchase_never_client_ip() {
        let ev = build_event(&json!({
            "shopifyEventName": "product_added_to_cart", "eventId": "evt-9",
            "currency": "BDT", "items": [{"sku": "S1", "price": 100}],
        }))
        .unwrap();
        assert_eq!(
            google_ads_conversion_url(&ev, Some(&json!({"conversionId": "AW-123", "labels": {}})))
                .unwrap(),
            None,
            "no label configured for this event"
        );
        let url = google_ads_conversion_url(
            &ev,
            Some(&json!({"conversionId": "AW-123", "labels": {"add_to_cart": "ATC"}})),
        )
        .unwrap()
        .unwrap_or_default();
        assert!(
            url.starts_with("https://www.googleadservices.com/pagead/conversion/123/?"),
            "{url}"
        );
        assert!(url.contains("label=ATC"), "{url}");
        assert!(url.contains("oid=evt-9"), "{url}");
        assert!(
            google_ads_conversion_url(
                &json!({"eventName": "Purchase", "eventId": "x"}),
                Some(&json!({"conversionId": "AW-1", "labels": {}})),
            )
            .is_err()
        );
        assert_eq!(
            client_ip_from(&json!({"forwardedFor": "203.0.113.9, 10.0.0.1"})),
            "203.0.113.9"
        );
        assert_eq!(
            client_ip_from(&json!({"bodyIp": "198.51.100.2", "forwardedFor": "203.0.113.9"})),
            "198.51.100.2"
        );
        assert_eq!(
            client_ip_from(&json!({"remoteAddress": "::ffff:192.0.2.5"})),
            "192.0.2.5"
        );
        assert_eq!(client_ip_from(&json!({"forwardedFor": "not-an-ip!"})), "");
    }

    #[test]
    fn blocklist_snapshot_validation_function_metafield_no_public_leak() {
        let hash = sha256_hex("+8801712345678");
        let cfg = normalize_bridge_config(&json!({
            "platforms": {},
            "blocking": {
                "messages": {"orderBlockPhone": "Blocked msg"},
                "phoneBlocklist": {
                    "version": 1, "algorithm": "sha256",
                    "generatedAt": "2026-12-13T00:00:00.000Z",
                    "expiresAt": "2026-12-16T00:00:00.000Z",
                    "phoneHashes": [hash.clone(), hash.clone()],
                    "truncated": false,
                },
            },
        }));
        assert_eq!(
            cfg.pointer("/phoneBlocklist/phoneHashes"),
            Some(&json!([hash.clone()])),
            "deduped"
        );
        let function = function_config(&cfg, None);
        assert_eq!(
            function.pointer("/phoneBlocklist/expiresAt"),
            Some(&json!("2026-12-16T00:00:00.000Z")),
            "expiry preserved, never extended"
        );
        assert_eq!(
            at(&function, &["blockMessage"]),
            Some(&json!("Blocked msg"))
        );
        assert!(
            !public_config(&cfg, None).to_string().contains(&hash),
            "hashes never to browser surface"
        );
        let fresh = phone_blocklist_status(
            Some(&cfg),
            Some(date_parse_ms("2026-12-14T00:00:00Z") as i64),
        );
        assert_eq!(at(&fresh, &["count"]), Some(&json!(1)));
        assert_eq!(at(&fresh, &["stale"]), Some(&json!(false)));
        assert_eq!(at(&fresh, &["guardActive"]), Some(&json!(true)));
        let stale = phone_blocklist_status(
            Some(&cfg),
            Some(date_parse_ms("2026-12-17T00:00:00Z") as i64),
        );
        assert_eq!(at(&stale, &["guardActive"]), Some(&json!(false)));
        assert_eq!(normalize_phone_blocklist(None), Value::Null);
        assert_eq!(
            normalize_phone_blocklist(Some(&json!({
                "version": 1, "algorithm": "sha256",
                "expiresAt": "2026-12-16T00:00:00Z", "phoneHashes": ["01712345678"],
            }))),
            Value::Null,
            "plaintext refused"
        );
        assert_eq!(
            normalize_phone_blocklist(Some(&json!({
                "version": 1, "algorithm": "md5",
                "expiresAt": "2026-12-16T00:00:00Z", "phoneHashes": [hash.clone()],
            }))),
            Value::Null
        );
        assert_eq!(
            normalize_phone_blocklist(Some(&json!({
                "version": 1, "algorithm": "sha256",
                "expiresAt": "junk", "phoneHashes": [hash],
            }))),
            Value::Null
        );
        let empty = normalize_phone_blocklist(Some(&json!({
            "version": 1, "algorithm": "sha256",
            "expiresAt": "2026-12-16T00:00:00Z", "phoneHashes": [],
        })));
        assert_eq!(
            at(&empty, &["phoneHashes"]),
            Some(&json!([])),
            "known-empty is valid"
        );
        assert_eq!(
            at(
                &phone_blocklist_status(Some(&json!({"phoneBlocklist": null})), None),
                &["synced"]
            ),
            Some(&json!(false))
        );
    }

    #[test]
    fn sha256_hex_vectors() {
        assert_eq!(
            sha256_hex(""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(sha256_hex("+8801712345678").len(), 64);
        assert_eq!(sha256_hex(&"a".repeat(200)).len(), 64);
    }

    #[test]
    fn districts_64_districts_557_thanas_pair_validation() {
        assert_eq!(DISTRICTS.len(), 64);
        let payload = districts_payload();
        let total: usize = payload
            .as_object()
            .map(|m| {
                m.values()
                    .map(|v| v.as_array().map(Vec::len).unwrap_or(0))
                    .sum()
            })
            .unwrap_or(0);
        assert_eq!(total, 557);
        assert_eq!(
            canonical_thana(Some(&json!("dhaka")), Some(&json!(" mirpur "))),
            Some("Mirpur")
        );
        assert_eq!(
            canonical_thana(Some(&json!("Gazipur")), Some(&json!("Mirpur"))),
            None
        );
        assert_eq!(
            canonical_district(Some(&json!(" cox's   bazar "))),
            Some("Cox's Bazar")
        );
        assert_eq!(canonical_district(Some(&json!("Nowhere"))), None);
        assert!(thanas_for_district(Some(&json!("Dhaka"))).contains(&"Mirpur"));
        assert!(thanas_for_district(Some(&json!("Nowhere"))).is_empty());
    }

    #[test]
    fn cod_config_modes_field_modes_fail_open_default() {
        assert_eq!(
            at(&normalize_cod_config(&json!({})), &["mode"]),
            Some(&json!("both"))
        );
        assert_eq!(
            at(&normalize_cod_config(&json!({})), &["failClosed"]),
            Some(&json!(false))
        );
        assert_eq!(
            at(
                &normalize_cod_config(&json!({"mode": "cod-popup"})),
                &["popupEnabled"]
            ),
            Some(&json!(true))
        );
        assert_eq!(
            at(
                &normalize_cod_config(&json!({"mode": "cod_popup"})),
                &["nativeEnabled"]
            ),
            Some(&json!(false))
        );
        assert_eq!(
            at(
                &normalize_cod_config(&json!({"mode": "native"})),
                &["popupEnabled"]
            ),
            Some(&json!(false))
        );
        assert_eq!(
            at(&normalize_cod_config(&json!({"enabled": false})), &["mode"]),
            Some(&json!("native"))
        );
        let cfg = normalize_bridge_config(&json!({
            "wordpressCompanion": {"cod": {"mode": "cod_popup", "districtField": "required",
                                           "thanaField": "disabled", "failClosed": true}},
        }));
        assert_eq!(cfg.pointer("/cod/mode"), Some(&json!("cod_popup")));
        assert_eq!(cfg.pointer("/cod/districtField"), Some(&json!("required")));
        assert_eq!(cfg.pointer("/cod/thanaField"), Some(&json!("disabled")));
        assert_eq!(
            public_config(&cfg, None).pointer("/cod/failClosed"),
            Some(&json!(true))
        );
        assert_eq!(
            normalize_cod_mode(Some(&json!(" Shopify ")), "both"),
            "native"
        );
        assert_eq!(normalize_cod_mode(Some(&json!("bogus")), "both"), "both");
        assert_eq!(
            normalize_field_mode(Some(&json!(true)), "optional"),
            "required"
        );
        assert_eq!(
            normalize_field_mode(Some(&json!(false)), "optional"),
            "disabled"
        );
        let upsell = normalize_cod_config(&json!({
            "upsell": {"enabled": true, "variantId": 42, "label": "Add"},
        }));
        assert_eq!(upsell.pointer("/upsell/variantId"), Some(&json!("42")));
    }

    fn thank_you_fixture() -> Value {
        json!({
            "enabled": true,
            "deliveryGuidance": "Delivery in 2-3 days. Our team will call to confirm.",
            "supportPhone": "01712345678",
            "trackingUrlTemplate": "https://track.example/orders/{confirmation}",
            "upsells": [
                {"title": "Add-on A", "url": "/products/a", "price": 299},
                {"title": "No link", "url": "javascript:alert(1)"},
                {"title": "Add-on B", "url": "https://shop.example/products/b", "price": 499},
            ],
        })
    }

    #[test]
    fn thank_you_model_cod_amount_support_tracking_upsell_filtering() {
        let ty = thank_you_fixture();
        let m = build_thank_you_model(&json!({
            "config": ty, "surface": "thank-you", "totalAmount": 1250, "currency": "BDT",
            "paymentTypes": ["manualPayment"], "confirmationNumber": "AB C/1",
        }));
        assert_eq!(at(&m, &["visible"]), Some(&json!(true)));
        assert!(
            m.pointer("/cod/message")
                .and_then(Value::as_str)
                .is_some_and(|s| s.contains("1,250 BDT"))
        );
        assert_eq!(
            m.pointer("/support/whatsappUrl"),
            Some(&json!("https://wa.me/8801712345678"))
        );
        assert_eq!(
            m.pointer("/tracking/url"),
            Some(&json!("https://track.example/orders/AB%20C%2F1"))
        );
        let titles: Vec<Value> = at(&m, &["upsells"])
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .map(|u| at(u, &["title"]).cloned().unwrap_or(Value::Null))
                    .collect()
            })
            .unwrap_or_default();
        assert_eq!(titles, vec![json!("Add-on A"), json!("Add-on B")]);

        let ty = thank_you_fixture();
        assert_eq!(
            at(
                &build_thank_you_model(&json!({
                    "config": ty, "totalAmount": 10, "paymentTypes": ["creditCard"],
                })),
                &["cod"]
            ),
            Some(&Value::Null),
            "prepaid: no COD block"
        );
        let mut bank = thank_you_fixture();
        bank["manualPaymentIsCod"] = json!(false);
        assert_eq!(
            at(
                &build_thank_you_model(&json!({
                    "config": bank, "totalAmount": 10, "paymentTypes": ["manualPayment"],
                })),
                &["cod"]
            ),
            Some(&Value::Null),
            "manual-as-bank-transfer: no COD block"
        );
        let ty = thank_you_fixture();
        assert!(
            at(
                &build_thank_you_model(&json!({
                    "config": ty, "totalAmount": 10, "paymentTypes": ["paymentOnDelivery"],
                })),
                &["cod"]
            )
            .is_some_and(|c| *c != Value::Null)
        );

        let ty = thank_you_fixture();
        let os = build_thank_you_model(&json!({
            "config": ty, "surface": "order-status", "confirmationNumber": "X1",
        }));
        assert_eq!(at(&os, &["cod"]), Some(&Value::Null));
        assert!(
            at(&os, &["codReminder"])
                .and_then(Value::as_str)
                .is_some_and(|s| s.contains("Cash on delivery"))
        );
        assert_eq!(
            os.pointer("/tracking/url"),
            Some(&json!("https://track.example/orders/X1"))
        );
        assert_eq!(
            at(
                &build_thank_you_model(&json!({"config": {}, "surface": "order-status"})),
                &["visible"]
            ),
            Some(&json!(false))
        );
        let mut disabled = thank_you_fixture();
        disabled["enabled"] = json!(false);
        assert_eq!(
            at(
                &build_thank_you_model(&json!({
                    "config": disabled, "totalAmount": 5, "paymentTypes": ["manualPayment"],
                })),
                &["visible"]
            ),
            Some(&json!(false))
        );
        assert_eq!(
            at(
                &normalize_thank_you_config(Some(
                    &json!({"trackingUrlTemplate": "javascript:alert(1)"})
                )),
                &["trackingUrlTemplate"]
            ),
            Some(&json!("")),
            "unsafe tracking templates dropped"
        );
        assert_eq!(
            tracking_url(
                Some(&json!({"trackingUrlTemplate": "http://track.example/{order}"})),
                &json!({"orderName": "#1001"})
            ),
            ""
        );
        let merged = merge_thank_you_config(
            Some(&json!({"deliveryGuidance": "local", "supportPhone": "01712345678"})),
            Some(&json!({"deliveryGuidance": "from EcoMate"})),
        );
        assert_eq!(
            at(&merged, &["deliveryGuidance"]),
            Some(&json!("from EcoMate"))
        );
        assert_eq!(at(&merged, &["supportPhone"]), Some(&json!("01712345678")));
    }

    #[test]
    fn thank_you_helpers_safe_url_format_is_cod() {
        assert_eq!(safe_url(Some(&json!("/products/a"))), "/products/a");
        assert_eq!(safe_url(Some(&json!("//evil.example/x"))), "");
        assert_eq!(safe_url(Some(&json!("http://shop.example/x"))), "");
        assert_eq!(
            safe_url(Some(&json!("HTTPS://Shop.Example:443/x"))),
            "https://shop.example/x"
        );
        assert_eq!(format_amount(Some(&json!(1250)), None), "1,250 BDT");
        assert_eq!(
            format_amount(Some(&json!(1250.5)), Some(&json!(""))),
            "1,250.5"
        );
        assert_eq!(format_amount(Some(&json!("junk")), None), "");
        assert!(is_cod_payment(
            &json!({"gatewayNames": ["Cash on Delivery"]})
        ));
        assert!(!is_cod_payment(&json!({"paymentTypes": ["creditCard"]})));
        // Bridge boolean only wins when actually sent.
        let merged = merge_thank_you_config(
            Some(&json!({"showCodAmount": false})),
            Some(&json!({"deliveryGuidance": "x"})),
        );
        assert_eq!(at(&merged, &["showCodAmount"]), Some(&json!(false)));
        let merged = merge_thank_you_config(
            Some(&json!({"showCodAmount": false})),
            Some(&json!({"showCodAmount": true})),
        );
        assert_eq!(at(&merged, &["showCodAmount"]), Some(&json!(true)));
        assert_eq!(
            tracking_url(
                Some(&json!({"trackingUrlTemplate": "https://t.example/{order}/{shop}"})),
                &json!({"orderName": "#1001", "shop": "demo.myshopify.com"})
            ),
            "https://t.example/1001/demo.myshopify.com"
        );
    }

    #[test]
    fn pixel_settings_and_function_config_honour_toggles() {
        let config = normalize_bridge_config(&json!({
            "platforms": {"meta": {"enabled": true, "pixelIds": ["123"]}},
            "shopifyCompanion": {
                "codCeiling": {"enabled": true, "maxAmount": 3000},
                "thankYou": thank_you_fixture(),
            },
        }));
        assert_eq!(
            config.pointer("/thankYou/deliveryGuidance"),
            Some(&json!(
                "Delivery in 2-3 days. Our team will call to confirm."
            ))
        );
        // defaultSettings(): tracking off until built-in sharing confirmed off.
        let gated: Value = serde_json::from_str(&pixel_settings(
            &config,
            &json!({
                "appServerUrl": "https://app.example", "shop": "s.myshopify.com",
                "settings": {},
            }),
        ))
        .unwrap();
        assert_eq!(at(&gated, &["metaPixelIds"]), Some(&json!([])));
        assert_eq!(at(&gated, &["trackingEnabled"]), Some(&json!(false)));
        let on: Value = serde_json::from_str(&pixel_settings(
            &config,
            &json!({"settings": {"tracking": {
                "builtInDataSharingOffConfirmed": true, "enabled": true,
            }}}),
        ))
        .unwrap();
        assert_eq!(at(&on, &["metaPixelIds"]), Some(&json!(["123"])));
        // Stored enabled-without-confirmation normalises to off.
        let invariant: Value = serde_json::from_str(&pixel_settings(
            &config,
            &json!({"settings": {"tracking": {"enabled": true}}}),
        ))
        .unwrap();
        assert_eq!(at(&invariant, &["trackingEnabled"]), Some(&json!(false)));
        let guards_off = json!({"guards": {"codCeiling": false, "phoneValidation": false}});
        let function = function_config(&config, Some(&guards_off));
        assert_eq!(function.pointer("/codCeiling/enabled"), Some(&json!(false)));
        assert_eq!(
            function.pointer("/phoneValidation/enabled"),
            Some(&json!(false))
        );
        // Order-restriction toggle off drops the blocklist from the metafield.
        let function = function_config(
            &config,
            Some(&json!({"guards": {"orderRestriction": false}})),
        );
        assert_eq!(at(&function, &["phoneBlocklist"]), Some(&Value::Null));
    }

    #[test]
    fn config_public_metafield_legacy_tokens_labels() {
        let cfg = normalize_bridge_config(&json!({
            "platforms": {"clarity": {"enabled": true, "projectId": "cl-1"}},
            "shopifyCompanion": {"thankYou": {"deliveryGuidance": "bridge guidance"}},
        }));
        let public = public_config(&cfg, Some(&json!({})));
        // Tracking not effective -> clarity withheld; settings block present.
        assert_eq!(at(&public, &["clarityProjectId"]), Some(&Value::Null));
        assert_eq!(
            public.pointer("/settings/trackingEnabled"),
            Some(&json!(false))
        );
        assert_eq!(
            public.pointer("/thankYou/deliveryGuidance"),
            Some(&json!("bridge guidance"))
        );
        let meta = thank_you_metafield_config(Some(&cfg), None);
        assert_eq!(at(&meta, &["currency"]), Some(&json!("BDT")));
        assert_eq!(
            meta.pointer("/thankYou/deliveryGuidance"),
            Some(&json!("bridge guidance"))
        );
        assert_eq!(
            at(&thank_you_metafield_config(None, None), &["currency"]),
            Some(&json!("BDT"))
        );
        // Legacy flat serverTokens: one meta token fanned out per pixel.
        let legacy = normalize_server_tokens(&json!({
            "platforms": {"meta": {"pixelIds": ["1", "2"]}},
            "serverTokens": {"metaAccessToken": "MT", "tiktokAccessToken": "TT"},
        }));
        assert_eq!(
            at(&legacy, &["metaDestinations"]),
            Some(&json!([
                {"pixelId": "1", "accessToken": "MT"},
                {"pixelId": "2", "accessToken": "MT"},
            ]))
        );
        assert_eq!(at(&legacy, &["tiktokAccessToken"]), Some(&json!("TT")));
        assert_eq!(normalize_server_tokens(&json!({})), Value::Null);
        // Labels: trimmed, capped, unknown keys dropped.
        let labels = sanitize_google_ads_labels(Some(&json!({
            "page_view": "  PV  ", "purchase": "NOPE", "search": "", "add_to_cart": 5,
        })));
        assert_eq!(labels, json!({"page_view": "PV"}));
        assert_eq!(sanitize_google_ads_labels(None), json!({}));
    }
}
