//! Courier booking/status rules (Node courier-status-mapper.ts,
//! courier-settle-guard.ts, address-format.ts,
//! courier-manager.service.ts getCollectableAmount — ported 1:1).
//! Exact status table below is generated from the Node map
//! (111 entries); explicit null = record-only/skip,
//! distinct from a miss (keyword fallback).

use super::model::{
    CollectableInput, CourierReturnSignal, DispatchStatus, SteadfastReturnMapping, field_limits,
};

/// True for statuses that must NEVER settle (owner-locked):
/// `exceptional` or anything ending `_approval_pending`.
pub fn is_unsettled_courier_status(status: Option<&str>) -> bool {
    let s = status.unwrap_or("").trim().to_lowercase();
    if s.is_empty() {
        return false;
    }
    s == "exceptional" || s.ends_with("_approval_pending")
}

/// Exact-map lookup: outer None = miss (keyword fallback may run),
/// Some(None) = explicit record-only, Some(Some) = mapped.
fn exact_status(courier: &str, normalized: &str) -> Option<Option<DispatchStatus>> {
    match courier {
        "steadfast" => match normalized {
            "pending" => Some(Some(DispatchStatus::PickedUp)),
            "picked_up" => Some(Some(DispatchStatus::PickedUp)),
            "in_transit" => Some(Some(DispatchStatus::InTransit)),
            "in_review" => Some(Some(DispatchStatus::Dispatched)),
            "delivered" => Some(Some(DispatchStatus::Delivered)),
            "delivered_approval_pending" => Some(Some(DispatchStatus::AssignedToRider)),
            "partial" => Some(Some(DispatchStatus::Partial)),
            "partial_delivered_approval_pending" => Some(Some(DispatchStatus::Partial)),
            "cancelled" => Some(Some(DispatchStatus::Cancelled)),
            "cancelled_approval_pending" => Some(Some(DispatchStatus::AssignedToRider)),
            "return_pending" => Some(Some(DispatchStatus::ReturnPending)),
            "returned" => Some(Some(DispatchStatus::ReturnPending)),
            "hold" => Some(Some(DispatchStatus::Hold)),
            "exceptional" => Some(None),
            "cancelled_return_proccessing" => Some(Some(DispatchStatus::ReturnPending)),
            "cancelled_return_processing" => Some(Some(DispatchStatus::ReturnPending)),
            "cancelled_return_rider_assigned" => Some(Some(DispatchStatus::ReturnPending)),
            "cancelled_return_received" => Some(Some(DispatchStatus::ReturnPending)),
            "partial_delivered_return_proccessing" => Some(Some(DispatchStatus::ReturnPending)),
            "partial_delivered_return_processing" => Some(Some(DispatchStatus::ReturnPending)),
            "partial_delivered_return_rider_assigned" => Some(Some(DispatchStatus::ReturnPending)),
            "partial_delivered_return_received" => Some(Some(DispatchStatus::Partial)),
            "unknown" => Some(None),
            "unknown_approval_pending" => Some(None),
            _ => None,
        },
        "pathao" => match normalized {
            "order.created" => Some(Some(DispatchStatus::Dispatched)),
            "order.updated" => Some(None),
            "order.pickup-requested" => Some(None),
            "order.assigned-for-pickup" => Some(None),
            "order.pickup-on-hold" => Some(None),
            "order.pickup-failed" => Some(Some(DispatchStatus::PickupFailed)),
            "order.picked" => Some(Some(DispatchStatus::PickedUp)),
            "order.at-the-sorting-hub" => Some(Some(DispatchStatus::InTransit)),
            "order.in-transit" => Some(Some(DispatchStatus::InTransit)),
            "order.received-at-last-mile-hub" => Some(Some(DispatchStatus::AssignedToHub)),
            "order.assigned-for-delivery" => Some(Some(DispatchStatus::AssignedToRider)),
            "order.delivery-failed" => Some(None),
            "order.delivered" => Some(Some(DispatchStatus::Delivered)),
            "order.partial-delivery" => Some(Some(DispatchStatus::Partial)),
            "order.on-hold" => Some(Some(DispatchStatus::Hold)),
            "order.returned" => Some(Some(DispatchStatus::ReturnPending)),
            "order.return-id-created" => Some(Some(DispatchStatus::ReturnPending)),
            "order.return-in-transit" => Some(Some(DispatchStatus::ReturnPending)),
            "order.returned-to-merchant" => Some(Some(DispatchStatus::ReturnPending)),
            "order.paid-return" => Some(Some(DispatchStatus::ReturnPending)),
            "order.paid" => Some(Some(DispatchStatus::Delivered)),
            "paid" => Some(Some(DispatchStatus::Delivered)),
            "order.exchanged" => Some(Some(DispatchStatus::Delivered)),
            "order.pickup-cancelled" => Some(Some(DispatchStatus::Cancelled)),
            "pickup requested" => Some(None),
            "assigned for pickup" => Some(None),
            "pickup on hold" => Some(None),
            "pickup_on_hold" => Some(None),
            "pickup-on-hold" => Some(None),
            "assigned for delivery" => Some(Some(DispatchStatus::AssignedToRider)),
            "pickup failed" => Some(Some(DispatchStatus::PickupFailed)),
            "pickup-failed" => Some(Some(DispatchStatus::PickupFailed)),
            "delivery failed" => Some(None),
            "payment invoice" => Some(None),
            "at the sorting hub" => Some(Some(DispatchStatus::InTransit)),
            "in transit" => Some(Some(DispatchStatus::InTransit)),
            "received at last mile hub" => Some(Some(DispatchStatus::AssignedToHub)),
            "partial delivery" => Some(Some(DispatchStatus::Partial)),
            "on hold" => Some(Some(DispatchStatus::Hold)),
            "delivered" => Some(Some(DispatchStatus::Delivered)),
            "return" => Some(Some(DispatchStatus::ReturnPending)),
            "paid return" => Some(Some(DispatchStatus::ReturnPending)),
            "exchange" => Some(Some(DispatchStatus::Delivered)),
            "exchanged" => Some(Some(DispatchStatus::Delivered)),
            "exchanged_approval_pending" => Some(None),
            "pickup" => Some(Some(DispatchStatus::PickedUp)),
            "picked" => Some(Some(DispatchStatus::PickedUp)),
            "pending" => Some(Some(DispatchStatus::Dispatched)),
            _ => None,
        },
        "redx" => match normalized {
            "pickup-pending" => Some(Some(DispatchStatus::Dispatched)),
            "pickup_pending" => Some(Some(DispatchStatus::Dispatched)),
            "ready-for-delivery" => Some(Some(DispatchStatus::AssignedToRider)),
            "delivery-in-progress" => Some(Some(DispatchStatus::AssignedToRider)),
            "delivered" => Some(Some(DispatchStatus::Delivered)),
            "agent-hold" => Some(Some(DispatchStatus::Hold)),
            "agent-returning" => Some(Some(DispatchStatus::ReturnPending)),
            "returned" => Some(Some(DispatchStatus::ReturnPending)),
            "paid" => Some(Some(DispatchStatus::Delivered)),
            _ => None,
        },
        "carrybee" => match normalized {
            "order.created" => Some(Some(DispatchStatus::Dispatched)),
            "order.updated" => Some(None),
            "order.pickup-requested" => Some(None),
            "order.assigned-for-pickup" => Some(None),
            "order.pickup-on-hold" => Some(None),
            "order.pickup-failed" => Some(Some(DispatchStatus::PickupFailed)),
            "order.picked" => Some(Some(DispatchStatus::PickedUp)),
            "order.at-the-sorting-hub" => Some(Some(DispatchStatus::InTransit)),
            "order.on-the-way-to-central-warehouse" => Some(Some(DispatchStatus::InTransit)),
            "order.at-central-warehouse" => Some(Some(DispatchStatus::InTransit)),
            "order.in-transit" => Some(Some(DispatchStatus::InTransit)),
            "order.received-at-last-mile-hub" => Some(Some(DispatchStatus::AssignedToHub)),
            "order.assigned-for-delivery" => Some(Some(DispatchStatus::AssignedToRider)),
            "order.delivery-on-hold" => Some(Some(DispatchStatus::Hold)),
            "order.delivery-failed" => Some(None),
            "order.delivered" => Some(Some(DispatchStatus::Delivered)),
            "order.partial-delivery" => Some(Some(DispatchStatus::Partial)),
            "order.returned" => Some(Some(DispatchStatus::ReturnPending)),
            "order.returned-at-sorting" => Some(Some(DispatchStatus::ReturnPending)),
            "order.returned-in-transit" => Some(Some(DispatchStatus::ReturnPending)),
            "order.returned-to-merchant" => Some(Some(DispatchStatus::ReturnPending)),
            "order.paid-return" => Some(Some(DispatchStatus::ReturnPending)),
            "order.exchange" => Some(Some(DispatchStatus::Delivered)),
            "order.paid" => Some(Some(DispatchStatus::Delivered)),
            "paid" => Some(Some(DispatchStatus::Delivered)),
            "order.create-failed" => Some(Some(DispatchStatus::Cancelled)),
            "order.pickup-cancelled" => Some(Some(DispatchStatus::Cancelled)),
            "pickup-failed" => Some(Some(DispatchStatus::PickupFailed)),
            "pickup failed" => Some(Some(DispatchStatus::PickupFailed)),
            "pickup on hold" => Some(None),
            _ => None,
        },
        _ => None,
    }
}

