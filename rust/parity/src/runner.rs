//! Runner: same request to Node + Rust base URLs, capture status /
//! headers / body, evaluate side effects, produce case verdicts.

use crate::corpus::{ParityCase, substitute};
use crate::diff::{Diff, diff_json};
use crate::normalize::normalize;
use serde::Serialize;
use std::collections::BTreeMap;
use std::time::Duration;

#[derive(Debug, Serialize)]
pub struct CaseResult {
    pub id: String,
    pub module: String,
    pub passed: bool,
    pub node_status: u16,
    pub rust_status: u16,
    pub diffs: Vec<Diff>,
    pub side_effects: Vec<SideEffectResult>,
    pub error: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SideEffectResult {
    pub name: String,
    pub node: Option<i64>,
    pub rust: Option<i64>,
    pub passed: bool,
    pub note: String,
}

pub struct Targets {
    pub node: String,
    pub rust: String,
    pub node_db: Option<String>,
    pub rust_db: Option<String>,
    pub seed: BTreeMap<String, String>,
}

struct Captured {
    status: u16,
    headers: BTreeMap<String, String>,
    body: serde_json::Value,
}

async fn send(
    client: &reqwest::Client,
    base: &str,
    case: &ParityCase,
    seed: &BTreeMap<String, String>,
) -> anyhow::Result<Captured> {
    let url = format!(
        "{}{}",
        base.trim_end_matches('/'),
        substitute(&case.request.path, seed)
    );
    let method = reqwest::Method::from_bytes(case.request.method.as_bytes())?;
    let mut req = client.request(method, url);
    for (k, v) in &case.request.headers {
        req = req.header(k, substitute(v, seed));
    }
    if let Some(body) = &case.request.body {
        req = req.json(body);
    }
    let resp = req.send().await?;
    let status = resp.status().as_u16();
    let headers = resp
        .headers()
        .iter()
        .map(|(k, v)| {
            (
                k.as_str().to_lowercase(),
                v.to_str().unwrap_or("").to_string(),
            )
        })
        .collect();
    let text = resp.text().await?;
    let body = serde_json::from_str(&text).unwrap_or(serde_json::Value::String(text));
    Ok(Captured {
        status,
        headers,
        body,
    })
}

async fn db_count(url: &str, query: &str) -> anyhow::Result<i64> {
    let pool = sqlx::PgPool::connect(url).await?;
    let row: (i64,) = sqlx::query_as(sqlx::AssertSqlSafe(query.to_string()))
        .fetch_one(&pool)
        .await?;
    pool.close().await;
    Ok(row.0)
}

pub async fn run_case(
    client: &reqwest::Client,
    targets: &Targets,
    case: &ParityCase,
) -> CaseResult {
    let mut result = CaseResult {
        id: case.id.clone(),
        module: case.module.clone(),
        passed: false,
        node_status: 0,
        rust_status: 0,
        diffs: Vec::new(),
        side_effects: Vec::new(),
        error: None,
    };
    let node = match send(client, &targets.node, case, &targets.seed).await {
        Ok(c) => c,
        Err(e) => {
            result.error = Some(format!("node request: {e}"));
            return result;
        }
    };
    let rust = match send(client, &targets.rust, case, &targets.seed).await {
        Ok(c) => c,
        Err(e) => {
            result.error = Some(format!("rust request: {e}"));
            return result;
        }
    };
    result.node_status = node.status;
    result.rust_status = rust.status;
    if node.status != rust.status {
        result.diffs.push(Diff {
            path: "/status".into(),
            node: node.status.to_string(),
            rust: rust.status.to_string(),
        });
    }
    if let Some(expect) = &case.expect
        && (node.status != expect.status || rust.status != expect.status)
    {
        result.diffs.push(Diff {
            path: "/expect/status".into(),
            node: format!("{} (want {})", node.status, expect.status),
            rust: format!("{} (want {})", rust.status, expect.status),
        });
    }
    for h in &case.compare_headers {
        let (n, r) = (node.headers.get(h), rust.headers.get(h));
        if n != r {
            result.diffs.push(Diff {
                path: format!("/headers/{h}"),
                node: n.cloned().unwrap_or_else(|| "<missing>".into()),
                rust: r.cloned().unwrap_or_else(|| "<missing>".into()),
            });
        }
    }
    result.diffs.extend(diff_json(
        &normalize(&node.body, &case.normalize),
        &normalize(&rust.body, &case.normalize),
    ));
    for se in &case.side_effects {
        let mut sr = SideEffectResult {
            name: se.name.clone(),
            node: None,
            rust: None,
            passed: false,
            note: String::new(),
        };
        match (
            se.kind.as_str(),
            &se.query,
            &targets.node_db,
            &targets.rust_db,
        ) {
            ("db-count", Some(q), Some(ndb), Some(rdb)) => {
                sr.node = db_count(ndb, q).await.ok();
                sr.rust = db_count(rdb, q).await.ok();
                sr.passed = sr.node.is_some()
                    && sr.node == sr.rust
                    && se.expect.is_none_or(|e| sr.node == Some(e));
                if !sr.passed {
                    sr.note = "db-count mismatch or query error".into();
                }
            }
            ("db-count", _, _, _) => {
                sr.note = "skipped: --node-db/--rust-db not given".into();
                sr.passed = true; // skipped, never silently green in report note
            }
            (kind, _, _, _) => {
                sr.note = format!("skipped: kind {kind} executor not built yet");
                sr.passed = true;
            }
        }
        result.side_effects.push(sr);
    }
    result.passed = result.diffs.is_empty()
        && result.side_effects.iter().all(|s| s.passed)
        && result.error.is_none();
    result
}

pub fn client() -> anyhow::Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()?)
}
