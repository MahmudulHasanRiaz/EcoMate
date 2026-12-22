//! Wave 24: footer-config. Node footer-config.ts (validate /
//! migrateLegacy / buildStarter / resolve / broken) +
//! system-settings loadFooterState/getFooterConfig. Starter ids
//! are a per-build sequence (Node starterSeq reset in
//! buildStarterFooter; migrateLegacy continues the module seq —
//! here a local seq starting at 0, named divergence: ids are
//! opaque, golden pin if compared byte-wise).
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

const MAX_GROUPS: usize = 6;
const MAX_ITEMS: usize = 12;
fn system_link(key: &str) -> Option<(&'static str, &'static str)> {
    Some(match key {
        "home" => ("Home", "/"),
        "shop" => ("Shop", "/products"),
        "support" => ("Support Center", "/support"),
        "contact" => ("Contact us", "/support"),
        "tracking" => ("Order Tracking", "/orders"),
        "account" => ("My Account", "/account"),
        _ => return None,
    })
}
pub(super) fn is_safe_footer_url(url: &str) -> bool {
    if url.is_empty() || url.chars().count() > 500 {
        return false;
    }
    if url
        .chars()
        .any(|c| c.is_whitespace() || c == '\\' || (c as u32) < 0x20 || c as u32 == 0x7f)
    {
        return false;
    }
    if let Some(rest) = url.strip_prefix('/') {
        return !rest.starts_with('/');
    }
    if url.starts_with("https://") || url.starts_with("http://") {
        let host = url
            .split("://")
            .nth(1)
            .unwrap_or("")
            .split(['/', '?', '#'])
            .next()
            .unwrap_or("");
        return !host.is_empty();
    }
    if let Some(m) = url.strip_prefix("mailto:") {
        let mut parts = m.split('@');
        return matches!((parts.next(), parts.next(), parts.next()),
            (Some(a), Some(b), None) if !a.is_empty() && !b.is_empty());
    }
    if let Some(t) = url.strip_prefix("tel:") {
        let t = t.strip_prefix('+').unwrap_or(t);
        return !t.is_empty() && t.chars().all(|c| c.is_ascii_digit() || "-()".contains(c));
    }
    false
}
fn s(v: &Value, k: &str) -> String {
    v.get(k)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}
