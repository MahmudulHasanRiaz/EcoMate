//! Pure attribution logic (wave 20): click-id precedence,
//! capture merge, alias parsing, snapshot mapping, and the
//! session -> click_id -> utm -> ad decision table. Split
//! from handlers_attribution.rs to keep both files <600
//! lines; Node semantics documented there.

use std::collections::HashMap;
use std::net::IpAddr;

use axum::http::HeaderMap;
use serde_json::{Map, Value};

/// First non-empty value, caller precedence (Node firstClickId).
pub(super) fn first_non_empty<'a>(
    values: impl IntoIterator<Item = Option<&'a str>>,
) -> Option<&'a str> {
    values.into_iter().flatten().find(|v| !v.is_empty())
}
/// Node `dto.x || existing?.x || null` merge for one field.
pub(super) fn merge<'a>(incoming: Option<&'a str>, existing: Option<&'a str>) -> Option<&'a str> {
    first_non_empty([incoming, existing])
}

/// Trusted-proxy client IP from X-Forwarded-For (Node
/// forwardedClientIp): walk right-to-left past loopback /
/// link-local / unique-local hops; first untrusted entry is
/// the client, never the forgeable leftmost. TRUSTED_PROXIES
/// env extras are not wired in this lane (named gap); no XFF
/// means no peer IP is recorded (ConnectInfo not mounted).
pub(super) fn forwarded_client_ip(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get("x-forwarded-for")?.to_str().ok()?;
    let entries: Vec<IpAddr> = raw
        .split(',')
        .filter_map(|e| {
            let e = e.trim().to_lowercase();
            let e = e.strip_prefix("::ffff:").unwrap_or(&e);
            e.parse::<IpAddr>().ok()
        })
        .collect();
    let trusted = |ip: &IpAddr| match ip {
        IpAddr::V4(v4) => v4.is_loopback() || v4.is_link_local() || v4.is_private(),
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || (v6.segments()[0] & 0xffc0) == 0xfe80
                || (v6.segments()[0] & 0xfe00) == 0xfc00
        }
    };
    entries
        .iter()
        .rev()
        .find(|ip| !trusted(ip))
        .or_else(|| entries.first())
        .map(ToString::to_string)
}

/// Alias map parse (Node parseCampaignAliases): SystemSetting
/// value is a JSON string of {lowercased utm -> campaignId};
/// also accept the object form and the array form this crate's
/// alias PUT writes. Malformed = no aliases, never an error.
pub(super) fn parse_aliases(raw: Option<&str>) -> HashMap<String, String> {
    let Some(raw) = raw else {
        return HashMap::new();
    };
    let Ok(mut v) = serde_json::from_str::<Value>(raw) else {
        return HashMap::new();
    };
    if let Value::String(inner) = &v {
        match serde_json::from_str::<Value>(inner) {
            Ok(parsed) => v = parsed,
            Err(_) => return HashMap::new(),
        }
    }
    let mut out = HashMap::new();
    match &v {
        Value::Object(map) => {
            for (key, id) in map {
                if let Some(id) = id.as_str().filter(|s| !s.is_empty()) {
                    out.insert(key.trim().to_lowercase(), id.to_string());
                }
            }
        }
        Value::Array(rows) => {
            for row in rows {
                if let (Some(k), Some(id)) = (
                    row.get("utmValue").and_then(Value::as_str),
                    row.get("campaignId").and_then(Value::as_str),
                ) && !id.is_empty()
                {
                    out.insert(k.trim().to_lowercase(), id.to_string());
                }
            }
        }
        _ => {}
    }
    out
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct CampaignRef {
    pub(super) id: String,
    pub(super) name: String,
}
#[derive(Debug, Clone, Default, PartialEq)]
pub(super) struct SessionRow {
    pub(super) id: String,
    pub(super) campaign_id: Option<String>,
    pub(super) ad_set_id: Option<String>,
    pub(super) ad_id: Option<String>,
}
#[derive(Debug, Clone, PartialEq)]
pub(super) struct AdTarget {
    pub(super) ad_id: Option<String>,
    pub(super) ad_set_id: Option<String>,
    pub(super) campaign_id: Option<String>,
    pub(super) campaign_name: Option<String>,
}
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Target {
    pub(super) session_id: Option<String>,
    pub(super) campaign_id: Option<String>,
    pub(super) method: &'static str,
    pub(super) confidence: i32,
    pub(super) explanation: String,
}

/// Node CLICK_ID_KEYS precedence for order payloads.
pub(super) const CLICK_ID_KEYS: [&str; 11] = [
    "clickId",
    "click_id",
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
pub(super) fn attr_str<'a>(attr: Option<&'a Value>, keys: &[&str]) -> Option<&'a str> {
    // Node `a ?? b`: first present non-null wins (even empty).
    let attr = attr?;
    for key in keys {
        match attr.get(key) {
            Some(Value::String(v)) => return Some(v.as_str()),
            Some(Value::Null) | None => {}
            Some(_) => return None,
        }
    }
    None
}
pub(super) fn click_id_of(attr: Option<&Value>) -> Option<String> {
    let attr = attr?;
    for key in CLICK_ID_KEYS {
        match attr.get(key) {
            Some(Value::String(v)) if !v.is_empty() => return Some(v.clone()),
            Some(Value::Number(n)) => return Some(n.to_string()),
            _ => {}
        }
    }
    None
}

