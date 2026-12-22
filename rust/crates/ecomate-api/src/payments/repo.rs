//! SQL for payments only: parameterized, tenant_id=$1::uuid, with_tenant tx,
//! row-lock before availability/money checks, EXPLAIN-checked.
//! Port spec in STOCK-PAYMENTS-ROUTES.md + module doc in mod.rs.
//! Create: order FOR UPDATE; dedupe (orderId,gatewayCode,transactionId)
//! status<>'VOID'; INSERT "Payment"; overpay grant same tx. Verify:
//! lock, re-read status, UPDATE, recompute order paymentStatus from
//! PAID sum. Gateways public: enabled+surface flag, entitled, configured
//! boolean in SQL, credentials NEVER selected.
