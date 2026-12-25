//! Campaign send/sendTest (Node campaigns.service.ts
//! sendCampaign/sendTest + campaigns-send-drizzle.repository.ts
//! claim/finalize). Dispatch leg: Node enqueues per recipient on
//! the `email` BullMQ queue (EmailQueueService.send); the Rust
//! tenant-api dispatch seam is `crate::mail::send_tenant_email`
//! (wave-28 house pattern, same as notifications/users/settings:
//! SAAS relay with a fresh per-recipient reference = Node job-id
//! idempotency key, or BYO direct SMTP). Counts therefore settle
//! on dispatch success/failure where Node counted enqueue
//! success/failure; claim, validation order/messages,
//! personalization, batch-of-10 all-settled fan-out and
//! finalize/revert semantics are Node's verbatim.
use super::dto::{ApiError, HandlerResult, js_truthy};
use super::handlers::{CampaignsState, ro, tenant};
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use ecomate_db::{TxOptions, with_tenant};
use serde_json::{Value, json};
use uuid::Uuid;

/// Campaign fields the send legs read (send-repo row subset).
#[derive(Debug)]
pub(super) struct CampaignSendRow {
    pub status: String,
    pub subject: String,
    pub template_id: Option<String>,
    pub content: Option<String>,
    pub recipients: Value,
}

/// Template fields the send legs read.
#[derive(Debug)]
pub(super) struct TemplateContent {
    pub subject: String,
    pub body: String,
}

/// Node `recipients` JSONB shapes as the send loop sees them.
#[derive(Debug, PartialEq)]
pub(super) enum Recipients {
    /// Array: one dispatch per element, batches of 10.
    List(Vec<Value>),
    /// Object/number/bool: `.length` is undefined, the Node
    /// `i < recipients.length` loop runs zero times and the
    /// campaign finalizes `sent` with 0/0 totals.
    NoLength,
    /// Non-empty string: passes the length check, then
    /// `batch.map` throws inside the try — claim flips to
    /// `sending`, the catch reverts to `draft` and the caller
    /// gets the generic 500.
    NotSliceable,
}

#[derive(Debug)]
pub(super) struct Prepared {
    pub recipients: Recipients,
    pub subject: String,
    pub html: String,
}

/// Node subject/body selection shared by send and sendTest:
/// campaign content by default; a linked template replaces the
/// body and fills an empty campaign subject.
pub(super) fn select_content(
    row: &CampaignSendRow,
    template: Option<&TemplateContent>,
) -> (String, String) {
    let mut subject = row.subject.clone();
    let mut body = row.content.clone().unwrap_or_default();
    if row.template_id.as_deref().is_some_and(|x| !x.is_empty())
        && let Some(t) = template
    {
        if subject.is_empty() {
            subject = t.subject.clone();
        }
        body = t.body.clone();
    }
    (subject, body)
}

/// Node claim prepare(): validation order and messages verbatim
/// (status, recipients, content). Runs inside the claim tx,
/// before the conditional status flip.
pub(super) fn prepare(
    row: CampaignSendRow,
    template: Option<&TemplateContent>,
) -> Result<Prepared, ApiError> {
    if row.status != "draft" && row.status != "scheduled" {
        return Err(ApiError::bad("Campaign must be draft or scheduled to send"));
    }
    // Pure selection first (no error); error precedence below
    // stays Node's: recipients before content.
    let (subject, html) = select_content(&row, template);
    let recipients = match row.recipients {
        Value::Null => return Err(ApiError::bad("No recipients defined")),
        Value::Array(a) if a.is_empty() => {
            return Err(ApiError::bad("No recipients defined"));
        }
        Value::Array(a) => Recipients::List(a),
        Value::String(s) if s.is_empty() => {
            return Err(ApiError::bad("No recipients defined"));
        }
        Value::String(_) => Recipients::NotSliceable,
        _ => Recipients::NoLength,
    };
    if html.is_empty() {
        return Err(ApiError::bad("No email content available"));
    }
    Ok(Prepared {
        recipients,
        subject,
        html,
    })
}

