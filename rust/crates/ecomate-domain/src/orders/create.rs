//! Order-create pure rules (Batch 2.5 lane A). Evidence: Node main
//! `69d487c` — `orders.service.ts` create() pre-tx legs,
//! `orders-create-drizzle.repository.ts` legs 5/7/13/16,
//! `guest-checkout-validation.ts`, `assertValidManualItem`.
//! External-store ingest is out of scope for this slice (native
//! staff/guest/customer create only); ingest-only branches are
//! documented in rust/ORDERS-COVERAGE.md as remaining.

use rust_decimal::Decimal;

/// Manual (product-less) item validation, staff-only in Node.
/// Returns trimmed name; messages are exact Node strings.
pub fn validate_manual_item(
    manual_name: Option<&str>,
    has_product_ref: bool,
    has_customization: bool,
    quantity: i64,
    price: Decimal,
    cost: Option<Decimal>,
) -> Result<String, &'static str> {
    let name = manual_name.unwrap_or("").trim().to_string();
    if name.is_empty() {
        return Err("A manual item needs a name.");
    }
    if has_product_ref {
        return Err("A manual item cannot also reference a product, variant, or combo.");
    }
    if has_customization {
        return Err("Manual items do not support customization.");
    }
    if quantity <= 0 {
        return Err("A manual item quantity must be a positive integer.");
    }
    if price < Decimal::ZERO {
        return Err("A manual item price cannot be negative.");
    }
    if let Some(c) = cost
        && c < Decimal::ZERO
    {
        return Err("A manual item cost cannot be negative.");
    }
    Ok(name)
}

/// Guest checkout required-field settings (SystemSetting keys
/// checkout_district_required / _thana_ / _email_).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CheckoutFieldSettings {
    /// checkout_district_required == 'true'.
    pub district_required: bool,
    /// checkout_thana_required == 'true'.
    pub thana_required: bool,
    /// checkout_email_required == 'true'.
    pub email_required: bool,
}

/// Guest checkout fields the parity check reads.
#[derive(Debug, Clone, Default)]
pub struct GuestCheckoutFields<'a> {
    /// DTO guestName.
    pub guest_name: Option<&'a str>,
    /// DTO guestPhone (already normalized).
    pub guest_phone: Option<&'a str>,
    /// DTO guestEmail.
    pub guest_email: Option<&'a str>,
    /// DTO district.
    pub district: Option<&'a str>,
    /// DTO thana.
    pub thana: Option<&'a str>,
    /// shippingAddress.fullAddress or .address.
    pub address_line: Option<&'a str>,
    /// shippingAddress.district or .city.
    pub address_district: Option<&'a str>,
    /// shippingAddress.thana.
    pub address_thana: Option<&'a str>,
    /// Logged-in customer: name/phone come from profile.
    pub is_customer: bool,
}

fn text(v: Option<&str>) -> &str {
    v.map(str::trim).unwrap_or("")
}

/// guestCheckoutFieldError port: first error message or None.
pub fn guest_checkout_field_error(
    f: &GuestCheckoutFields<'_>,
    s: CheckoutFieldSettings,
) -> Option<&'static str> {
    if !f.is_customer {
        if text(f.guest_name).is_empty() {
            return Some("Name is required");
        }
        if text(f.guest_phone).is_empty() {
            return Some("Phone number is required");
        }
    }
    if text(f.address_line).is_empty() {
        return Some("Delivery address is required");
    }
    let district = if text(f.district).is_empty() {
        text(f.address_district)
    } else {
        text(f.district)
    };
    if s.district_required && district.is_empty() {
        return Some("District is required");
    }
    let thana = if text(f.thana).is_empty() {
        text(f.address_thana)
    } else {
        text(f.thana)
    };
    if s.thana_required && thana.is_empty() {
        return Some("Thana is required");
    }
    if s.email_required && text(f.guest_email).is_empty() {
        return Some("Email is required");
    }
    None
}

/// One PaymentOption row (type, enabled).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaymentOptionRow {
    /// Option type enum text.
    pub kind: String,
    /// Enabled flag.
    pub enabled: bool,
}

/// One PaymentGateway row (code, enabled, paymentOptionType).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayRow {
    /// Gateway code.
    pub code: String,
    /// Enabled flag.
    pub enabled: bool,
    /// Option type this gateway serves.
    pub payment_option_type: String,
}

/// Landing/legacy clients send 'cod'; seeded code is 'cash'.
pub fn normalize_gateway_code(code: &str) -> String {
    let c = code.trim().to_lowercase();
    if c == "cod" { "cash".into() } else { c }
}

