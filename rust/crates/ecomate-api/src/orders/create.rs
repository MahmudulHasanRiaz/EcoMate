//! POST /api/orders orchestration (Batch 2.5 lane A, native path).
//! Pre-tx legs are READ-ONLY (validation, blocked checks, existing
//! customer resolution); every customer write (find-or-create,
//! ensure profile, secondary phone link) executes inside the main
//! order transaction, so a failed create rolls the customer back
//! with the order instead of leaving a partial customer behind.
//! Remaining legs (auto-discount evaluate, customization resolve,
//! attribution snapshot, physical allocation, tracking capture,
//! post-tx events/journal/referral/security) are listed in
//! rust/ORDERS-COVERAGE.md — NOT silently claimed done.

use std::str::FromStr;
use std::sync::Arc;

use ecomate_core::error::HttpError;
use ecomate_db::{DbPool, TxOptions, with_tenant};
use ecomate_domain::orders::{
    CheckoutFieldSettings, GatewayRow, GuestCheckoutFields, PaymentOptionRow,
    guest_checkout_field_error, guest_payment_error, normalize_phone, validate_manual_item,
};
use rust_decimal::Decimal;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use super::create_customer as customer;
use super::create_repo as repo;
use super::create_tx;
use super::dto::CreateOrderDto;
use super::handlers::ApiErr;
use crate::website_commerce::WebsiteResolveContext;

/// Authenticated actor (auth middleware extension; absent = guest).
#[derive(Debug, Clone, Default)]
pub struct OrderActor {
    /// User id.
    pub user_id: Option<String>,
    /// Email.
    pub email: Option<String>,
    /// Role ('customer' = storefront customer, else staff).
    pub role: Option<String>,
    /// First name (customer snapshot fallback).
    pub first_name: Option<String>,
    /// Last name.
    pub last_name: Option<String>,
    /// Phone.
    pub phone: Option<String>,
}

pub(super) fn dec(n: &serde_json::Number) -> Result<Decimal, HttpError> {
    Decimal::from_str(&n.to_string())
        .map_err(|_| HttpError::bad_request(format!("Non-finite amount: {n}")))
}
fn dec_opt(n: &Option<serde_json::Number>) -> Result<Option<Decimal>, HttpError> {
    n.as_ref().map(dec).transpose()
}
pub(super) fn bad(m: impl Into<String>) -> HttpError {
    HttpError::bad_request(m)
}

/// Run one pre-tx leg in its own tenant tx (Node autocommit parity).
async fn pre<T: Send + 'static, F>(db: &DbPool, tid: Uuid, f: F) -> Result<T, HttpError>
where
    F: Send
        + 'static
        + for<'c> FnOnce(
            &'c mut PgConnection,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<T, ApiErr>> + Send + 'c>,
        >,
{
    with_tenant(db, tid, TxOptions::default(), |conn| {
        Box::pin(async move { f(conn).await })
    })
    .await
    .map_err(|e: ApiErr| e.0)
}

pub(super) struct Prepared {
    pub(super) dto: CreateOrderDto,
    pub(super) status_id: String,
    pub(super) status_name: String,
    pub(super) is_staff: bool,
    pub(super) is_customer: bool,
    pub(super) warnings: Vec<String>,
    pub(super) office_notes: Option<String>,
    pub(super) linked: Option<customer::LinkedUser>,
    pub(super) customer_writes: CustomerWrites,
    /// Phase 4 resolved website (server-side host resolution
    /// only, never DTO). None = dark/staff/manual: legacy SQL.
    pub(super) website: Option<WebsiteResolveContext>,
    /// Order source-website identity for tagging, independent
    /// of the commerce flag. Non-staff checkout only: staff /
    /// manual orders stay untagged (distinct invoice identity).
    /// None on a checkout = deterministic default website.
    pub(super) order_website: Option<WebsiteResolveContext>,
}

