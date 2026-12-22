//! Immutable per-order attribution snapshot — pure port of Node
//! `order-attribution-snapshot.ts` (main 69d487c). Payload wins,
//! journey session is fallback only; null when no signal at all.

use serde_json::{Map, Value, json};

pub const ATTRIBUTION_SNAPSHOT_VERSION: i64 = 1;
pub const DEFAULT_ATTRIBUTION_WINDOW_DAYS: i64 = 30;

const CLICK_ID_KEYS: &[&str] = &[
    "clickId",
    "click_id",
    "fbp",
    "fbc",
    "fbclid",
    "fb_click_id",
    "gclid",
    "wbraid",
    "gbraid",
    "msclkid",
    "ttclid",
    "twclid",
    "igshid",
];

fn s(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str)
        .map(|x| x.trim().to_string())
        .filter(|x| !x.is_empty())
}

fn pick(primary: Option<&Value>, fallback: Option<&Value>) -> Option<String> {
    s(primary).or_else(|| s(fallback))
}

fn compact_click_ids(attribution: &Value, session: Option<&Value>) -> Option<Value> {
    let mut out = Map::new();
    for key in CLICK_ID_KEYS {
        // Session spread first, payload overrides (Node exact).
        let value = s(attribution.get(key)).or_else(|| session.and_then(|sess| s(sess.get(key))));
        if let Some(value) = value {
            out.insert((*key).to_string(), json!(value));
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(Value::Object(out))
    }
}

fn compact_device(device: Option<&Value>) -> Option<Value> {
    let device = device.filter(|d| d.is_object())?;
    let mut out = Map::new();
    for (key, value) in device.as_object()? {
        if value.is_null() || value.as_str() == Some("") {
            continue;
        }
        let value = match value.as_str() {
            Some(text) => json!(text.trim().chars().take(200).collect::<String>()),
            None => value.clone(),
        };
        out.insert(key.clone(), value);
    }
    if out.is_empty() {
        None
    } else {
        Some(Value::Object(out))
    }
}

/// Inputs mirroring Node BuildSnapshotInput.
pub struct AttributionInput<'a> {
    pub attribution: Option<&'a Value>,
    pub device: Option<&'a Value>,
    pub session_token: Option<&'a str>,
    pub ip: Option<&'a str>,
    pub user_agent: Option<&'a str>,
    pub session: Option<&'a Value>,
    pub resolved: Option<(&'a str, &'a str)>,
    pub session_started_at_ms: Option<i64>,
    pub attribution_window_days: Option<i64>,
    pub now_ms: i64,
    pub now_iso: String,
}