/// Keyword fallback, order matters (partial before deliver,
/// return before cancel...). Substring tests mirror Node regexes.
fn keyword_status(normalized: &str) -> Option<DispatchStatus> {
    let has = |needle: &str| normalized.contains(needle);
    if has("partial") {
        Some(DispatchStatus::Partial)
    } else if has("deliver") {
        Some(DispatchStatus::Delivered)
    } else if has("return") {
        // Rule 25: no courier label yields RETURNED.
        Some(DispatchStatus::ReturnPending)
    } else if has("cancel") {
        Some(DispatchStatus::Cancelled)
    } else if has("hold") {
        Some(DispatchStatus::Hold)
    } else if has("pickup") || has("picked") {
        Some(DispatchStatus::PickedUp)
    } else if has("transit") || has("hub") || has("warehouse") || has("shipp") {
        Some(DispatchStatus::InTransit)
    } else if has("rider") || has("delivery") || has("assign") {
        Some(DispatchStatus::AssignedToRider)
    } else if has("pending") || has("review") {
        Some(DispatchStatus::Dispatched)
    } else {
        None
    }
}

/// Map raw courier status to DispatchStatus, or None = keep
/// previous (record-only). Guards, in Node order: exact map,
/// fail/error skip, approval_pending never settles via keyword,
/// pickup+hold is pre-pickup record-only, then keywords.
pub fn map_courier_status(courier: &str, raw_status: Option<&str>) -> Option<DispatchStatus> {
    let normalized = raw_status.unwrap_or("").trim().to_lowercase();
    if normalized.is_empty() {
        return None;
    }
    if let Some(mapped) = exact_status(courier, &normalized) {
        return mapped;
    }
    if normalized.contains("fail") || normalized.contains("error") {
        return None;
    }
    if is_unsettled_courier_status(Some(&normalized)) {
        return None;
    }
    if normalized.contains("pickup") && normalized.contains("hold") {
        return None;
    }
    keyword_status(&normalized)
}

