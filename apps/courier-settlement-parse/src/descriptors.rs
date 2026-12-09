//! Port of `parsing/descriptors.ts` + `parsing/redx-footer.ts`.
//! Data only — every formula is proven against the real fixtures on
//! the TS side; this table must stay byte-identical in meaning to
//! the TS one. If a provider descriptor changes in TS, change it
//! here in the same round (the parity spec will catch drift on the
//! fixture shapes, not on unshipped columns).

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Provider {
    Pathao,
    Steadfast,
    Redx,
    Carrybee,
}

impl Provider {
    pub fn as_str(&self) -> &'static str {
        match self {
            Provider::Pathao => "pathao",
            Provider::Steadfast => "steadfast",
            Provider::Redx => "redx",
            Provider::Carrybee => "carrybee",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NetRule {
    DeclaredPayout,
    CollectedMinusCharges,
    BillingWhenNoCollection,
    None,
}

impl NetRule {
    pub fn as_str(&self) -> &'static str {
        match self {
            NetRule::DeclaredPayout => "declared_payout",
            NetRule::CollectedMinusCharges => "collected_minus_charges",
            NetRule::BillingWhenNoCollection => "billing_when_no_collection",
            NetRule::None => "none",
        }
    }
}

pub struct ColumnSpec {
    pub header: &'static str,
    pub field: &'static str,
    pub kind: &'static str,
}

pub struct ChargeSpec {
    pub header: &'static str,
    pub field: &'static str,
    pub sign: i32,
}

pub struct ProviderDescriptor {
    pub provider: Provider,
    pub columns: &'static [ColumnSpec],
    pub charge_components: &'static [ChargeSpec],
    pub collected_header: &'static str,
    pub net_header: Option<&'static str>,
    pub charges_header: Option<&'static str>,
    pub billing_header: Option<&'static str>,
    pub collectable_header: Option<&'static str>,
    pub net_rule: NetRule,
    pub kind_header: &'static str,
    pub kind_map: &'static [(&'static str, &'static str)],
    /// Subset of ["consignmentId", "displayId", "trackingCode", "orderId"].
    pub identifier_order: &'static [&'static str],
    pub structure_only: bool,
}

impl ProviderDescriptor {
    pub fn header_for_kind(&self, kind: &str) -> Option<&'static str> {
        self.columns
            .iter()
            .find(|c| c.kind == kind)
            .map(|c| c.header)
    }

    pub fn footer_detect(&self, first_cell: &str) -> bool {
        // Only RedX has a footer; the other descriptors' footerDetect
        // is `() => false` in TS.
        self.provider == Provider::Redx && redx_footer_detect(first_cell)
    }
}

/// `redx-footer.ts`: Total | Credit Used | Loan Collections |
/// Total Cash Paid (trimmed, case-insensitive).
pub fn redx_footer_detect(first_cell: &str) -> bool {
    if first_cell.is_empty() {
        return false;
    }
    matches!(
        crate::helpers::js_trim(first_cell)
            .to_ascii_lowercase()
            .as_str(),
        "total" | "credit used" | "loan collections" | "total cash paid"
    )
}

const fn col(header: &'static str, field: &'static str, kind: &'static str) -> ColumnSpec {
    ColumnSpec {
        header,
        field,
        kind,
    }
}

const fn charge(header: &'static str, field: &'static str, sign: i32) -> ChargeSpec {
    ChargeSpec {
        header,
        field,
        sign,
    }
}

pub static PATHAO: ProviderDescriptor = ProviderDescriptor {
    provider: Provider::Pathao,
    // Final_Fee = Delivery_Fee + COD_fee + Additional_Charge
    //             − Discount − Compensation_Cost − Promo_Discount
    // Payout    = Collected_Amount − Final_Fee
    columns: &[
        col("Consignment_ID", "consignmentId", "consignment"),
        col("Merchant_Order_ID", "displayId", "order"),
        col("Invoice type", "rowKind", "text"),
        col("Collected_Amount", "collected", "collected"),
        col("Collectable_Amount", "collectable", "collectable"),
        col("COD_fee", "cod_fee", "charges"),
        col("Delivery_Fee", "delivery_fee", "charges"),
        col("Additional_Charge", "additional_charge", "charges"),
        col("Discount", "discount", "charges"),
        col("Compensation_Cost", "compensation", "charges"),
        col("Promo_Discount", "promo_discount", "charges"),
        col("Final_Fee", "final_fee", "charges"),
        col("Payout", "payout", "net"),
        col("Recipient_Name", "recipientName", "recipient_name"),
        col("Recipient_Phone", "recipientPhone", "recipient_phone"),
        col("Created_Date", "createdDate", "date"),
        col("Store_name", "store", "store"),
    ],
    charge_components: &[
        charge("COD_fee", "cod_fee", 1),
        charge("Delivery_Fee", "delivery_fee", 1),
        charge("Additional_Charge", "additional_charge", 1),
        charge("Discount", "discount", -1),
        charge("Compensation_Cost", "compensation", -1),
        charge("Promo_Discount", "promo_discount", -1),
    ],
    collected_header: "Collected_Amount",
    net_header: Some("Payout"),
    charges_header: Some("Final_Fee"),
    billing_header: None,
    collectable_header: Some("Collectable_Amount"),
    net_rule: NetRule::DeclaredPayout,
    kind_header: "Invoice type",
    kind_map: &[
        ("delivery", "DELIVERY"),
        ("partial_delivered", "DELIVERY"),
        ("insta_fee", "FEE_ONLY"),
        ("return", "RETURN"),
        ("return request", "RETURN"),
    ],
    identifier_order: &["consignmentId", "displayId"],
    structure_only: false,
};