/// Node validateFooterConfig: Some(normalised) iff ok.
pub(super) fn validate_footer(raw: &Value) -> Option<Value> {
    let obj = raw.as_object()?;
    let mut errors = 0;
    if obj.get("version").and_then(Value::as_i64) != Some(1) {
        errors += 1;
    }
    if !obj.get("configured").is_some_and(Value::is_boolean) {
        errors += 1;
    }
    let groups_raw = obj.get("groups")?.as_array()?;
    if groups_raw.len() > MAX_GROUPS {
        errors += 1;
    }
    let mut ids: HashSet<String> = HashSet::new();
    let mut groups = Vec::new();
    for g_raw in groups_raw {
        if !g_raw.is_object() {
            errors += 1;
            continue;
        }
        let gid = s(g_raw, "id");
        if gid.is_empty() || gid.chars().count() > 64 || !ids.insert(gid.clone()) {
            errors += 1;
        }
        let title = s(g_raw, "title");
        if title.chars().count() > 80 {
            errors += 1;
        }
        let Some(items_raw) = g_raw.get("items").and_then(Value::as_array) else {
            errors += 1;
            continue;
        };
        if items_raw.len() > MAX_ITEMS {
            errors += 1;
        }
        let mut items = Vec::new();
        for i_raw in items_raw {
            if !i_raw.is_object() {
                errors += 1;
                continue;
            }
            let id = s(i_raw, "id");
            if id.is_empty() || id.chars().count() > 64 || !ids.insert(id.clone()) {
                errors += 1;
            }
            let ty = i_raw.get("type").and_then(Value::as_str).unwrap_or("");
            if !["page", "category", "brand", "system", "custom"].contains(&ty) {
                errors += 1;
                continue;
            }
            let label = s(i_raw, "label");
            if label.chars().count() > 80 {
                errors += 1;
            }
            let mut item = Map::new();
            item.insert("id".into(), json!(id));
            item.insert("type".into(), json!(ty));
            item.insert(
                "visible".into(),
                json!(i_raw.get("visible").and_then(Value::as_bool) != Some(false)),
            );
            if !label.is_empty() {
                item.insert("label".into(), json!(label));
            }
            match ty {
                "page" | "category" | "brand" => {
                    let ref_id = s(i_raw, "refId");
                    if ref_id.is_empty() {
                        errors += 1;
                    } else {
                        item.insert("refId".into(), json!(ref_id));
                    }
                }
                "system" => {
                    let key = i_raw.get("systemKey").and_then(Value::as_str).unwrap_or("");
                    if system_link(key).is_none() {
                        errors += 1;
                    } else {
                        item.insert("systemKey".into(), json!(key));
                    }
                }
                _ => {
                    let url = s(i_raw, "url");
                    if label.is_empty() {
                        errors += 1;
                    }
                    if !is_safe_footer_url(&url) {
                        errors += 1;
                    } else {
                        item.insert("url".into(), json!(url));
                    }
                }
            }
            items.push(Value::Object(item));
        }
        groups.push(json!({"id": gid, "title": title,
            "visible": g_raw.get("visible").and_then(Value::as_bool) != Some(false),
            "items": items}));
    }
    if errors > 0 {
        return None;
    }
    Some(json!({"version": 1, "configured": obj["configured"], "groups": groups}))
}
pub(super) fn ref_ids(config: &Value) -> (Vec<String>, Vec<String>, Vec<String>) {
    let (mut p, mut c, mut b) = (Vec::new(), Vec::new(), Vec::new());
    for g in config["groups"].as_array().into_iter().flatten() {
        for i in g["items"].as_array().into_iter().flatten() {
            let Some(r) = i["refId"].as_str() else {
                continue;
            };
            let list = match i["type"].as_str() {
                Some("page") => &mut p,
                Some("category") => &mut c,
                Some("brand") => &mut b,
                _ => continue,
            };
            if !list.iter().any(|x| x == r) {
                list.push(r.to_string());
            }
        }
    }
    (p, c, b)
}
fn meaningful(v: &Value) -> bool {
    match v {
        Value::String(x) => !x.trim().is_empty(),
        Value::Array(a) => a.iter().any(meaningful),
        Value::Object(o) => o.values().any(meaningful),
        _ => false,
    }
}
fn page_has_content(p: &Value) -> bool {
    p["isActive"].as_bool() == Some(true)
        && (p["content"].as_str().is_some_and(|c| !c.trim().is_empty()) || meaningful(&p["config"]))
}
struct Seq(u32);
impl Seq {
    fn next(&mut self, prefix: &str) -> String {
        self.0 += 1;
        format!("{prefix}-{}", self.0)
    }
}
pub(super) fn build_starter(pages: &[Value]) -> Value {
    let mut seq = Seq(0);
    let by_slug: HashMap<&str, &Value> = pages
        .iter()
        .filter_map(|p| p["slug"].as_str().map(|s| (s, p)))
        .collect();
    let page_item = |seq: &mut Seq, slug: &str, label: &str| -> Option<Value> {
        let page = by_slug.get(slug)?;
        if !page_has_content(page) {
            return None;
        }
        Some(json!({"id": seq.next("page"), "type": "page",
            "refId": page["id"], "label": label, "visible": true}))
    };
    let sys = |seq: &mut Seq, key: &str| json!({"id": seq.next("sys"), "type": "system", "systemKey": key, "visible": true});
    let mut information: Vec<Value> = [
        page_item(&mut seq, "about", "About us"),
        Some(sys(&mut seq, "contact")),
        page_item(&mut seq, "terms-conditions", "Terms & Conditions"),
        page_item(&mut seq, "privacy-policy", "Privacy Policy"),
    ]
    .into_iter()
    .flatten()
    .collect();
    let support: Vec<Value> = [
        Some(sys(&mut seq, "support")),
        Some(sys(&mut seq, "tracking")),
        page_item(&mut seq, "faq", "FAQ"),
        page_item(&mut seq, "shipping-policy", "Shipping Policy"),
        page_item(&mut seq, "refund-policy", "Refund Policy"),
    ]
    .into_iter()
    .flatten()
    .collect();
    let mut seen: HashSet<String> = information
        .iter()
        .chain(&support)
        .filter(|i| i["type"] == "page")
        .filter_map(|i| i["refId"].as_str().map(str::to_string))
        .collect();
    let mut legacy: Vec<&Value> = pages
        .iter()
        .filter(|p| {
            p["showInFooter"].as_bool() == Some(true) && p["isActive"].as_bool() == Some(true)
        })
        .collect();
    legacy.sort_by_key(|p| p["sortOrder"].as_i64().unwrap_or(0));
    for page in legacy {
        let id = page["id"].as_str().unwrap_or("");
        if seen.contains(id) || information.len() >= MAX_ITEMS {
            continue;
        }
        seen.insert(id.into());
        information.push(json!({"id": seq.next("page"), "type": "page",
            "refId": page["id"], "visible": true}));
    }
    let mut groups = Vec::new();
    if !information.is_empty() {
        groups.push(json!({"id": "starter-information", "title": "Information",
            "visible": true, "items": information}));
    }
    if !support.is_empty() {
        groups.push(json!({"id": "starter-support", "title": "Support",
            "visible": true, "items": support}));
    }
    json!({"version": 1, "configured": false, "groups": groups})
}
pub(super) fn migrate_legacy(columns: &Value, pages: &[Value]) -> Option<Value> {
    let cols: Vec<Value> = columns.as_array().cloned().unwrap_or_default();
    let has_cms = pages.iter().any(|p| {
        p["showInFooter"].as_bool() == Some(true) && p["isActive"].as_bool() == Some(true)
    });
    if cols.is_empty() && !has_cms {
        return None;
    }
    let mut seq = Seq(0);
    let mut seen: HashSet<String> = HashSet::new();
    let mut groups: Vec<Value> = Vec::new();
    for col in cols.iter().take(MAX_GROUPS) {
        if !col.is_object() {
            continue;
        }
        let mut items = Vec::new();
        for i in col["items"].as_array().into_iter().flatten() {
            if items.len() >= MAX_ITEMS {
                break;
            }
            if !i.is_object() {
                continue;
            }
            let id = i["id"]
                .as_str()
                .filter(|x| !x.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| seq.next("legacy"));
            let label = s(i, "label");
            if i["type"] == "category" && i["categoryId"].as_str().is_some_and(|x| !x.is_empty()) {
                let cid = i["categoryId"].as_str().unwrap_or_default();
                if !seen.insert(format!("category:{cid}")) {
                    continue;
                }
                let mut item = json!({"id": id, "type": "category", "refId": cid, "visible": true});
                if !label.is_empty() {
                    item["label"] = json!(label);
                }
                items.push(item);
            } else if i["url"]
                .as_str()
                .is_some_and(|u| is_safe_footer_url(u.trim()))
                && !label.is_empty()
            {
                let url = i["url"].as_str().unwrap_or_default().trim();
                if !seen.insert(format!("custom:{url}")) {
                    continue;
                }
                items.push(json!({"id": id, "type": "custom", "label": label,
                    "url": url, "visible": true}));
            }
        }
        groups.push(json!({
            "id": col["id"].as_str().filter(|x| !x.is_empty()).map(str::to_string)
                .unwrap_or_else(|| seq.next("legacy-group")),
            "title": s(col, "title"), "visible": true, "items": items}));
    }
    let page_urls: HashSet<String> = groups
        .iter()
        .flat_map(|g| g["items"].as_array().cloned().unwrap_or_default())
        .filter_map(|i| i["url"].as_str().map(str::to_string))
        .collect();
    let mut cms_items = Vec::new();
    let mut legacy: Vec<&Value> = pages
        .iter()
        .filter(|p| {
            p["showInFooter"].as_bool() == Some(true) && p["isActive"].as_bool() == Some(true)
        })
        .collect();
    legacy.sort_by_key(|p| p["sortOrder"].as_i64().unwrap_or(0));
    for page in legacy {
        let slug = page["slug"].as_str().unwrap_or("");
        let url = if page["type"] == "template" {
            format!("/{slug}")
        } else {
            format!("/pages/{slug}")
        };
        let id = page["id"].as_str().unwrap_or("");
        if page_urls.contains(&url) || !seen.insert(format!("page:{id}")) {
            continue;
        }
        cms_items.push(json!({"id": seq.next("page"), "type": "page",
            "refId": page["id"], "visible": true}));
    }
    if !cms_items.is_empty() {
        if groups.is_empty() {
            groups.push(json!({"id": "starter-information", "title": "Information",
                "visible": true, "items": []}));
        }
        if let Some(items) = groups[0]["items"].as_array_mut() {
            items.extend(cms_items);
            items.truncate(MAX_ITEMS);
        }
    }
    Some(json!({"version": 1, "configured": true, "groups": groups}))
}
pub(super) fn resolve_groups(
    config: &Value,
    pages: &HashMap<String, Value>,
    cats: &HashMap<String, Value>,
    brands: &HashMap<String, Value>,
) -> Value {
    let mut out = Vec::new();
    for g in config["groups"].as_array().into_iter().flatten() {
        if g["visible"].as_bool() == Some(false) {
            continue;
        }
        let mut items = Vec::new();
        for i in g["items"].as_array().into_iter().flatten() {
            if i["visible"].as_bool() == Some(false) {
                continue;
            }
            let label = i["label"].as_str().filter(|x| !x.is_empty());
            let resolved = match i["type"].as_str() {
                Some("page") => i["refId"]
                    .as_str()
                    .and_then(|r| pages.get(r))
                    .filter(|p| p["isActive"].as_bool() == Some(true))
                    .map(|p| {
                        let slug = p["slug"].as_str().unwrap_or("");
                        (
                            label
                                .map(str::to_string)
                                .unwrap_or_else(|| p["title"].as_str().unwrap_or("").into()),
                            if p["type"] == "template" {
                                format!("/{slug}")
                            } else {
                                format!("/pages/{slug}")
                            },
                        )
                    }),
                Some("category") => i["refId"]
                    .as_str()
                    .and_then(|r| cats.get(r))
                    .filter(|c| c["isActive"].as_bool() == Some(true))
                    .map(|c| {
                        (
                            label
                                .map(str::to_string)
                                .unwrap_or_else(|| c["name"].as_str().unwrap_or("").into()),
                            format!("/category/{}", c["slug"].as_str().unwrap_or("")),
                        )
                    }),
                Some("brand") => i["refId"]
                    .as_str()
                    .and_then(|r| brands.get(r))
                    .filter(|c| c["isActive"].as_bool() == Some(true))
                    .map(|c| {
                        (
                            label
                                .map(str::to_string)
                                .unwrap_or_else(|| c["name"].as_str().unwrap_or("").into()),
                            format!("/brand/{}", c["slug"].as_str().unwrap_or("")),
                        )
                    }),
                Some("system") => i["systemKey"]
                    .as_str()
                    .and_then(system_link)
                    .map(|(l, u)| (label.unwrap_or(l).to_string(), u.to_string())),
                Some("custom") => match (i["url"].as_str(), label) {
                    (Some(u), Some(l)) if is_safe_footer_url(u) => Some((l.into(), u.into())),
                    _ => None,
                },
                _ => None,
            };
            if let Some((label, url)) = resolved {
                items.push(json!({"id": i["id"], "type": i["type"], "label": label, "url": url}));
            }
        }
        if !items.is_empty() {
            out.push(json!({"id": g["id"], "title": g["title"], "items": items}));
        }
    }
    json!(out)
}
pub(super) fn broken_items(
    config: &Value,
    pages: &HashSet<String>,
    cats: &HashSet<String>,
    brands: &HashSet<String>,
) -> Vec<String> {
    let mut out = Vec::new();
    for g in config["groups"].as_array().into_iter().flatten() {
        for i in g["items"].as_array().into_iter().flatten() {
            let Some(r) = i["refId"].as_str() else {
                continue;
            };
            let set = match i["type"].as_str() {
                Some("page") => pages,
                Some("category") => cats,
                Some("brand") => brands,
                _ => continue,
            };
            if !set.contains(r) {
                out.push(i["id"].as_str().unwrap_or("").into());
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn safe_urls() {
        assert!(is_safe_footer_url("/pages/about"));
        assert!(!is_safe_footer_url("//evil.example"));
        assert!(!is_safe_footer_url("javascript:alert(1)"));
        assert!(is_safe_footer_url("mailto:a@b.co"));
        assert!(is_safe_footer_url("tel:+8801700000000"));
    }
    #[test]
    fn starter_system_links_only() {
        let c = build_starter(&[]);
        assert_eq!(c["configured"], false);
        assert_eq!(c["groups"][0]["title"], "Information");
    }
}
