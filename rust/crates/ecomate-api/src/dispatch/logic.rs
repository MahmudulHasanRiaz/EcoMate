//! Dispatch pure logic (Node dispatch.service transitions,
//! dispatch-cancel-eligibility, recognition derivation).

use serde_json::{Value, json};

pub(super) fn allowed_transitions(status: &str) -> &'static [&'static str] {
    match status {
        "DISPATCHED" => &["HANDED_OVER", "HOLD", "CANCELLED", "PICKUP_FAILED"],
        "HANDED_OVER" => &["PICKED_UP", "HOLD", "CANCELLED", "PICKUP_FAILED"],
        "PICKED_UP" => &["IN_TRANSIT", "HOLD", "CANCELLED"],
        "IN_TRANSIT" => &["ASSIGNED_TO_HUB", "ASSIGNED_TO_RIDER", "HOLD", "CANCELLED"],
        "ASSIGNED_TO_RIDER" => &["HOLD", "DELIVERED", "CANCELLED"],
        "PICKUP_FAILED" => &["PICKED_UP", "HOLD", "CANCELLED"],
        "ASSIGNED_TO_HUB" => &["ASSIGNED_TO_RIDER", "HOLD", "DELIVERED", "CANCELLED"],
        "HOLD" => &[
            "PICKED_UP",
            "IN_TRANSIT",
            "ASSIGNED_TO_HUB",
            "ASSIGNED_TO_RIDER",
            "PICKUP_FAILED",
            "DELIVERED",
            "CANCELLED",
        ],
        "DELIVERED" => &["PARTIAL", "RETURN_PENDING"],
        "PARTIAL" => &["RETURN_PENDING", "CANCELLED"],
        "RETURN_PENDING" => &["RETURNED", "CANCELLED"],
        "RETURNED" => &["CANCELLED"],
        _ => &[],
    }
}

pub(super) fn implies_pickup(status: &str) -> bool {
    matches!(
        status,
        "PICKED_UP"
            | "IN_TRANSIT"
            | "ASSIGNED_TO_HUB"
            | "ASSIGNED_TO_RIDER"
            | "DELIVERED"
            | "PARTIAL"
            | "RETURN_PENDING"
            | "RETURNED"
    )
}

pub(super) fn sync_target(dispatch_status: &str) -> Option<&'static str> {
    Some(match dispatch_status {
        "HANDED_OVER" | "PICKED_UP" | "IN_TRANSIT" | "HOLD" | "ASSIGNED_TO_RIDER"
        | "ASSIGNED_TO_HUB" => "Shipping",
        "DELIVERED" => "Delivered",
        "PARTIAL" => "Partial",
        "RETURN_PENDING" | "RETURNED" => "Return Pending",
        "CANCELLED" => "Cancelled",
        _ => return None,
    })
}

pub(super) const ORDER_FLOW: [&str; 14] = [
    "Pending",
    "Payment Pending",
    "Payment Verifying",
    "Hold",
    "Confirmed",
    "Packed",
    "Packing Hold",
    "Shipping",
    "Delivered",
    "Partial",
    "Return Pending",
    "Returned",
    "Damaged",
    "Cancelled",
];

pub(super) fn is_automated(actor: Option<&str>) -> bool {
    matches!(
        actor,
        None | Some("" | "system" | "webhook" | "courier_webhook" | "reconcile")
    )
}

pub(super) fn courier_label(courier: &str) -> &str {
    match courier {
        "pathao" => "Pathao",
        "steadfast" => "Steadfast",
        "redx" => "RedX",
        "carrybee" => "Carrybee",
        other => other,
    }
}

pub(super) fn is_panel_cancel_pending(row: &Value) -> bool {
    row.get("status").and_then(Value::as_str) == Some("CANCELLED")
        && row.get("courierCancelMode").and_then(Value::as_str) == Some("MANUAL")
        && row
            .get("courierCancelRef")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
        && row.get("panelCancelConfirmedAt").is_none_or(Value::is_null)
}

