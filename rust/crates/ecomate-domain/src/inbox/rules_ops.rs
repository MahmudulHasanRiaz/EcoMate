//! Conversation ops, list plan, presence and collect rules
//! (Node `inbox.service.ts` / `inbox-events.service.ts`).

use serde_json::{Value, json};

use super::errors::InboxRuleError;
use super::model::{
    AUTO_REPLY_COOLDOWN_MS, Channel, ConversationStatus, Direction, ResponseTimeStats,
    VIEWER_LOCK_TTL_MS,
};

type RuleResult<T> = Result<T, InboxRuleError>;

fn bad(message: impl Into<String>) -> InboxRuleError {
    InboxRuleError::bad_request(message)
}

// ── Conversation update / bulk / handover ───────────────────────────

/// Node `updateConversation`: at least one leg must be present.
/// `assigned_present` distinguishes omit from explicit null.
pub fn validate_conversation_update(
    assigned_present: bool,
    status: Option<ConversationStatus>,
    mark_read: Option<bool>,
) -> RuleResult<()> {
    if !assigned_present && status.is_none() && mark_read.is_none() {
        return Err(bad("Provide assignedToUserId, status, or markRead"));
    }
    Ok(())
}

/// Deduped bulk ids (Node: Set + filter Boolean, cap 100).
pub fn clean_bulk_ids(ids: &[String]) -> RuleResult<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for id in ids {
        if !id.is_empty() && !out.contains(id) {
            out.push(id.clone());
        }
    }
    if out.is_empty() {
        return Err(bad("ids must not be empty"));
    }
    if out.len() > 100 {
        return Err(bad("At most 100 conversations per bulk action"));
    }
    Ok(out)
}

/// Node `handoverConversation` shape guards. Returns
/// `(wants_provider, wants_assign)`.
pub fn validate_handover(
    channel: Channel,
    action_present: bool,
    target_app_present: bool,
    assigned_present: bool,
    provider_available: bool,
) -> RuleResult<(bool, bool)> {
    let wants_provider = action_present || target_app_present;
    if !wants_provider && !assigned_present {
        return Err(bad(
            "Provide action/targetAppId for provider handover, or assignedToUserId for internal handover",
        ));
    }
    if wants_provider {
        if channel == Channel::Website {
            return Err(bad(
                "Thread-control handover is not supported on website live chat; use assignedToUserId for internal handover.",
            ));
        }
        if !provider_available {
            return Err(bad(format!(
                "Thread-control handover is not available for {} yet.",
                channel.as_str()
            )));
        }
    }
    Ok((wants_provider, assigned_present))
}

/// Node `startConversation` phone normalisation: BD local 01… ->
/// 880…, then BD mobile or generic international digits.
pub fn normalize_start_phone(phone: &str) -> RuleResult<String> {
    let folded = ecomate_core::phone::fold_bangla_digits(phone);
    let mut digits: String = folded.chars().filter(char::is_ascii_digit).collect();
    if digits.starts_with("01") {
        digits = format!("880{}", &digits[1..]);
    }
    let bd = digits.len() == 13
        && digits.starts_with("8801")
        && digits.as_bytes()[4] >= b'3'
        && digits.as_bytes()[4] <= b'9';
    let intl = (8..=15).contains(&digits.len()) && !digits.starts_with('0');
    if bd || intl {
        Ok(digits)
    } else {
        Err(bad("Enter a valid phone number, e.g. 01XXXXXXXXX"))
    }
}

// ── Saved replies / auto-reply rules ────────────────────────────────

/// Node `cleanKeywords`: trim, lowercase, dedupe, drop empty.
pub fn clean_keywords(keywords: Option<&[String]>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for k in keywords.unwrap_or(&[]) {
        let k = k.trim().to_lowercase();
        if !k.is_empty() && !out.contains(&k) {
            out.push(k);
        }
    }
    out
}

/// Enabled auto-reply rule needs a keyword (create + update merged).
pub fn validate_auto_reply(enabled: bool, keywords: &[String]) -> RuleResult<()> {
    if enabled && keywords.is_empty() {
        return Err(bad(
            "An enabled auto-reply rule needs at least one trigger keyword",
        ));
    }
    Ok(())
}

/// First enabled rule (oldest first, caller orders) whose channel
/// matches (None = all) and whose keyword appears in the body.
pub fn match_auto_reply<'a>(
    rules: &'a [(String, Option<Channel>, Vec<String>)],
    channel: Channel,
    body: &str,
) -> Option<&'a str> {
    let text = body.trim().to_lowercase();
    if text.is_empty() {
        return None;
    }
    rules
        .iter()
        .filter(|(_, rule_channel, _)| rule_channel.is_none_or(|c| c == channel))
        .find(|(_, _, keywords)| {
            keywords.iter().any(|k| {
                let needle = k.trim().to_lowercase();
                !needle.is_empty() && text.contains(&needle)
            })
        })
        .map(|(id, _, _)| id.as_str())
}

