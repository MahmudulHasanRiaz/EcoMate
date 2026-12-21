//! Typed payment errors.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PaymentError {
    ZeroAmount,
    NegativeNeedsNotes,
    PartialFirstLegTooSmall,
    StaffGatewayRequired,
    UnknownGateway,
    ManualAccountRequired,
    PendingNeedsTransactionId,
    VoidTerminal,
    OnlyPaidOrFailedVerifiable,
    /// Same transaction id, different amount (Node 409).
    IdempotencyAmountConflict,
}