/// Steadfast return-endpoint vocabulary (doc-literal spellings,
/// corrected accepted too). Non-return input yields None.
pub fn map_steadfast_return_status(raw_status: Option<&str>) -> Option<SteadfastReturnMapping> {
    let normalized = raw_status.unwrap_or("").trim().to_lowercase();
    let m = |dispatch_status, advance_order, reconcile_stock| SteadfastReturnMapping {
        dispatch_status,
        advance_order: Some(advance_order),
        reconcile_stock,
    };
    match normalized.as_str() {
        "cancelled_return_proccessing"
        | "cancelled_return_processing"
        | "cancelled_return_rider_assigned" => {
            Some(m(DispatchStatus::ReturnPending, "Return Pending", false))
        }
        "cancelled_return_received" => {
            Some(m(DispatchStatus::ReturnPending, "Return Pending", true))
        }
        "partial_delivered_return_proccessing"
        | "partial_delivered_return_processing"
        | "partial_delivered_return_rider_assigned" => {
            Some(m(DispatchStatus::ReturnPending, "Partial", false))
        }
        "partial_delivered_return_received" => Some(m(DispatchStatus::Partial, "Partial", true)),
        _ => None,
    }
}

const RETURN_IN_PROGRESS: &[(&str, &[&str])] = &[
    (
        "pathao",
        &[
            "order.return-id-created",
            "order.return-in-transit",
            "order.returned",
            "order.paid-return",
            "return",
            "paid return",
            "return_pending",
            "return pending",
        ],
    ),
    (
        "carrybee",
        &[
            "order.returned",
            "order.paid-return",
            "order.returned-at-sorting",
            "order.returned-in-transit",
            "return",
            "paid return",
            "return_pending",
        ],
    ),
    ("redx", &["agent-returning"]),
    (
        "steadfast",
        &[
            "return_pending",
            "returned",
            "cancelled_return_proccessing",
            "cancelled_return_processing",
            "cancelled_return_rider_assigned",
        ],
    ),
];

const RETURN_DELIVERED: &[(&str, &[&str])] = &[
    ("pathao", &["order.returned-to-merchant"]),
    ("carrybee", &["order.returned-to-merchant"]),
    ("redx", &["returned"]),
    ("steadfast", &["cancelled_return_received"]),
];

const RETURN_PARTIAL: &[(&str, &[&str])] = &[(
    "steadfast",
    &[
        "partial_delivered_return_proccessing",
        "partial_delivered_return_processing",
        "partial_delivered_return_rider_assigned",
        "partial_delivered_return_received",
    ],
)];