/// 60s per-conversation auto-reply cooldown (keyword ping-pong stop).
pub fn auto_reply_cooling_down(last_auto_reply_at_ms: Option<i64>, now_ms: i64) -> bool {
    last_auto_reply_at_ms.is_some_and(|at| now_ms - at < AUTO_REPLY_COOLDOWN_MS)
}

// ── List plan / cursor / waiting ────────────────────────────────────

/// Conversation list sort (Node allowlist).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ListSort {
    /// `updatedAt` desc.
    Newest,
    /// `createdAt` asc.
    Oldest,
    /// Unread first.
    Unread,
    /// Longest waiting first.
    Waiting,
}

impl ListSort {
    /// Parse query value (case-insensitive, default newest).
    pub fn parse(value: Option<&str>) -> RuleResult<ListSort> {
        match value.unwrap_or("newest").to_lowercase().as_str() {
            "newest" => Ok(ListSort::Newest),
            "oldest" => Ok(ListSort::Oldest),
            "unread" => Ok(ListSort::Unread),
            "waiting" => Ok(ListSort::Waiting),
            _ => Err(bad("sort must be newest, oldest, unread or waiting")),
        }
    }

    /// Wire value stored in cursors.
    pub fn as_str(self) -> &'static str {
        match self {
            ListSort::Newest => "newest",
            ListSort::Oldest => "oldest",
            ListSort::Unread => "unread",
            ListSort::Waiting => "waiting",
        }
    }
}

/// Work-queue filter derived from `queue=` (Node plan mapping).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueueFilter {
    /// No queue constraint.
    All,
    /// unreadCount > 0.
    Unread,
    /// Unassigned + OPEN/PENDING.
    Unassigned,
    /// Assigned to caller + OPEN/PENDING.
    Mine,
    /// OPEN/PENDING + unread > 0.
    Waiting,
    /// Fixed status.
    Status(ConversationStatus),
}

/// Node queue validation (case-insensitive).
pub fn parse_queue(value: Option<&str>, has_user: bool) -> RuleResult<QueueFilter> {
    let Some(raw) = value.filter(|v| !v.is_empty()) else {
        return Ok(QueueFilter::All);
    };
    match raw.to_lowercase().as_str() {
        "all" => Ok(QueueFilter::All),
        "unread" => Ok(QueueFilter::Unread),
        "unassigned" => Ok(QueueFilter::Unassigned),
        "waiting" => Ok(QueueFilter::Waiting),
        "open" => Ok(QueueFilter::Status(ConversationStatus::Open)),
        "pending" => Ok(QueueFilter::Status(ConversationStatus::Pending)),
        "resolved" => Ok(QueueFilter::Status(ConversationStatus::Resolved)),
        "mine" => {
            if has_user {
                Ok(QueueFilter::Mine)
            } else {
                Err(bad("queue=mine needs a signed-in user"))
            }
        }
        _ => Err(bad(
            "queue must be one of all, unread, unassigned, mine, waiting, open, pending, resolved",
        )),
    }
}

/// Node `unread=` validation: true/1 -> gt0, false/0 -> zero.
pub fn parse_unread(value: Option<&str>) -> RuleResult<Option<bool>> {
    match value {
        None | Some("") => Ok(None),
        Some("true" | "1") => Ok(Some(true)),
        Some("false" | "0") => Ok(Some(false)),
        Some(_) => Err(bad("unread must be true or false")),
    }
}

/// Base64url without padding (Node Buffer `base64url`).
pub fn base64url_encode(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        out.push(TABLE[(n >> 18) as usize & 63] as char);
        out.push(TABLE[(n >> 12) as usize & 63] as char);
        if chunk.len() > 1 {
            out.push(TABLE[(n >> 6) as usize & 63] as char);
        }
        if chunk.len() > 2 {
            out.push(TABLE[n as usize & 63] as char);
        }
    }
    out
}

