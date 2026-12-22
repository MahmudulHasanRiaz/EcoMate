//! Wave 15 lane A disposable-Postgres proof expansion.
//! Real routers vs PG16 127.0.0.1:55441: settings read, tasks
//! create+list, HR attendance check-in+list, courier-settlement
//! overview, billing proof-approve money cascade.
//! PASS/FAIL lines; exit 0 iff no FAIL. No prod/staging contact.

use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use ecomate_api::hr::{HrState, routes as hr_routes};
use ecomate_api::settings::{SettingsState, routes as settings_routes};
use ecomate_api::settlement::{SettlementState, routes as settlement_routes};
use ecomate_api::tasks::{TasksState, routes as tasks_routes};
use ecomate_api::inbox::{InboxState, router as inbox_router};
use ecomate_api::orders::{OrderActor, OrdersState, router as orders_router};
use ecomate_api::payments::{PaymentsState, routes as payments_routes};
use ecomate_api::stock::{StockState, routes as stock_routes};
use ecomate_api::tenant_middleware::{
    RegistrySnapshot, TenantContext, TenantMiddlewareState, TenantRegistry, tenant_middleware,
};
use ecomate_api::warehouses::{WarehousesState, routes as warehouses_routes};
use ecomate_domain::tenancy::TenantDomainConfig;
use ecomate_db::{DbKind, DbPool, PoolConfig};
use ecomate_domain::tenancy::TenantRecord;
use ecomate_platform::{OperatorContext, PlatformState};
use serde_json::{Value, json};
use tower::ServiceExt;

const A: &str = "11111111-1111-4111-8111-111111111111";
const B: &str = "22222222-2222-4222-8222-222222222222";

static mut FAILS: u32 = 0;
fn report(ok: bool, name: &str, detail: String) {
    if ok {
        println!("PASS {name} :: {detail}");
    } else {
        unsafe { FAILS += 1 };
        println!("FAIL {name} :: {detail}");
    }
}
fn info(name: &str, detail: String) {
    println!("INFO {name} :: {detail}");
}

fn pool(kind: DbKind, db: &str) -> Arc<DbPool> {
    Arc::new(
        DbPool::connect_lazy(PoolConfig {
            kind,
            url: format!("postgres://ecomate_app:proof@127.0.0.1:55441/{db}"),
            max_connections: 2,
            prewarm: 0,
            idle_timeout: Duration::from_secs(60),
            acquire_timeout: Duration::from_secs(5),
            statement_timeout: Duration::from_secs(30),
            lock_timeout: Duration::from_secs(5),
            idle_in_transaction_timeout: Duration::from_secs(60),
        })
        .expect("lazy pool"),
    )
}

fn ctx(tid: &str, slug: &str) -> Arc<TenantContext> {
    Arc::new(TenantContext {
        tenant_id: tid.to_string(),
        slug: slug.into(),
        status: "ACTIVE".into(),
        base_domain: None,
        canonical_host: None,
        is_alias: false,
        is_system: false,
        record: Arc::new(TenantRecord {
            id: tid.to_string(),
            slug: slug.into(),
            name: Some(slug.into()),
            status: "ACTIVE".into(),
            hosts: vec![],
            main_host: None,
            redirect_hosts: vec![],
            is_system: false,
            features: Some(vec!["*".into()]),
            subscription_status: Some("ACTIVE".into()),
            grace_ends_at_ms: None,
            valid_until_ms: None,
            blocked_areas: vec![],
            limits: vec![],
            quota: None,
        }),
    })
}

async fn call(
    app: Router,
    method: &str,
    uri: &str,
    ext_ctx: Option<Arc<TenantContext>>,
    body: Option<Value>,
) -> (StatusCode, Value, String) {
    let mut b = Request::builder().method(method).uri(uri);
    if let Some(c) = ext_ctx {
        b = b.extension((*c).clone());
    }
    let req = match body {
        Some(v) => b
            .header("content-type", "application/json")
            .body(Body::from(v.to_string()))
            .unwrap(),
        None => b.body(Body::empty()).unwrap(),
    };
    let resp = app.oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
    let text = String::from_utf8_lossy(&bytes).to_string();
    let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    (status, v, text)
}

