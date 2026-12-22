use super::processors::*;
use crate::queues::EmailJob;
use serde_json::json;
use std::sync::Arc;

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
        .process("email", "1", &json!({"to": "a@b.c"}))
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
            "job-42",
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
        .process("store-stock-sync", "1", &json!({"fanOut": true}))
        .await
        .unwrap_err();
    assert!(matches!(err, ProcessError::Retryable(_)));
}

#[test]
fn claimed_queues_only_wired() {
    let p = Processors::default();
    assert!(p.claimed_queues().is_empty());
}