/// Base64url decode (padding optional, as Node accepts).
pub fn base64url_decode(s: &str) -> Option<Vec<u8>> {
    fn val(c: u8) -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some(u32::from(c - b'A')),
            b'a'..=b'z' => Some(u32::from(c - b'a') + 26),
            b'0'..=b'9' => Some(u32::from(c - b'0') + 52),
            b'-' => Some(62),
            b'_' => Some(63),
            _ => None,
        }
    }
    let bytes: Vec<u8> = s.bytes().filter(|b| *b != b'=').collect();
    if bytes.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::new();
    for chunk in bytes.chunks(4) {
        let mut n: u32 = 0;
        for (i, c) in chunk.iter().enumerate() {
            n |= val(*c)? << (18 - 6 * i);
        }
        out.push((n >> 16) as u8);
        if chunk.len() > 2 {
            out.push((n >> 8) as u8);
        }
        if chunk.len() > 3 {
            out.push(n as u8);
        }
    }
    Some(out)
}

/// Decoded list cursor (Node `{sort,u,id,unreadCount}` base64url JSON).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListCursor {
    /// Sort the cursor was minted under.
    pub sort: Option<String>,
    /// ISO timestamp of the last row.
    pub at_iso: String,
    /// Last row id.
    pub id: String,
    /// Last row unread count.
    pub unread_count: i64,
}

/// Node `encodeCursor`.
pub fn encode_cursor(sort: ListSort, at_iso: &str, id: &str, unread_count: i64) -> String {
    let payload = json!({
        "sort": sort.as_str(), "u": at_iso, "id": id,
        "unreadCount": unread_count,
    });
    base64url_encode(payload.to_string().as_bytes())
}

/// Node `decodeCursor`: any malformation is `Invalid cursor`.
pub fn decode_cursor(cursor: &str) -> RuleResult<ListCursor> {
    let parsed: Value = base64url_decode(cursor)
        .and_then(|b| serde_json::from_slice(&b).ok())
        .ok_or_else(|| bad("Invalid cursor"))?;
    let id = parsed
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let at = parsed
        .get("u")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    match (id, at) {
        (Some(id), Some(at)) => Ok(ListCursor {
            sort: parsed
                .get("sort")
                .and_then(Value::as_str)
                .map(str::to_string),
            at_iso: at.to_string(),
            id: id.to_string(),
            unread_count: parsed
                .get("unreadCount")
                .and_then(Value::as_i64)
                .unwrap_or(0),
        }),
        _ => Err(bad("Invalid cursor")),
    }
}

/// Waiting minutes + operational priority, canonical model
/// (pre-AI gate): `waiting_since_ms` is the first unreplied
/// customer inbound (no later human_agent outbound), computed
/// in SQL with the same predicate as overview/staff waiting —
/// unreadCount/lastMessageAt are NOT inputs (a bot reply or a
/// read receipt must not clear/restart the human queue).
/// Returns `(waiting_minutes, priority)`.
pub fn waiting_priority(
    status: ConversationStatus,
    waiting_since_ms: Option<i64>,
    assigned: bool,
    now_ms: i64,
) -> (Option<i64>, &'static str) {
    let minutes = if status != ConversationStatus::Resolved {
        waiting_since_ms.map(|at| ((now_ms - at) / 60_000).max(0))
    } else {
        None
    };
    let priority = match minutes {
        Some(m) if m >= 60 => "urgent",
        Some(m) if m >= 15 || !assigned => "high",
        _ => "normal",
    };
    (minutes, priority)
}

/// Node `responseTimeStats`: customer message -> first staff reply;
/// a second inbound while waiting does not restart the clock;
/// internal notes never count. Input `(direction, at_ms)` any order.
pub fn response_time_stats(
    messages: &[(Direction, i64)],
    now_ms: i64,
) -> Option<ResponseTimeStats> {
    let mut sorted: Vec<(Direction, i64)> = messages.to_vec();
    sorted.sort_by_key(|(_, at)| *at);
    let mut latencies: Vec<i64> = Vec::new();
    let mut waiting_since: Option<i64> = None;
    for (direction, at) in sorted {
        match direction {
            Direction::Inbound => {
                if waiting_since.is_none() {
                    waiting_since = Some(at);
                }
            }
            Direction::Outbound => {
                if let Some(since) = waiting_since.take() {
                    latencies.push((at - since).max(0));
                }
            }
            Direction::InternalNote => {}
        }
    }
    if latencies.is_empty() {
        // Pending-only conversation still reports its wait
        // (first unreplied inbound); count 0, no latency yet.
        return waiting_since.map(|since| ResponseTimeStats {
            count: 0,
            average_ms: 0,
            fastest_ms: 0,
            slowest_ms: 0,
            first_ms: 0,
            pending_ms: Some((now_ms - since).max(0)),
        });
    }
    let mut sorted_lat = latencies.clone();
    sorted_lat.sort_unstable();
    let sum: i64 = latencies.iter().sum();
    // JS Math.round (half up for positive values).
    let average = (sum as f64 / latencies.len() as f64 + 0.5).floor() as i64;
    Some(ResponseTimeStats {
        count: latencies.len(),
        average_ms: average,
        fastest_ms: sorted_lat[0],
        slowest_ms: sorted_lat[sorted_lat.len() - 1],
        first_ms: latencies[0],
        pending_ms: waiting_since.map(|since| (now_ms - since).max(0)),
    })
}

