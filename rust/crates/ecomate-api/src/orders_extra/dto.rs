//! Public order DTO shaping (Node toPublicDisplayDto /
//! toPublicTokenDto / toPublicTimeline): strict allow-list, no PII,
//! private timeline entries excluded, performedBy dropped.

use serde_json::{Value, json};

/// Node toPublicTimeline.
pub fn public_timeline(timeline: &Value) -> Vec<Value> {
    let Some(entries) = timeline.as_array() else {
        return Vec::new();
    };
    let mut out: Vec<(i64, Value)> = entries
        .iter()
        .filter(|t| t.is_object() && t["visibility"].as_str() != Some("private"))
        .filter_map(|t| {
            let status = t["status"].as_str().unwrap_or("").to_string();
            let timestamp = t["timestamp"].as_str().unwrap_or("").to_string();
            let note = t["note"]
                .as_str()
                .filter(|n| !n.trim().is_empty())
                .map(str::to_string);
            if status.is_empty() && note.is_none() {
                return None;
            }
            let sort_key = time::OffsetDateTime::parse(
                &timestamp,
                &time::format_description::well_known::Rfc3339,
            )
            .map(|t| t.unix_timestamp())
            .unwrap_or(i64::MAX);
            let mut entry = json!({ "status": status, "timestamp": timestamp });
            if let Some(note) = note {
                entry["note"] = json!(note);
            }
            Some((sort_key, entry))
        })
        .collect();
    out.sort_by_key(|(k, _)| *k);
    out.into_iter().map(|(_, v)| v).collect()
}

/// Node buildTrackingUrl fallback: only when a consignment/tracking
/// code exists; exact provider URL templates unverified — return
/// null rather than fabricate (golden pass pins templates).
pub fn tracking_url(order: &Value) -> Value {
    order["trackingUrl"].clone()
}

/// Node toPublicDisplayDto from the repo row shape.
pub fn public_display_dto(order: &Value) -> Value {
    let items: Vec<Value> = order["items"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .map(|i| {
                    let product = if i["product"].is_object() {
                        json!({
                            "name": i["product"]["name"],
                            "slug": i["product"]["slug"],
                            "images": i["product"]["images"],
                        })
                    } else if i["isManual"] == json!(true)
                        && i["manualName"].as_str().is_some_and(|n| !n.is_empty())
                    {
                        json!({ "name": i["manualName"], "slug": null, "images": [] })
                    } else {
                        Value::Null
                    };
                    json!({
                        "id": i["id"], "quantity": i["quantity"],
                        "price": i["price"], "product": product,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let addr = &order["shippingAddress"];
    json!({
        "id": order["id"],
        "displayId": order["displayId"],
        "createdAt": order["createdAt"],
        "status": if order["status"].is_object() {
            json!({ "name": order["status"]["name"], "color": order["status"]["color"] })
        } else {
            Value::Null
        },
        "items": items,
        "total": order["total"],
        "trackingUrl": tracking_url(order),
        "timeline": public_timeline(&order["timeline"]),
        "shipment": if !order["courierService"].is_null()
            || !order["courierTrackingCode"].is_null() {
            json!({
                "courier": order["courierService"],
                "trackingCode": order["courierTrackingCode"],
            })
        } else {
            Value::Null
        },
        "shippingAddress": if addr.is_object() {
            json!({ "city": addr["city"], "district": addr["district"] })
        } else {
            Value::Null
        },
    })
}

/// Node toPublicTokenDto: display DTO + customer name + zone.
pub fn public_token_dto(order: &Value) -> Value {
    let mut out = public_display_dto(order);
    out["customer"] = if order["customer"].is_object() {
        json!({ "name": order["customer"]["name"].as_str().unwrap_or("") })
    } else {
        Value::Null
    };
    let addr = &order["shippingAddress"];
    out["shippingAddress"] = if addr.is_object() {
        json!({
            "city": addr["city"].as_str().unwrap_or(""),
            "zone": addr["zone"].as_str().unwrap_or(""),
            "district": addr["district"].as_str().unwrap_or(""),
        })
    } else {
        Value::Null
    };
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timeline_drops_private_and_performed_by() {
        let timeline = json!([
            {"status":"Pending","timestamp":"2026-12-22T01:00:00Z","performedBy":"staff@x.com"},
            {"type":"note","visibility":"private","timestamp":"2026-12-22T02:00:00Z","note":"secret"},
            {"status":"Confirmed","timestamp":"2026-12-22T03:00:00Z","note":"ok"},
            {"bogus":true},
        ]);
        let out = public_timeline(&timeline);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0]["status"], "Pending");
        assert!(out[0].get("performedBy").is_none());
        assert_eq!(out[1]["note"], "ok");
    }

    #[test]
    fn display_dto_no_pii() {
        let order = json!({
            "id":"o1","displayId":"ORD-1","createdAt":"2026-12-22T00:00:00Z",
            "status":{"name":"Pending","color":"#fff"},
            "items":[{"id":"i1","quantity":2,"price":"100.00",
              "product":{"name":"Panjabi","slug":"panjabi","images":[]}}],
            "total":"200.00","timeline":[],
            "courierService":null,"courierTrackingCode":null,
            "shippingAddress":{"city":"Dhaka","district":"Dhaka","address":"secret street"},
            "guestPhone":"01700000000",
        });
        let dto = public_display_dto(&order);
        assert_eq!(dto["shippingAddress"]["city"], "Dhaka");
        assert!(dto["shippingAddress"].get("address").is_none());
        assert!(dto.get("guestPhone").is_none());
    }
}
