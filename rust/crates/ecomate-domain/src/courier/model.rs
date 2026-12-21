//! Courier types (Node courier-status-mapper.ts,
//! courier-settle-guard.ts, courier-manager.service.ts).

/// Supported couriers (SUPPORTED_COURIERS, exact, lowercase).
pub const SUPPORTED_COURIERS: [&str; 4] = ["steadfast", "pathao", "redx", "carrybee"];

/// True only for exact lowercase supported names (Node includes()).
pub fn is_supported_courier(courier: &str) -> bool {
    SUPPORTED_COURIERS.contains(&courier)
}

/// Internal dispatch workflow status (Dispatch.status). Never
/// conflated with the raw courier status string.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DispatchStatus {
    /// Booked, awaiting pickup.
    Dispatched,
    /// Courier picked up.
    PickedUp,
    /// Pickup attempt failed (never moves order status).
    PickupFailed,
    /// In transit / at sorting hub.
    InTransit,
    /// Received at last-mile hub.
    AssignedToHub,
    /// Assigned to rider for delivery.
    AssignedToRider,
    /// Delivered (paid/exchange also map here).
    Delivered,
    /// Partial delivery.
    Partial,
    /// Delivery-stage hold (never pickup-stage).
    Hold,
    /// Return in progress; RETURNED is staff-only (Rule 25).
    ReturnPending,
    /// Cancelled.
    Cancelled,
}

impl DispatchStatus {
    /// Node enum string.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Dispatched => "DISPATCHED",
            Self::PickedUp => "PICKED_UP",
            Self::PickupFailed => "PICKUP_FAILED",
            Self::InTransit => "IN_TRANSIT",
            Self::AssignedToHub => "ASSIGNED_TO_HUB",
            Self::AssignedToRider => "ASSIGNED_TO_RIDER",
            Self::Delivered => "DELIVERED",
            Self::Partial => "PARTIAL",
            Self::Hold => "HOLD",
            Self::ReturnPending => "RETURN_PENDING",
            Self::Cancelled => "CANCELLED",
        }
    }
}

/// Steadfast doc field limits (COURIER_FIELD_LIMITS).
pub mod field_limits {
    /// Invoice max chars.
    pub const INVOICE: usize = 100;
    /// Recipient name max chars.
    pub const NAME: usize = 100;
    /// Phone max chars.
    pub const PHONE: usize = 40;
    /// Address max chars (Steadfast/RedX default).
    pub const ADDRESS: usize = 490;
    /// Note max chars.
    pub const NOTE: usize = 480;
    /// Steadfast item_description max chars.
    pub const STEADFAST_ITEM_DESCRIPTION: usize = 255;
}

/// Per-courier recipient address cap (COURIER_ADDRESS_LIMITS);
/// unknown courier falls back to the Steadfast cap.
pub fn courier_address_limit(courier: &str) -> usize {
    match courier.to_lowercase().as_str() {
        "steadfast" => 490,
        "pathao" => 220,
        "redx" => 490,
        "carrybee" => 200,
        _ => field_limits::ADDRESS,
    }
}

/// Carrybee collectable_amount cap, taka (Node pre-flight).
pub const CARRYBEE_COLLECTABLE_CAP_TAKA: i128 = 100_000;

/// Steadfast return-status mapping; cod_owed always false by
/// construction (settle-exclusion lock).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SteadfastReturnMapping {
    /// Dispatch status to apply.
    pub dispatch_status: DispatchStatus,
    /// Order advancement allowed (never 'Returned' — staff-only).
    pub advance_order: Option<&'static str>,
    /// True only for *_received (parcel physically back).
    pub reconcile_stock: bool,
}

/// Return auto-create signal (Rule 27).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CourierReturnSignal {
    /// Return stage: "IN_PROGRESS" or "DELIVERED" (to us).
    pub stage: &'static str,
    /// "FULL" or "PARTIAL" (partial never auto-created).
    pub kind: &'static str,
    /// False for link-only / partial notifications.
    pub create_if_missing: bool,
}

/// Payment facts for COD collectable computation (Node order shape).
#[derive(Debug, Clone, Copy, Default)]
pub struct CollectableInput {
    /// order.paymentStatus == "PAID".
    pub payment_status_paid: bool,
    /// order.paymentOptionType: "FULL_PAYMENT" / "PARTIAL_PAYMENT".
    pub payment_option: Option<&'static str>,
    /// Order total, poisha exact.
    pub total_poisha: i128,
    /// Sum of PAID payments, poisha exact.
    pub paid_sum_poisha: i128,
    /// order.partialAmount, poisha (0/None = unset, Node falsy).
    pub partial_amount_poisha: Option<i128>,
}