pub fn build_attribution_snapshot(input: &AttributionInput) -> Option<Value> {
    let empty = json!({});
    let a = input.attribution.unwrap_or(&empty);
    let sess = input.session;
    let utm = json!({
        "source": pick(a.get("utmSource").or_else(|| a.get("utm_source")),
                       sess.and_then(|x| x.get("utmSource"))),
        "medium": pick(a.get("utmMedium").or_else(|| a.get("utm_medium")),
                       sess.and_then(|x| x.get("utmMedium"))),
        "campaign": pick(a.get("utmCampaign").or_else(|| a.get("utm_campaign")),
                         sess.and_then(|x| x.get("utmCampaign"))),
        "content": pick(a.get("utmContent").or_else(|| a.get("utm_content")),
                        sess.and_then(|x| x.get("utmContent"))),
        "term": pick(a.get("utmTerm").or_else(|| a.get("utm_term")),
                     sess.and_then(|x| x.get("utmTerm"))),
    });
    let click_ids = compact_click_ids(a, sess);
    let device = compact_device(input.device);
    let referrer = pick(a.get("referrer"), sess.and_then(|x| x.get("referrer")));
    let landing_url = pick(
        a.get("landingUrl").or_else(|| a.get("landing_url")),
        sess.and_then(|x| x.get("landingUrl")),
    );
    let ip = s(input.ip.map(|v| json!(v)).as_ref()).or_else(|| sess.and_then(|x| s(x.get("ip"))));
    let user_agent = s(input.user_agent.map(|v| json!(v)).as_ref())
        .or_else(|| sess.and_then(|x| s(x.get("userAgent"))));

    let has_signal = click_ids.is_some()
        || device.is_some()
        || referrer.is_some()
        || landing_url.is_some()
        || ip.is_some()
        || user_agent.is_some()
        || utm
            .as_object()
            .is_some_and(|m| m.values().any(|v| !v.is_null()));
    if !has_signal {
        return None;
    }

    let window_days = input
        .attribution_window_days
        .filter(|d| *d > 0)
        .unwrap_or(DEFAULT_ATTRIBUTION_WINDOW_DAYS);
    let age_days = input
        .session_started_at_ms
        .map(|start| (input.now_ms - start).div_euclid(86_400_000));
    let within_window = age_days.map(|age| age <= window_days);
    let first_seen_iso = input.session_started_at_ms.and_then(|ms| {
        time::OffsetDateTime::from_unix_timestamp(ms / 1000)
            .ok()
            .and_then(|t| {
                t.format(&time::format_description::well_known::Rfc3339)
                    .ok()
            })
    });

    Some(json!({
        "version": ATTRIBUTION_SNAPSHOT_VERSION,
        "capturedAt": input.now_iso,
        "sessionToken": s(input.session_token.map(|v| json!(v)).as_ref()),
        "ip": ip,
        "userAgent": user_agent,
        "referrer": referrer,
        "landingUrl": landing_url,
        "utm": utm,
        "clickIds": click_ids,
        "device": device,
        "resolved": input.resolved.map(|(platform, kind)| json!({
            "platform": platform, "type": kind,
        })),
        "touch": {
            "firstSeenAt": first_seen_iso,
            "lastTouchAt": input.now_iso,
            "ageDays": age_days,
            "windowDays": window_days,
            "withinWindow": within_window,
        },
    }))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic, clippy::unwrap_used)]
mod tests {
    use super::*;

    fn input<'a>(attribution: Option<&'a Value>) -> AttributionInput<'a> {
        AttributionInput {
            attribution,
            device: None,
            session_token: None,
            ip: None,
            user_agent: None,
            session: None,
            resolved: None,
            session_started_at_ms: None,
            attribution_window_days: None,
            now_ms: 1_700_000_000_000,
            now_iso: "2023-11-14T22:13:20Z".into(),
        }
    }

    #[test]
    fn no_signal_is_null() {
        assert!(build_attribution_snapshot(&input(None)).is_none());
        let empty = json!({});
        assert!(build_attribution_snapshot(&input(Some(&empty))).is_none());
    }

    #[test]
    fn payload_wins_over_session() {
        let attribution = json!({"utmSource": "facebook", "fbclid": "abc"});
        let session = json!({"utmSource": "google", "utmMedium": "cpc"});
        let mut inp = input(Some(&attribution));
        inp.session = Some(&session);
        let snap = build_attribution_snapshot(&inp).expect("signal");
        assert_eq!(snap["utm"]["source"], "facebook");
        assert_eq!(snap["utm"]["medium"], "cpc");
        assert_eq!(snap["clickIds"]["fbclid"], "abc");
        assert_eq!(snap["version"], 1);
    }

    #[test]
    fn touch_window_math() {
        let attribution = json!({"utmSource": "direct"});
        let mut inp = input(Some(&attribution));
        inp.session_started_at_ms = Some(1_700_000_000_000 - 40 * 86_400_000);
        let snap = build_attribution_snapshot(&inp).expect("signal");
        assert_eq!(snap["touch"]["ageDays"], 40);
        assert_eq!(snap["touch"]["withinWindow"], false);
        assert_eq!(snap["touch"]["windowDays"], 30);
    }
}