// ── Presence viewer lock + rooms (inbox-events.service.ts) ──────────

/// Admin room name.
pub fn admin_room(tenant_id: &str) -> String {
    format!("tenant:{tenant_id}:admin")
}

/// Conversation room name.
pub fn conversation_room(tenant_id: &str, conversation_id: &str) -> String {
    format!("tenant:{tenant_id}:conversation:{conversation_id}")
}

/// Which rooms an event goes to (Node `roomsFor`, plus the
/// message-updated admin-room widening documented in
/// ecomate-realtime rooms.rs). Internal-note events stay in the
/// admin room, never the visitor room.
pub fn rooms_for(
    tenant_id: &str,
    event_type: &str,
    conversation_id: Option<&str>,
    internal: bool,
    message_is_note: bool,
) -> Vec<String> {
    if tenant_id.is_empty() {
        return Vec::new();
    }
    if event_type == "inbox.message" {
        return match conversation_id {
            Some(id) if !message_is_note => vec![conversation_room(tenant_id, id)],
            _ => vec![admin_room(tenant_id)],
        };
    }
    if internal {
        return vec![admin_room(tenant_id)];
    }
    if event_type == "inbox.message-updated"
        && let Some(id) = conversation_id
    {
        return vec![conversation_room(tenant_id, id), admin_room(tenant_id)];
    }
    if matches!(
        event_type,
        "inbox.typing" | "inbox.presence" | "inbox.read" | "inbox.reaction"
    ) && let Some(id) = conversation_id
    {
        return vec![conversation_room(tenant_id, id)];
    }
    vec![admin_room(tenant_id)]
}

/// One viewer-lock entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewerEntry {
    /// Lock holder user id.
    pub user_id: String,
    /// Display name.
    pub name: String,
    /// First acquired (epoch ms); preserved on same-user rejoin.
    pub since_ms: i64,
    /// Last heartbeat (epoch ms).
    pub last_seen_ms: i64,
}

impl ViewerEntry {
    /// Fresh while heartbeat age < TTL.
    pub fn is_fresh(&self, now_ms: i64) -> bool {
        now_ms - self.last_seen_ms < VIEWER_LOCK_TTL_MS
    }
}

/// Node `tryAcquireViewer` decision over the current entry.
pub fn try_acquire_viewer(
    existing: Option<&ViewerEntry>,
    user_id: &str,
    name: &str,
    now_ms: i64,
) -> Result<ViewerEntry, ViewerEntry> {
    if let Some(entry) = existing.filter(|e| e.is_fresh(now_ms))
        && entry.user_id != user_id
    {
        return Err(entry.clone());
    }
    Ok(ViewerEntry {
        user_id: user_id.to_string(),
        name: name.to_string(),
        since_ms: existing
            .filter(|e| e.user_id == user_id)
            .map(|e| e.since_ms)
            .unwrap_or(now_ms),
        last_seen_ms: now_ms,
    })
}

/// Node `heartbeatViewer`: only the fresh holder may refresh.
pub fn heartbeat_viewer(entry: Option<&ViewerEntry>, user_id: &str, now_ms: i64) -> bool {
    entry.is_some_and(|e| e.user_id == user_id && e.is_fresh(now_ms))
}

/// Typing throttle: at most one fanout per 1200ms per socket.
pub fn typing_throttled(last_typing_at_ms: Option<i64>, now_ms: i64) -> bool {
    last_typing_at_ms.is_some_and(|at| now_ms - at < 1200)
}

/// Strict collect birthday: YYYY-MM-DD, real date, past, <=120y.
/// `today` is `(year, month, day)` UTC. Returns the ISO string.
pub fn parse_collect_birthday(value: &str, today: (i32, u32, u32)) -> Option<String> {
    let v = value.trim();
    let bytes = v.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let year: i32 = v.get(0..4)?.parse().ok()?;
    let month: u32 = v.get(5..7)?.parse().ok()?;
    let day: u32 = v.get(8..10)?.parse().ok()?;
    if !(1..=12).contains(&month) || day == 0 || day > days_in_month(year, month) {
        return None;
    }
    if (year, month, day) > today || today.0 - year > 120 {
        return None;
    }
    Some(v.to_string())
}

fn days_in_month(year: i32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}
