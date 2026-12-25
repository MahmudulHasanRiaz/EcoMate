//! Import job registry (Node ImportJobManager: in-memory Map,
//! process-global, no tenant scoping — mirrored, incl. that gap).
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
    // JS Date.toISOString(): millis + Z.
    let now = time::OffsetDateTime::now_utc();
    let fmt = time::format_description::parse_borrowed::<2>(
        "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z",
    );
    match fmt {
        Ok(f) => now
            .format(&f)
            .unwrap_or_else(|_| "1970-01-01T00:00:00.000Z".into()),
        Err(_) => "1970-01-01T00:00:00.000Z".into(),
    }
}

/// Node createJob (pending).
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

/// Node updateProgress: status processing + processed count.
pub(super) fn update_progress(id: &str, processed: i64) {
    if let Ok(mut map) = jobs().lock()
        && let Some(job) = map.get_mut(id)
    {
        job.status = "processing";
        job.processed = processed;
    }
}

/// Node completeJob.
pub(super) fn complete_job(id: &str, summary: Value, errors: Value) {
    if let Ok(mut map) = jobs().lock()
        && let Some(job) = map.get_mut(id)
    {
        job.status = "completed";
        job.summary = summary;
        job.errors = errors;
        job.completed_at = Some(now_iso());
    }
}

/// Node failJob.
pub(super) fn fail_job(id: &str, error: String) {
    if let Ok(mut map) = jobs().lock()
        && let Some(job) = map.get_mut(id)
    {
        job.status = "failed";
        job.error = Some(error);
        job.errors = json!([]);
        job.completed_at = Some(now_iso());
    }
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

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn job_lifecycle() {
        let id = create_job("products", 10);
        let j = job_json(&id).unwrap();
        assert_eq!(j["status"], "pending");
        assert_eq!(j["progress"]["total"], 10);
        assert!(j["summary"].is_null());
        update_progress(&id, 4);
        let j = job_json(&id).unwrap();
        assert_eq!(j["status"], "processing");
        assert_eq!(j["progress"]["processed"], 4);
        complete_job(&id, json!({"productsCreated": 2}), json!([]));
        let j = job_json(&id).unwrap();
        assert_eq!(j["status"], "completed");
        assert_eq!(j["summary"]["productsCreated"], 2);
        assert!(j["completedAt"].is_string());

        let id2 = create_job("orders", 1);
        fail_job(&id2, "boom".into());
        let j = job_json(&id2).unwrap();
        assert_eq!(j["status"], "failed");
        assert_eq!(j["error"], "boom");
        assert!(job_json("nope").is_none());
    }
}