/// JS `String(value)` for JSON values (replace/message coercion).
pub(super) fn js_to_string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => match n.as_i64().or_else(|| n.as_u64().map(|u| u as i64)) {
            Some(i) if n.as_u64().is_none_or(|u| u <= i64::MAX as u64) => i.to_string(),
            _ => {
                let f = n.as_f64().unwrap_or(0.0);
                if f.fract() == 0.0 && f.abs() < 1e21 {
                    format!("{f:.0}")
                } else {
                    // JS shortest-roundtrip; Rust Display is the
                    // same algorithm for ordinary magnitudes.
                    f.to_string()
                }
            }
        },
        Value::String(s) => s.clone(),
        Value::Array(a) => a
            .iter()
            .map(|x| {
                if x.is_null() {
                    String::new()
                } else {
                    js_to_string(x)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// JS `str.replace(/needle/g, replacement)` for a literal needle:
/// `$$`, `$&`, `` $` `` and `$'` in the replacement are
/// substitution patterns, everything else is literal (no capture
/// groups, so `$1`/`$<name>` stay literal).
pub(super) fn js_replace_all(haystack: &str, needle: &str, replacement: &str) -> String {
    let mut out = String::with_capacity(haystack.len());
    let mut rest = haystack;
    let mut offset = 0usize;
    while let Some(pos) = rest.find(needle) {
        let start = offset + pos;
        let end = start + needle.len();
        out.push_str(&rest[..pos]);
        let mut chars = replacement.chars();
        while let Some(c) = chars.next() {
            if c != '$' {
                out.push(c);
                continue;
            }
            match chars.next() {
                Some('$') => out.push('$'),
                Some('&') => out.push_str(needle),
                Some('`') => out.push_str(&haystack[..start]),
                Some('\'') => out.push_str(&haystack[end..]),
                Some(other) => {
                    out.push('$');
                    out.push(other);
                }
                None => out.push('$'),
            }
        }
        rest = &rest[pos + needle.len()..];
        offset = end;
    }
    out.push_str(rest);
    out
}

/// Node per-recipient personalization. `Err` = the async map
/// callback rejected (null/non-object recipient, non-string
/// email): counted failed, never dispatched. Name replacement
/// runs before email, so a name containing `{{email}}` expands.
pub(super) fn personalize(html: &str, recipient: &Value) -> Result<(String, String), ()> {
    let obj = recipient.as_object().ok_or(())?;
    let mut personal = html.to_string();
    if let Some(name) = obj.get("name").filter(|n| js_truthy(n)) {
        personal = js_replace_all(&personal, "{{name}}", &js_to_string(name));
    }
    let email = obj.get("email");
    let email_str = email
        .map(js_to_string)
        .unwrap_or_else(|| "undefined".into());
    personal = js_replace_all(&personal, "{{email}}", &email_str);
    let to = email.and_then(Value::as_str).ok_or(())?.to_string();
    Ok((to, personal))
}

fn internal() -> ApiError {
    // Node `throw new Error('Campaign send failed')` is unhandled:
    // the global filter hides it behind the generic 500 body.
    ApiError(HttpError::internal())
}

/// POST /api/campaigns/{id}/send (Node sendCampaign).
pub async fn send(
    State(s): State<CampaignsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let prepared = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        let id = id.clone();
        Box::pin(async move { repo::claim_for_send(conn, t, &id).await })
    })
    .await?;

    let (mut sent, mut failed) = (0i32, 0i32);
    match prepared.recipients {
        Recipients::NotSliceable => {
            // Node catch leg: revert to draft with the totals so
            // far (0/0), suppress any secondary error, generic 500.
            let _ = with_tenant(&s.db, t, TxOptions::default(), |conn| {
                let id = id.clone();
                Box::pin(async move { repo::finalize_send(conn, t, &id, "draft", 0, 0).await })
            })
            .await;
            return Err(internal());
        }
        Recipients::NoLength => {}
        Recipients::List(recipients) => {
            // Node: batches of 10, Promise.allSettled per batch.
            for batch in recipients.chunks(10) {
                let mut set = tokio::task::JoinSet::new();
                for recipient in batch {
                    let db = std::sync::Arc::clone(&s.db);
                    let subject = prepared.subject.clone();
                    let html = prepared.html.clone();
                    let recipient = recipient.clone();
                    let campaign_id = id.clone();
                    set.spawn(async move {
                        let Ok((to, personal)) = personalize(&html, &recipient) else {
                            return false;
                        };
                        let reference = format!("campaign-{campaign_id}-{}", Uuid::new_v4());
                        crate::mail::send_tenant_email(
                            &db,
                            t,
                            &crate::mail::TenantMail {
                                to,
                                subject,
                                html: Some(personal),
                                text: None,
                                reply_to: None,
                            },
                            &reference,
                        )
                        .await
                        .is_ok()
                    });
                }
                while let Some(joined) = set.join_next().await {
                    match joined {
                        Ok(true) => sent += 1,
                        _ => failed += 1,
                    }
                }
            }
        }
    }

    let done = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        let id = id.clone();
        Box::pin(async move { repo::finalize_send(conn, t, &id, "sent", sent, failed).await })
    })
    .await?;
    done.map(Json).ok_or_else(internal)
}

