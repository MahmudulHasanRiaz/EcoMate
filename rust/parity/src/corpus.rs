//! Corpus case format: one JSON file per case in `parity/corpus/`.
//! Same request goes to Node (reference) and Rust; responses + side
//! effects are diffed after normalization (PLAN section 11).

use serde::Deserialize;
use std::collections::BTreeMap;
use std::path::Path;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParityCase {
    /// Stable id, e.g. "orders.create.happy-path".
    pub id: String,
    /// Module tick this case belongs to (PARITY-LOG).
    pub module: String,
    #[serde(default)]
    pub description: String,
    pub request: RequestSpec,
    /// Optional pinned expectation (golden). When present, BOTH sides
    /// must match it; when absent, Rust must match Node live.
    #[serde(default)]
    pub expect: Option<ExpectSpec>,
    /// JSON-pointer paths allowed to differ (ids/timestamps/tokens).
    /// `*` matches any object key / array index segment.
    #[serde(default)]
    pub normalize: Vec<String>,
    /// Header names compared (lowercase). Empty = status+body only.
    #[serde(default)]
    pub compare_headers: Vec<String>,
    #[serde(default)]
    pub side_effects: Vec<SideEffect>,
    /// Write cases run only on synthetic tenant in shadow mode.
    #[serde(default)]
    pub write: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestSpec {
    pub method: String,
    /// Path+query, appended to each base URL. `{seed.x}` placeholders
    /// are substituted from the seed manifest at run time.
    pub path: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub body: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpectSpec {
    pub status: u16,
    #[serde(default)]
    pub body: Option<serde_json::Value>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
}

/// Side-effect assertion evaluated after the request on each side's DB.
/// `query` must return one integer (count/sum). Node value must equal
/// Rust value; `expect` pins an absolute value when known.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SideEffect {
    pub name: String,
    /// "db-count" today; "queue" / "ws" reserved (reported skipped).
    pub kind: String,
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub expect: Option<i64>,
}

pub fn load_corpus(dir: &Path, module: Option<&str>) -> anyhow::Result<Vec<ParityCase>> {
    let mut cases = Vec::new();
    let mut entries: Vec<_> = std::fs::read_dir(dir)?.collect::<Result<_, _>>()?;
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let path = entry.path();
        if path.extension().is_none_or(|e| e != "json") {
            continue;
        }
        let text = std::fs::read_to_string(&path)?;
        let case: ParityCase =
            serde_json::from_str(&text).map_err(|e| anyhow::anyhow!("{}: {e}", path.display()))?;
        if module.is_none_or(|m| m == case.module) {
            cases.push(case);
        }
    }
    Ok(cases)
}

/// Substitute `{seed.key}` placeholders from the seed manifest values.
pub fn substitute(text: &str, seed: &BTreeMap<String, String>) -> String {
    let mut out = text.to_string();
    for (k, v) in seed {
        out = out.replace(&format!("{{seed.{k}}}"), v);
    }
    out
}

/// Substitute `{seed.key}` placeholders in every string (keys and
/// values) of a JSON body, recursively. Non-string leaves untouched.
pub fn substitute_body(
    body: &serde_json::Value,
    seed: &BTreeMap<String, String>,
) -> serde_json::Value {
    match body {
        serde_json::Value::String(s) => serde_json::Value::String(substitute(s, seed)),
        serde_json::Value::Array(items) => {
            serde_json::Value::Array(items.iter().map(|v| substitute_body(v, seed)).collect())
        }
        serde_json::Value::Object(map) => serde_json::Value::Object(
            map.iter()
                .map(|(k, v)| (substitute(k, seed), substitute_body(v, seed)))
                .collect(),
        ),
        other => other.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn body_placeholders_substituted_recursively() {
        let seed: BTreeMap<String, String> = [
            ("productId".into(), "p-1".into()),
            ("staffEmail".into(), "a@b.c".into()),
        ]
        .into();
        let body = json!({
            "items": [{"productId": "{seed.productId}", "quantity": 2}],
            "email": "{seed.staffEmail}",
            "note": "for {seed.staffEmail} / {seed.unknown}",
            "flag": true,
            "total": "450.25"
        });
        let out = substitute_body(&body, &seed);
        assert_eq!(out["items"][0]["productId"], "p-1");
        assert_eq!(out["items"][0]["quantity"], 2);
        assert_eq!(out["email"], "a@b.c");
        // Unknown placeholders stay literal (visible in diff, never silent).
        assert_eq!(out["note"], "for a@b.c / {seed.unknown}");
        assert_eq!(out["flag"], true);
        assert_eq!(out["total"], "450.25");
    }
}
