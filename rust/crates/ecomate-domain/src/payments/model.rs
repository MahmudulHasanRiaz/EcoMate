//! Payment/gateway types and states.

/// Payment row status (Node `PaymentStatus` enum subset used by
/// create/verify; order-level PARTIAL_PAID/PAYMENT_PENDING are derived).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PaymentStatus {
    Pending,
    Paid,
    Failed,
    Void,
}

impl PaymentStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Pending => "PENDING",
            Self::Paid => "PAID",
            Self::Failed => "FAILED",
            Self::Void => "VOID",
        }
    }
}

/// Inputs for the create-payment decision (already ownership-checked).
#[derive(Debug, Clone, Copy)]
pub struct CreatePaymentInput {
    pub amount_poisha: i128,
    pub is_staff: bool,
    pub has_notes: bool,
    pub gateway_known: bool,
    pub gateway_is_manual: bool,
    pub staff_auto_verified: bool,
    pub has_account: bool,
    pub has_transaction_id: bool,
    /// (required partial poisha, is first payment) for PARTIAL_PAYMENT.
    pub partial_first_leg: Option<(i128, bool)>,
}

/// Order-level payment status from PAID sum vs order total (poisha).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrderPaymentStatus {
    PaymentPending,
    PartialPaid,
    Paid,
}

/// Gateway visibility surfaces (Node D6): one gateway row, three sets.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GatewaySurface {
    Storefront,
    Pos,
    AdminForm,
}

#[derive(Debug, Clone, Copy)]
pub struct GatewayVisibility {
    pub enabled: bool,
    pub show_on_storefront: bool,
    pub show_on_pos: bool,
    pub show_on_admin: bool,
    pub entitled: bool,
    /// PipraPay-style API gateway configured (credentials present).
    /// Manual/bKash gateways pass true.
    pub configured: bool,
}
