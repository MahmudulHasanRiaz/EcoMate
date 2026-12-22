//! Channel-entities SQL (Node channel-entities-drizzle.repository.ts
//! and service shaping helpers). Money ::text to Number() in
//! handlers; tenant_id bound as Uuid everywhere.
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error=%e, "channel-entities query failed");
    ApiError(HttpError::internal())
}

pub(super) const ENTITY_JSON: &str = r#"jsonb_build_object(
 'tenantId',e.tenant_id,'id',e.id,'channel',e.channel,'platform',e.platform,
 'name',e.name,'username',e.username,'link',e.link,'phone',e.phone,
 'address',e.address,'note',e.note,'logoUrl',e."logoUrl",'icon',e.icon,
 'isActive',e."isActive",'sortOrder',e."sortOrder",
 'createdAt',(e."createdAt" AT TIME ZONE 'UTC'),'updatedAt',(e."updatedAt" AT TIME ZONE 'UTC'))"#;
pub(super) const WAREHOUSE_JSON: &str = r#"jsonb_build_object(
 'tenantId',w.tenant_id,'id',w.id,'name',w.name,'slug',w.slug,'type',w.type::text,
 'address',w.address,'city',w.city,'country',w.country,'phone',w.phone,
 'email',w.email,'logoUrl',w."logoUrl",'hours',w.hours,'isActive',w."isActive",
 'createdAt',(w."createdAt" AT TIME ZONE 'UTC'),'updatedAt',(w."updatedAt" AT TIME ZONE 'UTC'))"#;
pub(super) const TERMINAL_JSON: &str = r#"jsonb_build_object(
 'tenantId',t.tenant_id,'id',t.id,'showroomId',t."showroomId",'name',t.name,
 'device',t.device,'printer',t.printer,'cashDrawer',t."cashDrawer",
 'barcodeScanner',t."barcodeScanner",'cardMachine',t."cardMachine",
 'offlineSelling',t."offlineSelling",'shift',t.shift,'isActive',t."isActive",
 'lastSeenAt',(t."lastSeenAt" AT TIME ZONE 'UTC'),'offlineQueueCount',t."offlineQueueCount",
 'createdAt',(t."createdAt" AT TIME ZONE 'UTC'),'updatedAt',(t."updatedAt" AT TIME ZONE 'UTC'))"#;
pub(super) const USER_JSON: &str = r#"jsonb_build_object(
 'id',u.id,'firstName',u."firstName",'lastName',u."lastName",'email',u.email,
 'betterAuthUserId',u."betterAuthUserId")"#;
pub(super) const STAFF_JSON: &str = r#"jsonb_build_object(
 'tenantId',s.tenant_id,'id',s.id,'showroomId',s."showroomId",'userId',s."userId",
 'roles',s.roles,'createdAt',(s."createdAt" AT TIME ZONE 'UTC'),
 'updatedAt',(s."updatedAt" AT TIME ZONE 'UTC'))"#;

pub(super) async fn must_entity(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
    lock: bool,
) -> Result<Value, ApiError> {
    let sql = format!(
        r#"SELECT {ENTITY_JSON} AS j FROM "SalesChannelEntity" e WHERE e.tenant_id=$1 AND e.id=$2{}"#,
        if lock { " FOR UPDATE" } else { "" }
    );
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    r.map(|x| x.0)
        .ok_or_else(|| ApiError::not_found("Channel entity not found"))
}
pub(super) async fn must_showroom(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
    lock: bool,
) -> Result<Value, ApiError> {
    let sql = format!(
        r#"SELECT {WAREHOUSE_JSON} AS j FROM "Warehouse" w WHERE w.tenant_id=$1 AND w.id=$2 AND w.type::text='showroom'{}"#,
        if lock { " FOR UPDATE" } else { "" }
    );
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    r.map(|x| x.0)
        .ok_or_else(|| ApiError::not_found("Showroom not found"))
}
pub(super) async fn must_terminal(
    conn: &mut PgConnection,
    t: Uuid,
    showroom: &str,
    id: &str,
    lock: bool,
) -> Result<Value, ApiError> {
    let sql = format!(
        r#"SELECT {TERMINAL_JSON} AS j FROM "PosTerminal" t WHERE t.tenant_id=$1 AND t.id=$2 AND t."showroomId"=$3{}"#,
        if lock { " FOR UPDATE" } else { "" }
    );
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .bind(showroom)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    r.map(|x| x.0)
        .ok_or_else(|| ApiError::not_found("Terminal not found"))
}

