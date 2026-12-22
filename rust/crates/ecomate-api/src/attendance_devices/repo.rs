//! Attendance-device SQL (Node attendance-devices-drizzle.repository.ts
//! and credential-presence repo). Credential column is write-only:
//! never selected, only `hasCredentials` presence boolean in SQL.
use super::dto::{ApiError, CSV_HEADER, EVENT_TYPES};
use ecomate_core::error::HttpError;
use serde_json::Value;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error=%e, "attendance-devices query failed");
    ApiError(HttpError::internal())
}
pub(super) fn is_unique(e: &sqlx::Error) -> bool {
    e.as_database_error()
        .and_then(|d| d.code())
        .map(|c| c == "23505")
        .unwrap_or(false)
}

/// Presence projection (credential-presence DEVICE_PRESENCE_COLUMNS).
pub(super) const DEVICE_JSON: &str = r#"jsonb_build_object(
 'tenantId',d.tenant_id,'id',d.id,'name',d.name,'deviceType',d."deviceType",
 'vendor',d.vendor,'identifier',d.identifier,'location',d.location,
 'connectionMethod',d."connectionMethod",'host',d.host,'port',d.port,
 'enabled',d.enabled,'syncStatus',d."syncStatus"::text,
 'lastSyncAt',(d."lastSyncAt" AT TIME ZONE 'UTC'),'lastSyncError',d."lastSyncError",
 'hasCredentials',(d."credentialsEncrypted" IS NOT NULL AND d."credentialsEncrypted" <> ''),
 'createdById',d."createdById",'createdAt',(d."createdAt" AT TIME ZONE 'UTC'),
 'updatedAt',(d."updatedAt" AT TIME ZONE 'UTC'))"#;
/// listDevices DEVICE_LIST_COLUMNS (no tenantId) + counts appended by caller.
pub(super) const DEVICE_LIST_JSON: &str = r#"jsonb_build_object(
 'id',d.id,'name',d.name,'deviceType',d."deviceType",
 'vendor',d.vendor,'identifier',d.identifier,'location',d.location,
 'connectionMethod',d."connectionMethod",'host',d.host,'port',d.port,
 'enabled',d.enabled,'syncStatus',d."syncStatus"::text,
 'lastSyncAt',(d."lastSyncAt" AT TIME ZONE 'UTC'),'lastSyncError',d."lastSyncError",
 'createdById',d."createdById",'createdAt',(d."createdAt" AT TIME ZONE 'UTC'),
 'updatedAt',(d."updatedAt" AT TIME ZONE 'UTC'),
 'mappingCount',(SELECT count(*)::int FROM "DeviceEmployeeMapping" m
   WHERE m.tenant_id=$1 AND m."deviceId"=d.id),
 'unmappedEventCount',(SELECT count(*)::int FROM "RawAttendanceEvent" e
   WHERE e.tenant_id=$1 AND e."deviceId"=d.id AND e.status::text='UNMAPPED'))"#;
pub(super) const MAPPING_JSON: &str = r#"jsonb_build_object(
 'tenantId',m.tenant_id,'id',m.id,'deviceId',m."deviceId",
 'employeeId',m."employeeId",'deviceEmployeeId',m."deviceEmployeeId",
 'createdAt',(m."createdAt" AT TIME ZONE 'UTC'),
 'updatedAt',(m."updatedAt" AT TIME ZONE 'UTC'))"#;
pub(super) const EVENT_JSON: &str = r#"jsonb_build_object(
 'tenantId',e.tenant_id,'id',e.id,'deviceId',e."deviceId",
 'deviceEmployeeId',e."deviceEmployeeId",'employeeId',e."employeeId",
 'eventType',e."eventType"::text,'occurredAt',(e."occurredAt" AT TIME ZONE 'UTC'),
 'rawPayload',e."rawPayload",'idempotencyKey',e."idempotencyKey",
 'status',e.status::text,'ingestedAt',(e."ingestedAt" AT TIME ZONE 'UTC'))"#;
pub(super) const SETTINGS_JSON: &str = r#"jsonb_build_object(
 'tenantId',s.tenant_id,'id',s.id,'mode',s.mode::text,
 'updatedById',s."updatedById",'createdAt',(s."createdAt" AT TIME ZONE 'UTC'),
 'updatedAt',(s."updatedAt" AT TIME ZONE 'UTC'))"#;

#[derive(Debug, Clone)]
pub(super) struct ParsedEvent {
    pub device_employee_id: String,
    pub event_type: String,
    pub occurred_at: String,
    pub occurred_at_ms: i64,
}

fn parse_single(raw: &Value) -> Option<ParsedEvent> {
    let occurred = raw.get("occurredAt")?;
    let occurred_str = occurred.as_str()?;
    let ms = parse_date_ms(occurred_str)?;
    let dev = raw.get("deviceEmployeeId")?.as_str()?;
    if dev.is_empty() {
        return None;
    }
    let ty = raw.get("eventType")?.as_str()?;
    if !EVENT_TYPES.contains(&ty) {
        return None;
    }
    Some(ParsedEvent {
        device_employee_id: dev.into(),
        event_type: ty.into(),
        occurred_at: occurred_str.into(),
        occurred_at_ms: ms,
    })
}