/// Customer writes deferred into the main order tx (atomicity).
#[derive(Default)]
pub(super) struct CustomerWrites {
    /// (phone, name, email) find-or-create when no existing
    /// customer resolved pre-tx; also enriches synthetic email /
    /// primary phone link for an existing customer.
    pub(super) find_or_create: Option<(String, String, Option<String>)>,
    /// (guest_phone, desired_phone, name, email) ensure-profile;
    /// customer id is dto.customer_id at tx time.
    pub(super) ensure_profile: Option<(Option<String>, String, String, Option<String>)>,
    /// Secondary phone to link to dto.customer_id at tx time.
    pub(super) link_secondary: Option<String>,
    /// New phone typed for an already-linked customer (staff
    /// checkout): linked as an ADDITIONAL number on the same
    /// customer, never a new customer.
    pub(super) link_additional_phone: Option<String>,
}

/// Create order entry: pre-tx legs then ONE main tx.
#[allow(clippy::too_many_arguments)]
pub async fn create_order(
    db: Arc<DbPool>,
    tid: Uuid,
    mut dto: CreateOrderDto,
    actor: OrderActor,
    client_ip: String,
    user_agent: String,
    held_features: std::collections::HashSet<String>,
    website: Option<WebsiteResolveContext>,
    order_website: Option<WebsiteResolveContext>,
) -> Result<Value, HttpError> {
    let tid_s = tid.to_string();
    // Idempotency (double-order fix): normalise the key, then
    // replay-check BEFORE validation — a retry after a lost
    // response must return the landed order even if stock,
    // coupon or blocked state has since changed. The create
    // transaction re-checks under an advisory lock, so a
    // concurrent first submit cannot slip a duplicate past
    // this read. No key = legacy behaviour, unchanged.
    dto.idempotency_key = super::create_idempotency::normalize_key(dto.idempotency_key.as_deref())?;
    if let Some(key) = dto.idempotency_key.clone() {
        let t = tid_s.clone();
        let replay = pre(&db, tid, move |conn| {
            Box::pin(async move {
                super::create_idempotency::find_replay(&mut *conn, &t, &key)
                    .await
                    .map_err(ApiErr)
            })
        })
        .await?;
        if let Some(order) = replay {
            return Ok(order);
        }
    }
    if dto.items.is_empty() || dto.items.len() > 100 {
        return Err(HttpError::validation(vec![
            "items must contain at least 1 elements".into(),
        ]));
    }
    for item in &dto.items {
        if !(1..=9999).contains(&item.quantity) {
            return Err(HttpError::validation(vec![
                "quantity must not be less than 1".into(),
            ]));
        }
        let _ = dec(&item.price)?;
    }
    let is_customer = actor.role.as_deref() == Some("customer") && actor.user_id.is_some();
    let is_staff = actor.user_id.is_some() && !is_customer;
    if is_customer {
        dto.customer_id = actor.user_id.clone();
        dto.guest_phone = None;
        dto.guest_name = None;
    } else if actor.user_id.is_none() {
        dto.customer_id = None;
    }
    if let Some(p) = dto.guest_phone.clone() {
        dto.guest_phone = Some(normalize_phone(&p).ok_or_else(|| {
            bad("Invalid Bangladeshi phone number format. Use 01XXXXXXXXX or +8801XXXXXXXXX.")
        })?);
    }
    // Initial status + checkout parity + blocked checks (read legs).
    let (status_id, status_name) = {
        let t = tid_s.clone();
        pre(&db, tid, move |conn| {
            Box::pin(async move {
                repo::initial_status(&mut *conn, &t)
                    .await
                    .map_err(ApiErr)?
                    .ok_or_else(|| ApiErr(bad("No initial order status configured")))
            })
        })
        .await?
    };
    let mut warnings: Vec<String> = vec![];
    if !is_staff {
        let t = tid_s.clone();
        let dto_c = dto.clone();
        pre(&db, tid, move |conn| {
            Box::pin(async move {
                let s = repo::settings(
                    conn,
                    &t,
                    &[
                        "checkout_district_required",
                        "checkout_thana_required",
                        "checkout_email_required",
                    ],
                )
                .await
                .map_err(ApiErr)?;
                let addr = dto_c.shipping_address.clone().unwrap_or(Value::Null);
                let get = |k: &str| addr.get(k).and_then(Value::as_str);
                let fields = GuestCheckoutFields {
                    guest_name: dto_c.guest_name.as_deref(),
                    guest_phone: dto_c.guest_phone.as_deref(),
                    guest_email: dto_c.guest_email.as_deref(),
                    district: dto_c.district.as_deref(),
                    thana: dto_c.thana.as_deref(),
                    address_line: address_line_from(&addr),
                    address_district: get("district").or_else(|| get("city")),
                    address_thana: get("thana"),
                    is_customer,
                };
                let settings = CheckoutFieldSettings {
                    district_required: s
                        .get("checkout_district_required")
                        .map(|v| v == "true")
                        .unwrap_or(false),
                    thana_required: s
                        .get("checkout_thana_required")
                        .map(|v| v == "true")
                        .unwrap_or(false),
                    email_required: s
                        .get("checkout_email_required")
                        .map(|v| v == "true")
                        .unwrap_or(false),
                };
                if let Some(e) = guest_checkout_field_error(&fields, settings) {
                    return Err(ApiErr(bad(e)));
                }
                let (opts, gws) = repo::guest_payment_catalog(&mut *conn, &t)
                    .await
                    .map_err(ApiErr)?;
                let options: Vec<PaymentOptionRow> = opts
                    .into_iter()
                    .map(|(kind, enabled)| PaymentOptionRow { kind, enabled })
                    .collect();
                let gateway_types: std::collections::HashMap<String, String> = gws
                    .iter()
                    .map(|(code, _, _, gtype)| (code.to_ascii_lowercase(), gtype.clone()))
                    .collect();
                let gateways: Vec<GatewayRow> = gws
                    .into_iter()
                    .map(|(code, enabled, payment_option_type, _)| GatewayRow {
                        code,
                        enabled,
                        payment_option_type,
                    })
                    .collect();
                if let Some(e) = guest_payment_error(
                    dto_c.payment_option_type.as_deref(),
                    dto_c.gateway_code.as_deref(),
                    &options,
                    &gateways,
                ) {
                    return Err(ApiErr(bad(e)));
                }
                // Entitlement leg (Node canUseFeature, previously
                // missing): a gateway whose micro is not held is
                // unavailable at guest/customer checkout, exactly
                // like a disabled gateway. An explicit unknown
                // gateway code fails closed (no catalogue micro).
                // COD with no explicit gateway code still needs
                // gateway_cod.
                let entitled = match dto_c.gateway_code.as_deref() {
                    Some(code) if !code.trim().is_empty() => {
                        crate::payments::gateway_entitled_held(
                            &held_features,
                            code,
                            gateway_types
                                .get(&code.trim().to_ascii_lowercase())
                                .map(String::as_str),
                        )
                    }
                    _ if dto_c
                        .payment_option_type
                        .as_deref()
                        .unwrap_or("CASH_ON_DELIVERY")
                        == "CASH_ON_DELIVERY" =>
                    {
                        crate::guard::can_use(&held_features, "gateway_cod")
                    }
                    _ => true,
                };
                if !entitled {
                    return Err(ApiErr(bad("Selected payment gateway is not available")));
                }
                Ok(())
            })
        })
        .await?;
        if dto.payment_option_type.is_none() {
            dto.payment_option_type = Some("CASH_ON_DELIVERY".into());
        }
    }
    // Manual items staff-only + shape.
    if dto.items.iter().any(|i| i.is_manual == Some(true)) {
        if !is_staff {
            return Err(bad("Manual items can only be added by staff."));
        }
        for item in &dto.items {
            if item.is_manual == Some(true) {
                validate_manual_item(
                    item.manual_name.as_deref(),
                    item.product_id.is_some()
                        || item.variant_id.is_some()
                        || item.combo_id.is_some(),
                    item.customization.is_some(),
                    item.quantity,
                    dec(&item.price)?,
                    dec_opt(&item.cost)?,
                )
                .map_err(bad)?;
            }
        }
    }
    if let Some(p) = dto.secondary_phone.clone() {
        match normalize_phone(&p) {
            Some(n) => dto.secondary_phone = Some(n),
            None if is_staff => {
                return Err(bad(
                    "Invalid secondary phone number format. Use 01XXXXXXXXX or +8801XXXXXXXXX.",
                ));
            }
            None => dto.secondary_phone = None,
        }
    }
    // Blocked IP / phone / suspended (throw guest, warn staff).
    {
        let t = tid_s.clone();
        let ip = client_ip.clone();
        let phone = dto.guest_phone.clone();
        let (b_ip, b_phone, susp) = pre(&db, tid, move |conn| {
            Box::pin(async move {
                let b_ip = if ip.is_empty() {
                    false
                } else {
                    repo::blocked_ip(&mut *conn, &t, &ip)
                        .await
                        .map_err(ApiErr)?
                };
                let (b_phone, susp) = match &phone {
                    Some(p) => (
                        repo::blocked_phone(&mut *conn, &t, p)
                            .await
                            .map_err(ApiErr)?,
                        repo::suspended_phone(&mut *conn, &t, p)
                            .await
                            .map_err(ApiErr)?,
                    ),
                    None => (false, false),
                };
                Ok((b_ip, b_phone, susp))
            })
        })
        .await?;
        if b_ip {
            if !is_staff {
                return Err(bad(
                    "Orders from your IP address are temporarily restricted. Please contact support.",
                ));
            }
            warnings.push("This IP address is blocked for EcoMate Website ordering.".into());
        }
        if b_phone {
            if !is_staff {
                return Err(bad(
                    "This phone number has been blocked. Please contact support.",
                ));
            }
            warnings.push("This phone number is blocked for EcoMate Website ordering.".into());
        }
        if susp && dto.customer_id.is_none() {
            if !is_staff {
                return Err(bad(
                    "This phone number has been blocked. Please contact support.",
                ));
            }
            warnings
                .push("This customer account is suspended; the order was created by staff.".into());
        }
    }
    // Resolve an existing customer read-only; the find-or-create
    // WRITE is deferred into the main tx (atomic with the order).
    let mut customer_writes = CustomerWrites::default();
    if let (Some(phone), Some(name)) = (dto.guest_phone.clone(), dto.guest_name.clone())
        && dto.customer_id.is_none()
    {
        let t = tid_s.clone();
        let phone2 = phone.clone();
        let existing = pre(&db, tid, move |conn| {
            Box::pin(async move {
                customer::resolve_existing_customer(&mut *conn, &t, &phone2)
                    .await
                    .map_err(ApiErr)
            })
        })
        .await?;
        dto.customer_id = existing;
        customer_writes.find_or_create = Some((phone, name, dto.guest_email.clone()));
    }
    // Linked user + ensure profile + secondary link + sweep.
    let mut linked: Option<customer::LinkedUser> = None;
    if let Some(cid) = dto.customer_id.clone() {
        let t = tid_s.clone();
        let cid2 = cid.clone();
        linked = pre(&db, tid, move |conn| {
            Box::pin(async move {
                customer::linked_user(&mut *conn, &t, &cid2)
                    .await
                    .map_err(ApiErr)
            })
        })
        .await?;
        if linked.as_ref().and_then(|l| l.status.as_deref()) == Some("suspended") {
            return Err(bad(
                "This account has been blocked. Please contact support.",
            ));
        }
        let desired = dto
            .guest_phone
            .clone()
            .or_else(|| linked.as_ref().and_then(|l| l.phone.clone()));
        if let Some(desired_phone) = desired {
            let name = dto.guest_name.clone().unwrap_or_else(|| {
                linked
                    .as_ref()
                    .map(|l| {
                        format!(
                            "{} {}",
                            l.first_name.clone().unwrap_or_default(),
                            l.last_name.clone().unwrap_or_default()
                        )
                        .trim()
                        .to_string()
                    })
                    .unwrap_or_else(|| "Customer".into())
            });
            let email = dto
                .guest_email
                .clone()
                .or_else(|| linked.as_ref().and_then(|l| l.email.clone()));
            customer_writes.ensure_profile =
                Some((dto.guest_phone.clone(), desired_phone, name, email));
        }
    }
    // Staff checkout for a linked customer with a NEW phone typed:
    // that number becomes an additional linked phone on the same
    // customer (multiple phones), unless another customer owns it.
    if is_staff
        && dto.customer_id.is_some()
        && let Some(phone) = dto.guest_phone.clone()
    {
        let primary = linked.as_ref().and_then(|l| l.phone.clone());
        if Some(&phone) != primary.as_ref() {
            let t = tid_s.clone();
            let p2 = phone.clone();
            let owner = pre(&db, tid, move |conn| {
                Box::pin(async move {
                    customer::customer_by_linked_phone(&mut *conn, &t, &p2)
                        .await
                        .map_err(ApiErr)
                })
            })
            .await?;
            match owner {
                Some(owner) if Some(&owner) != dto.customer_id.as_ref() => {
                    return Err(HttpError::conflict(
                        "This phone number is already linked to another customer.",
                    ));
                }
                Some(_) => {}
                None => customer_writes.link_additional_phone = Some(phone),
            }
        }
    }
    if let Some(secondary) = dto.secondary_phone.clone() {
        let primary = dto
            .guest_phone
            .clone()
            .or_else(|| linked.as_ref().and_then(|l| l.phone.clone()));
        if Some(&secondary) == primary.as_ref() {
            dto.secondary_phone = None;
        } else if dto.customer_id.is_some() || customer_writes.find_or_create.is_some() {
            // Ownership pre-check read-only (guest conflict drops
            // the secondary phone, staff conflict errors); the link
            // WRITE itself runs inside the main tx.
            let t = tid_s.clone();
            let sec = secondary.clone();
            let owner = pre(&db, tid, move |conn| {
                Box::pin(async move {
                    customer::customer_by_linked_phone(&mut *conn, &t, &sec)
                        .await
                        .map_err(ApiErr)
                })
            })
            .await?;
            match owner {
                Some(owner) if Some(&owner) != dto.customer_id.as_ref() => {
                    if is_staff {
                        return Err(HttpError::conflict(
                            "This phone number is already linked to another customer.",
                        ));
                    }
                    dto.secondary_phone = None;
                }
                Some(_) => {}
                None => customer_writes.link_secondary = Some(secondary.clone()),
            }
        } else if dto.guest_phone.is_none() {
            let t = tid_s.clone();
            let sec = secondary.clone();
            let resolved = pre(&db, tid, move |conn| {
                Box::pin(async move {
                    customer::customer_by_linked_phone(&mut *conn, &t, &sec)
                        .await
                        .map_err(ApiErr)
                })
            })
            .await?;
            match resolved {
                Some(id) => dto.customer_id = Some(id),
                None => dto.secondary_phone = None,
            }
        }
    }
    // Blocked sweep over secondary/linked numbers.
    {
        let mut sweep: Vec<String> = vec![];
        if let Some(s) = &dto.secondary_phone {
            sweep.push(s.clone());
        }
        if let Some(p) = linked.as_ref().and_then(|l| l.phone.clone()) {
            sweep.push(p);
        }
        if let Some(cid) = &dto.customer_id {
            let t = tid_s.clone();
            let cid = cid.clone();
            let phones = pre(&db, tid, move |conn| {
                Box::pin(async move {
                    customer::linked_phones(&mut *conn, &t, &cid)
                        .await
                        .map_err(ApiErr)
                })
            })
            .await
            .unwrap_or_default();
            sweep.extend(phones);
        }
        sweep.retain(|p| Some(p) != dto.guest_phone.as_ref());
        sweep.sort();
        sweep.dedup();
        for phone in sweep {
            let t = tid_s.clone();
            let p = phone.clone();
            let (b, s) = pre(&db, tid, move |conn| {
                Box::pin(async move {
                    Ok((
                        repo::blocked_phone(&mut *conn, &t, &p)
                            .await
                            .map_err(ApiErr)?,
                        repo::suspended_phone(&mut *conn, &t, &p)
                            .await
                            .map_err(ApiErr)?,
                    ))
                })
            })
            .await?;
            if b || s {
                if !is_staff {
                    return Err(bad(
                        "This phone number has been blocked. Please contact support.",
                    ));
                }
                warnings.push(if b {
                    "This phone number is blocked for EcoMate Website ordering.".into()
                } else {
                    "This customer account is suspended; the order was created by staff.".into()
                });
            }
        }
    }
    // Office note merge with tenant default.
    let office_notes = {
        let t = tid_s.clone();
        let default_note = pre(&db, tid, move |conn| {
            Box::pin(async move {
                let s = repo::settings(&mut *conn, &t, &["default_office_note"])
                    .await
                    .map_err(ApiErr)?;
                Ok(s.get("default_office_note").cloned())
            })
        })
        .await
        .ok()
        .flatten();
        let user_note = dto
            .office_notes
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let def = default_note
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        match (user_note, def) {
            (Some(u), Some(d)) if !u.contains(d) => Some(format!("{u} {d}")),
            (Some(u), _) => Some(u.to_string()),
            (None, Some(d)) => Some(d.to_string()),
            (None, None) => None,
        }
    };
    let prepared = Prepared {
        dto,
        status_id,
        status_name,
        is_staff,
        is_customer,
        warnings,
        office_notes,
        linked,
        customer_writes,
        website,
        // Staff/manual orders keep the General identity
        // (untagged); checkout orders always carry a source
        // website (resolved identity or default fallback).
        order_website: if is_staff { None } else { order_website },
    };
    create_tx::create_in_tx(db, tid, tid_s, prepared, actor, client_ip, user_agent).await
}

