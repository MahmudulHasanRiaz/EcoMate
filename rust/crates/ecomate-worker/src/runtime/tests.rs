use super::processors::*;
use super::processors_more::*;
use super::scheduler::node_repeatables;
use crate::queues::EmailJob;
use serde_json::json;
use std::sync::Arc;

fn ctx(id: &str) -> JobContext {
    JobContext {
        id: id.into(),
        name: "job".into(),
        attempts_made: 0,
        max_attempts: 3,
    }
}

struct OkEmail;
impl EmailSender for OkEmail {
    fn send<'a>(
        &'a self,
        job: &'a EmailJob,
        reference: &'a str,
    ) -> BoxFuture<'a, Result<serde_json::Value, ProcessError>> {
        Box::pin(async move {
            assert_eq!(job.html(), "<p>hi</p>");
            Ok(json!({"sent": true, "reference": reference}))
        })
    }
}

#[tokio::test]
async fn email_missing_tenant_unrecoverable_exact() {
    let p = Processors {
        email: Some(Arc::new(OkEmail)),
        ..Default::default()
    };
    let err = p
        .process("email", &ctx("1"), &json!({"to": "a@b.c"}))
        .await
        .unwrap_err();
    assert_eq!(
        err,
        ProcessError::Unrecoverable("smtp_not_configured: queue job is missing tenantId".into())
    );
}

#[tokio::test]
async fn email_ok_reference_is_job_id() {
    let p = Processors {
        email: Some(Arc::new(OkEmail)),
        ..Default::default()
    };
    let v = p
        .process(
            "email",
            &ctx("job-42"),
            &json!({"tenantId":"t1","to":"a@b.c","subject":"s","context":{"content":"<p>hi</p>"}}),
        )
        .await
        .unwrap();
    assert_eq!(v["reference"], "job-42");
}

#[tokio::test]
async fn stock_fanout_retryable_not_lost() {
    struct OkSync;
    impl StockSyncer for OkSync {
        fn sync<'a>(
            &'a self,
            _job: &'a crate::queues::JobEnvelope,
        ) -> BoxFuture<'a, Result<serde_json::Value, ProcessError>> {
            Box::pin(async { Ok(ok_value()) })
        }
    }
    let p = Processors {
        stock_sync: Some(Arc::new(OkSync)),
        ..Default::default()
    };
    let err = p
        .process("store-stock-sync", &ctx("1"), &json!({"fanOut": true}))
        .await
        .unwrap_err();
    assert!(matches!(err, ProcessError::Retryable(_)));
}

#[test]
fn claimed_queues_only_wired() {
    let p = Processors::default();
    assert!(p.claimed_queues().is_empty());
}

struct FailInbox {
    marked: Arc<std::sync::Mutex<Vec<String>>>,
}
impl InboxSender for FailInbox {
    fn attempt_send<'a>(
        &'a self,
        _t: &'a str,
        _m: &'a str,
    ) -> BoxFuture<'a, Result<serde_json::Value, ProcessError>> {
        Box::pin(async { Err(ProcessError::Retryable("provider_down".into())) })
    }
    fn mark_failed<'a>(
        &'a self,
        _t: &'a str,
        message_id: &'a str,
        reason: &'a str,
    ) -> BoxFuture<'a, Result<(), ProcessError>> {
        let marked = Arc::clone(&self.marked);
        let entry = format!("{message_id}:{reason}");
        Box::pin(async move {
            marked.lock().unwrap().push(entry);
            Ok(())
        })
    }
}

#[tokio::test]
async fn inbox_marks_failed_only_on_last_attempt() {
    let marked = Arc::new(std::sync::Mutex::new(Vec::new()));
    let p = Processors {
        inbox_send: Some(Arc::new(FailInbox {
            marked: Arc::clone(&marked),
        })),
        ..Default::default()
    };
    let data = json!({"tenantId":"t1","messageId":"m1"});
    let mut c = ctx("1");
    assert!(p.process("inbox-send", &c, &data).await.is_err());
    assert!(marked.lock().unwrap().is_empty());
    c.attempts_made = 2;
    assert!(p.process("inbox-send", &c, &data).await.is_err());
    assert_eq!(marked.lock().unwrap().as_slice(), ["m1:provider_down"]);
    assert_eq!(p.claimed_queues(), ["inbox-send"]);
}

#[tokio::test]
async fn import_fail_loud_exact_and_opt_in_claim() {
    let p = Processors::default();
    assert!(!p.claimed_queues().contains(&"import"));
    let p = Processors {
        import_fail_loud: true,
        ..Default::default()
    };
    assert_eq!(p.claimed_queues(), ["import"]);
    let err = p
        .process(
            "import",
            &ctx("9"),
            &json!({"tenantId":"t1","type":"products","filePath":"/x.csv","userId":"u1"}),
        )
        .await
        .unwrap_err();
    assert_eq!(
        err,
        ProcessError::Unrecoverable(
            "import_not_implemented: no handler for import type products".into()
        )
    );
}

