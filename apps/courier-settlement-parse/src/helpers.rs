//! Port of `parsing/helpers.ts` plus the JS-semantics primitives the
//! port needs (`Number(...)`, `String.trim`, `Date` parsing/formatting,
//! `String(number)`). Every function here exists to reproduce a Node
//! behaviour exactly; where JS semantics cannot be reproduced in full
//! generality the supported subset is documented and anything outside
//! it fails closed (NaN / None), which the adapter turns into a Node
//! fallback rather than a wrong answer.

/// JS `String.prototype.trim` whitespace set (WhiteSpace + line
/// terminators + BOM). Rust's `char::is_whitespace` differs (it does
/// not include U+FEFF), and courier files do carry BOMs.
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| {
        matches!(
            c,
            '\t' | '\n'
                | '\u{000B}'
                | '\u{000C}'
                | '\r'
                | ' '
                | '\u{00A0}'
                | '\u{1680}'
                | '\u{2000}'
                ..='\u{200A}'
                    | '\u{2028}'
                    | '\u{2029}'
                    | '\u{202F}'
                    | '\u{205F}'
                    | '\u{3000}'
                    | '\u{FEFF}'
        )
    })
}

/// `parseMoney` from helpers.ts: strip thousands separators, `''`/`'-'`
/// are 0, everything else is JS `Number(s)` — garbage is NaN, never a
/// silent 0.
pub fn parse_money(value: Option<&str>) -> f64 {
    let Some(v) = value else { return 0.0 };
    let s: String = js_trim(v).chars().filter(|c| *c != ',').collect();
    if s.is_empty() || s == "-" {
        return 0.0;
    }
    js_number(&s)
}

/// JS `Number(string)` for the shapes a money cell can carry: decimal
/// (with exponent), `Infinity`, and `0x`/`0b`/`0o` integer literals.
/// Anything else (`15%`, `1_000`, `inf`, `12a`) is NaN, as in JS.
pub fn js_number(s: &str) -> f64 {
    let t = js_trim(s);
    if t.is_empty() {
        return 0.0; // Number('') === 0 (parse_money guards earlier)
    }
    match t {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    // Radix literals: JS does not allow a sign on these in Number()
    // string conversion ("-0x10" is NaN).
    for (prefix, radix) in [
        ("0x", 16),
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
            return match i64::from_str_radix(rest, radix) {
                Ok(n) => n as f64,
                Err(_) => f64::NAN,
            };
        }
    }
    if !is_js_decimal(t) {
        return f64::NAN;
    }
    t.parse::<f64>().unwrap_or(f64::NAN)
}

