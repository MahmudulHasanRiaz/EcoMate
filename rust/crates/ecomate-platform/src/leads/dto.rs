//! Leads pure rules (Node leads.service.ts claim lock, D5).

/// Claim lock window seconds (Node LEAD_CLAIM_TTL_SECONDS).
pub const LEAD_CLAIM_TTL_SECONDS: i64 = 90;

/// A claim is live only while unexpired (Node isLeadClaimActive).
/// Times are unix millis.
pub fn claim_active(claimed_by: Option<&str>, expires_at_ms: Option<i64>, now_ms: i64) -> bool {
    match (claimed_by, expires_at_ms) {
        (Some(_), Some(exp)) => exp > now_ms,
        _ => false,
    }
}

/// Who may claim: unclaimed, expired, or already the caller
/// (re-claim = heartbeat; Node conditional UPDATE semantics).
pub fn claim_allowed(
    claimed_by: Option<&str>,
    expires_at_ms: Option<i64>,
    caller_id: &str,
    now_ms: i64,
) -> bool {
    if !claim_active(claimed_by, expires_at_ms, now_ms) {
        return true;
    }
    claimed_by == Some(caller_id)
}

/// All lead statuses (Node LEAD_STATUSES); invalid filter values
/// are IGNORED by list/export, never an error.
pub const LEAD_STATUSES: [&str; 7] = [
    "NEW",
    "CONTACTED",
    "QUALIFIED",
    "DEMO_SCHEDULED",
    "WON",
    "LOST",
    "CLOSED",
];

/// Statuses a lead can be triaged INTO (NEW is entry-only).
pub const LEAD_TRIAGE_STATUSES: [&str; 6] = [
    "CONTACTED",
    "QUALIFIED",
    "DEMO_SCHEDULED",
    "WON",
    "LOST",
    "CLOSED",
];

/// Triage roles: SUPERADMIN/BILLING/SUPPORT (SUPPORT triages,
/// unlike plan writes; export stays SUPERADMIN/BILLING).
pub const TRIAGE_ROLES: [&str; 3] = ["SUPERADMIN", "BILLING", "SUPPORT"];

/// Classify a lead contact (Node lead-contact.ts): email via a
/// conservative shape check, else phone 7-15 digits with optional
/// leading + after stripping separators. None = invalid.
pub fn classify_contact(raw: &str) -> Option<&'static str> {
    let value = raw.trim();
    if value.is_empty() || value.len() > 254 {
        return None;
    }
    if is_email_shape(value) {
        return Some("email");
    }
    let compact: String = value
        .chars()
        .filter(|c| !matches!(c, ' ' | '-' | '(' | ')' | '.'))
        .collect();
    let digits = compact.strip_prefix('+').unwrap_or(&compact);
    if (7..=15).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit()) {
        return Some("phone");
    }
    None
}

fn is_email_shape(value: &str) -> bool {
    let Some((local, domain)) = value.split_once('@') else {
        return false;
    };
    !local.is_empty()
        && !domain.contains('@')
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
        && value.bytes().all(|b| !b.is_ascii_whitespace())
}

/// Escape LIKE/ILIKE wildcards (Node likePattern).
pub fn like_pattern(term: &str) -> String {
    let mut out = String::with_capacity(term.len() + 2);
    out.push('%');
    for c in term.chars() {
        if matches!(c, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('%');
    out
}

/// Page/limit clamps exactly as LeadsService.list (defaults 1/20,
/// limit 1..=100, non-numeric = default).
pub fn clamp_page(page: Option<&str>, limit: Option<&str>) -> (i64, i64) {
    let page = page
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v != 0.0)
        .map_or(1, |v| (v as i64).max(1));
    let limit = limit
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v != 0.0)
        .map_or(20, |v| (v as i64).clamp(1, 100));
    (page, limit)
}

/// CSV cell escape (quote when needed, double inner quotes).
pub fn csv_cell(value: &str) -> String {
    if value.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        value.to_string()
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn claim_window() {
        assert!(claim_active(Some("a"), Some(1_000), 999));
        assert!(!claim_active(Some("a"), Some(1_000), 1_000));
        assert!(!claim_active(None, Some(1_000), 0));
        assert!(claim_allowed(Some("a"), Some(1_000), "b", 1_500));
        assert!(!claim_allowed(Some("a"), Some(1_000), "b", 500));
        assert!(claim_allowed(Some("a"), Some(1_000), "a", 500));
    }

    #[test]
    fn contact_classification() {
        assert_eq!(classify_contact("a@b.com"), Some("email"));
        assert_eq!(classify_contact("+880 1712-345678"), Some("phone"));
        assert_eq!(classify_contact("01712345678"), Some("phone"));
        assert_eq!(classify_contact("not a contact"), None);
        assert_eq!(classify_contact("123"), None);
        assert_eq!(classify_contact(""), None);
    }

    #[test]
    fn filters_and_csv() {
        assert_eq!(like_pattern("a%b_c\\d"), "%a\\%b\\_c\\\\d%");
        assert_eq!(clamp_page(None, None), (1, 20));
        assert_eq!(clamp_page(Some("0"), Some("500")), (1, 100));
        assert_eq!(clamp_page(Some("x"), Some("0")), (1, 20));
        assert_eq!(csv_cell("a,b"), "\"a,b\"");
        assert_eq!(csv_cell("plain"), "plain");
    }
}