/// Node parseEvents: JSON {events:[...]} or CSV text.
pub(super) fn parse_events(body: &str, is_csv: bool) -> Result<(Vec<ParsedEvent>, i64), ApiError> {
    if is_csv {
        return parse_csv(body);
    }
    let v: Value = serde_json::from_str(body)
        .map_err(|_| ApiError::bad("Expected JSON body { events: [...] } or CSV text."))?;
    if let Some(text) = v.as_str() {
        return parse_csv(text);
    }
    let Some(events) = v.get("events").and_then(Value::as_array) else {
        return Err(ApiError::bad(
            "Expected JSON body { events: [...] } or CSV text.",
        ));
    };
    let mut out = Vec::new();
    let mut malformed = 0i64;
    for raw in events {
        match parse_single(raw) {
            Some(e) => out.push(e),
            None => malformed += 1,
        }
    }
    Ok((out, malformed))
}
fn parse_csv(text: &str) -> Result<(Vec<ParsedEvent>, i64), ApiError> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut lines = text.split('\n');
    let first = lines.next().unwrap_or("").trim_end_matches('\r');
    if first.trim() != CSV_HEADER {
        return Err(ApiError::bad(format!(
            "CSV must start with header: {CSV_HEADER}"
        )));
    }
    let mut out = Vec::new();
    let mut malformed = 0i64;
    for line in lines {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let cols: Vec<&str> = line.split(',').collect();
        if cols.len() < 3 {
            continue;
        }
        let raw = serde_json::json!({
            "deviceEmployeeId": cols[0], "eventType": cols[1], "occurredAt": cols[2]
        });
        match parse_single(&raw) {
            Some(e) => out.push(e),
            None => malformed += 1,
        }
    }
    Ok((out, malformed))
}

/// Date.parse subset: ISO-8601 date / datetime with optional offset.
/// Returns epoch ms (idempotency key leg).
pub(super) fn parse_date_ms(s: &str) -> Option<i64> {
    let s = s.trim();
    let b = s.as_bytes();
    if b.len() < 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let num = |a: usize, z: usize| -> Option<i64> { s.get(a..z)?.parse().ok() };
    let (y, mo, d) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) {
        return None;
    }
    let days = days_from_civil(y, mo, d);
    if b.len() == 10 {
        return Some(days * 86_400_000);
    }
    if b[10] != b'T' && b[10] != b' ' {
        return None;
    }
    let rest = &s[11..];
    let (h, mi, sec, frac_ms, offset_min) = parse_time(rest)?;
    Some(((days * 24 + h) * 60 + mi - offset_min) * 60_000 + sec * 1000 + frac_ms)
}
fn parse_time(rest: &str) -> Option<(i64, i64, i64, i64, i64)> {
    let b = rest.as_bytes();
    if b.len() < 5 || b[2] != b':' {
        return None;
    }
    let h: i64 = rest.get(0..2)?.parse().ok()?;
    let mi: i64 = rest.get(3..5)?.parse().ok()?;
    if h > 23 || mi > 59 {
        return None;
    }
    let mut i = 5;
    let mut sec = 0i64;
    let mut frac_ms = 0i64;
    if b.get(i) == Some(&b':') {
        sec = rest.get(i + 1..i + 3)?.parse().ok()?;
        if sec > 60 {
            return None;
        }
        i += 3;
        if b.get(i) == Some(&b'.') {
            let start = i + 1;
            let mut end = start;
            while end < b.len() && b[end].is_ascii_digit() {
                end += 1;
            }
            if end == start {
                return None;
            }
            let frac = &rest[start..end];
            let mut padded = frac.to_string();
            while padded.len() < 3 {
                padded.push('0');
            }
            frac_ms = padded[..3].parse().ok()?;
            i = end;
        }
    }
    let tz = &rest[i..];
    let offset_min = if tz.is_empty() || tz == "Z" || tz == "z" {
        0
    } else {
        let sign = match tz.as_bytes().first() {
            Some(b'+') => 1,
            Some(b'-') => -1,
            _ => return None,
        };
        let body = &tz[1..];
        let (oh, om) = if let Some((a, c)) = body.split_once(':') {
            (a.parse::<i64>().ok()?, c.parse::<i64>().ok()?)
        } else if body.len() == 4 {
            (body[..2].parse().ok()?, body[2..].parse().ok()?)
        } else if body.len() == 2 {
            (body.parse().ok()?, 0)
        } else {
            return None;
        };
        if oh > 23 || om > 59 {
            return None;
        }
        sign * (oh * 60 + om)
    };
    Some((h, mi, sec, frac_ms, offset_min))
}
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    #[test]
    fn dates() {
        assert_eq!(parse_date_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_date_ms("1970-01-01"), Some(0));
        assert_eq!(
            parse_date_ms("2026-12-22T08:52:26.123+06:00"),
            parse_date_ms("2026-12-22T02:52:26.123Z")
        );
        assert_eq!(parse_date_ms("not-a-date"), None);
        assert_eq!(parse_date_ms("2026-13-01T00:00:00Z"), None);
    }
    #[test]
    fn csv_and_json() {
        let (ev, bad) = parse_events(
            "deviceEmployeeId,eventType,occurredAt\nE1,CHECK_IN,2026-12-22T02:00:00Z\nE2,BOGUS,2026-12-22T02:00:00Z\n",
            true,
        )
        .unwrap();
        assert_eq!((ev.len(), bad), (1, 1));
        assert!(parse_events("nope", true).is_err());
        let (ev, bad) = parse_events(
            r#"{"events":[{"deviceEmployeeId":"E1","eventType":"PUNCH","occurredAt":"2026-12-22T02:00:00Z"},{}]}"#,
            false,
        )
        .unwrap();
        assert_eq!((ev.len(), bad), (1, 1));
        assert!(parse_events(r#"{"nope":[]}"#, false).is_err());
    }
}