#[tokio::test]
async fn backup_dispatch_order_and_noop() {
    struct EchoBackup;
    impl BackupRunner for EchoBackup {
        fn run<'a>(
            &'a self,
            action: &'a BackupAction,
        ) -> BoxFuture<'a, Result<serde_json::Value, ProcessError>> {
            let label = format!("{action:?}");
            Box::pin(async move { Ok(json!({ "action": label })) })
        }
    }
    let p = Processors {
        backup: Some(Arc::new(EchoBackup)),
        ..Default::default()
    };
    let mut c = ctx("1");
    c.name = "lifecycle-recovery".into();
    let v = p.process("backup", &c, &json!({})).await.unwrap();
    assert_eq!(v["action"], "Reconcile");
    let v = p
        .process("backup", &ctx("2"), &json!({"type":"scheduled"}))
        .await
        .unwrap();
    assert_eq!(v["action"], "Scheduled(\"db_only\")");
    let v = p.process("backup", &ctx("3"), &json!({})).await.unwrap();
    assert_eq!(v["noop"], true);
}

#[tokio::test]
async fn marketing_sweep_vs_tenant_and_metering_name_gate() {
    struct EchoMarketing;
    impl MarketingSyncer for EchoMarketing {
        fn sync_all_tenant<'a>(
            &'a self,
            tenant_id: &'a str,
            _f: bool,
        ) -> BoxFuture<'a, Result<serde_json::Value, ProcessError>> {
            let t = tenant_id.to_string();
            Box::pin(async move { Ok(json!({ "tenant": t })) })
        }
        fn sync_all_sweep<'a>(
            &'a self,
            _f: bool,
        ) -> BoxFuture<'a, Result<serde_json::Value, ProcessError>> {
            Box::pin(async { Ok(json!({ "sweep": true })) })
        }
        fn sync_account<'a>(
            &'a self,
            _t: &'a str,
            account: &'a str,
            _f: bool,
        ) -> BoxFuture<'a, Result<serde_json::Value, ProcessError>> {
            let a = account.to_string();
            Box::pin(async move { Ok(json!({ "account": a })) })
        }
    }
    struct OkGauge;
    impl StorageGauge for OkGauge {
        fn record_yesterday<'a>(
            &'a self,
        ) -> BoxFuture<'a, Result<serde_json::Value, ProcessError>> {
            Box::pin(async { Ok(ok_value()) })
        }
    }
    let p = Processors {
        marketing: Some(Arc::new(EchoMarketing)),
        metering: Some(Arc::new(OkGauge)),
        ..Default::default()
    };
    let v = p
        .process("marketing", &ctx("1"), &json!({"type":"sync-all"}))
        .await
        .unwrap();
    assert_eq!(v["sweep"], true);
    let v = p
        .process(
            "marketing",
            &ctx("2"),
            &json!({"tenantId":"t1","type":"sync-account","adAccountId":"act_1"}),
        )
        .await
        .unwrap();
    assert_eq!(v["account"], "act_1");
    // Wrong metering job name: Node silent noop.
    let v = p.process("metering", &ctx("3"), &json!({})).await.unwrap();
    assert_eq!(v["noop"], true);
    let mut c = ctx("4");
    c.name = "storage-gauge".into();
    let v = p
        .process("metering", &c, &json!({"fanOut":true}))
        .await
        .unwrap();
    assert_eq!(v["ok"], true);
    assert_eq!(p.claimed_queues(), ["marketing", "metering"]);
}

#[test]
fn repeatables_match_node_registration() {
    let specs = node_repeatables();
    assert_eq!(specs.len(), 4);
    let gauge = &specs[0];
    assert_eq!(gauge.queue, "metering");
    assert_eq!(gauge.pattern, Some("5 0 * * *"));
    assert_eq!(gauge.tz, Some("Asia/Dhaka"));
    assert_eq!(gauge.data, json!({"fanOut": true}));
    assert_eq!(specs[1].every_ms, Some(300_000));
    assert_eq!(specs[1].attempts, Some(1));
    assert_eq!(specs[2].queue, "inbox-send");
    assert_eq!(specs[2].scheduler_id, "inbox-stuck-sweep");
    assert_eq!(specs[2].every_ms, Some(60_000));
    assert_eq!(specs[3].scheduler_id, "backup-lifecycle-recovery");
    assert_eq!(specs[3].every_ms, Some(60_000));
}

struct NoopStoreSyncer;
impl super::processors_store::StoreSyncer for NoopStoreSyncer {
    fn run<'a>(
        &'a self,
        _job: &'a super::processors_store::StoreSyncJob,
    ) -> BoxFuture<'a, Result<serde_json::Value, ProcessError>> {
        Box::pin(async { Ok(json!({"ok": true})) })
    }
}

#[test]
fn store_claim_split_product_stock_only_by_default() {
    let p = Processors {
        store_sync: Some(Arc::new(NoopStoreSyncer)),
        ..Default::default()
    };
    let claimed = p.claimed_queues();
    assert!(claimed.contains(&"store-product-sync"));
    assert!(claimed.contains(&"store-stock-sync"));
    for q in [
        "store-order-ingest",
        "store-order-push",
        "store-product-import",
        "store-product-import-images",
        "store-reconcile",
        "store-maintenance",
    ] {
        assert!(!claimed.contains(&q), "{q} must stay unclaimed");
    }
    let p_all = Processors {
        store_sync: Some(Arc::new(NoopStoreSyncer)),
        store_claim_all: true,
        ..Default::default()
    };
    assert_eq!(p_all.claimed_queues().len(), 8);
}