// ---- Ad dispatch (Node ad-dispatch.service + senders) ----

/// Backoff ladder ms (Node AD_DISPATCH_BACKOFF_MS): 5 retries,
/// 6 attempts total, then terminal `failed`.
pub const AD_DISPATCH_BACKOFF_MS: [i64; 5] = [60_000, 300_000, 1_800_000, 7_200_000, 43_200_000];
pub const AD_DISPATCH_BATCH_SIZE: i64 = 100;
/// (platform id, default event name) — Node AD_PLATFORMS.
pub const AD_PLATFORMS: [(&str, &str); 2] = [("meta", "Lead"), ("tiktok", "SubmitForm")];

/// Next retry delay after a failed attempt (`attempts` is the
/// count AFTER this failure, 1-based); None = ladder exhausted.
pub fn next_retry_delay_ms(attempts: i64) -> Option<i64> {
    if attempts < 1 {
        return None;
    }
    AD_DISPATCH_BACKOFF_MS.get((attempts - 1) as usize).copied()
}

/// Ad-tracking platform config (decrypted token in memory only).
#[derive(Clone, Default)]
pub struct AdConfig {
    pub pixel_id: String,
    pub access_token: Option<String>,
    pub enabled: bool,
    pub mode: String,
    pub trigger_status: String,
    pub event_name: String,
}

impl AdConfig {
    pub fn is_configured(&self) -> bool {
        self.enabled
            && !self.pixel_id.trim().is_empty()
            && self
                .access_token
                .as_deref()
                .is_some_and(|t| !t.trim().is_empty())
    }
}

/// Parse one ad_tracking entry with Node defaults merged
/// (settings ad_platform_public shape + decrypted token).
pub fn parse_ad_config(
    stored: &serde_json::Value,
    platform: &str,
    decrypt: impl Fn(&str) -> Option<String>,
) -> AdConfig {
    let default_event = AD_PLATFORMS
        .iter()
        .find(|(p, _)| *p == platform)
        .map_or("Lead", |(_, e)| *e);
    let entry = stored.get(platform);
    let get = |field: &str| {
        entry
            .and_then(|e| e.get(field))
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    let token = get("accessToken");
    let event = get("eventName");
    let trigger = get("triggerStatus");
    AdConfig {
        pixel_id: get("pixelId"),
        access_token: if token.is_empty() {
            None
        } else {
            decrypt(&token)
        },
        enabled: entry
            .and_then(|e| e.get("enabled"))
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(true),
        mode: if get("mode") == "validated" {
            "validated".into()
        } else {
            "instant".into()
        },
        trigger_status: if LEAD_STATUSES.contains(&trigger.as_str()) {
            trigger
        } else {
            "QUALIFIED".into()
        },
        event_name: if event.trim().is_empty() {
            default_event.into()
        } else {
            event.trim().to_string()
        },
    }
}

/// Meta/TikTok contact hashing (Node hashContact): email
/// lowercase+trim SHA-256; phone digits only, BD 11-digit
/// 0-prefixed rewritten to 880 form; unparseable = omitted.
pub fn hash_contact(contact: &str, contact_type: &str) -> (Option<String>, Option<String>) {
    if contact_type == "email" {
        let email = contact.trim().to_ascii_lowercase();
        return if email.contains('@') {
            (Some(sha256_hex(email.as_bytes())), None)
        } else {
            (None, None)
        };
    }
    let digits: String = contact.chars().filter(char::is_ascii_digit).collect();
    if digits.is_empty() {
        return (None, None);
    }
    let normalized = if digits.len() == 11 && digits.starts_with('0') {
        format!("880{}", &digits[1..])
    } else {
        digits
    };
    if normalized.len() >= 7 {
        (None, Some(sha256_hex(normalized.as_bytes())))
    } else {
        (None, None)
    }
}
const SHA_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/// SHA-256 (no crypto dep in this crate; same implementation
/// as tenants::config). Returns lowercase hex.
pub fn sha256_hex(data: &[u8]) -> String {
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bit_len = (data.len() as u64) * 8;
    let mut msg = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh) =
            (h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]);
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (slot, v) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *slot = slot.wrapping_add(v);
        }
    }
    h.iter().map(|v| format!("{v:08x}")).collect()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod ad_tests {
    use super::*;

    #[test]
    fn backoff_ladder() {
        assert_eq!(next_retry_delay_ms(1), Some(60_000));
        assert_eq!(next_retry_delay_ms(5), Some(43_200_000));
        assert_eq!(next_retry_delay_ms(6), None);
    }

    #[test]
    fn contact_hashing() {
        let (email, _) = hash_contact(" A@B.com ", "email");
        assert_eq!(email, Some(sha256_hex(b"a@b.com")));
        let (_, phone) = hash_contact("01712-345678", "phone");
        assert_eq!(phone, Some(sha256_hex(b"8801712345678")));
        assert_eq!(hash_contact("nope", "email"), (None, None));
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}
