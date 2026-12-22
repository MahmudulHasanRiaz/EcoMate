//! Import job registry (Node ImportJobManager: in-memory Map,
//! process-global, no tenant scoping — mirrored, incl. that
//! gap). Processing legs are honest 501 in handlers, so no job
//! is ever created here yet; status of any id is Node's
//! unknown-job 400 until the processing leg lands and registers.
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

pub(super) struct Job {
    pub kind: &'static str,
    pub status: &'static str,
    pub total: i64,
    pub processed: i64,
    pub summary: Value,
    pub errors: Value,
    pub error: Option<String>,
    pub started_at: String,
    pub completed_at: Option<String>,
}

fn jobs() -> &'static Mutex<HashMap<String, Job>> {
    static JOBS: OnceLock<Mutex<HashMap<String, Job>>> = OnceLock::new();
    JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn now_iso() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".into())
}

/// Node createJob (pending). Used once processing lands.
#[allow(dead_code)]
pub(super) fn create_job(kind: &'static str, total: i64) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    if let Ok(mut map) = jobs().lock() {
        map.insert(
            id.clone(),
            Job {
                kind,
                status: "pending",
                total,
                processed: 0,
                summary: Value::Null,
                errors: json!([]),
                error: None,
                started_at: now_iso(),
                completed_at: None,
            },
        );
    }
    id
}

pub(super) fn job_json(id: &str) -> Option<Value> {
    let map = jobs().lock().ok()?;
    let j = map.get(id)?;
    let mut out = json!({
        "id": id, "type": j.kind, "status": j.status,
        "progress": {"total": j.total, "processed": j.processed},
        "summary": j.summary, "errors": j.errors,
        "startedAt": j.started_at
    });
    if let Some(e) = &j.error {
        out["error"] = json!(e);
    }
    if let Some(c) = &j.completed_at {
        out["completedAt"] = json!(c);
    }
    Some(out)
}