/// Rebuild snapshot -> resolve input attribution (Node
/// rebuildMissing mapping; clickIds spread last, overriding).
pub(super) fn snapshot_attribution(snapshot: &Value) -> Value {
    let utm = snapshot.get("utm");
    let pick = |k: &str| utm.and_then(|u| u.get(k)).cloned().unwrap_or(Value::Null);
    let mut map = Map::new();
    map.insert("utmSource".into(), pick("source"));
    map.insert("utmMedium".into(), pick("medium"));
    map.insert("utmCampaign".into(), pick("campaign"));
    map.insert("utmContent".into(), pick("content"));
    map.insert("utmTerm".into(), pick("term"));
    map.insert(
        "referrer".into(),
        snapshot.get("referrer").cloned().unwrap_or(Value::Null),
    );
    if let Some(click_ids) = snapshot.get("clickIds").and_then(Value::as_object) {
        for (k, v) in click_ids {
            map.insert(k.clone(), v.clone());
        }
    }
    Value::Object(map)
}

/// Phase 1 (Node order): session -> click_id -> utm. Returns
/// the target so far and the session row ad resolution reads.
#[allow(clippy::too_many_arguments)]
pub(super) fn decide_pre_ad(
    session: Option<&SessionRow>,
    session_token: Option<&str>,
    click_session: Option<&SessionRow>,
    click_id: Option<&str>,
    utm_campaign: Option<&CampaignRef>,
    campaign_value: Option<&str>,
    source_type: Option<&str>,
) -> (Option<Target>, Option<SessionRow>) {
    let mut target: Option<Target> = None;
    let mut session_row: Option<SessionRow> = None;
    if let Some(session) = session {
        session_row = Some(session.clone());
        target = Some(match &session.campaign_id {
            Some(campaign_id) => Target {
                session_id: Some(session.id.clone()),
                campaign_id: Some(campaign_id.clone()),
                method: "session",
                confidence: 95,
                explanation: format!(
                    "Tracking session {} matched campaign at landing",
                    session_token.unwrap_or_default()
                ),
            },
            None => Target {
                session_id: Some(session.id.clone()),
                campaign_id: None,
                method: "session",
                confidence: 40,
                explanation: "Tracking session matched but campaign was not resolved".into(),
            },
        });
    }
    if target.as_ref().is_none_or(|x| x.campaign_id.is_none())
        && let (Some(click_id), Some(session)) = (click_id, click_session)
    {
        session_row = Some(session.clone());
        target = Some(match &session.campaign_id {
            Some(campaign_id) => Target {
                session_id: Some(session.id.clone()),
                campaign_id: Some(campaign_id.clone()),
                method: "click_id",
                confidence: 90,
                explanation: format!("click_id {click_id} matched landing session"),
            },
            None => Target {
                session_id: Some(session.id.clone()),
                campaign_id: None,
                method: "click_id",
                confidence: 30,
                explanation: "click_id matched a session without a campaign".into(),
            },
        });
    }
    if target.as_ref().is_none_or(|x| x.campaign_id.is_none())
        && let (Some(campaign), Some(value)) = (utm_campaign, campaign_value)
    {
        target = Some(Target {
            session_id: None,
            campaign_id: Some(campaign.id.clone()),
            method: "utm",
            confidence: if source_type == Some("ad") { 80 } else { 65 },
            explanation: format!("utm campaign \"{value}\" matched {}", campaign.name),
        });
    }
    (target, session_row)
}

