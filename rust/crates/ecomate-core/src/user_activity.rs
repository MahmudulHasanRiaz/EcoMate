//! Real auth activity merge (residual sweep lane B, 2026-12-27).
//!
//! `lastActiveAt` + `twoFactorEnabled` live only in the central
//! auth DB (`"user"."twoFactorEnabled"`, `session."updatedAt"` —
//! sliding-refresh touch, so max(session.updatedAt) is the last
//! sign-in/refresh, never a page view and never a profile edit).
//! Platform/tenant user lists enrich from the auth internal leg
//! (`POST /internal/users/activity`); this module is the pure
//! merge both callers share so the semantics cannot drift.
//!
//! Honesty rule: absent central row / absent session = `null`
//! fields, never `false`/epoch fakes. A present row with
//! `twoFactorEnabled: false` is a real "off".

use serde_json::{Value, json};

/// Merge central activity rows into user profile objects.
///
/// `users` rows are matched by `id_key` first (platform:
/// `id` == central id; tenant: `betterAuthUserId`), then by
/// case-insensitive `email`. Every row gains `lastActiveAt`
/// (string|null) and `twoFactorEnabled` (bool|null) keys so the
/// contract is stable whether or not central answered.
pub fn merge_activity(users: &mut [Value], activity: &[Value], id_key: &str) {
    for user in users.iter_mut() {
        let Some(obj) = user.as_object_mut() else {
            continue;
        };
        let id = obj
            .get(id_key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let email = obj
            .get("email")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_ascii_lowercase();
        let row = activity.iter().find(|r| {
            (!id.is_empty() && r.get("id").and_then(Value::as_str) == Some(id.as_str()))
                || (!email.is_empty()
                    && r.get("email")
                        .and_then(Value::as_str)
                        .is_some_and(|e| e.to_ascii_lowercase() == email))
        });
        let last_active = row
            .and_then(|r| r.get("lastActiveAt"))
            .and_then(Value::as_str)
            .map(|s| json!(s))
            .unwrap_or(Value::Null);
        let two_factor = row
            .and_then(|r| r.get("twoFactorEnabled"))
            .and_then(Value::as_bool)
            .map(|b| json!(b))
            .unwrap_or(Value::Null);
        obj.insert("lastActiveAt".into(), last_active);
        obj.insert("twoFactorEnabled".into(), two_factor);
    }
}

/// Ids + lowercased emails to ask central about (deduped, capped).
/// Empty ids (unlinked tenant profiles) are skipped — email still
/// matches a central account created with the same address.
pub fn activity_lookup(users: &[Value], id_key: &str) -> (Vec<String>, Vec<String>) {
    let mut ids: Vec<String> = Vec::new();
    let mut emails: Vec<String> = Vec::new();
    for user in users {
        if let Some(id) = user.get(id_key).and_then(Value::as_str)
            && !id.is_empty()
            && !ids.iter().any(|x| x == id)
        {
            ids.push(id.to_string());
        }
        if let Some(email) = user.get("email").and_then(Value::as_str) {
            let email = email.to_ascii_lowercase();
            if !email.is_empty() && !emails.contains(&email) {
                emails.push(email);
            }
        }
    }
    ids.truncate(200);
    emails.truncate(200);
    (ids, emails)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_by_id_then_email_and_nulls_absent() {
        let mut users = vec![
            json!({"id": "a1", "email": "a@x.io"}),
            json!({"id": "b2", "email": "B@x.io"}),
            json!({"id": "c3", "email": "c@x.io"}),
        ];
        let activity = vec![
            json!({"id": "a1", "email": "other@x.io",
                   "lastActiveAt": "2026-12-27T01:00:00.000Z",
                   "twoFactorEnabled": true}),
            // Social-session id drift: matched by email, real off.
            json!({"id": "zz", "email": "b@x.io",
                   "lastActiveAt": null, "twoFactorEnabled": false}),
        ];
        merge_activity(&mut users, &activity, "id");
        assert_eq!(users[0]["twoFactorEnabled"], json!(true));
        assert_eq!(users[0]["lastActiveAt"], json!("2026-12-27T01:00:00.000Z"));
        assert_eq!(users[1]["twoFactorEnabled"], json!(false));
        assert_eq!(users[1]["lastActiveAt"], Value::Null);
        // No central row: null, never a fake false.
        assert_eq!(users[2]["twoFactorEnabled"], Value::Null);
        assert_eq!(users[2]["lastActiveAt"], Value::Null);
    }

    #[test]
    fn lookup_dedupes_and_skips_empty_ids() {
        let users = vec![
            json!({"betterAuthUserId": "a1", "email": "A@x.io"}),
            json!({"betterAuthUserId": "a1", "email": "a@x.io"}),
            json!({"betterAuthUserId": null, "email": "c@x.io"}),
        ];
        let (ids, emails) = activity_lookup(&users, "betterAuthUserId");
        assert_eq!(ids, vec!["a1".to_string()]);
        assert_eq!(emails, vec!["a@x.io".to_string(), "c@x.io".to_string()]);
    }

    #[test]
    fn empty_activity_still_stamps_null_keys() {
        let mut users = vec![json!({"id": "a1", "email": "a@x.io"})];
        merge_activity(&mut users, &[], "id");
        assert_eq!(users[0]["lastActiveAt"], Value::Null);
        assert_eq!(users[0]["twoFactorEnabled"], Value::Null);
    }
}
