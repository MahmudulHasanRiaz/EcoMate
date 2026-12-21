//! SQL port spec (platform DB, with_platform + audit sink):
//! Invoice/InvoiceLine/PaymentProof/Payment/CreditNote/Coupon/
//! Subscription/SubscriptionAddOn/AddOn/PlanVersion pricing doc/
//! TenantPricingOverride/TenantBlockingOverride/Purchase rows.
//! Money columns ::text exact; proof approve + settle + paid
//! effects in ONE tx with status-claim guards (Node
//! billing.money.drizzle whole-ops). No SQL executed yet.
