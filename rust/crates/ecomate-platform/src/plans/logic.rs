//! Plans write pure logic: ISO dates, pricing resolution,
//! E2 rate-change notice, G9 PAYG guard (Node plans.service).

use std::str::FromStr;

use rust_decimal::Decimal;
use serde_json::{Value, json};

use super::dto::{VersionInput, bad};
use super::pricing::{
    billing_cycle_to_interval, build_pricing, decimal_of, fmt_amount, interval_to_billing_cycle,
    metering_rate, parse_pricing,
};
use super::pricing_validate::validate_pricing;
use crate::error::ApiError;

/// ISO-8601 date/datetime -> unix ms (Node new Date for
/// IsDateString inputs; date-only = UTC midnight).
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
    // Days from civil (Howard Hinnant).
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    let mut ms = days * 86_400_000;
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

pub(super) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
pub(super) fn iso_of_ms(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let frac = ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let tod = secs.rem_euclid(86_400);
    // Civil from days (Howard Hinnant).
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
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{frac:03}Z",
        tod / 3600,
        (tod % 3600) / 60,
        tod % 60
    )
}

pub(super) struct Resolved {
    pub pricing: Value,
    pub price: Decimal,
    pub currency: String,
    pub interval: String,
    pub interval_days: Option<i64>,
}