/// Canonical checkout address line. Storefront sends `fullAddress`;
/// older clients sent only `addressLine` (guest + logged-in checkout
/// both 500/400ed because validation never saw the typed address).
fn address_line_from(addr: &Value) -> Option<&str> {
    ["fullAddress", "address", "addressLine", "street", "line1"]
        .iter()
        .find_map(|k| {
            addr.get(k)
                .and_then(Value::as_str)
                .filter(|v| !v.trim().is_empty())
        })
}

#[cfg(test)]
mod address_line_tests {
    use super::address_line_from;
    use serde_json::json;

    #[test]
    fn checkout_address_line_contract() {
        // Current storefront payload (guest and logged-in share it).
        assert_eq!(
            address_line_from(
                &json!({"district":"Dhaka","thana":"Mirpur","addressLine":"House 1","fullAddress":"House 1"})
            ),
            Some("House 1")
        );
        // Legacy payload that broke checkout: addressLine only.
        assert_eq!(
            address_line_from(&json!({"district":"Dhaka","addressLine":"House 1"})),
            Some("House 1")
        );
        assert_eq!(address_line_from(&json!({"addressLine":"  "})), None);
        assert_eq!(address_line_from(&json!({})), None);
    }
}

#[cfg(test)]
mod idempotency_pg_tests {
    use super::{OrderActor, create_order};
    use serde_json::{Value, json};
    use sqlx::Connection;
    use std::sync::Arc;
    use std::time::Duration;

