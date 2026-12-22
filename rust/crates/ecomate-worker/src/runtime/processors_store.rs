//! Wave 17: store-sync processors (Node sync.processors.ts +
//! store-product-import.processor.ts, main evidence 2026-12-22).
//! Dispatch, kill-switch flags (store-flags.ts), fan-out ticks and
//! unknown-job shapes are exact Node semantics; provider IO sits
//! behind `StoreSyncer` — absent seam = queue unclaimed, never
//! fake-succeeds. Per-store serialization + circuit breaker live
//! inside the seam body (Node SyncQueuesService.serializeStore /
//! StoreCircuitBreaker), same split as earlier waves.

use serde_json::{Value, json};

use super::processors::{BoxFuture, JobContext, ProcessError, Processors};

/// One store-sync job, Node payload fields (unknown kept in raw).
#[derive(Debug, Clone, PartialEq)]
pub struct StoreSyncJob {
    pub queue: &'static str,
    pub name: String,
    pub tenant_id: Option<String>,
    pub run_id: Option<String>,
    pub batch_run_id: Option<String>,
    pub store_id: Option<String>,
    pub product_id: Option<String>,
    pub scope: Option<String>,
    pub fan_out: bool,
    pub raw: Value,
}

impl StoreSyncJob {
    fn parse(queue: &'static str, name: &str, data: &Value) -> Self {
        let s = |k: &str| {
            data.get(k)
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .map(str::to_owned)
        };
        Self {
            queue,
            name: name.to_owned(),
            tenant_id: s("tenantId"),
            run_id: s("runId"),
            batch_run_id: s("batchRunId"),
            store_id: s("storeId"),
            product_id: s("productId"),
            scope: s("scope"),
            fan_out: data.get("fanOut").and_then(Value::as_bool) == Some(true),
            raw: data.clone(),
        }
    }
}

/// Store-sync IO seam. Each method = one Node service call;
/// `fan_out` = scheduled per-tenant sweep (runPerTenant) or the
/// sync-all child fan-out, returning Node's exact result shape.
pub trait StoreSyncer: Send + Sync {
    fn run<'a>(&'a self, job: &'a StoreSyncJob) -> BoxFuture<'a, Result<Value, ProcessError>>;
}

/// Node store-flags.ts: master + per-leg kill switches. Exact env
/// names/defaults are pinned in tests; unknown = Node default.
pub fn flag_enabled(queue: &str, job_name: &str) -> bool {
    let env = |k: &str| std::env::var(k).ok();
    flag_enabled_with(queue, job_name, &env)
}

pub(crate) fn flag_enabled_with(
    queue: &str,
    job_name: &str,
    env: &dyn Fn(&str) -> Option<String>,
) -> bool {
    // store-flags.ts exact: only explicit 'false' disables
    // (garbage/'1'/'TRUE' = ON); product-import fail-closed
    // (explicit 'true' required, nested under product sync).
    let on = |key: &str| env(key).as_deref() != Some("false");
    let master = on("THIRD_PARTY_STORES_ENABLED") && on("store_sync_enabled");
    if !master {
        return false;
    }
    match queue {
        "store-product-sync" => on("store_product_sync_enabled"),
        "store-product-import" | "store-product-import-images" => {
            on("store_product_sync_enabled")
                && env("store_product_import_enabled").as_deref() == Some("true")
        }
        "store-order-ingest" => on("store_order_sync_enabled"),
        "store-order-push" => on("store_order_sync_enabled") && on("store_order_push_enabled"),
        "store-stock-sync" => {
            if job_name == "stock-audit" {
                on("store_stock_audit_enabled")
            } else {
                on("store_stock_sync_enabled")
            }
        }
        "store-reconcile" => on("store_reconcile_enabled"),
        // Maintenance: master switch only (Node comment verbatim).
        _ => true,
    }
}