/// en-GB "21 Oct 2026, 10:30" in Asia/Dhaka (server TZ parity
/// assumption; DB timestamps are UTC wall time -> ISO here).
pub(super) fn format_collected_at(iso: &str) -> String {
    let Some(ms) = parse_iso_ms(iso) else {
        return String::new();
    };
    let dhaka = ms + 6 * 3_600_000;
    let (y, mo, d, hh, mm) = civil(dhaka);
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    format!(
        "{d} {} {y}, {hh:02}:{mm:02}",
        MONTHS[(mo - 1).clamp(0, 11) as usize]
    )
}

pub(super) fn civil(ms: i64) -> (i64, i64, i64, i64, i64) {
    let secs = ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let tod = secs.rem_euclid(86_400);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    (year, month, day, tod / 3600, (tod % 3600) / 60)
}

pub(super) fn iso_of_ms(ms: i64) -> String {
    let (y, mo, d, hh, mm) = civil(ms);
    let secs = ms.div_euclid(1000);
    format!(
        "{y:04}-{mo:02}-{d:02}T{hh:02}:{mm:02}:{:02}.{:03}Z",
        secs.rem_euclid(60),
        ms.rem_euclid(1000)
    )
}

pub(super) fn now_iso() -> String {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    iso_of_ms(ms)
}

/// ISO-8601 -> unix ms (date-only = UTC midnight).
pub(super) fn parse_iso_ms(s: &str) -> Option<i64> {
    let s = s.trim();
    let (date, rest) = match s.split_once(['T', ' ']) {
        Some((d, r)) => (d, Some(r)),
        None => (s, None),
    };
    let mut dp = date.split('-');
    let year: i64 = dp.next()?.parse().ok()?;
    let month: i64 = dp.next()?.parse().ok()?;
    let day: i64 = dp.next()?.parse().ok()?;
    if dp.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let mut ms = (era * 146_097 + doe - 719_468) * 86_400_000;
    if let Some(rest) = rest {
        let (time, offset_min) = if let Some(t) = rest.strip_suffix('Z') {
            (t, 0i64)
        } else if let Some(idx) = rest.rfind(['+', '-']) {
            let (t, off) = rest.split_at(idx);
            let sign = if rest.as_bytes()[idx] == b'-' { -1 } else { 1 };
            let off = &off[1..];
            let (oh, om) = match off.split_once(':') {
                Some((h, m)) => (h.parse::<i64>().ok()?, m.parse::<i64>().ok()?),
                None => (off.parse::<i64>().ok()?, 0),
            };
            (t, sign * (oh * 60 + om))
        } else {
            (rest, 0)
        };
        let mut tp = time.split(':');
        let hh: i64 = tp.next()?.parse().ok()?;
        let mm: i64 = tp.next().unwrap_or("0").parse().ok()?;
        let sec_part = tp.next().unwrap_or("0");
        let (ss, frac_ms) = match sec_part.split_once('.') {
            Some((sec, frac)) => {
                let mut f = frac.to_string();
                while f.len() < 3 {
                    f.push('0');
                }
                (sec.parse::<i64>().ok()?, f[..3].parse::<i64>().ok()?)
            }
            None => (sec_part.parse::<i64>().ok()?, 0),
        };
        if hh > 23 || mm > 59 || ss > 60 {
            return None;
        }
        ms += ((hh * 60 + mm - offset_min) * 60 + ss) * 1000 + frac_ms;
    }
    Some(ms)
}

pub(super) struct Eligibility {
    pub eligible: bool,
    pub reason: Option<String>,
    pub needs_panel: bool,
    pub manual: bool,
    pub warning: Option<String>,
    pub collected_at: Option<String>,
}