/// `[+-]? (digits [. digits?]? | . digits) ([eE] [+-]? digits)?`
fn is_js_decimal(t: &str) -> bool {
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

/// JS `String(number)` (shortest round-trip decimal). Rust's `{}`
/// for f64 is also shortest round-trip but never uses exponent
/// notation; JS switches to exponents outside [1e-6, 1e21). Money
/// cells live far inside that range, but identifiers-as-numbers and
/// pathological cells must not change shape, so the exponent form is
/// reproduced too.
pub fn js_number_to_string(n: f64) -> String {
    if n.is_nan() {
        return "NaN".to_string();
    }
    if n.is_infinite() {
        return if n > 0.0 { "Infinity" } else { "-Infinity" }.to_string();
    }
    if n == 0.0 {
        return "0".to_string(); // String(-0) === '0'
    }
    let a = n.abs();
    if a >= 1e21 || a < 1e-6 {
        // Rust {:e} gives e.g. "1e21" / "1.5e-7"; JS wants "1e+21".
        let s = format!("{n:e}");
        if let Some((mant, exp)) = s.split_once('e') {
            let exp: i32 = exp.parse().unwrap_or(0);
            return if exp >= 0 {
                format!("{mant}e+{exp}")
            } else {
                format!("{mant}e{exp}")
            };
        }
        return s;
    }
    format!("{n}")
}

/// `repairDoubleEncoding` from helpers.ts: reverse one round of
/// UTF-8-read-as-Latin-1 mojibake, only when the decode is clean.
pub fn repair_double_encoding(value: Option<&str>) -> Option<String> {
    let v = value?;
    if v.is_ascii() {
        return Some(v.to_string());
    }
    // JS: Buffer.from(value, 'latin1') keeps the low byte of each
    // UTF-16 code unit. For BMP text (the Bengali-name case this
    // exists for) char-as-u32 & 0xFF is the same byte.
    let bytes: Vec<u8> = v.chars().map(|c| (c as u32 & 0xFF) as u8).collect();
    let decoded = String::from_utf8_lossy(&bytes).into_owned();
    if decoded.contains('\u{FFFD}') || decoded == v || js_trim(&decoded).is_empty() {
        return Some(v.to_string());
    }
    Some(decoded)
}

// ---------------------------------------------------------------- dates ---

/// Days since 1970-01-01 for a civil date (Howard Hinnant's algorithm).
pub fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = ((m + 9) % 12) as i64;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// Inverse of `days_from_civil`: (year, month, day).
pub fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn days_in_month(y: i64, m: u32) -> u32 {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// Epoch milliseconds for a validated civil date-time at a fixed UTC
/// offset (minutes east of UTC). Invalid components (month 13,
/// Feb 30, hour 25) are None — JS `new Date('2026-13-45')` is Invalid,
/// and helpers.parseDate surfaces that as undefined.
#[allow(clippy::too_many_arguments)]
pub fn epoch_ms(
    y: i64,
    mo: u32,
    d: u32,
    h: u32,
    mi: u32,
    s: u32,
    ms: u32,
    offset_min: i32,
) -> Option<i64> {
    if !(1..=12).contains(&mo) || d == 0 || d > days_in_month(y, mo) {
        return None;
    }
    if h > 23 || mi > 59 || s > 59 || ms > 999 {
        return None;
    }
    let days = days_from_civil(y, mo, d);
    Some(
        ((days * 24 + h as i64) * 60 + mi as i64 - offset_min as i64) * 60_000
            + s as i64 * 1000
            + ms as i64,
    )
}

/// Format epoch ms as the ISO string JS `Date.toISOString()` produces
/// (the adapter revives it back into a `Date`).
pub fn iso_from_epoch_ms(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    let (y, mo, d) = civil_from_days(days);
    let h = rem / 3_600_000;
    let mi = (rem % 3_600_000) / 60_000;
    let s = (rem % 60_000) / 1000;
    let milli = rem % 1000;
    if (0..=9999).contains(&y) {
        format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}.{milli:03}Z")
    } else {
        // JS extended-year form; courier dates never reach here.
        format!("{y:+07}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}.{milli:03}Z")
    }
}

/// `parseDate` from helpers.ts (`new Date(raw)`), for the formats
/// courier files actually carry. Date-only ISO (`YYYY-MM-DD`) is
/// UTC midnight in JS. A naive date-time
/// (`YYYY-MM-DD[T ]HH:mm[:ss[.fff]]`, optional `Z`/`±HH:mm`, optional
/// Steadfast-style trailing `am`/`pm`) is LOCAL time in JS, so the
/// caller's `tz_offset_minutes` (the Node process zone, passed
/// across the boundary) applies when no offset is present. Slash
/// dates (`YYYY/MM/DD`, `MM/DD/YYYY`) and JS `Date.toString()`
/// output (what exceljs `cell.text` produces for serial dates)
/// also parse.
///
/// Anything else is None (Node: Invalid Date → undefined). The one
/// deliberate divergence: V8 also accepts free-form strings like
/// `Aug 6 2025`; those return None here, and the adapter's parity
/// mode exists to catch a provider ever shipping one.
pub fn parse_date(value: Option<&str>, tz_offset_minutes: i32) -> Option<i64> {
    let raw = js_trim(value?);
    if raw.is_empty() {
        return None;
    }
    parse_iso_like(raw, tz_offset_minutes)
        .or_else(|| parse_slash(raw, tz_offset_minutes))
        .or_else(|| parse_js_date_string(raw))
}

fn digits(s: &str, min: usize, max: usize) -> Option<(i64, usize)> {
    let mut n: i64 = 0;
    let mut count = 0;
    for c in s.chars() {
        if count >= max || !c.is_ascii_digit() {
            break;
        }
        n = n * 10 + (c as i64 - '0' as i64);
        count += 1;
    }
    if count < min {
        None
    } else {
        Some((n, count))
    }
}

fn parse_iso_like(raw: &str, tz_offset_minutes: i32) -> Option<i64> {
    let b = raw.as_bytes();
    if b.len() < 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let (y, _) = digits(&raw[0..4], 4, 4)?;
    let (mo, _) = digits(&raw[5..7], 2, 2)?;
    let (d, _) = digits(&raw[8..10], 2, 2)?;
    let rest = &raw[10..];
    if rest.is_empty() {
        return epoch_ms(y, mo as u32, d as u32, 0, 0, 0, 0, 0);
    }
    let rest = rest.strip_prefix(['T', ' '])?;
    // HH:mm with optional :ss[.fff], am/pm, and zone.
    let (mut h, n) = digits(rest, 1, 2)?;
    let rest = rest[n..].strip_prefix(':')?;
    let (mi, n) = digits(rest, 2, 2)?;
    let mut rest = &rest[n..];
    let mut s: i64 = 0;
    let mut ms: i64 = 0;
    if let Some(r) = rest.strip_prefix(':') {
        let (sec, n) = digits(r, 2, 2)?;
        s = sec;
        rest = &r[n..];
        if let Some(r) = rest.strip_prefix('.') {
            let (frac, n) = digits(r, 1, 9)?;
            let scale = 10i64.pow(3u32.saturating_sub(n as u32));
            ms = if n <= 3 {
                frac * scale
            } else {
                frac / 10i64.pow(n as u32 - 3)
            };
            rest = &r[n..];
        }
    }
    let mut rest = js_trim(rest);
    // am/pm (Steadfast). JS applies it to the 12-hour clock.
    let lower = rest.to_ascii_lowercase();
    if let Some(r) = lower.strip_prefix("pm") {
        if h < 12 {
            h += 12;
        }
        rest = js_trim(&rest[rest.len() - r.len()..]);
    } else if let Some(r) = lower.strip_prefix("am") {
        if h == 12 {
            h = 0;
        }
        rest = js_trim(&rest[rest.len() - r.len()..]);
    }
    let offset = if rest.is_empty() {
        tz_offset_minutes
    } else if rest == "Z" || rest == "z" {
        0
    } else {
        parse_zone_offset(rest)?
    };
    epoch_ms(
        y, mo as u32, d as u32, h as u32, mi as u32, s as u32, ms as u32, offset,
    )
}

/// `±HH:mm`, `±HHmm`, `±HH` → minutes east of UTC.
fn parse_zone_offset(rest: &str) -> Option<i32> {
    let (sign, rest) = match rest.strip_prefix('+') {
        Some(r) => (1, r),
        None => (-1, rest.strip_prefix('-')?),
    };
    let (h, n) = digits(rest, 2, 2)?;
    let rest = &rest[n..];
    let m = if rest.is_empty() {
        0
    } else {
        let r = rest.strip_prefix(':').unwrap_or(rest);
        let (m, n) = digits(r, 2, 2)?;
        if n != r.len() {
            return None;
        }
        m
    };
    if h > 23 || m > 59 {
        return None;
    }
    Some(sign * (h as i32 * 60 + m as i32))
}

fn parse_slash(raw: &str, tz_offset_minutes: i32) -> Option<i64> {
    // Split date and optional time on the first space.
    let (date_part, time_part) = match raw.split_once(' ') {
        Some((d, t)) => (d, Some(js_trim(t))),
        None => (raw, None),
    };
    let parts: Vec<&str> = date_part.split('/').collect();
    if parts.len() != 3 {
        return None;
    }
    let a: i64 = parts[0].parse().ok()?;
    let b: i64 = parts[1].parse().ok()?;
    let c: i64 = parts[2].parse().ok()?;
    // YYYY/MM/DD when the first field is a year, else MM/DD/YYYY
    // (the order V8 uses for slash dates).
    let (y, mo, d) = if parts[0].len() == 4 {
        (a, b, c)
    } else if parts[2].len() == 4 {
        (c, a, b)
    } else {
        return None;
    };
    let (h, mi, s) = match time_part {
        None => (0, 0, 0),
        Some(t) => {
            let tp: Vec<&str> = t.split(':').collect();
            if tp.len() < 2 || tp.len() > 3 {
                return None;
            }
            (
                tp[0].parse::<i64>().ok()?,
                tp[1].parse::<i64>().ok()?,
                if tp.len() == 3 {
                    tp[2].parse::<i64>().ok()?
                } else {
                    0
                },
            )
        }
    };
    epoch_ms(
        y,
        mo as u32,
        d as u32,
        h as u32,
        mi as u32,
        s as u32,
        0,
        tz_offset_minutes,
    )
}

fn parse_js_date_string(raw: &str) -> Option<i64> {
    // "Wed Aug 06 2025 09:32:43 GMT+0600 (Bangladesh Standard Time)"
    let mut it = raw.split_whitespace();
    let _weekday = it.next()?;
    let month = match it.next()? {
        "Jan" => 1,
        "Feb" => 2,
        "Mar" => 3,
        "Apr" => 4,
        "May" => 5,
        "Jun" => 6,
        "Jul" => 7,
        "Aug" => 8,
        "Sep" => 9,
        "Oct" => 10,
        "Nov" => 11,
        "Dec" => 12,
        _ => return None,
    };
    let d: i64 = it.next()?.parse().ok()?;
    let y: i64 = it.next()?.parse().ok()?;
    let time = it.next()?;
    let tp: Vec<&str> = time.split(':').collect();
    if tp.len() != 3 {
        return None;
    }
    let gmt = it.next()?;
    let offset = parse_zone_offset(gmt.strip_prefix("GMT")?)?;
    epoch_ms(
        y,
        month,
        d as u32,
        tp[0].parse().ok()?,
        tp[1].parse().ok()?,
        tp[2].parse().ok()?,
        0,
        offset,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn money_js_semantics() {
        assert_eq!(parse_money(None), 0.0);
        assert_eq!(parse_money(Some("")), 0.0);
        assert_eq!(parse_money(Some("-")), 0.0);
        assert_eq!(parse_money(Some("1,234.50")), 1234.50);
        assert_eq!(parse_money(Some(" 770.00 ")), 770.0);
        assert!(parse_money(Some("15%")).is_nan());
        assert!(parse_money(Some("abc")).is_nan());
        assert_eq!(parse_money(Some("0x10")), 16.0);
        assert!(parse_money(Some("-0x10")).is_nan());
        assert_eq!(parse_money(Some("1e3")), 1000.0);
        assert_eq!(parse_money(Some(".5")), 0.5);
        assert_eq!(parse_money(Some("5.")), 5.0);
        assert!(parse_money(Some("1_000")).is_nan());
        assert_eq!(parse_money(Some("Infinity")), f64::INFINITY);
    }

    #[test]
    fn number_to_string_js() {
        assert_eq!(js_number_to_string(5000.0), "5000");
        assert_eq!(js_number_to_string(2500.5), "2500.5");
        assert_eq!(js_number_to_string(-0.0), "0");
        assert_eq!(js_number_to_string(0.000001), "0.000001");
        assert_eq!(js_number_to_string(0.0000001), "1e-7");
        assert_eq!(js_number_to_string(1e21), "1e+21");
        assert_eq!(js_number_to_string(f64::NAN), "NaN");
    }

    #[test]
    fn dates_js_semantics() {
        // Date-only ISO is UTC midnight regardless of local zone.
        assert_eq!(
            iso_from_epoch_ms(parse_date(Some("2026-09-27"), 360).unwrap()),
            "2026-09-27T00:00:00.000Z"
        );
        // Naive date-time is local (Dhaka +06:00 here).
        assert_eq!(
            iso_from_epoch_ms(parse_date(Some("2026-09-26 15:00:02"), 360).unwrap()),
            "2026-09-26T09:00:02.000Z"
        );
        // Steadfast am/pm.
        assert_eq!(
            iso_from_epoch_ms(parse_date(Some("2025-08-06 09:32:43 pm"), 360).unwrap()),
            "2025-08-06T15:32:43.000Z"
        );
        // Explicit zone wins over local.
        assert_eq!(
            iso_from_epoch_ms(parse_date(Some("2026-09-26T15:00:02+06:00"), 0).unwrap()),
            "2026-09-26T09:00:02.000Z"
        );
        // exceljs Date.toString() round-trip.
        assert_eq!(
            iso_from_epoch_ms(
                parse_date(
                    Some("Wed Aug 06 2025 09:32:43 GMT+0600 (Bangladesh Standard Time)"),
                    0
                )
                .unwrap()
            ),
            "2025-08-06T03:32:43.000Z"
        );
        assert_eq!(parse_date(Some("2026-13-45"), 360), None);
        assert_eq!(parse_date(Some("not a date"), 360), None);
        assert_eq!(parse_date(Some(""), 360), None);
    }

    #[test]
    fn repair_mojibake() {
        let original = "মানুষ";
        let mojibake: String = original.bytes().map(|b| b as char).collect();
        assert_eq!(
            repair_double_encoding(Some(&mojibake)).as_deref(),
            Some(original)
        );
        assert_eq!(
            repair_double_encoding(Some("Customer")).as_deref(),
            Some("Customer")
        );
        assert_eq!(repair_double_encoding(Some("")), Some(String::new()));
        assert_eq!(repair_double_encoding(None), None);
    }
}