/// Node resolvePricingForWrite.
pub(super) fn resolve_pricing(
    dto: &VersionInput,
    previous: Option<&Value>,
) -> Result<Resolved, ApiError> {
    let currency = dto
        .currency
        .clone()
        .or_else(|| {
            previous
                .and_then(|p| p.get("currency"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| "BDT".to_string());
    let prev_interval = previous
        .and_then(|p| p.get("interval"))
        .and_then(Value::as_str)
        .filter(|i| *i != "ONE_TIME");
    let fallback_interval = dto
        .interval
        .clone()
        .or_else(|| prev_interval.map(str::to_string))
        .unwrap_or_else(|| "MONTHLY".to_string());
    let fallback_days = dto.interval_days.or_else(|| {
        previous
            .and_then(|p| p.get("intervalDays"))
            .and_then(Value::as_i64)
    });
    if let Some(pricing) = &dto.pricing {
        let errors = validate_pricing(pricing);
        if !errors.is_empty() {
            return Err(bad(format!(
                "Invalid pricing document: {}",
                errors.join("; ")
            )));
        }
        let cycle = pricing.get("billingCycle").and_then(Value::as_str);
        let (mut interval, mut interval_days) = (fallback_interval, fallback_days);
        if let Some(cycle) = cycle {
            let (mapped, mapped_days) = billing_cycle_to_interval(cycle);
            if dto.interval.as_deref().is_some_and(|i| i != mapped)
                || (mapped == "CUSTOM"
                    && dto.interval_days.is_some()
                    && dto.interval_days != mapped_days)
            {
                return Err(bad(format!(
                    "pricing.billingCycle {cycle} conflicts with the supplied interval"
                )));
            }
            interval = mapped.to_string();
            interval_days = mapped_days;
        }
        let price = pricing
            .get("baseFee")
            .and_then(|b| b.get("amount"))
            .and_then(decimal_of)
            .unwrap_or(dto.price);
        let pricing = build_pricing(Some(pricing), price, &currency, &interval, interval_days);
        return Ok(Resolved {
            pricing,
            price,
            currency,
            interval,
            interval_days,
        });
    }
    if let Some(previous) = previous {
        let mut inherited = parse_pricing(previous.get("pricing"));
        inherited["baseFee"] = json!({
            "amount": serde_json::Number::from_str(&dto.price.normalize().to_string())
                .map(Value::Number).unwrap_or(json!(0)),
            "currency": currency,
        });
        if inherited.get("billingCycle").is_none() {
            inherited["billingCycle"] =
                json!(interval_to_billing_cycle(&fallback_interval, fallback_days));
        }
        return Ok(Resolved {
            pricing: inherited,
            price: dto.price,
            currency,
            interval: fallback_interval,
            interval_days: fallback_days,
        });
    }
    let pricing = build_pricing(
        None,
        dto.price,
        &currency,
        &fallback_interval,
        fallback_days,
    );
    Ok(Resolved {
        pricing,
        price: dto.price,
        currency,
        interval: fallback_interval,
        interval_days: fallback_days,
    })
}

/// Node assertRateChangeNotice (E2). Returns effective ms if set.
pub(super) fn rate_change_notice(
    latest: Option<&Value>,
    resolved: &Resolved,
    effective_from: Option<&str>,
) -> Result<Option<i64>, ApiError> {
    let Some(latest) = latest else {
        return Ok(None);
    };
    let old_doc = parse_pricing(latest.get("pricing"));
    let old_rate = metering_rate(&old_doc);
    let new_rate = metering_rate(&resolved.pricing);
    let old_price = latest.get("price").and_then(|p| match p {
        Value::String(s) => Decimal::from_str(s).ok(),
        other => decimal_of(other),
    });
    let price_changed = old_price.is_some_and(|p| p != resolved.price);
    if !price_changed && old_rate == new_rate {
        return Ok(None);
    }
    let Some(effective_from) = effective_from else {
        return Err(bad(
            "This version changes the price or rate — set an effective date at least 30 days out, on a month boundary (E2 rate-change notice)",
        ));
    };
    let Some(effective) = parse_iso_ms(effective_from) else {
        return Err(bad("effectiveFrom must be a valid date"));
    };
    if effective < now_ms() + 30 * 86_400_000 {
        return Err(bad(
            "Rate changes need 30 days' notice (E2) — the effective date is too soon",
        ));
    }
    // Dhaka month boundary: 00:00 on the 1st (UTC+6; ms ignored,
    // Node checks date/hours/min/sec only).
    let dhaka = effective + 6 * 3_600_000;
    let tod = dhaka.rem_euclid(86_400_000);
    let day = iso_of_ms(dhaka)[8..10].parse::<i64>().unwrap_or(0);
    if day != 1 || tod / 1000 != 0 {
        return Err(bad(
            "Rate changes take effect at a month boundary (E2) — the effective date must be 00:00 on the 1st of a month (Asia/Dhaka)",
        ));
    }
    Ok(Some(effective))
}

/// Node assertPaygSafeRate (G9), exact Decimal compare.
pub(super) fn payg_check(
    slug: &str,
    rate: Option<Decimal>,
    rates: &[(String, Option<Value>)],
) -> Result<(), ApiError> {
    let Some(rate) = rate else { return Ok(()) };
    let parsed: Vec<(&str, Option<Decimal>)> = rates
        .iter()
        .map(|(s, pricing)| {
            let doc = parse_pricing(pricing.as_ref());
            (s.as_str(), metering_rate(&doc))
        })
        .collect();
    if slug == "payg" {
        let max_other = parsed
            .iter()
            .filter(|(s, r)| *s != "payg" && r.is_some())
            .filter_map(|(_, r)| *r)
            .max()
            .unwrap_or(Decimal::ZERO);
        if rate <= max_other {
            return Err(bad(format!(
                "PAYG per-order rate ৳{} must be higher than every other plan's rate (highest ৳{}) — PAYG is 100% safe pricing (G9)",
                fmt_amount(rate),
                fmt_amount(max_other)
            )));
        }
        return Ok(());
    }
    if let Some((_, Some(payg_rate))) = parsed.iter().find(|(s, _)| *s == "payg")
        && rate >= *payg_rate
    {
        return Err(bad(format!(
            "Per-order rate ৳{} must stay below the PAYG rate ৳{} — PAYG is priced higher than every plan (G9)",
            fmt_amount(rate),
            fmt_amount(*payg_rate)
        )));
    }
    Ok(())
}