/// Node evaluateDispatchCancelEligibility.
pub(super) fn eligibility(row: &Value) -> Eligibility {
    let courier = row.get("courier").and_then(Value::as_str).unwrap_or("");
    let label = courier_label(courier);
    let status = row.get("status").and_then(Value::as_str).unwrap_or("");
    let ts = |k: &str| row.get(k).and_then(Value::as_str).map(str::to_string);
    let collected = ts("pickedUpAt")
        .or_else(|| ts("handedOverAt"))
        .or_else(|| ts("deliveredAt"))
        .or_else(|| ts("courierStatusAt"));
    let pre_pickup = matches!(status, "DISPATCHED" | "PICKUP_FAILED");
    if !pre_pickup
        || ts("pickedUpAt").is_some()
        || ts("handedOverAt").is_some()
        || ts("deliveredAt").is_some()
    {
        let when = collected
            .as_deref()
            .map(|c| format!(" on {}", format_collected_at(c)))
            .unwrap_or_default();
        return Eligibility {
            eligible: false,
            reason: Some(format!(
                "Parcel already picked up by {label}{when} — a dispatched order can no longer be cancelled once the courier has the parcel."
            )),
            needs_panel: false,
            manual: false,
            warning: None,
            collected_at: collected,
        };
    }
    match courier {
        "carrybee" | "redx" | "pathao" => Eligibility {
            eligible: true,
            reason: None,
            needs_panel: false,
            manual: false,
            warning: None,
            collected_at: None,
        },
        "steadfast" => Eligibility {
            eligible: true,
            reason: None,
            needs_panel: true,
            manual: true,
            warning: Some(
                "This booking cannot be cancelled from here. Cancelling will mark the dispatch cancelled in EcoMate; you MUST also cancel the booking in the Steadfast panel."
                    .to_string(),
            ),
            collected_at: None,
        },
        _ => Eligibility {
            eligible: false,
            reason: Some(format!(
                "{label} bookings cannot be cancelled from here — cancel the booking in the {label} panel first, then cancel the order."
            )),
            needs_panel: true,
            manual: false,
            warning: None,
            collected_at: None,
        },
    }
}

pub(super) fn eligibility_json(row: &Value) -> Value {
    let e = eligibility(row);
    json!({
        "eligible": e.eligible,
        "reason": e.reason,
        "needsCourierPanel": e.needs_panel,
        "manualPanelCancel": e.manual,
        "warning": e.warning,
        "courierLabel": courier_label(row.get("courier").and_then(Value::as_str).unwrap_or("")),
        "collectedAt": e.collected_at,
    })
}

/// Recognition derivation: (firstDeliveredAt, revenueDate, source)
/// as ISO strings / source label.
pub(super) fn derive_recognition(
    timeline: &Value,
    max_delivered_iso: Option<&str>,
) -> (Option<String>, Option<String>, Option<&'static str>) {
    let mut first: Option<(i64, String)> = None;
    let mut latest: Option<(i64, String)> = None;
    if let Some(entries) = timeline.as_array() {
        for entry in entries {
            if entry.get("status").and_then(Value::as_str) != Some("Delivered") {
                continue;
            }
            let Some(ts) = entry.get("timestamp").and_then(Value::as_str) else {
                continue;
            };
            let Some(ms) = parse_iso_ms(ts) else { continue };
            if first.as_ref().is_none_or(|(b, _)| ms < *b) {
                first = Some((ms, iso_of_ms(ms)));
            }
            if latest.as_ref().is_none_or(|(b, _)| ms >= *b) {
                latest = Some((ms, iso_of_ms(ms)));
            }
        }
    }
    if let Some((_, iso)) = latest {
        return (first.map(|f| f.1), Some(iso), Some("timeline"));
    }
    if let Some(max) = max_delivered_iso.and_then(parse_iso_ms) {
        return (None, Some(iso_of_ms(max)), Some("dispatch"));
    }
    (first.map(|f| f.1), None, None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transitions_and_eligibility() {
        assert!(allowed_transitions("DISPATCHED").contains(&"HANDED_OVER"));
        assert!(allowed_transitions("CANCELLED").is_empty());
        let e = eligibility(&json!({"courier":"steadfast","status":"DISPATCHED"}));
        assert!(e.eligible && e.manual);
        let e = eligibility(
            &json!({"courier":"pathao","status":"IN_TRANSIT","pickedUpAt":"2026-10-21T04:30:00.000Z"}),
        );
        assert!(!e.eligible);
        assert!(
            e.reason
                .as_deref()
                .is_some_and(|r| r.contains("21 Oct 2026, 10:30"))
        );
    }
}