/// POST /api/campaigns/{id}/test (Node sendTest; `@Body('email')`,
/// no DTO validation — a missing/non-string email coerces in the
/// body/message exactly as JS, and dispatch failure surfaces
/// instead of Node's enqueue-then-worker failure).
pub async fn send_test(
    State(s): State<CampaignsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let email = body.and_then(|Json(v)| v.get("email").cloned());
    let (row, template) = with_tenant(&s.db, t, ro(), |conn| {
        let id = id.clone();
        Box::pin(async move { repo::send_test_content(conn, t, &id).await })
    })
    .await?;
    let (subject, mut html) = select_content(&row, template.as_ref());
    if html.is_empty() {
        return Err(ApiError::bad("No email content available"));
    }
    html = js_replace_all(&html, "{{name}}", "Test User");
    let email_str = email
        .as_ref()
        .map(js_to_string)
        .unwrap_or_else(|| "undefined".into());
    html = js_replace_all(&html, "{{email}}", &email_str);
    let to = email
        .as_ref()
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| email_str.clone());
    let reference = format!("campaign-test-{id}-{}", Uuid::new_v4());
    crate::mail::send_tenant_email(
        &s.db,
        t,
        &crate::mail::TenantMail {
            to,
            subject: format!("[TEST] {subject}"),
            html: Some(html),
            text: None,
            reply_to: None,
        },
        &reference,
    )
    .await
    .map_err(ApiError)?;
    Ok(Json(
        json!({ "message": format!("Test email sent to {email_str}") }),
    ))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use serde_json::json;

    fn row(status: &str, recipients: Value) -> CampaignSendRow {
        CampaignSendRow {
            status: status.into(),
            subject: "Hi".into(),
            template_id: None,
            content: Some("<p>{{name}}</p>".into()),
            recipients,
        }
    }
    fn err_msg(r: Result<Prepared, ApiError>) -> (u16, String) {
        let e = r.err().unwrap();
        (
            e.0.status,
            e.0.message.as_str().unwrap_or_default().to_string(),
        )
    }

    #[test]
    fn prepare_validation_order_and_messages() {
        // Status beats recipients beats content.
        assert_eq!(
            err_msg(prepare(row("sent", Value::Null), None)),
            (400, "Campaign must be draft or scheduled to send".into())
        );
        assert_eq!(
            err_msg(prepare(row("draft", Value::Null), None)),
            (400, "No recipients defined".into())
        );
        assert_eq!(
            err_msg(prepare(row("scheduled", json!([])), None)),
            (400, "No recipients defined".into())
        );
        assert_eq!(
            err_msg(prepare(row("draft", json!("")), None)),
            (400, "No recipients defined".into())
        );
        let mut no_body = row("draft", json!([{"email": "a@b.c"}]));
        no_body.content = None;
        assert_eq!(
            err_msg(prepare(no_body, None)),
            (400, "No email content available".into())
        );
    }

    #[test]
    fn prepare_recipient_shapes() {
        let p = prepare(row("draft", json!([{"email": "a@b.c"}])), None).unwrap();
        assert!(matches!(p.recipients, Recipients::List(ref a) if a.len() == 1));
        // Non-array with no length: zero-iteration finalize.
        for v in [json!({}), json!(5), json!(true)] {
            let p = prepare(row("draft", v), None).unwrap();
            assert_eq!(p.recipients, Recipients::NoLength);
        }
        // Non-empty string: claim, then the outer-throw revert leg.
        let p = prepare(row("draft", json!("a@b.c")), None).unwrap();
        assert_eq!(p.recipients, Recipients::NotSliceable);
    }

    #[test]
    fn template_replaces_body_and_fills_empty_subject() {
        let tpl = TemplateContent {
            subject: "Tpl subject".into(),
            body: "<p>tpl</p>".into(),
        };
        let mut r = row("draft", json!([{"email": "a@b.c"}]));
        r.template_id = Some("tpl-1".into());
        r.subject = String::new();
        let p = prepare(r, Some(&tpl)).unwrap();
        assert_eq!(p.subject, "Tpl subject");
        assert_eq!(p.html, "<p>tpl</p>");
        // Campaign subject wins when present; empty template body
        // is the no-content error even with campaign content set.
        let mut r = row("draft", json!([{"email": "a@b.c"}]));
        r.template_id = Some("tpl-1".into());
        let empty = TemplateContent {
            subject: "s".into(),
            body: String::new(),
        };
        assert_eq!(
            err_msg(prepare(r, Some(&empty))),
            (400, "No email content available".into())
        );
    }

    #[test]
    fn personalize_name_then_email() {
        let (to, html) = personalize(
            "Hi {{name}} <{{email}}> {{name}}",
            &json!({"email": "a@b.c", "name": "A {{email}}"}),
        )
        .unwrap();
        assert_eq!(to, "a@b.c");
        // Name's {{email}} expands in the second replace (Node order).
        assert_eq!(html, "Hi A a@b.c <a@b.c> A a@b.c");
        // Falsy name leaves the placeholder literal.
        let (_, html) = personalize("Hi {{name}}", &json!({"email": "a@b.c", "name": ""})).unwrap();
        assert_eq!(html, "Hi {{name}}");
        // Malformed recipients reject (counted failed).
        assert!(personalize("x", &Value::Null).is_err());
        assert!(personalize("x", &json!("a@b.c")).is_err());
        assert!(personalize("x", &json!({"name": "A"})).is_err());
        assert!(personalize("x", &json!({"email": 42})).is_err());
    }

    #[test]
    fn js_replace_substitution_patterns() {
        assert_eq!(js_replace_all("a {{name}} b", "{{name}}", "$$"), "a $ b");
        assert_eq!(
            js_replace_all("a {{name}} b", "{{name}}", "$&!"),
            "a {{name}}! b"
        );
        assert_eq!(js_replace_all("a X b", "X", "$`"), "a a  b");
        assert_eq!(js_replace_all("a X b", "X", "$'"), "a  b b");
        // No capture groups: $1 / $<n> / trailing $ stay literal.
        assert_eq!(js_replace_all("X", "X", "$1 $<n> $"), "$1 $<n> $");
        assert_eq!(js_replace_all("X X", "X", "Y"), "Y Y");
    }

    #[test]
    fn js_to_string_coercion() {
        assert_eq!(js_to_string(&json!(null)), "null");
        assert_eq!(js_to_string(&json!(true)), "true");
        assert_eq!(js_to_string(&json!(42)), "42");
        assert_eq!(js_to_string(&json!(1.5)), "1.5");
        assert_eq!(js_to_string(&json!([1, null, "a"])), "1,,a");
        assert_eq!(js_to_string(&json!({"a": 1})), "[object Object]");
    }
}
