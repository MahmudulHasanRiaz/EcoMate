//! Conversation viewer presence locks (Node `InboxEventsService`
//! viewer registry, main `69d487c`): one staff viewer per
//! conversation, 45s heartbeat TTL, force-take for owner/admin.
//! In-memory per process like Node (staging one replica; multi-
//! replica needs Redis — registry isolated here for that move).

use std::collections::HashMap;
use std::sync::Mutex;

use serde::Serialize;

/// Presence lock TTL (Node `VIEWER_LOCK_TTL_MS`).
pub const VIEWER_LOCK_TTL_MS: i64 = 45_000;

/// Current viewer wire shape (Node `ConversationViewer`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ConversationViewer {
    /// Staff user id holding the lock.
    #[serde(rename = "userId")]
    pub user_id: String,
    /// Display name.
    pub name: String,
    /// ISO-8601 lock start.
    pub since: String,
}

struct Entry {
    user_id: String,
    name: String,
    since_ms: i64,
    last_seen_ms: i64,
}

/// Viewer lock registry keyed `{tenantId}:{conversationId}`.
#[derive(Default)]
pub struct ViewerLocks {
    map: Mutex<HashMap<String, Entry>>,
}

fn key(tenant_id: &str, conversation_id: &str) -> String {
    format!("{tenant_id}:{conversation_id}")
}

impl ViewerLocks {
    /// Empty registry.
    pub fn new() -> Self {
        Self::default()
    }

    fn fresh(entry: &Entry, now_ms: i64) -> bool {
        now_ms - entry.last_seen_ms < VIEWER_LOCK_TTL_MS
    }

    /// Current viewer, or None when free/stale (stale pruned).
    pub fn viewer_for(
        &self,
        tenant_id: &str,
        conversation_id: &str,
        now_ms: i64,
    ) -> Option<ConversationViewer> {
        let mut map = self.map.lock().ok()?;
        let k = key(tenant_id, conversation_id);
        let entry = map.get(&k)?;
        if !Self::fresh(entry, now_ms) {
            map.remove(&k);
            return None;
        }
        Some(ConversationViewer {
            user_id: entry.user_id.clone(),
            name: entry.name.clone(),
            since: crate::timefmt::iso8601_millis(entry.since_ms),
        })
    }

    /// Take the lock; same staff re-joining keeps original `since`.
    /// Err carries the blocking viewer (Node `{ok:false, viewer}`).
    pub fn try_acquire(
        &self,
        tenant_id: &str,
        conversation_id: &str,
        user_id: &str,
        name: &str,
        now_ms: i64,
    ) -> Result<(), ConversationViewer> {
        if let Some(existing) = self.viewer_for(tenant_id, conversation_id, now_ms)
            && existing.user_id != user_id
        {
            return Err(existing);
        }
        let mut map = match self.map.lock() {
            Ok(map) => map,
            Err(_) => return Ok(()),
        };
        let k = key(tenant_id, conversation_id);
        let since_ms = match map.get(&k) {
            Some(prev) if prev.user_id == user_id => prev.since_ms,
            _ => now_ms,
        };
        map.insert(
            k,
            Entry {
                user_id: user_id.to_owned(),
                name: name.to_owned(),
                since_ms,
                last_seen_ms: now_ms,
            },
        );
        Ok(())
    }

    /// Force-take the lock; returns the evicted viewer, if any.
    pub fn force_acquire(
        &self,
        tenant_id: &str,
        conversation_id: &str,
        user_id: &str,
        name: &str,
        now_ms: i64,
    ) -> Option<ConversationViewer> {
        let existing = self.viewer_for(tenant_id, conversation_id, now_ms);
        if let Ok(mut map) = self.map.lock() {
            map.insert(
                key(tenant_id, conversation_id),
                Entry {
                    user_id: user_id.to_owned(),
                    name: name.to_owned(),
                    since_ms: now_ms,
                    last_seen_ms: now_ms,
                },
            );
        }
        existing.filter(|v| v.user_id != user_id)
    }

    /// Refresh the lock (staff heartbeat ~15s).
    pub fn heartbeat(
        &self,
        tenant_id: &str,
        conversation_id: &str,
        user_id: &str,
        now_ms: i64,
    ) -> bool {
        let Ok(mut map) = self.map.lock() else {
            return false;
        };
        match map.get_mut(&key(tenant_id, conversation_id)) {
            Some(entry) if entry.user_id == user_id && Self::fresh(entry, now_ms) => {
                entry.last_seen_ms = now_ms;
                true
            }
            _ => false,
        }
    }

    /// Release the lock; only the holder (when user_id given).
    pub fn release(&self, tenant_id: &str, conversation_id: &str, user_id: Option<&str>) -> bool {
        let Ok(mut map) = self.map.lock() else {
            return false;
        };
        let k = key(tenant_id, conversation_id);
        match map.get(&k) {
            None => false,
            Some(entry) if user_id.is_some_and(|u| u != entry.user_id) => false,
            Some(_) => {
                map.remove(&k);
                true
            }
        }
    }

    /// Drop stale locks; returns pruned (tenant, conversation) pairs.
    pub fn prune(&self, now_ms: i64) -> Vec<(String, String)> {
        let Ok(mut map) = self.map.lock() else {
            return Vec::new();
        };
        let stale: Vec<String> = map
            .iter()
            .filter(|(_, entry)| !Self::fresh(entry, now_ms))
            .map(|(k, _)| k.clone())
            .collect();
        let mut out = Vec::new();
        for k in stale {
            map.remove(&k);
            if let Some((tenant, conv)) = k.split_once(':') {
                out.push((tenant.to_owned(), conv.to_owned()));
            }
        }
        out
    }
}

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn lock_lifecycle_matches_node() {
        let locks = ViewerLocks::new();
        locks.try_acquire("t", "c", "u1", "A", 0).unwrap();
        // Second staff refused with viewer.
        let err = locks.try_acquire("t", "c", "u2", "B", 1_000).unwrap_err();
        assert_eq!(err.user_id, "u1");
        // Same staff re-join keeps since.
        locks.try_acquire("t", "c", "u1", "A", 10_000).unwrap();
        assert_eq!(
            locks.viewer_for("t", "c", 10_000).unwrap().since,
            "1970-01-01T00:00:00.000Z"
        );
        // Heartbeat only holder + fresh.
        assert!(locks.heartbeat("t", "c", "u1", 20_000));
        assert!(!locks.heartbeat("t", "c", "u2", 20_000));
        // Stale after TTL from last heartbeat (20s + 45s).
        assert!(locks.viewer_for("t", "c", 65_000).is_none());
        // Force-take returns evicted.
        locks.try_acquire("t", "c", "u1", "A", 70_000).unwrap();
        let evicted = locks.force_acquire("t", "c", "u2", "B", 71_000).unwrap();
        assert_eq!(evicted.user_id, "u1");
        // Release only holder.
        assert!(!locks.release("t", "c", Some("u1")));
        assert!(locks.release("t", "c", Some("u2")));
        // Prune.
        locks.try_acquire("t", "c2", "u1", "A", 0).unwrap();
        assert_eq!(locks.prune(100_000), vec![("t".into(), "c2".into())]);
    }
}