    #[allow(clippy::expect_used)]
    fn dto(key: Option<&str>) -> super::super::dto::CreateOrderDto {
        serde_json::from_value(json!({
            "items": [{
                "quantity": 1, "price": 500, "isManual": true,
                "manualName": "Idempotency probe"
            }],
            "shippingCharge": 60,
            "paymentOptionType": "CASH_ON_DELIVERY",
            "idempotencyKey": key,
        }))
        .expect("dto")
    }

    fn actor() -> OrderActor {
        OrderActor {
            user_id: Some("staff-1".into()),
            email: Some("staff@example.com".into()),
            role: Some("admin".into()),
            ..Default::default()
        }
    }

    /// Double-order reproduce (Boss 2026-12-30): the same
    /// checkout submitted twice concurrently and once more
    /// sequentially with one idempotency key must create ONE
    /// order and return it every time. A different key, no
    /// key (legacy clients), and the same key under another
    /// tenant must each still create their own order.
    #[tokio::test]
    #[ignore = "needs throwaway Postgres (rust-ci service)"]
    #[allow(clippy::expect_used)]
    async fn pg_order_create_idempotency_same_key_one_order() {
        let admin = std::env::var("ECOMATE_MIGRATE_TEST_DATABASE_URL")
            .expect("ECOMATE_MIGRATE_TEST_DATABASE_URL must point at a throwaway Postgres");
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let db_name = format!("ecomate_idem_test_{}_{nanos}", std::process::id());
        let base = admin.split('?').next().unwrap_or(&admin);
        let scratch_url = match base.rfind('/') {
            Some(pos) => format!("{}/{db_name}", &base[..pos]),
            None => format!("{base}/{db_name}"),
        };
        let mut admin_conn = sqlx::PgConnection::connect(&admin).await.expect("admin");
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "CREATE DATABASE \"{db_name}\""
        )))
        .execute(&mut admin_conn)
        .await
        .expect("scratch db");
        let mut conn = sqlx::PgConnection::connect(&scratch_url)
            .await
            .expect("scratch connect");
        // Post-migration shape of every table the staff manual
        // create path touches (guest/catalog legs stay empty).
        sqlx::raw_sql(
            "CREATE TYPE \"OrderSource\" AS ENUM ('MANUAL', 'ECOMMERCE'); \
             CREATE TYPE \"SalesChannel\" AS ENUM ('WEBSITE', 'MESSAGING'); \
             CREATE TYPE \"SalesChannelV2\" AS ENUM ('WEBSITE', 'MESSAGING'); \
             CREATE TYPE \"AcquisitionType\" AS ENUM ('ORGANIC'); \
             CREATE TYPE \"PaymentOptionType\" AS ENUM \
               ('FULL_PAYMENT', 'PARTIAL_PAYMENT', 'CASH_ON_DELIVERY'); \
             CREATE TYPE \"PaymentStatus\" AS ENUM \
               ('UNPAID', 'PAID', 'PARTIAL_PAID', 'PAYMENT_PENDING'); \
             CREATE TABLE \"OrderStatus\" (tenant_id uuid, id text, name text, \
               \"isInitial\" boolean, \"sortOrder\" int); \
             CREATE TABLE \"SystemSetting\" (tenant_id uuid, key text, value text); \
             CREATE TABLE \"ShippingZoneGroup\" (tenant_id uuid, type text, \
               amount numeric, districts text[], \"isActive\" boolean); \
             CREATE TABLE \"Discount\" (tenant_id uuid, id text, \
               \"isActive\" boolean, \"startsAt\" timestamptz, \
               \"endsAt\" timestamptz, \"createdAt\" timestamptz); \
             CREATE TABLE \"OrderCounter\" (tenant_id uuid, date text, \
               family text, seq bigint, PRIMARY KEY (tenant_id, date, family)); \
             CREATE TABLE \"Product\" (tenant_id uuid, id text, sku text); \
             CREATE TABLE \"ProductVariant\" (tenant_id uuid, id text, sku text); \
             CREATE TABLE \"Order\" (tenant_id uuid, id text, \"displayId\" text, \
               \"customerId\" text, \"statusId\" text, subtotal numeric, \
               \"shippingCharge\" numeric, \"shippingChargeOverridden\" boolean, \
               \"selectedShippingOptionId\" text, discount numeric, \
               \"discountType\" text, \"autoDiscount\" numeric, total numeric, \
               \"viewToken\" text, \"shippingAddress\" jsonb, \
               \"customerNotes\" text, \"officeNotes\" text, \
               \"billingAddress\" jsonb, source \"OrderSource\", \
               \"salesChannel\" \"SalesChannel\", \"sourcePlatform\" text, \
               \"sourceType\" text, \"sourceEntity\" text, \
               channel \"SalesChannelV2\", \"channelEntity\" text, \
               \"sourceSlug\" text, \"acquisitionType\" \"AcquisitionType\", \
               \"channelMappedAt\" timestamp, \"showroomId\" text, \
               \"trackingSessionId\" text, \"ipAddress\" text, \
               \"userAgent\" text, \"guestName\" text, \"guestPhone\" text, \
               \"secondaryPhone\" text, \"customerEmail\" text, \
               \"customerPhone\" text, \"customerFirstName\" text, \
               \"customerLastName\" text, \"customerCity\" text, \
               \"customerState\" text, \"customerZip\" text, \
               \"customerCountry\" text, \
               \"paymentOptionType\" \"PaymentOptionType\", \
               \"paymentStatus\" \"PaymentStatus\", \"shippingCost\" numeric, \
               \"shippingCostSource\" text, \"partialAmount\" numeric, \
               timeline jsonb, \"paymentProof\" jsonb, \
               \"ingestFlags\" text[], \"createdAt\" timestamp, \
               \"updatedAt\" timestamp, \"idempotencyKey\" text, \
               \"trashedAt\" timestamp, attribution jsonb); \
             CREATE UNIQUE INDEX \"Order_tenant_idempotencyKey_key\" \
               ON \"Order\" (tenant_id, \"idempotencyKey\") \
               WHERE \"idempotencyKey\" IS NOT NULL AND \"trashedAt\" IS NULL; \
             CREATE TABLE \"OrderItem\" (tenant_id uuid, id text, \
               \"orderId\" text, \"productId\" text, \"variantId\" text, \
               \"comboId\" text, \"comboSelection\" jsonb, quantity bigint, \
               price numeric, \"costSnapshot\" numeric, \"costType\" text, \
               \"isManual\" boolean, \"manualName\" text, customization jsonb, \
               \"addonAmount\" numeric, \"addonCostAmount\" numeric, \
               \"createdAt\" timestamp, \"managedStockReserved\" boolean, \
               \"skuSnapshot\" text); \
             INSERT INTO \"OrderStatus\" VALUES \
               ('11111111-1111-4111-8111-111111111111', 'st1', 'Pending', true, 1), \
               ('22222222-2222-4222-8222-222222222222', 'st2', 'Pending', true, 1)",
        )
        .execute(&mut conn)
        .await
        .expect("fixture");
        let pool = Arc::new(
            ecomate_db::DbPool::connect_lazy(ecomate_db::PoolConfig {
                kind: ecomate_db::DbKind::Tenant,
                url: scratch_url.clone(),
                max_connections: 8,
                prewarm: 0,
                idle_timeout: Duration::from_millis(10_000),
                acquire_timeout: Duration::from_millis(10_000),
                statement_timeout: Duration::from_millis(30_000),
                lock_timeout: Duration::from_millis(10_000),
                idle_in_transaction_timeout: Duration::from_millis(60_000),
            })
            .expect("pool"),
        );
        let tid = uuid::Uuid::parse_str("11111111-1111-4111-8111-111111111111").expect("tid");
        let key = Some("checkout-attempt-0001");
        let create = |pool: Arc<ecomate_db::DbPool>, tid, key: Option<&'static str>| async move {
            create_order(
                pool,
                tid,
                dto(key),
                actor(),
                String::new(),
                String::new(),
                Default::default(),
                None,
                None,
            )
            .await
        };
        // Concurrent double-submit, then a sequential retry.
        let (a, b) = tokio::join!(
            create(pool.clone(), tid, key),
            create(pool.clone(), tid, key)
        );
        let a: Value = a.expect("first create");
        let b: Value = b.expect("concurrent retry");
        let c: Value = create(pool.clone(), tid, key)
            .await
            .expect("sequential retry");
        assert_eq!(a["id"], b["id"], "concurrent retry created a second order");
        assert_eq!(a["id"], c["id"], "sequential retry created a second order");
        assert_eq!(a["displayId"], c["displayId"]);
        // Different key = new order; no key = legacy behaviour
        // (two submits, two orders); same key, other tenant =
        // that tenant's own order.
        let d: Value = create(pool.clone(), tid, Some("checkout-attempt-0002"))
            .await
            .expect("different key");
        assert_ne!(a["id"], d["id"]);
        let e: Value = create(pool.clone(), tid, None).await.expect("no key 1");
        let f: Value = create(pool.clone(), tid, None).await.expect("no key 2");
        assert_ne!(e["id"], f["id"], "keyless legacy path must not dedupe");
        let tid2 = uuid::Uuid::parse_str("22222222-2222-4222-8222-222222222222").expect("tid2");
        let g: Value = create(pool.clone(), tid2, key)
            .await
            .expect("other tenant same key");
        assert_ne!(a["id"], g["id"]);
        let count: i64 =
            sqlx::query_scalar("SELECT count(*) FROM \"Order\" WHERE tenant_id = $1::uuid")
                .bind(tid.to_string())
                .fetch_one(&mut conn)
                .await
                .expect("count");
        assert_eq!(count, 4, "one keyed + one other-key + two keyless");
        drop(pool);
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "DROP DATABASE IF EXISTS \"{db_name}\" WITH (FORCE)"
        )))
        .execute(&mut admin_conn)
        .await
        .expect("drop scratch");
    }
}