/// Queues claimed when a StoreSyncer seam is wired.
pub const STORE_QUEUES: [&str; 8] = [
    "store-product-sync",
    "store-stock-sync",
    "store-order-ingest",
    "store-order-push",
    "store-product-import",
    "store-product-import-images",
    "store-reconcile",
    "store-maintenance",
];

impl Processors {
    pub(crate) async fn process_store_sync(
        &self,
        queue: &'static str,
        ctx: &JobContext,
        data: &Value,
    ) -> Result<Value, ProcessError> {
        let syncer = self
            .store_sync
            .as_ref()
            .ok_or_else(|| ProcessError::Retryable("store_syncer_not_wired: seam absent".into()))?;
        let job = StoreSyncJob::parse(queue, &ctx.name, data);
        // G-4 kill-switch: refuse = complete {refused:true}, no retry.
        if !flag_enabled(queue, &ctx.name) {
            tracing::info!(queue, job = %ctx.name, "store sync refused (flag off)");
            return Ok(json!({ "refused": true }));
        }
        // Node unknown/missing-id shapes, before any IO.
        match (queue, ctx.name.as_str()) {
            ("store-product-import", n) if n != "import-page" => {
                return Ok(json!({ "ignored": n }));
            }
            ("store-product-import-images", n) if n != "import-images" => {
                return Ok(json!({ "ignored": n }));
            }
            ("store-stock-sync", "stock-change") if job.store_id.is_none() => {
                return Ok(json!({ "ignored": "missing-storeId" }));
            }
            ("store-stock-sync", "stock-store-sweep")
                if job.run_id.is_none() || job.store_id.is_none() =>
            {
                return Ok(json!({ "ignored": "missing-ids" }));
            }
            ("store-order-push", "order-number-writeback" | "order-status-push")
                if job.store_id.is_none() =>
            {
                return Ok(json!({ "ignored": "missing-storeId" }));
            }
            ("store-product-sync", "product-delete") if job.product_id.is_none() => {
                return Ok(json!({ "ignored": "product-delete" }));
            }
            _ => {}
        }
        // Tenant jobs must carry tenantId; fan-out ticks must not
        // be forced into one tenant (Node process() intercept).
        let is_fanout_tick = job.fan_out
            && matches!(
                (queue, ctx.name.as_str()),
                ("store-stock-sync", "stock-audit")
                    | ("store-reconcile", "order-reconcile-tick")
                    | (
                        "store-maintenance",
                        "retention-purge" | "webhook-health-tick"
                    )
            );
        if !is_fanout_tick && job.tenant_id.is_none() {
            return Err(ProcessError::Unrecoverable(
                "job payload missing tenantId".into(),
            ));
        }
        syncer.run(&job).await
    }
}

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn flags_master_and_legs() {
        let none = |_: &str| None;
        assert!(flag_enabled_with("store-product-sync", "store-sync", &none));
        let off = |k: &str| (k == "store_sync_enabled").then(|| "false".to_string());
        assert!(!flag_enabled_with(
            "store-maintenance",
            "retention-purge",
            &off
        ));
        let leg = |k: &str| (k == "store_stock_audit_enabled").then(|| "false".to_string());
        assert!(!flag_enabled_with("store-stock-sync", "stock-audit", &leg));
        assert!(flag_enabled_with("store-stock-sync", "stock-change", &leg));
        // Import fail-closed: default off, explicit true only.
        assert!(!flag_enabled_with(
            "store-product-import",
            "import-page",
            &none
        ));
        let imp = |k: &str| (k == "store_product_import_enabled").then(|| "true".to_string());
        assert!(flag_enabled_with(
            "store-product-import",
            "import-page",
            &imp
        ));
    }

    #[test]
    fn job_parse_node_fields() {
        let j = StoreSyncJob::parse(
            "store-product-sync",
            "sync-all",
            &json!({"tenantId":"t","batchRunId":"b","scope":"PRODUCT"}),
        );
        assert_eq!(j.batch_run_id.as_deref(), Some("b"));
        assert!(!j.fan_out);
    }
}
