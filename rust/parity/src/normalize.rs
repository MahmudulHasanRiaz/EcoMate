//! Normalization: ONLY ids/timestamps/tokens may differ (PLAN 11).
//! Explicit per-case pointer paths + conservative auto-rules for
//! well-known volatile shapes. Money/poisha is NEVER normalized.

use serde_json::Value;

const VOLATILE_KEYS: &[&str] = &[
    "createdAt",
    "updatedAt",
    "deletedAt",
    "timestamp",
    "requestId",
    "correlationId",
    "viewToken",
    "idempotencyKey",
    "token",
    "secret",
];

fn is_uuid(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

fn is_iso_datetime(s: &str) -> bool {
    // 2026-12-22T04:16:37(.123)?(Z|+06:00)
    let b = s.as_bytes();
    b.len() >= 20
        && b.get(4) == Some(&b'-')
        && b.get(7) == Some(&b'-')
        && b.get(10) == Some(&b'T')
        && b.get(13) == Some(&b':')
        && b.get(16) == Some(&b':')
}

fn path_matches(pattern: &[&str], path: &[String]) -> bool {
    pattern.len() == path.len() && pattern.iter().zip(path).all(|(p, s)| *p == "*" || *p == s)
}

/// Return a normalized copy: volatile leaves replaced by "<normalized>".
pub fn normalize(value: &Value, pointers: &[String]) -> Value {
    let patterns: Vec<Vec<&str>> = pointers
        .iter()
        .map(|p| p.trim_start_matches('/').split('/').collect())
        .collect();
    walk(value, &patterns, &mut Vec::new(), None)
}

fn walk(value: &Value, patterns: &[Vec<&str>], path: &mut Vec<String>, key: Option<&str>) -> Value {
    if patterns.iter().any(|p| path_matches(p, path)) {
        return Value::String("<normalized>".into());
    }
    match value {
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| {
                    path.push(k.clone());
                    let out = walk(v, patterns, path, Some(k));
                    path.pop();
                    (k.clone(), out)
                })
                .collect(),
        ),
        Value::Array(items) => Value::Array(
            items
                .iter()
                .enumerate()
                .map(|(i, v)| {
                    path.push(i.to_string());
                    let out = walk(v, patterns, path, None);
                    path.pop();
                    out
                })
                .collect(),
        ),
        Value::String(s)
            if key.is_some_and(|k| VOLATILE_KEYS.contains(&k))
                || is_uuid(s)
                || is_iso_datetime(s) =>
        {
            Value::String("<normalized>".into())
        }
        other => other.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn uuid_and_timestamp_normalized_money_not() {
        let v = json!({"id":"123e4567-e89b-12d3-a456-426614174000",
                       "createdAt":"2026-12-22T04:16:37.123Z","total":"427.00"});
        let n = normalize(&v, &[]);
        assert_eq!(n["id"], "<normalized>");
        assert_eq!(n["createdAt"], "<normalized>");
        assert_eq!(n["total"], "427.00");
    }

    #[test]
    fn pointer_wildcard() {
        let v = json!({"items":[{"orderNo":"ORD-1"},{"orderNo":"ORD-2"}]});
        let n = normalize(&v, &["/items/*/orderNo".into()]);
        assert_eq!(n["items"][1]["orderNo"], "<normalized>");
    }
}
