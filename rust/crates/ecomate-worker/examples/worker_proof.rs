//! Wave 4 proof: real runtime + test seams vs Node producer.
//! Usage: worker_proof <secs> (env SPIKE_REDIS_URL)
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::sync::Arc;

use ecomate_worker::queues::{EmailJob, JobEnvelope};
use ecomate_worker::runtime::{
    BoxFuture, EmailSender, ProcessError, Processors, StockSyncer, TrackingDispatchJob,
    TrackingDispatcher, WorkerRuntime, ok_value,
};
use serde_json::{Value, json};

struct ProofEmail;
impl EmailSender for ProofEmail {
    fn send<'a>(
        &'a self,
        job: &'a EmailJob,
        reference: &'a str,
    ) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async move {
            println!(
                "{}",
                json!({"ev":"email","to":job.to,"reference":reference,"tenantId":job.tenant_id})
            );
            Ok(json!({"sent": true, "by": "rust", "reference": reference}))
        })
    }
}

struct ProofTracking;
impl TrackingDispatcher for ProofTracking {
    fn dispatch<'a>(
        &'a self,
        job: &'a TrackingDispatchJob,
        job_id: &'a str,
    ) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async move {
            println!(
                "{}",
                json!({"ev":"tracking","snapshotId":job.snapshot_id,"outboxId":job.outbox_id,"jobId":job_id})
            );
            Ok(ok_value())
        })
    }
}

struct ProofStock;
impl StockSyncer for ProofStock {
    fn sync<'a>(&'a self, job: &'a JobEnvelope) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async move {
            println!(
                "{}",
                json!({"ev":"stock-sync","tenantId":job.tenant_id,"extra":job.extra})
            );
            Ok(ok_value())
        })
    }
}

#[tokio::main]
async fn main() {
    let secs: u64 = std::env::args()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(10);
    let url =
        std::env::var("SPIKE_REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:6399".to_string());
    let processors = Processors {
        email: Some(Arc::new(ProofEmail)),
        tracking: Some(Arc::new(ProofTracking)),
        stock_sync: Some(Arc::new(ProofStock)),
        ..Default::default()
    };
    let runtime = WorkerRuntime::start(&url, processors).await.unwrap();
    println!(
        "{}",
        json!({"ev":"runtime-ready","consuming":runtime.consuming(),"claimed":runtime.claimed_queues()})
    );
    tokio::time::sleep(std::time::Duration::from_secs(secs)).await;
    runtime
        .shutdown(ecomate_worker::queues::DrainPolicy::default())
        .await;
    println!("{}", json!({"ev":"runtime-drained"}));
}