/// Node ensureDefaultPhoneEntity (fail-soft at call site).
pub(super) async fn ensure_default_phone(conn: &mut PgConnection, t: Uuid) -> Result<(), ApiError> {
    let ex: Option<(String,)> = sqlx::query_as(
        r#"SELECT e.id FROM "SalesChannelEntity" e WHERE e.tenant_id=$1 AND e.channel='PHONE_CALL' LIMIT 1"#,
    )
    .bind(t)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if ex.is_some() {
        return Ok(());
    }
    let setting: Option<(Value,)> = sqlx::query_as(
        r#"SELECT s.value FROM "SystemSetting" s WHERE s.tenant_id=$1 AND s.key='store_phone' LIMIT 1"#,
    )
    .bind(t)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let phone = setting
        .and_then(|r| r.0.as_str().map(|s| s.trim().to_string()))
        .unwrap_or_default();
    if phone.is_empty() {
        return Ok(());
    }
    sqlx::query(
        r#"INSERT INTO "SalesChannelEntity" AS e (tenant_id,id,channel,platform,name,username,link,phone,address,note,"logoUrl",icon,"isActive","sortOrder","createdAt","updatedAt")
           VALUES ($1,$2,'PHONE_CALL',NULL,'Phone Call',NULL,NULL,$3,NULL,NULL,NULL,NULL,true,0,(now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))"#,
    )
    .bind(t)
    .bind(Uuid::new_v4().to_string())
    .bind(phone)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

pub(super) fn slugify(name: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for c in name.trim().to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            if dash && !out.is_empty() {
                out.push('-');
            }
            dash = false;
            out.push(c);
        } else {
            dash = true;
        }
    }
    if out.is_empty() {
        "showroom".into()
    } else {
        out
    }
}

const DHAKA_OFFSET_SEC: i64 = 6 * 3600;
pub(super) fn now_sec() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp()
}
/// Node startOfDhakaDay instant (epoch sec).
pub(super) fn start_of_dhaka_day_sec(now: i64) -> i64 {
    ((now + DHAKA_OFFSET_SEC).div_euclid(86_400)) * 86_400 - DHAKA_OFFSET_SEC
}
pub(super) fn dhaka_minutes(now: i64) -> i64 {
    ((now + DHAKA_OFFSET_SEC).rem_euclid(86_400)) / 60
}
/// Civil (y,m,d) from days since epoch (Hinnant).
pub(super) fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}
pub(super) fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let yy = if m <= 2 { y - 1 } else { y };
    let era = yy.div_euclid(400);
    let yoe = yy.rem_euclid(400);
    let mp = if m > 2 { m - 3 } else { m + 9 } as i64;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}
/// Node dhakaDateString(instant).
pub(super) fn dhaka_date_string(epoch_sec: i64) -> String {
    let days = (epoch_sec + DHAKA_OFFSET_SEC).div_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}")
}
/// Node dhakaDayRange(date).start for YYYY-MM-DD; None if unparseable.
pub(super) fn dhaka_day_start(date: &str) -> Option<i64> {
    let mut it = date.split('-');
    let y: i64 = it.next()?.parse().ok()?;
    let m: u32 = it.next()?.parse().ok()?;
    let d: u32 = it.next()?.parse().ok()?;
    if it.next().is_some() || !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    Some(days_from_civil(y, m, d) * 86_400 - DHAKA_OFFSET_SEC)
}
pub(super) fn rfc3339(epoch_sec: i64) -> String {
    time::OffsetDateTime::from_unix_timestamp(epoch_sec)
        .ok()
        .and_then(|t| {
            t.format(&time::format_description::well_known::Rfc3339)
                .ok()
        })
        .unwrap_or_default()
}
/// en-GB Asia/Dhaka "DD/MM/YYYY, HH:MM:SS" (Node toLocaleString).
pub(super) fn dhaka_locale(epoch_sec: i64) -> String {
    let shifted = epoch_sec + DHAKA_OFFSET_SEC;
    let days = shifted.div_euclid(86_400);
    let secs = shifted.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{d:02}/{m:02}/{y:04}, {:02}:{:02}:{:02}",
        secs / 3600,
        (secs % 3600) / 60,
        secs % 60
    )
}