/// Phase 2: ad-target campaign fills a campaign-less target
/// (70), or stands alone as a recorded fact (50).
pub(super) fn decide_final(target: Option<Target>, ad: Option<&AdTarget>) -> Option<Target> {
    let Some(ad) = ad else { return target };
    let ad_ref = ad
        .ad_id
        .as_deref()
        .or(ad.ad_set_id.as_deref())
        .unwrap_or_default();
    if target.as_ref().is_none_or(|x| x.campaign_id.is_none())
        && let Some(campaign_id) = &ad.campaign_id
    {
        return Some(Target {
            session_id: target.and_then(|x| x.session_id),
            campaign_id: Some(campaign_id.clone()),
            method: "utm",
            confidence: 70,
            explanation: format!(
                "Ad {ad_ref} belongs to campaign {}",
                ad.campaign_name.as_deref().unwrap_or(campaign_id)
            ),
        });
    }
    if target.is_none() {
        return Some(Target {
            session_id: None,
            campaign_id: None,
            method: "utm",
            confidence: 50,
            explanation: format!("Ad {ad_ref} matched but its campaign is not resolved"),
        });
    }
    target
}

pub(super) fn valid_day(s: &str) -> bool {
    // Node appends T00:00:00Z / T23:59:59Z, so only a plain
    // YYYY-MM-DD date is meaningful; reject the rest as 400
    // (Node would build an Invalid Date and 500).
    let f = time::format_description::parse_borrowed::<2>("[year]-[month]-[day]");
    matches!(f, Ok(f) if time::Date::parse(s, &f).is_ok() && s.len() == 10)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use serde_json::json;
    fn session(campaign: Option<&str>) -> SessionRow {
        SessionRow {
            id: "s1".into(),
            campaign_id: campaign.map(str::to_string),
            ad_set_id: None,
            ad_id: None,
        }
    }
    #[test]
    fn click_precedence_and_merge() {
        assert_eq!(first_non_empty([Some(""), Some("g"), Some("f")]), Some("g"));
        assert_eq!(merge(Some(""), Some("old")), Some("old"));
        assert_eq!(merge(None, None), None);
        let attr = json!({"gclid": "g1", "clickId": "", "fbclid": "f1"});
        assert_eq!(click_id_of(Some(&attr)).as_deref(), Some("f1"));
        let attr = json!({"ttclid": "t1", "gclid": "g1"});
        assert_eq!(click_id_of(Some(&attr)).as_deref(), Some("g1"));
    }
    #[test]
    fn alias_forms() {
        let m = parse_aliases(Some(r#""{\" Eid Sale \":\"c1\",\"x\":\"\"}""#));
        assert_eq!(m.get("eid sale").map(String::as_str), Some("c1"));
        assert_eq!(m.len(), 1);
        let m = parse_aliases(Some(r#"[{"utmValue":"Promo","campaignId":"c2"}]"#));
        assert_eq!(m.get("promo").map(String::as_str), Some("c2"));
        assert!(parse_aliases(Some("not json")).is_empty());
        assert!(parse_aliases(None).is_empty());
    }
    #[test]
    fn snapshot_mapping_click_ids_override() {
        let snap = json!({"utm": {"campaign": "eid", "content": "ad9"},
            "clickIds": {"fbclid": "f1", "utmCampaign": "override"}});
        let attr = snapshot_attribution(&snap);
        assert_eq!(attr["utmCampaign"], json!("override"));
        assert_eq!(attr["utmContent"], json!("ad9"));
        assert_eq!(click_id_of(Some(&attr)).as_deref(), Some("f1"));
    }
    #[test]
    fn decide_session_click_utm_ad() {
        // Session with campaign wins outright (95).
        let (target, _) = decide_pre_ad(
            Some(&session(Some("c1"))),
            Some("tok"),
            Some(&session(Some("c2"))),
            Some("clk"),
            None,
            None,
            None,
        );
        let target = target.unwrap();
        assert_eq!((target.method, target.confidence), ("session", 95));
        assert_eq!(target.campaign_id.as_deref(), Some("c1"));
        // Campaign-less session (40) replaced by click session (90).
        let (target, row) = decide_pre_ad(
            Some(&session(None)),
            Some("tok"),
            Some(&SessionRow {
                id: "s2".into(),
                ..session(Some("c2"))
            }),
            Some("clk"),
            None,
            None,
            None,
        );
        let target = target.unwrap();
        assert_eq!((target.method, target.confidence), ("click_id", 90));
        assert_eq!(row.unwrap().id, "s2");
        // UTM replaces target and drops sessionId; ad source = 80.
        let camp = CampaignRef {
            id: "c3".into(),
            name: "Eid".into(),
        };
        let (target, _) = decide_pre_ad(
            Some(&session(None)),
            Some("tok"),
            None,
            None,
            Some(&camp),
            Some("eid"),
            Some("ad"),
        );
        let target = target.unwrap();
        assert_eq!((target.method, target.confidence), ("utm", 80));
        assert_eq!(target.session_id, None);
        // Ad campaign fills campaign-less target (70), keeps session.
        let ad = AdTarget {
            ad_id: Some("a1".into()),
            ad_set_id: Some("as1".into()),
            campaign_id: Some("c4".into()),
            campaign_name: Some("Sale".into()),
        };
        let (target, _) = decide_pre_ad(
            Some(&session(None)),
            Some("tok"),
            None,
            None,
            None,
            None,
            None,
        );
        let target = decide_final(target, Some(&ad)).unwrap();
        assert_eq!(target.confidence, 70);
        assert_eq!(target.session_id.as_deref(), Some("s1"));
        // Ad alone recorded at 50; nothing at all stays None.
        let target = decide_final(None, Some(&ad)).unwrap();
        assert_eq!(target.confidence, 70);
        let orphan = AdTarget {
            campaign_id: None,
            campaign_name: None,
            ..ad
        };
        assert_eq!(decide_final(None, Some(&orphan)).unwrap().confidence, 50);
        assert!(decide_final(None, None).is_none());
    }
    #[test]
    fn forwarded_ip_never_leftmost() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "1.2.3.4, 203.0.113.9".parse().unwrap());
        assert_eq!(
            forwarded_client_ip(&headers).as_deref(),
            Some("203.0.113.9")
        );
        headers.insert(
            "x-forwarded-for",
            "203.0.113.9, 172.17.0.1".parse().unwrap(),
        );
        assert_eq!(
            forwarded_client_ip(&headers).as_deref(),
            Some("203.0.113.9")
        );
        assert!(forwarded_client_ip(&HeaderMap::new()).is_none());
    }
    #[test]
    fn rebuild_dates() {
        assert!(valid_day("2026-12-22"));
        assert!(!valid_day("2026-02-30"));
        assert!(!valid_day("2026-12-22T00:00:00Z"));
    }
}
