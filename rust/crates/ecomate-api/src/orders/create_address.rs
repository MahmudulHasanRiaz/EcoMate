//! Order-create address book: the shipping address staff typed is
//! saved against the linked customer so the next checkout can offer
//! it. Smart dedupe (Boss rule): a slight edit of a saved address
//! rewrites that same row; a genuinely new address/name/phone
//! becomes an additional row. Multiple addresses and recipient
//! names per customer are first-class (delivery to someone else
//! saves the recipient as another address; the recipient phone is
//! never linked as the customer's own number).

use ecomate_core::error::HttpError;
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, Row};

use super::create_repo::internal;

type R<T> = Result<T, HttpError>;

/// Same normalisation as the inbox collect fingerprint
/// (`inbox::collect_summary::address_fingerprint`) so an address
/// collected from chat and the same address typed at checkout hash
/// identically and never duplicate.
fn normalize_part(value: &str) -> String {
    let folded: String = value
        .chars()
        .map(|c| match c {
            '০'..='৯' => char::from_digit(c as u32 - '০' as u32, 10).unwrap_or(c),
            _ => c,
        })
        .collect();
    let mut v = folded.to_lowercase();
    v = v.replace('&', " and ");
    for (phrase, repl) in [
        ("post code", "postcode"),
        ("postal code", "postcode"),
        ("zip code", "postcode"),
        ("house hold", "house"),
        ("flat no", "house"),
        ("apartment no", "house"),
    ] {
        v = v.replace(phrase, repl);
    }
    let cleaned: String = v
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c.is_whitespace() {
                c
            } else {
                ' '
            }
        })
        .collect();
    cleaned
        .split_whitespace()
        .map(|t| match t {
            "rd" | "road" => "road",
            "str" | "street" => "street",
            "ave" | "avenue" => "avenue",
            "blvd" | "boulevard" => "boulevard",
            "upazila" | "upazila_new" | "thana" => "thana",
            "ps" | "postcode" | "post" | "postal" | "zip" | "zipcode" => "postcode",
            "house" | "flat" | "apartment" | "apt" | "bhawan" => "house",
            other => other,
        })
        .filter(|t| !matches!(*t, "the" | "of" | "at"))
        .collect::<Vec<_>>()
        .join(" ")
}