/// Node isOpenNowHours (now = Dhaka minutes-of-day, injected).
pub(super) fn is_open_now(hours: Option<&str>, now_min: i64) -> bool {
    let Some(hours) = hours.filter(|h| !h.is_empty()) else {
        return true;
    };
    // Parse "H[:MM][AM|PM] - H[:MM][AM|PM]" (also en/em dash).
    let norm = hours.replace(['\u{2013}', '\u{2014}'], "-");
    let Some((a, b)) = norm.split_once('-') else {
        return true;
    };
    let parse_side = |s: &str| -> Option<(i64, i64, Option<bool>)> {
        // (hour, minute, is_pm)
        let s = s.trim().to_uppercase();
        let (s, ap) = if let Some(x) = s.strip_suffix("AM") {
            (x.trim().to_string(), Some(false))
        } else if let Some(x) = s.strip_suffix("PM") {
            (x.trim().to_string(), Some(true))
        } else {
            (s, None)
        };
        // Leading number[:mm]; trailing junk after range is ignored
        // by Node regex only if the whole match still parses — here
        // require the side to be exactly time-shaped.
        let (h, mm) = match s.split_once(':') {
            Some((h, m)) => (h.trim(), m.trim()),
            None => (s.as_str(), "00"),
        };
        if h.is_empty() || h.len() > 2 || !h.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        if mm.len() != 2 || !mm.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        Some((h.parse().ok()?, mm.parse().ok()?, ap))
    };
    // Node regex searches anywhere; sides may carry extra words.
    // Extract the last time-like token of `a` and first of `b`.
    let extract = |s: &str, last: bool| -> Option<(i64, i64, Option<bool>)> {
        let toks: Vec<&str> = s.split_whitespace().collect();
        // Joined pairs ("9 AM") must beat bare singles ("9" would
        // lose the meridiem); within each class, position order.
        let pairs: Vec<String> = (0..toks.len().saturating_sub(1))
            .map(|i| format!("{} {}", toks[i], toks[i + 1]))
            .collect();
        let singles: Vec<String> = toks.iter().map(|t| t.to_string()).collect();
        for cands in [&pairs, &singles] {
            let found = if last {
                cands.iter().rev().find_map(|c| parse_side(c))
            } else {
                cands.iter().find_map(|c| parse_side(c))
            };
            if found.is_some() {
                return found;
            }
        }
        None
    };
    let (Some((h1, m1, ap1)), Some((h2, m2, ap2))) = (extract(a, true), extract(b, false)) else {
        return true;
    };
    let flip = |pm: bool| !pm;
    let start_ap = ap1.or_else(|| {
        ap2.and_then(|pm| {
            if h1 <= 12 {
                Some(if h1 % 12 < h2 % 12 { pm } else { flip(pm) })
            } else {
                None
            }
        })
    });
    let end_ap = ap2.or_else(|| {
        ap1.and_then(|pm| {
            if h2 <= 12 {
                Some(if h2 % 12 > h1 % 12 { pm } else { flip(pm) })
            } else {
                None
            }
        })
    });
    let to_min = |h: i64, mm: i64, ap: Option<bool>| -> Option<i64> {
        if mm > 59 {
            return None;
        }
        if let Some(pm) = ap {
            if !(1..=12).contains(&h) {
                return None;
            }
            return Some(((h % 12) + if pm { 12 } else { 0 }) * 60 + mm);
        }
        if h > 24 || (h == 24 && mm > 0) {
            return None;
        }
        Some((h % 24) * 60 + mm)
    };
    let (Some(from), Some(to)) = (to_min(h1, m1, start_ap), to_min(h2, m2, end_ap)) else {
        return true;
    };
    if from == to {
        return true;
    }
    if to > from {
        now_min >= from && now_min < to
    } else {
        now_min >= from || now_min < to
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    #[test]
    fn slug_and_hours() {
        assert_eq!(slugify(" Dhaka  Showroom! "), "dhaka-showroom");
        assert_eq!(slugify("!!!"), "showroom");
        assert!(is_open_now(None, 0));
        assert!(is_open_now(Some("9 AM - 9 PM"), 12 * 60));
        assert!(!is_open_now(Some("9 AM - 9 PM"), 22 * 60));
        assert!(is_open_now(Some("9-5 PM"), 10 * 60));
        assert!(!is_open_now(Some("9-5 PM"), 18 * 60));
        assert!(is_open_now(Some("8 PM - 2 AM"), 60));
        assert!(!is_open_now(Some("8 PM - 2 AM"), 12 * 60));
        assert!(is_open_now(Some("09:00-21:00"), 9 * 60));
        assert!(is_open_now(Some("garbage"), 0));
    }
    #[test]
    fn dhaka_dates() {
        // 2026-12-22T00:31:30+06 = 2026-12-21T18:31:30Z.
        let now = 1_797_877_890_i64;
        assert_eq!(dhaka_date_string(now), "2026-12-22");
        assert_eq!(
            dhaka_day_start("2026-12-22"),
            Some(start_of_dhaka_day_sec(now))
        );
        assert_eq!(dhaka_locale(now), "22/12/2026, 00:31:30");
    }
}