const RETURN_LINK_ONLY: &[(&str, &[&str])] =
    &[("steadfast", &["return_request", "return_list_accepted"])];

fn in_table(table: &[(&str, &[&str])], courier: &str, normalized: &str) -> bool {
    table
        .iter()
        .find(|(c, _)| *c == courier)
        .is_some_and(|(_, labels)| labels.contains(&normalized))
}

/// Return auto-create policy (Rule 27): partial never auto-created,
/// link-only never creates. Unknown labels yield None.
pub fn map_courier_return_signal(
    courier: &str,
    raw_status: Option<&str>,
) -> Option<CourierReturnSignal> {
    let normalized = raw_status.unwrap_or("").trim().to_lowercase();
    if normalized.is_empty() {
        return None;
    }
    if in_table(RETURN_DELIVERED, courier, &normalized) {
        return Some(CourierReturnSignal {
            stage: "DELIVERED",
            kind: "FULL",
            create_if_missing: true,
        });
    }
    if in_table(RETURN_PARTIAL, courier, &normalized) {
        return Some(CourierReturnSignal {
            stage: if normalized.ends_with("_received") {
                "DELIVERED"
            } else {
                "IN_PROGRESS"
            },
            kind: "PARTIAL",
            create_if_missing: false,
        });
    }
    if in_table(RETURN_LINK_ONLY, courier, &normalized) {
        return Some(CourierReturnSignal {
            stage: "IN_PROGRESS",
            kind: "FULL",
            create_if_missing: false,
        });
    }
    if in_table(RETURN_IN_PROGRESS, courier, &normalized) {
        return Some(CourierReturnSignal {
            stage: "IN_PROGRESS",
            kind: "FULL",
            create_if_missing: true,
        });
    }
    None
}

/// Strip `{ } ; < > $` to space, trim, truncate to `max` chars.
/// Node truncates by grapheme; char truncation here never splits a
/// codepoint but may split a grapheme cluster (coverage doc).
pub fn sanitize_courier_text(value: Option<&str>, max: usize) -> String {
    let stripped: String = value
        .unwrap_or("")
        .chars()
        .map(|c| {
            if matches!(c, '{' | '}' | ';' | '<' | '>' | '$') {
                ' '
            } else {
                c
            }
        })
        .collect();
    let trimmed = stripped.trim();
    trimmed.chars().take(max).collect()
}

/// Normalize consignment/invoice key for comparison: trim, cut to
/// max (server silently truncates), lowercase.
pub fn normalize_courier_key(value: Option<&str>, max: usize) -> String {
    value
        .unwrap_or("")
        .trim()
        .chars()
        .take(max)
        .collect::<String>()
        .to_lowercase()
}

/// Invoice comparison without case folding (displayId is
/// case-sensitive): trim + cut to invoice max.
pub fn normalize_invoice_for_compare(value: Option<&str>) -> String {
    value
        .unwrap_or("")
        .trim()
        .chars()
        .take(field_limits::INVOICE)
        .collect()
}

/// Shared shipping-address formatter: same components for every
/// courier, deduped case-insensitively, no fabricated defaults.
/// Input is (addressLine|address, area, thana|upazila, district,
/// division, postCode|postal|zip, country) pre-resolved by caller
/// with Node `||` semantics (empty string falls through).
pub fn format_courier_address(components: &[Option<&str>]) -> Option<String> {
    let mut seen: Vec<String> = Vec::new();
    let mut parts: Vec<&str> = Vec::new();
    for component in components {
        let Some(raw) = component else { continue };
        let s = raw.trim();
        if s.is_empty() {
            continue;
        }
        let key = s.to_lowercase();
        if seen.contains(&key) {
            continue;
        }
        seen.push(key);
        parts.push(s);
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(", "))
    }
}

/// COD collectable amount, poisha exact (Node getCollectableAmount;
/// Node float taka, exact wins): PAID/full-payment = 0; else
/// total - PAID payments when any; else partialAmount deduction;
/// else full total. Never negative where Node clamps.
pub fn collectable_poisha(input: &CollectableInput) -> i128 {
    if input.payment_status_paid || input.payment_option == Some("FULL_PAYMENT") {
        return 0;
    }
    if input.paid_sum_poisha > 0 {
        return (input.total_poisha - input.paid_sum_poisha).max(0);
    }
    if input.payment_option == Some("PARTIAL_PAYMENT")
        && let Some(partial) = input.partial_amount_poisha
        && partial != 0
    {
        return (input.total_poisha - partial).max(0);
    }
    input.total_poisha
}
