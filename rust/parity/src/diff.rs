//! Diff engine: recursive JSON diff with readable paths. Numbers
//! compare exactly (poisha); `1` vs `1.0` is a diff (shape parity).

use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Clone, Serialize)]
pub struct Diff {
    pub path: String,
    pub node: String,
    pub rust: String,
}

fn show(v: Option<&Value>) -> String {
    match v {
        None => "<missing>".into(),
        Some(v) => {
            let s = v.to_string();
            if s.len() > 160 {
                format!("{}…", &s[..160])
            } else {
                s
            }
        }
    }
}

pub fn diff_json(node: &Value, rust: &Value) -> Vec<Diff> {
    let mut out = Vec::new();
    walk(node, rust, &mut String::new(), &mut out);
    out
}

fn walk(node: &Value, rust: &Value, path: &mut String, out: &mut Vec<Diff>) {
    match (node, rust) {
        (Value::Object(a), Value::Object(b)) => {
            for (k, av) in a {
                let len = path.len();
                path.push('/');
                path.push_str(k);
                match b.get(k) {
                    Some(bv) => walk(av, bv, path, out),
                    None => out.push(Diff {
                        path: path.clone(),
                        node: show(Some(av)),
                        rust: show(None),
                    }),
                }
                path.truncate(len);
            }
            for (k, bv) in b {
                if !a.contains_key(k) {
                    out.push(Diff {
                        path: format!("{path}/{k}"),
                        node: show(None),
                        rust: show(Some(bv)),
                    });
                }
            }
        }
        (Value::Array(a), Value::Array(b)) => {
            if a.len() != b.len() {
                out.push(Diff {
                    path: format!("{path}/length"),
                    node: a.len().to_string(),
                    rust: b.len().to_string(),
                });
            }
            for (i, (av, bv)) in a.iter().zip(b).enumerate() {
                let len = path.len();
                path.push_str(&format!("/{i}"));
                walk(av, bv, path, out);
                path.truncate(len);
            }
        }
        _ if node != rust => out.push(Diff {
            path: if path.is_empty() {
                "/".into()
            } else {
                path.clone()
            },
            node: show(Some(node)),
            rust: show(Some(rust)),
        }),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn money_diff_pinpointed() {
        let d = diff_json(&json!({"total":"214.00"}), &json!({"total":"213.00"}));
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].path, "/total");
    }

    #[test]
    fn missing_and_extra_keys() {
        let d = diff_json(&json!({"a":1}), &json!({"b":2}));
        assert_eq!(d.len(), 2);
    }

    #[test]
    fn identical_no_diff() {
        assert!(diff_json(&json!({"a":[1,{"b":"x"}]}), &json!({"a":[1,{"b":"x"}]})).is_empty());
    }
}