fn fingerprint(name: &str, phone: &str, line: &str) -> String {
    let canonical = [
        normalize_part(name),
        normalize_part(phone),
        normalize_part(line),
        String::new(),
        String::new(),
        String::new(),
        String::new(),
        "bangladesh".to_string(),
    ]
    .join("|");
    Sha256::digest(canonical.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Token Jaccard over normalised address lines: 1.0 = same tokens.
/// A slight edit (house number fixed, area added, word order) stays
/// high; a different address drops well below the threshold.
fn line_similarity(a: &str, b: &str) -> f64 {
    let ta: std::collections::HashSet<String> = normalize_part(a)
        .split_whitespace()
        .map(str::to_string)
        .collect();
    let tb: std::collections::HashSet<String> = normalize_part(b)
        .split_whitespace()
        .map(str::to_string)
        .collect();
    if ta.is_empty() || tb.is_empty() {
        return 0.0;
    }
    let inter = ta.intersection(&tb).count() as f64;
    let union = ta.union(&tb).count() as f64;
    inter / union
}

/// Slight-edit threshold: at or above this the typed line is the
/// same address corrected, not a new one.
const SLIGHT_EDIT_SIMILARITY: f64 = 0.75;

pub(super) struct ShippingAddressInput {
    /// Saved address the staff picked, when they picked one. Editing
    /// its fields rewrites that row.
    pub address_id: Option<String>,
    pub full_name: String,
    pub phone: String,
    pub line: String,
}

/// Extract the address-book input from the order's shippingAddress
/// object. None when there is no usable line (address optional).
pub(super) fn shipping_input(
    addr: Option<&serde_json::Value>,
    fallback_name: &str,
    fallback_phone: &str,
) -> Option<ShippingAddressInput> {
    let addr = addr?;
    let get = |k: &str| {
        addr.get(k)
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
    };
    let line = get("address")
        .or_else(|| get("addressLine"))
        .or_else(|| get("fullAddress"))?;
    if line.chars().count() < 5 {
        return None;
    }
    Some(ShippingAddressInput {
        address_id: get("addressId"),
        full_name: get("fullName")
            .or_else(|| get("name"))
            .unwrap_or_else(|| fallback_name.trim().to_string()),
        phone: get("phone").unwrap_or_else(|| fallback_phone.trim().to_string()),
        line,
    })
}

/// Save the shipping address against the customer inside the order
/// transaction. Resolution order: picked row -> exact fingerprint ->
/// slight edit of an existing row (same recipient phone or name) ->
/// additional row.
pub(super) async fn save_shipping_address(
    conn: &mut PgConnection,
    tid: &str,
    customer_id: &str,
    input: &ShippingAddressInput,
) -> R<()> {
    // No customer profile row = nothing to attach to; the order
    // itself must never fail over the address book.
    let profile = sqlx::query(
        "SELECT cp.id FROM \"CustomerProfile\" cp \
         WHERE cp.tenant_id = $1::uuid AND cp.id = $2 LIMIT 1",
    )
    .bind(tid)
    .bind(customer_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(internal)?;
    if profile.is_none() {
        return Ok(());
    }
    let hash = fingerprint(&input.full_name, &input.phone, &input.line);
    let rows = sqlx::query(
        "SELECT a.id, a.\"fullName\", a.phone, a.\"addressLine\", a.\"normalizedHash\", \
         a.\"isDefault\" FROM \"CustomerAddress\" a \
         WHERE a.tenant_id = $1::uuid AND a.\"customerProfileId\" = $2 \
         AND a.type::text = 'SHIPPING' \
         ORDER BY a.\"isDefault\" DESC, a.\"updatedAt\" DESC, a.id DESC LIMIT 50",
    )
    .bind(tid)
    .bind(customer_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(internal)?;

    let picked = input.address_id.as_deref().and_then(|id| {
        rows.iter()
            .find(|r| r.get::<String, _>("id") == id)
            .map(|r| r.get::<String, _>("id"))
    });
    let exact = rows
        .iter()
        .find(|r| {
            r.try_get::<Option<String>, _>("normalizedHash")
                .ok()
                .flatten()
                .as_deref()
                == Some(hash.as_str())
        })
        .map(|r| r.get::<String, _>("id"));
    // Slight edit: very similar line for the same recipient (phone
    // or name matches) — a corrected house/road, not a new place.
    // A similar line under a different recipient is delivery to
    // someone else nearby and stays its own row.
    let slight = rows
        .iter()
        .filter(|r| {
            let phone: Option<String> = r.try_get("phone").ok().flatten();
            let name: Option<String> = r.try_get("fullName").ok().flatten();
            let same_recipient = (!input.phone.is_empty()
                && phone.as_deref() == Some(input.phone.as_str()))
                || (!input.full_name.is_empty()
                    && name
                        .as_deref()
                        .is_some_and(|n| n.trim().eq_ignore_ascii_case(input.full_name.trim())));
            same_recipient
                && line_similarity(
                    &input.line,
                    &r.try_get::<Option<String>, _>("addressLine")
                        .ok()
                        .flatten()
                        .unwrap_or_default(),
                ) >= SLIGHT_EDIT_SIMILARITY
        })
        .max_by(|a, b| {
            let sim = |r: &sqlx::postgres::PgRow| {
                line_similarity(
                    &input.line,
                    &r.try_get::<Option<String>, _>("addressLine")
                        .ok()
                        .flatten()
                        .unwrap_or_default(),
                )
            };
            sim(a)
                .partial_cmp(&sim(b))
                .unwrap_or(std::cmp::Ordering::Equal)
        })
        .map(|r| r.get::<String, _>("id"));

    if let Some(id) = picked.or(exact).or(slight) {
        // Rewrite the same row with the corrected fields.
        sqlx::query(
            "UPDATE \"CustomerAddress\" SET \"fullName\" = $3, phone = $4, \
             \"addressLine\" = $5, \"normalizedHash\" = $6, \
             \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
             WHERE tenant_id = $1::uuid AND id = $2",
        )
        .bind(tid)
        .bind(&id)
        .bind(&input.full_name)
        .bind(&input.phone)
        .bind(&input.line)
        .bind(&hash)
        .execute(&mut *conn)
        .await
        .map_err(internal)?;
        return Ok(());
    }

    let has_default = rows.iter().any(|r| {
        r.try_get::<Option<bool>, _>("isDefault")
            .ok()
            .flatten()
            .unwrap_or(false)
    });
    let sql = format!(
        "INSERT INTO \"CustomerAddress\" (tenant_id, id, \"customerProfileId\", \
         type, \"isDefault\", \"fullName\", phone, \"addressLine\", country, \
         \"normalizedHash\", \"createdAt\", \"updatedAt\") \
         VALUES ($1::uuid, $2, $3, 'SHIPPING', {}, $4, $5, $6, 'Bangladesh', $7, \
         (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))",
        if has_default { "false" } else { "true" }
    );
    sqlx::query(&sql)
        .bind(tid)
        .bind(uuid::Uuid::new_v4().to_string())
        .bind(customer_id)
        .bind(&input.full_name)
        .bind(&input.phone)
        .bind(&input.line)
        .bind(&hash)
        .execute(&mut *conn)
        .await
        .map_err(internal)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slight_edit_scores_high_new_address_low() {
        // House number corrected + area word added: same address.
        assert!(
            line_similarity(
                "House 5, Road 7, Mirpur, Dhaka",
                "House 6, Road 7, Mirpur, Dhaka"
            ) >= SLIGHT_EDIT_SIMILARITY
        );
        assert!(
            line_similarity("House 5 Rd 7 Mirpur", "House 5, Road 7, Mirpur, Dhaka")
                >= SLIGHT_EDIT_SIMILARITY
        );
        // A different place entirely.
        assert!(
            line_similarity(
                "House 5, Road 7, Mirpur, Dhaka",
                "Flat 9B, Gulshan Avenue, Dhaka"
            ) < SLIGHT_EDIT_SIMILARITY
        );
    }

    #[test]
    fn fingerprint_matches_collect_aliases() {
        let a = fingerprint("Abdul Karim", "+8801712345678", "House 5, Rd 7");
        let b = fingerprint("abdul karim", "+8801712345678", "house 5 road 7");
        assert_eq!(a, b);
    }
}
