//! ISO-8601 UTC millis formatting identical to JS
//! `new Date(ms).toISOString()` (`YYYY-MM-DDTHH:mm:ss.sssZ`).

/// Format unix milliseconds as JS `toISOString()`.
pub fn iso8601_millis(unix_ms: i64) -> String {
    let days = unix_ms.div_euclid(86_400_000);
    let day_ms = unix_ms.rem_euclid(86_400_000);
    let (hour, rem) = (day_ms / 3_600_000, day_ms % 3_600_000);
    let (minute, rem) = (rem / 60_000, rem % 60_000);
    let (second, millis) = (rem / 1_000, rem % 1_000);
    // Civil-from-days (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// Current unix time in milliseconds.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::iso8601_millis;

    #[test]
    fn matches_js_to_iso_string() {
        assert_eq!(iso8601_millis(0), "1970-01-01T00:00:00.000Z");
        // 2026-12-22T05:31:30.123Z
        assert_eq!(
            iso8601_millis(1_797_917_490_123),
            "2026-12-22T05:31:30.123Z"
        );
        // Leap day.
        assert_eq!(
            iso8601_millis(1_709_164_800_000),
            "2024-02-29T00:00:00.000Z"
        );
    }
}