pub static STEADFAST: ProviderDescriptor = ProviderDescriptor {
    provider: Provider::Steadfast,
    // net = COD Amount − Shipping Charge − COD Charge
    columns: &[
        col("Tracking Code", "trackingCode", "tracking"),
        col("Order ID", "orderId", "order"),
        col("Invoice", "invoiceType", "text"),
        col("COD Amount", "cod_amount", "collected"),
        col("Shipping Charge", "shipping_charge", "charges"),
        col("COD Charge", "cod_charge", "charges"),
        col("Recipient Name", "recipientName", "recipient_name"),
        col("Recipient Phone", "recipientPhone", "recipient_phone"),
        col("Delivery Status", "deliveryStatus", "delivery_status"),
        col("Approval Status", "approvalStatus", "status"),
        col("Payment Status", "paymentStatus", "payment_status"),
        col("Rider", "rider", "text"),
        col("Created At", "createdDate", "date"),
    ],
    charge_components: &[
        charge("Shipping Charge", "shipping_charge", 1),
        charge("COD Charge", "cod_charge", 1),
    ],
    collected_header: "COD Amount",
    net_header: None,
    charges_header: None, // derived from components
    billing_header: None,
    collectable_header: None,
    net_rule: NetRule::CollectedMinusCharges,
    kind_header: "Delivery Status",
    kind_map: &[
        ("delivered", "DELIVERY"),
        ("partial_delivered", "DELIVERY"),
        ("returned", "RETURN"),
        ("return", "RETURN"),
        ("cancelled", "UNKNOWN"),
    ],
    identifier_order: &["trackingCode", "orderId"],
    structure_only: false,
};

pub static REDX: ProviderDescriptor = ProviderDescriptor {
    provider: Provider::Redx,
    // Structure only, zero data rows; no proven netRule (fail-closed).
    columns: &[
        col("Parcel Id", "parcelId", "text"),
        col("Cash Collected", "cash_collected", "collected"),
        col("Delivery Charge", "delivery_charge", "charges"),
        col("COD Charge", "cod_charge", "charges"),
        col("Return Charge", "return_charge", "charges"),
        col("Baki Charge", "baki_charge", "charges"),
        col("Total Delivery Charge", "total_delivery_charge", "charges"),
        col("Cash Paid", "cash_paid", "net"),
        col("Comments", "comments", "text"),
    ],
    charge_components: &[],
    collected_header: "Cash Collected",
    net_header: None,
    charges_header: None,
    billing_header: None,
    collectable_header: None,
    net_rule: NetRule::None,
    kind_header: "Parcel Id",
    kind_map: &[],
    identifier_order: &[],
    structure_only: true,
};

pub static CARRYBEE: ProviderDescriptor = ProviderDescriptor {
    provider: Provider::Carrybee,
    // All proven rows Collected Amount = 0 with non-zero
    // Billing_amount → net = −Billing_amount. Collected > 0 branch
    // is unproven → fail-closed (NaN net, proven=false).
    columns: &[
        col("Consignment_id", "consignmentId", "consignment"),
        col("merchant_order_id", "displayId", "order"),
        col("Collectable Amount", "collectable", "collectable"),
        col("Collected Amount", "collected", "collected"),
        col("COD_fee", "cod_fee", "charges"),
        col("Delivery_fee", "delivery_fee", "charges"),
        col("Additional_charge", "additional_charge", "charges"),
        col("Discount", "discount", "charges"),
        col("Total Fee", "total_fee", "charges"),
        col("Compensation", "compensation", "charges"),
        col("Adjustment", "adjustment", "charges"),
        col("Billing_amount", "billing_amount", "charges"),
        col("Delivery_status", "deliveryStatus", "delivery_status"),
        col("Payout_method", "payoutMethod", "payout_method"),
        col("Payment_status", "paymentStatus", "payment_status"),
        col("Invoice_number", "invoiceNo", "invoice_no"),
        col("Created_date", "createdDate", "date"),
        col("Delivered_date", "deliveredDate", "date"),
        col("Invoiced_date", "invoicedDate", "date"),
        col("Weight", "weight", "text"),
        col("Delivered_by_hub_name", "hub", "text"),
        col("Recipient Name", "recipientName", "recipient_name"),
        col("Recipient Phone", "recipientPhone", "recipient_phone"),
    ],
    charge_components: &[charge("Billing_amount", "billing_amount", 1)],
    collected_header: "Collected Amount",
    net_header: None,
    charges_header: None,
    billing_header: Some("Billing_amount"),
    collectable_header: Some("Collectable Amount"),
    net_rule: NetRule::BillingWhenNoCollection,
    kind_header: "Delivery_status",
    kind_map: &[
        ("delivered", "DELIVERY"),
        ("partial_delivered", "DELIVERY"),
        ("returned", "RETURN"),
        ("returned_rto", "RETURN"),
        ("cancelled", "UNKNOWN"),
    ],
    identifier_order: &["consignmentId", "displayId"],
    structure_only: false,
};

pub fn descriptor(provider: Provider) -> &'static ProviderDescriptor {
    match provider {
        Provider::Pathao => &PATHAO,
        Provider::Steadfast => &STEADFAST,
        Provider::Redx => &REDX,
        Provider::Carrybee => &CARRYBEE,
    }
}