/// guestPaymentError port WITHOUT the packaging-entitlement
/// (canUseFeature) leg — feature-flag service not yet ported;
/// documented remaining. Absent option row = enabled.
pub fn guest_payment_error(
    payment_option_type: Option<&str>,
    gateway_code: Option<&str>,
    options: &[PaymentOptionRow],
    gateways: &[GatewayRow],
) -> Option<&'static str> {
    let kind = payment_option_type.unwrap_or("CASH_ON_DELIVERY");
    if let Some(o) = options.iter().find(|o| o.kind == kind)
        && !o.enabled
    {
        return Some("Selected payment option is not available");
    }
    let code = gateway_code.map(normalize_gateway_code).unwrap_or_default();
    if code.is_empty() {
        return if kind == "CASH_ON_DELIVERY" {
            None
        } else {
            Some("A payment gateway is required for online payment")
        };
    }
    let Some(g) = gateways
        .iter()
        .find(|g| normalize_gateway_code(&g.code) == code)
    else {
        return Some("Selected payment gateway is not available");
    };
    if !g.enabled {
        return Some("Selected payment gateway is not available");
    }
    if g.payment_option_type != kind {
        return Some("Selected payment gateway does not support this payment option");
    }
    None
}

/// Managed-stock availability guard (leg 5). Only MANAGED_STOCK is
/// checked; messages exact Node strings.
pub fn managed_availability_error(
    name: &str,
    availability_mode: Option<&str>,
    managed_stock: i64,
    reserved_stock: i64,
    quantity: i64,
) -> Option<String> {
    if availability_mode != Some("MANAGED_STOCK") {
        return None;
    }
    let available = managed_stock - reserved_stock;
    if available <= 0 {
        return Some(format!(
            "Product \"{name}\" is out of stock and cannot be ordered"
        ));
    }
    if quantity > available {
        return Some(format!(
            "Only {available} unit(s) of \"{name}\" are in stock (requested {quantity})"
        ));
    }
    None
}

/// One active ShippingZoneGroup row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShippingZone {
    /// 'no_delivery' | 'custom_amount' | other.
    pub kind: String,
    /// Zone amount when custom_amount.
    pub amount: Option<Decimal>,
    /// District names in zone.
    pub districts: Vec<String>,
}

/// Leg 7 auto_district shipping derivation (pure part).
/// Returns Err(exact Node message) for no_delivery / invalid
/// district_charges config.
pub fn derive_shipping_auto_district(
    default_charge: Decimal,
    free_delivery_min: Decimal,
    zones: &[ShippingZone],
    district_charges: &[(String, Decimal)],
    district_charges_invalid: bool,
    district: Option<&str>,
    subtotal: Decimal,
) -> Result<Decimal, &'static str> {
    let mut max_charge = default_charge;
    for z in zones {
        if z.kind == "custom_amount"
            && let Some(a) = z.amount
            && a > max_charge
        {
            max_charge = a;
        }
    }
    for (_, v) in district_charges {
        if *v > max_charge {
            max_charge = *v;
        }
    }
    let mut charge = match district {
        None => max_charge,
        Some(d) => {
            let mut matched: Option<Decimal> = None;
            for z in zones {
                if z.districts.iter().any(|x| x == d) {
                    if z.kind == "no_delivery" {
                        return Err("Delivery is not available for your area");
                    }
                    matched = Some(if z.kind == "custom_amount" {
                        z.amount.unwrap_or(default_charge)
                    } else {
                        default_charge
                    });
                    break;
                }
            }
            match matched {
                Some(c) => c,
                None => {
                    if district_charges_invalid {
                        return Err("Invalid district charges configuration");
                    }
                    district_charges
                        .iter()
                        .find(|(k, _)| k == d)
                        .map(|(_, v)| *v)
                        .unwrap_or(max_charge)
                }
            }
        }
    };
    if free_delivery_min > Decimal::ZERO && subtotal >= free_delivery_min {
        charge = Decimal::ZERO;
    }
    Ok(charge)
}

/// Order paymentStatus derivation (native path; external-ingest
/// override not in this slice).
pub fn payment_status(
    payment_option_type: Option<&str>,
    is_staff_create: bool,
    partial_amount: Option<Decimal>,
    final_total: Decimal,
) -> &'static str {
    match payment_option_type {
        Some("CASH_ON_DELIVERY") => "UNPAID",
        Some("PARTIAL_PAYMENT") if is_staff_create => match partial_amount {
            Some(p) if p > Decimal::ZERO => {
                if p >= final_total {
                    "PAID"
                } else {
                    "PARTIAL_PAID"
                }
            }
            _ => "PAYMENT_PENDING",
        },
        _ => "PAYMENT_PENDING",
    }
}

/// displayId mint format: ORD-YYMMDD-NNNN (counter seq from DB).
pub fn display_id(date_str: &str, seq: i64) -> String {
    format!("ORD-{date_str}-{seq:04}")
}

/// Dhaka (UTC+6, no DST) date parts YYMMDD from Unix seconds.
/// Node: dhakaDateParts() — same fixed offset.
pub fn dhaka_date_str(unix_seconds: i64) -> String {
    let dhaka = unix_seconds + 6 * 3600;
    let days = dhaka.div_euclid(86_400);
    // Civil-from-days (Howard Hinnant algorithm), epoch 1970-01-01.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{:02}{:02}{:02}", y.rem_euclid(100), m, d)
}

/// Split guest name into (first, rest) like Node leg 14.
pub fn split_name(name: &str) -> (String, String) {
    let mut parts = name.splitn(2, ' ');
    let first = parts.next().unwrap_or("").to_string();
    let rest = parts.next().unwrap_or("").to_string();
    (first, rest)
}