async fn call_host(app: Router, method: &str, uri: &str, host: &str, body: Option<Value>)
    -> (StatusCode, Value, String) {
    let mut b = Request::builder().method(method).uri(uri).header("host", host)
        .extension(axum::extract::ConnectInfo("203.0.113.9:1234".parse::<std::net::SocketAddr>().unwrap()));
    let req = match body {
        Some(v) => b.header("content-type", "application/json").body(Body::from(v.to_string())).unwrap(),
        None => b.body(Body::empty()).unwrap(),
    };
    let resp = app.oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
    let text = String::from_utf8_lossy(&bytes).to_string();
    let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    (status, v, text)
}
async fn call_actor(app: Router, method: &str, uri: &str, c: Arc<TenantContext>,
    actor: OrderActor, body: Option<Value>) -> (StatusCode, Value, String) {
    let b = Request::builder().method(method).uri(uri).extension((*c).clone()).extension(actor);
    let req = match body {
        Some(v) => b.header("content-type", "application/json").body(Body::from(v.to_string())).unwrap(),
        None => b.body(Body::empty()).unwrap(),
    };
    let resp = app.oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
    let text = String::from_utf8_lossy(&bytes).to_string();
    let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    (status, v, text)
}

#[tokio::main]
async fn main() {
    let db = pool(DbKind::Tenant, "ecomate");
    let (ca, cb) = (ctx(A, "shop-a"), ctx(B, "shop-b"));

    // ---- Settings read + secret masking + isolation ----
    let app = settings_routes(SettingsState { db: db.clone(), cipher: None });
    let (st, v, text) = call(app.clone(), "GET", "/api/system-settings", Some(ca.clone()), None).await;
    info("settings-a", format!("status={st} body={text}"));
    report(
        st == StatusCode::OK
            && v["delivery_charge"] == json!("60")
            && v["store_name"] == json!("Shop A")
            && v["api_secret"] == json!("")
            && v["api_secret_set"] == json!("true")
            && v["smtp_pass"] == json!("********")
            && !text.contains("xyz-secret")
            && !text.contains("hunter2"),
        "settings-read-mask-a",
        format!("status={st} delivery={} api_secret={} smtp_pass={}",
            v["delivery_charge"], v["api_secret"], v["smtp_pass"]),
    );
    let (st, v, _) = call(app, "GET", "/api/system-settings", Some(cb.clone()), None).await;
    report(
        st == StatusCode::OK && v["delivery_charge"] == json!("80") && v.get("api_secret").is_none(),
        "settings-isolation-b",
        format!("status={st} delivery={} api_secret={:?}", v["delivery_charge"], v.get("api_secret")),
    );

    // ---- Tasks create + list + isolation ----
    let app = tasks_routes(TasksState { db: db.clone() });
    let (st, v, text) = call(
        app.clone(), "POST", "/api/tasks", Some(ca.clone()),
        Some(json!({"title": "Proof task", "status": "in_progress", "priority": "high"})),
    ).await;
    info("tasks-create", format!("status={st} body={text}"));
    report(
        st == StatusCode::OK
            && v["title"] == json!("Proof task")
            && v["status"] == json!("in_progress")
            && v["priority"] == json!("high")
            && v["label"] == json!("feature")
            && v["actualMinutes"] == json!(0)
            && v["displayId"].as_str().is_some_and(|d| d.starts_with("TASK-") && d.ends_with("-0001")),
        "tasks-create-a",
        format!("status={st} displayId={} status={}", v["displayId"], v["status"]),
    );
    let (st, v, _) = call(app.clone(), "GET", "/api/tasks", Some(ca.clone()), None).await;
    report(
        st == StatusCode::OK && v["meta"]["total"] == json!(1) && v["data"][0]["title"] == json!("Proof task"),
        "tasks-list-a",
        format!("status={st} total={}", v["meta"]["total"]),
    );
    let (st, v, _) = call(app, "GET", "/api/tasks", Some(cb.clone()), None).await;
    report(
        st == StatusCode::OK && v["meta"]["total"] == json!(0),
        "tasks-isolation-b",
        format!("status={st} total={}", v["meta"]["total"]),
    );

    // ---- HR attendance check-in + list + isolation ----
    let app = hr_routes(HrState { db: db.clone() });
    let (st, v, text) = call(
        app.clone(), "POST", "/api/hr/attendance/check-in", Some(ca.clone()),
        Some(json!({"employeeId": "emp-1"})),
    ).await;
    info("hr-check-in", format!("status={st} body={text}"));
    report(
        st == StatusCode::OK && v["source"] == json!("APP") && v["checkOutAt"].is_null(),
        "hr-check-in-a",
        format!("status={st} source={} checkInAt={}", v["source"], v["checkInAt"]),
    );
    let (st, v, text) = call(app.clone(), "GET", "/api/hr/attendance", Some(ca.clone()), None).await;
    info("hr-list", format!("status={st} body={text}"));
    report(
        st == StatusCode::OK
            && v["meta"]["total"] == json!(1)
            && v["data"][0]["status"] == json!("PRESENT")
            && v["data"][0]["employee"]["employeeId"] == json!("E-001")
            && v["data"][0]["employee"]["department"]["name"] == json!("Sales"),
        "hr-attendance-list-a",
        format!("status={st} total={} dayStatus={}", v["meta"]["total"], v["data"][0]["status"]),
    );
    let (st, _, text) = call(
        app.clone(), "POST", "/api/hr/attendance/check-in", Some(cb.clone()),
        Some(json!({"employeeId": "emp-1"})),
    ).await;
    report(
        st == StatusCode::NOT_FOUND,
        "hr-isolation-b-check-in-404",
        format!("status={st} body={text}"),
    );
    let (st, v, _) = call(app, "GET", "/api/hr/attendance", Some(cb.clone()), None).await;
    report(
        st == StatusCode::OK && v["meta"]["total"] == json!(0),
        "hr-isolation-b-list",
        format!("status={st} total={}", v["meta"]["total"]),
    );

    // ---- Courier settlement overview money + isolation ----
    let app = settlement_routes(SettlementState { db: db.clone() });
    let uri = "/api/courier-settlement/overview?from=2026-12-01&to=2026-12-31";
    let (st, v, text) = call(app.clone(), "GET", uri, Some(ca.clone()), None).await;
    info("settlement-overview-a", format!("status={st} body={text}"));
    let k = &v["kpis"];
    report(
        st == StatusCode::OK
            && k["settledThisPeriod"]["net"] == json!(820)
            && k["settledThisPeriod"]["cashReceived"] == json!(880)
            && k["settledThisPeriod"]["cashDisbursed"] == json!(60)
            && k["courierCost"] == json!(380)
            && k["shippingMargin"] == json!(-130)
            && k["codOutstanding"] == json!(100)
            && k["exceptions"] == json!({"red": 1, "yellow": 1, "open": 2})
            && v["waterfall"]["expected"] == json!(1200)
            && v["waterfall"]["net"] == json!(820)
            && v["invoicesByState"]["RECONCILED"] == json!(1)
            && v["invariant"]["equal"] == json!(true),
        "settlement-overview-money-a",
        format!("status={st} kpis={k} waterfall={}", v["waterfall"]),
    );
    let (st, v, _) = call(app, "GET", uri, Some(cb.clone()), None).await;
    report(
        st == StatusCode::OK
            && v["kpis"]["settledThisPeriod"]["net"] == json!(0)
            && v["kpis"]["exceptions"]["open"] == json!(0),
        "settlement-isolation-b",
        format!("status={st} kpis={}", v["kpis"]),
    );

    // ---- Billing proof-approve money cascade (platform DB) ----
    let pdb = pool(DbKind::Platform, "ecomate_platform");
    let state = PlatformState {
        db: pdb,
        audit: Some(Arc::new(|_phase| Box::pin(async { Ok::<(), String>(()) }))),
        internal_token: "proof-token".into(),
    };
    let app = ecomate_platform::router(state);
    // No operator -> 401, nothing applied.
    let req = Request::builder()
        .method("POST")
        .uri("/api/billing/proofs/proof-1/approve")
        .body(Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    report(
        resp.status() == StatusCode::UNAUTHORIZED,
        "billing-approve-no-operator-401",
        format!("status={}", resp.status()),
    );
    let op = OperatorContext { id: "op-1".into(), role: "BILLING".into() };
    let req = Request::builder()
        .method("POST")
        .uri("/api/billing/proofs/proof-1/approve")
        .extension(op.clone())
        .body(Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    let st = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
    let text = String::from_utf8_lossy(&bytes).to_string();
    let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    info("billing-approve", format!("status={st} body={text}"));
    report(
        st == StatusCode::OK
            && v["proofId"] == json!("proof-1")
            && v["invoiceId"] == json!("inv-1")
            && v["appliedAmount"] == json!(700)
            && v["paidAmount"] == json!(950)
            && v["invoiceTotal"] == json!(1000)
            && v["invoiceStatus"] == json!("PAID")
            && v["overpaymentCredit"] == json!(100.25),
        "billing-proof-approve-money",
        format!("status={st} applied={} paid={} credit={} invoiceStatus={}",
            v["appliedAmount"], v["paidAmount"], v["overpaymentCredit"], v["invoiceStatus"]),
    );
    // Side effects in platform DB.
    let raw = sqlx::PgPool::connect("postgres://ecomate_app:proof@127.0.0.1:55441/ecomate_platform")
        .await
        .expect("platform raw pool");
    let row: (String, String, i64, String, String) = sqlx::query_as(
        "SELECT (SELECT status::text FROM \"PaymentProof\" WHERE id='proof-1'), \
                (SELECT status::text FROM \"Invoice\" WHERE id='inv-1'), \
                (SELECT count(*) FROM \"Payment\" WHERE \"proofId\"='proof-1'), \
                (SELECT amount::text FROM \"Payment\" WHERE \"proofId\"='proof-1'), \
                (SELECT amount::text FROM \"CreditNote\" WHERE \"appliedInvoiceId\" IS NULL)",
    )
    .fetch_one(&raw)
    .await
    .unwrap_or_default();
    report(
        row == ("APPROVED".into(), "PAID".into(), 1, "700.00".into(), "100.25".into()),
        "billing-approve-side-effects",
        format!("proof/invoice/payments/paymentAmt/openCredit = {row:?}"),
    );
    // Re-approve: exactly-once, no second payment/credit.
    let req = Request::builder()
        .method("POST")
        .uri("/api/billing/proofs/proof-1/approve")
        .extension(op)
        .body(Body::empty())
        .unwrap();
    let resp = app.oneshot(req).await.unwrap();
    let st2 = resp.status();
    let counts: (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM \"Payment\" WHERE \"proofId\"='proof-1'), \
                (SELECT count(*) FROM \"CreditNote\" WHERE \"appliedInvoiceId\" IS NULL)",
    )
    .fetch_one(&raw)
    .await
    .unwrap_or_default();
    report(
        st2 != StatusCode::OK && counts == (1, 1),
        "billing-reapprove-exactly-once",
        format!("status={st2} payments/openCredits={counts:?}"),
    );

    // ---- Wave 25: orders+inbox through REAL tenant middleware ----
    let registry = TenantRegistry::default();
    registry.replace(RegistrySnapshot::from_records(vec![
        (*ca.record).clone(), (*cb.record).clone(),
    ], None));
    let mw = TenantMiddlewareState {
        registry,
        env_domain_config: TenantDomainConfig::from_primary("faah.net"),
        internal_secret: None,
        default_tenant: None,
    };
    let app = orders_router(Arc::new(OrdersState { db: db.clone() }))
        .merge(inbox_router(Arc::new(InboxState {
            db: db.clone(), publish: None, enqueue_send: None, provider_available: false,
        })))
        .layer(axum::middleware::from_fn_with_state(mw, tenant_middleware));
    let (st, v, text) = call_host(app.clone(), "POST", "/api/orders", "shop-a.faah.net",
        Some(json!({"items":[{"productId":"prod-a","quantity":2,"price":450.25}],
            "guestName":"Proof Customer","guestPhone":"01712345678","district":"Dhaka",
            "paymentOptionType":"CASH_ON_DELIVERY","couponCode":"SAVE10",
            "shippingAddress":{"district":"Dhaka","city":"Dhaka","fullAddress":"House 1, Dhaka"}}))).await;
    info("mw-order-create", format!("status={st} body={text}"));
    let order_id = v["id"].as_str().unwrap_or_default().to_string();
    report(st == StatusCode::CREATED && v["total"] == json!("810.45")
        && v["subtotal"] == json!("900.50") && !order_id.is_empty(),
        "mw-orders-create-money-a",
        format!("status={st} total={} subtotal={} id={order_id}", v["total"], v["subtotal"]));
    let (st, v, text) = call_host(app.clone(), "GET", "/api/orders", "shop-b.faah.net", None).await;
    info("mw-orders-list-b", format!("status={st} body={text}"));
    let b_total = v["meta"]["total"].as_i64().or_else(|| v["total"].as_i64())
        .or_else(|| v["data"].as_array().map(|a| a.len() as i64)).unwrap_or(-1);
    report(st == StatusCode::OK && b_total == 0, "mw-orders-isolation-b",
        format!("status={st} b_total={b_total}"));
    let (st, _, text) = call_host(app.clone(), "GET",
        &format!("/api/orders/{order_id}"), "shop-b.faah.net", None).await;
    report(st == StatusCode::NOT_FOUND, "mw-orders-get-cross-tenant-404",
        format!("status={st} body={text}"));
    let (st, v, text) = call_host(app.clone(), "GET", "/api/inbox/overview", "shop-a.faah.net", None).await;
    info("mw-inbox-a", format!("status={st} body={text}"));
    report(st == StatusCode::OK && v["total"] == json!(2) && v["unreadTotal"] == json!(3),
        "mw-inbox-overview-a", format!("status={st} total={} unread={}", v["total"], v["unreadTotal"]));
    let (st, v, _) = call_host(app.clone(), "GET", "/api/inbox/overview", "shop-b.faah.net", None).await;
    report(st == StatusCode::OK && v["total"] == json!(1) && v["unreadTotal"] == json!(1),
        "mw-inbox-isolation-b", format!("status={st} total={} unread={}", v["total"], v["unreadTotal"]));
    let (st, _, text) = call_host(app.clone(), "GET", "/api/inbox/overview", "nope.faah.net", None).await;
    report(st != StatusCode::OK, "mw-unknown-host-no-tenant",
        format!("status={st} body={text}"));

    // ---- Warehouses create/list/isolation/duplicate ----
    let app = warehouses_routes(WarehousesState { db: db.clone() });
    let (st, v, text) = call(app.clone(), "POST", "/api/warehouses", Some(ca.clone()),
        Some(json!({"name":"Dhaka Central","type":"warehouse"}))).await;
    info("wh-create", format!("status={st} body={text}"));
    let wh_id = v["id"].as_str().unwrap_or_default().to_string();
    report((st == StatusCode::OK || st == StatusCode::CREATED) && v["name"] == json!("Dhaka Central")
        && v["slug"] == json!("dhaka-central") && !wh_id.is_empty(),
        "warehouses-create-a", format!("status={st} slug={} id={wh_id}", v["slug"]));
    let (st, v, text) = call(app.clone(), "GET", "/api/warehouses", Some(cb.clone()), None).await;
    info("wh-list-b", format!("status={st} body={text}"));
    let n = v.as_array().map(|a| a.len()).or_else(|| v["data"].as_array().map(|a| a.len())).unwrap_or(99);
    report(st == StatusCode::OK && n == 0, "warehouses-isolation-b", format!("status={st} n={n}"));
    let (st, _, text) = call(app.clone(), "POST", "/api/warehouses", Some(ca.clone()),
        Some(json!({"name":"Dhaka Central"}))).await;
    report(st == StatusCode::CONFLICT, "warehouses-duplicate-slug-409",
        format!("status={st} body={text}"));
    let (st, _, _) = call(app.clone(), "GET", &format!("/api/warehouses/{wh_id}"),
        Some(cb.clone()), None).await;
    report(st == StatusCode::NOT_FOUND, "warehouses-get-cross-tenant-404", format!("status={st}"));

    // ---- Stock valuation money + adjust + isolation ----
    let app = stock_routes(StockState { db: db.clone() });
    let (st, v, text) = call(app.clone(), "GET", "/api/inventory/valuation", Some(ca.clone()), None).await;
    info("stock-valuation-a", format!("status={st} body={text}"));
    report(st == StatusCode::OK && v["totalValue"] == json!(3005),
        "stock-valuation-money-a", format!("status={st} totalValue={}", v["totalValue"]));
    let (st, v, _) = call(app.clone(), "GET", "/api/inventory/valuation", Some(cb.clone()), None).await;
    report(st == StatusCode::OK && v["totalValue"] == json!(500),
        "stock-valuation-isolation-b", format!("status={st} totalValue={}", v["totalValue"]));
    let (st, v, text) = call(app.clone(), "POST", "/api/inventory/adjust", Some(ca.clone()),
        Some(json!({"productId":"prod-a","quantity":3,"reason":"proof restock"}))).await;
    info("stock-adjust-a", format!("status={st} body={text}"));
    report(st == StatusCode::OK, "stock-adjust-a", format!("status={st} body={v}"));
    let (st, _, text) = call(app.clone(), "POST", "/api/inventory/adjust", Some(cb.clone()),
        Some(json!({"productId":"prod-a","quantity":3,"reason":"cross tenant"}))).await;
    report(st != StatusCode::OK, "stock-adjust-cross-tenant-denied",
        format!("status={st} body={text}"));

    // ---- Payments create PENDING -> verify -> list isolation ----
    let app = payments_routes(PaymentsState { db: db.clone(), cipher: None });
    let staff1 = OrderActor { user_id: Some("staff-1".into()), email: None, role: Some("admin".into()), first_name: None, last_name: None, phone: None };
    let (st, v, text) = call_actor(app.clone(), "POST",
        &format!("/api/payments/{order_id}"), ca.clone(), staff1,
        Some(json!({"gatewayCode":"bkash","amount":"810.45","transactionId":"TXN-PROOF-1"}))).await;
    info("pay-create", format!("status={st} body={text}"));
    let pay_id = v["id"].as_str().unwrap_or_default().to_string();
    report((st == StatusCode::OK || st == StatusCode::CREATED)
        && v["amount"] == json!("810.45") && v["status"] == json!("PENDING") && !pay_id.is_empty(),
        "payments-create-pending-money-a",
        format!("status={st} amount={} payStatus={}", v["amount"], v["status"]));
    let staff2 = OrderActor { user_id: Some("staff-2".into()), email: None, role: Some("admin".into()), first_name: None, last_name: None, phone: None };
    let (st, v, text) = call_actor(app.clone(), "PUT",
        &format!("/api/payments/{pay_id}/verify"), ca.clone(), staff2,
        Some(json!({"status":"PAID"}))).await;
    info("pay-verify", format!("status={st} body={text}"));
    report(st == StatusCode::OK && v["status"] == json!("PAID"),
        "payments-verify-paid-a", format!("status={st} payStatus={}", v["status"]));
    let (st, v, text) = call(app.clone(), "GET", "/api/payments", Some(cb.clone()), None).await;
    info("pay-list-b", format!("status={st} body={text}"));
    report(st == StatusCode::OK && v["meta"]["total"] == json!(0),
        "payments-isolation-b", format!("status={st} total={}", v["meta"]["total"]));

    // ---- Settings write isolation ----
    let app = settings_routes(SettingsState { db: db.clone(), cipher: None });
    let (st, _, text) = call(app.clone(), "POST", "/api/system-settings/proof_key",
        Some(ca.clone()), Some(json!({"value":"only-a"}))).await;
    info("settings-set-a", format!("status={st} body={text}"));
    let (st2, v, _) = call(app.clone(), "GET", "/api/system-settings", Some(cb.clone()), None).await;
    report((st == StatusCode::OK || st == StatusCode::CREATED) && st2 == StatusCode::OK
        && v.get("proof_key").is_none(),
        "settings-write-isolation", format!("set={st} getB={st2} proof_key={:?}", v.get("proof_key")));


    // ---- Wave 25: plans + operators (platform DB) ----
    let pdb2 = pool(DbKind::Platform, "ecomate_platform");
    let papp = ecomate_platform::router(PlatformState {
        db: pdb2,
        audit: Some(Arc::new(|_phase| Box::pin(async { Ok::<(), String>(()) }))),
        internal_token: "proof-token".into(),
    });
    let superop = OperatorContext { id: "op-super".into(), role: "SUPERADMIN".into() };
    let call_op = |app: Router, method: &'static str, uri: &'static str,
                   op: Option<OperatorContext>, body: Option<Value>| async move {
        let mut b = Request::builder().method(method).uri(uri);
        if let Some(o) = op { b = b.extension(o); }
        let req = match body {
            Some(v) => b.header("content-type", "application/json")
                .body(Body::from(v.to_string())).unwrap(),
            None => b.body(Body::empty()).unwrap(),
        };
        let resp = app.oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
        let text = String::from_utf8_lossy(&bytes).to_string();
        let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        (status, v, text)
    };
    let (st, v, text) = call_op(papp.clone(), "GET", "/api/plans", Some(superop.clone()), None).await;
    info("plans-list", format!("status={st} body={text}"));
    report(st == StatusCode::OK && v[0]["slug"] == json!("growth")
        && v[0]["versions"][0]["price"] == json!(2499),
        "plans-list-money", format!("status={st} slug={} price={}", v[0]["slug"], v[0]["versions"][0]["price"]));
    let (st, _, _) = call_op(papp.clone(), "GET", "/api/plans", None, None).await;
    report(st == StatusCode::UNAUTHORIZED || st == StatusCode::FORBIDDEN,
        "plans-no-operator-denied", format!("status={st}"));
    let (st, v, text) = call_op(papp.clone(), "POST", "/api/plans", Some(superop.clone()),
        Some(json!({"slug":"starter","name":"Starter","price":1499.50,"currency":"BDT",
            "interval":"MONTHLY","features":["admin_orders"],"limits":{"products":50}}))).await;
    info("plans-create", format!("status={st} body={text}"));
    report((st == StatusCode::OK || st == StatusCode::CREATED) && v["slug"] == json!("starter")
        && v["versions"][0]["price"] == json!(1499.5),
        "plans-create-money", format!("status={st} price={}", v["versions"][0]["price"]));
    let (st, _, text) = call_op(papp.clone(), "POST", "/api/plans", Some(superop.clone()),
        Some(json!({"slug":"starter","name":"Starter2","price":1}))).await;
    report(st == StatusCode::CONFLICT, "plans-duplicate-slug-409",
        format!("status={st} body={text}"));
    let (st, v, text) = call_op(papp.clone(), "GET", "/api/users", Some(superop.clone()), None).await;
    info("operators-list", format!("status={st} body={text}"));
    let total = v["meta"]["total"].as_i64().or_else(|| v["total"].as_i64())
        .or_else(|| v["data"].as_array().map(|a| a.len() as i64)).unwrap_or(-1);
    report(st == StatusCode::OK && total == 2 && !text.contains("password"),
        "operators-list-superadmin", format!("status={st} total={total}"));
    let support = OperatorContext { id: "op-sup".into(), role: "SUPPORT".into() };
    let (st, _, _) = call_op(papp.clone(), "GET", "/api/users", Some(support), None).await;
    report(st == StatusCode::FORBIDDEN || st == StatusCode::UNAUTHORIZED,
        "operators-support-denied", format!("status={st}"));


    let fails = unsafe { FAILS };
    println!("SUMMARY fails={fails}");
    std::process::exit(if fails == 0 { 0 } else { 1 });
}
