//! Golden tests from Node behaviour (main `69d487c`).

#![allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]

use serde_json::json;

use super::model::{Channel, ConversationStatus, Direction, MessageStatus};
use super::rules::*;
use super::rules_content::*;
use super::rules_ops::*;

#[test]
fn channel_parse_case_insensitive_exact_error() {
    assert_eq!(Channel::parse("messenger").unwrap(), Channel::Messenger);
    assert_eq!(Channel::parse("WEBSITE").unwrap(), Channel::Website);
    let e = Channel::parse("email").unwrap_err();
    assert_eq!(e.status, 400);
    assert_eq!(
        e.message,
        "channel must be one of MESSENGER, INSTAGRAM, WHATSAPP, TIKTOK, WEBSITE"
    );
    assert_eq!(
        Channel::from_entity_platform("facebook"),
        Some(Channel::Messenger)
    );
    assert_eq!(Channel::Website.entity_platform(), None);
}

#[test]
fn send_state_machine() {
    use MessageStatus::*;
    assert!(can_transition(Queued, Sent));
    assert!(can_transition(Queued, Failed));
    assert!(can_transition(Sent, Delivered));
    assert!(can_transition(Sent, Read)); // webhook may skip delivered
    assert!(can_transition(Delivered, Read));
    assert!(can_transition(Read, Read)); // idempotent webhook
    assert!(!can_transition(Read, Delivered));
    assert!(!can_transition(Failed, Queued));
    assert!(!can_transition(Recorded, Sent));
    assert!(can_transition(Queued, Delivered)); // webhook before settle, external id matched
    assert!(can_transition(Queued, Read));
}

#[test]
fn initial_status_website_sent_external_queued_note_recorded() {
    assert_eq!(
        initial_message_status(Direction::Outbound, Channel::Website, true, true, false).unwrap(),
        MessageStatus::Sent
    );
    assert_eq!(
        initial_message_status(Direction::Outbound, Channel::Messenger, true, false, false)
            .unwrap(),
        MessageStatus::Queued
    );
    assert_eq!(
        initial_message_status(
            Direction::InternalNote,
            Channel::Messenger,
            false,
            false,
            false
        )
        .unwrap(),
        MessageStatus::Recorded
    );
    let e = initial_message_status(Direction::Outbound, Channel::Messenger, false, false, false)
        .unwrap_err();
    assert_eq!(e.status, 409);
    assert_eq!(
        e.message,
        "This Page is disconnected. Reconnect the Page to continue this conversation."
    );
    let e = initial_message_status(Direction::Outbound, Channel::Website, true, false, false)
        .unwrap_err();
    assert_eq!(e.status, 409);
    let e = initial_message_status(Direction::Outbound, Channel::Instagram, true, false, true)
        .unwrap_err();
    assert_eq!(e.status, 400);
    assert!(e.message.contains("Template messages are WhatsApp-only"));
}

#[test]
fn post_content_guards() {
    let e = validate_post_content(Direction::Outbound, Some("  "), None, None, None, false)
        .unwrap_err();
    assert_eq!(
        e.message,
        "body, attachment, catalog or template is required"
    );
    let e = validate_post_content(
        Direction::InternalNote,
        Some("note"),
        Some(&json!({"kind":"image","url":"/x.png"})),
        None,
        None,
        false,
    )
    .unwrap_err();
    assert_eq!(e.message, "Internal notes are text only");
    let ok = validate_post_content(
        Direction::Outbound,
        Some(" hi "),
        None,
        Some(&json!([" yes ", "yes", "no"])),
        None,
        false,
    )
    .unwrap();
    assert_eq!(ok.body, "hi");
    assert_eq!(ok.quick_replies.unwrap(), vec!["yes", "no"]);
}

#[test]
fn attachment_validation() {
    assert!(parse_attachment(None).unwrap().is_none());
    assert!(parse_attachment(Some(&json!({}))).unwrap().is_none());
    let e = parse_attachment(Some(&json!({"kind":"audio","url":"/x"}))).unwrap_err();
    assert!(e.message.starts_with("attachment.kind must be"));
    // javascript: URLs never pass cleanUrl
    let e =
        parse_attachment(Some(&json!({"kind":"image","url":"javascript:alert(1)"}))).unwrap_err();
    assert_eq!(e.message, "attachment.url is required");
    let e = parse_attachment(Some(
        &json!({"kind":"image","url":"/x.exe","mimeType":"application/x-msdownload"}),
    ))
    .unwrap_err();
    assert!(e.message.starts_with("Only photos"));
    let e = parse_attachment(Some(
        &json!({"kind":"video","url":"/x.mp4","sizeBytes": 11*1024*1024}),
    ))
    .unwrap_err();
    assert!(e.message.contains("max 10 MB"));
    let ok = parse_attachment(Some(&json!({"kind":"contacts","contacts":[
        {"name":{"formatted_name":"Rahim"},"phones":[{"wa_id":"8801712345678"}]}]})))
    .unwrap()
    .unwrap();
    assert_eq!(ok["kind"], "contact");
    assert_eq!(ok["contact"]["phone"], "8801712345678");
    let e = parse_attachment(Some(
        &json!({"kind":"location","latitude":91,"longitude":0}),
    ))
    .unwrap_err();
    assert!(e.message.contains("valid coordinates"));
}

#[test]
fn quick_replies_and_template_caps() {
    let many: Vec<String> = (0..14).map(|i| format!("r{i}")).collect();
    let e = parse_quick_replies(Some(&json!(many))).unwrap_err();
    assert_eq!(e.message, "At most 13 quick replies");
    let e = parse_template(Some(&json!({"name":"hello"}))).unwrap_err();
    assert_eq!(e.message, "template needs name and language");
    let ok = parse_template(Some(&json!({"name":" hello_world ","language":"en_US"})))
        .unwrap()
        .unwrap();
    assert_eq!(ok["name"], "hello_world");
}

#[test]
fn rich_preview_labels() {
    assert_eq!(rich_preview("hello", None, None, None), "hello");
    assert_eq!(
        rich_preview("[image]", Some(&json!({"kind":"image"})), None, None),
        "Photo"
    );
    assert_eq!(
        rich_preview("", Some(&json!({"kind":"file","name":"a.pdf"})), None, None),
        "Document · a.pdf"
    );
    assert_eq!(
        rich_preview("", None, Some(3), None),
        "Catalog · 3 products"
    );
    assert_eq!(
        rich_preview("", None, None, Some(&json!({"name":"hello_world"}))),
        "Template · hello_world"
    );
}

#[test]
fn edit_delete_react_guards() {
    let e = validate_edit(
        Channel::Messenger,
        Direction::Outbound,
        Some("u1"),
        Some("u1"),
        false,
        "x",
    )
    .unwrap_err();
    assert!(
        e.message
            .contains("only website live chat messages can be edited")
    );
    let e = validate_edit(
        Channel::Website,
        Direction::Outbound,
        Some("u1"),
        Some("u2"),
        false,
        "x",
    )
    .unwrap_err();
    assert_eq!(e.status, 403);
    assert_eq!(
        validate_edit(
            Channel::Website,
            Direction::Outbound,
            Some("u1"),
            Some("u1"),
            false,
            " x "
        )
        .unwrap(),
        "x"
    );
    assert!(
        validate_delete(
            Channel::Website,
            Direction::Inbound,
            None,
            Some("u1"),
            false
        )
        .is_err()
    );
    assert_eq!(validate_reaction(Some("u1"), " 👍 ", false).unwrap(), "👍");
    assert_eq!(validate_reaction(Some("u1"), "", false).unwrap(), "");
    assert!(validate_reaction(None, "👍", false).is_err());
    assert!(validate_reaction(Some("u1"), "a b", false).is_err());
    assert!(validate_reaction(Some("u1"), "👍", true).is_err());
}

#[test]
fn bulk_and_handover_and_phone() {
    assert_eq!(
        clean_bulk_ids(&["a".into(), "a".into(), "".into(), "b".into()]).unwrap(),
        vec!["a", "b"]
    );
    assert!(clean_bulk_ids(&[]).is_err());
    let e = validate_handover(Channel::Website, true, false, false, true).unwrap_err();
    assert!(e.message.contains("not supported on website"));
    assert_eq!(
        validate_handover(Channel::Messenger, false, false, true, false).unwrap(),
        (false, true)
    );
    assert_eq!(
        normalize_start_phone("01712345678").unwrap(),
        "8801712345678"
    );
    assert_eq!(
        normalize_start_phone("+880 1712-345678").unwrap(),
        "8801712345678"
    );
    assert!(normalize_start_phone("0123").is_err());
    assert_eq!(
        normalize_start_phone("০১৭১২৩৪৫৬৭৮").unwrap(),
        "8801712345678"
    );
    assert!(normalize_start_phone("০১২৩").is_err());
}

#[test]
fn auto_reply_match_and_cooldown() {
    let rules = vec![
        (
            "r1".to_string(),
            Some(Channel::Messenger),
            vec!["price".to_string()],
        ),
        ("r2".to_string(), None, vec!["দাম".to_string()]),
    ];
    assert_eq!(
        match_auto_reply(&rules, Channel::WhatsApp, "Price please"),
        None
    );
    assert_eq!(
        match_auto_reply(&rules, Channel::Messenger, "what is the PRICE?"),
        Some("r1")
    );
    assert_eq!(
        match_auto_reply(&rules, Channel::WhatsApp, "দাম কত"),
        Some("r2")
    );
    assert!(auto_reply_cooling_down(Some(1000), 30_000));
    assert!(!auto_reply_cooling_down(Some(1000), 61_000));
    assert_eq!(
        clean_keywords(Some(&[" Price ".into(), "price".into()])),
        vec!["price"]
    );
}

#[test]
fn cursor_roundtrip_and_queue() {
    let c = encode_cursor(ListSort::Newest, "2026-12-22T00:00:00.000Z", "abc", 3);
    let d = decode_cursor(&c).unwrap();
    assert_eq!(d.id, "abc");
    assert_eq!(d.unread_count, 3);
    assert_eq!(d.sort.as_deref(), Some("newest"));
    assert_eq!(decode_cursor("!!!").unwrap_err().message, "Invalid cursor");
    assert_eq!(
        parse_queue(Some("WAITING"), false).unwrap(),
        QueueFilter::Waiting
    );
    assert!(parse_queue(Some("mine"), false).is_err());
    assert!(parse_queue(Some("bogus"), true).is_err());
    assert_eq!(parse_unread(Some("1")).unwrap(), Some(true));
    assert!(parse_unread(Some("yes")).is_err());
}

#[test]
fn waiting_priority_thresholds() {
    let now = 100 * 60_000;
    assert_eq!(
        waiting_priority(ConversationStatus::Open, 1, Some(0), true, now),
        (Some(100), "urgent")
    );
    assert_eq!(
        waiting_priority(
            ConversationStatus::Open,
            1,
            Some(now - 20 * 60_000),
            true,
            now
        )
        .1,
        "high"
    );
    assert_eq!(
        waiting_priority(
            ConversationStatus::Open,
            1,
            Some(now - 5 * 60_000),
            false,
            now
        )
        .1,
        "high"
    );
    assert_eq!(
        waiting_priority(ConversationStatus::Resolved, 5, Some(0), false, now),
        (None, "normal")
    );
    assert_eq!(
        waiting_priority(ConversationStatus::Open, 0, Some(0), false, now),
        (None, "normal")
    );
}

#[test]
fn response_time_segments() {
    use Direction::*;
    let msgs = vec![
        (Inbound, 0),
        (Inbound, 10_000), // does not restart clock
        (InternalNote, 20_000),
        (Outbound, 60_000),
        (Inbound, 120_000),
        (Outbound, 150_000),
        (Inbound, 200_000),
    ];
    let s = response_time_stats(&msgs, 260_000).unwrap();
    assert_eq!(s.count, 2);
    assert_eq!(s.average_ms, 45_000);
    assert_eq!(s.fastest_ms, 30_000);
    assert_eq!(s.slowest_ms, 60_000);
    assert_eq!(s.pending_ms, Some(60_000));
    let pending = response_time_stats(&[(Inbound, 0)], 1000).unwrap();
    assert_eq!(pending.count, 0);
    assert_eq!(pending.pending_ms, Some(1000));
}

#[test]
fn viewer_lock_and_rooms() {
    let first = try_acquire_viewer(None, "u1", "A", 1000).unwrap();
    assert!(try_acquire_viewer(Some(&first), "u2", "B", 2000).is_err());
    let again = try_acquire_viewer(Some(&first), "u1", "A", 5000).unwrap();
    assert_eq!(again.since_ms, 1000); // same user keeps since
    // stale lock may be taken
    let taken = try_acquire_viewer(Some(&first), "u2", "B", 1000 + 45_000).unwrap();
    assert_eq!(taken.user_id, "u2");
    assert!(heartbeat_viewer(Some(&first), "u1", 2000));
    assert!(!heartbeat_viewer(Some(&first), "u2", 2000));
    assert_eq!(
        rooms_for("t1", "inbox.message", Some("c1"), false, true),
        vec!["tenant:t1:admin"]
    );
    assert_eq!(
        rooms_for("t1", "inbox.message", Some("c1"), false, false),
        vec!["tenant:t1:conversation:c1"]
    );
    assert_eq!(
        rooms_for("t1", "inbox.updated", Some("c1"), false, false),
        vec!["tenant:t1:admin"]
    );
    assert!(rooms_for("", "inbox.updated", None, false, false).is_empty());
    assert!(typing_throttled(Some(1000), 2000));
    assert!(!typing_throttled(Some(1000), 2200));
}

#[test]
fn collect_birthday_strict() {
    let today = (2026, 12, 22);
    assert_eq!(
        parse_collect_birthday("1990-01-12", today).as_deref(),
        Some("1990-01-12")
    );
    assert!(parse_collect_birthday("2026-12-23", today).is_none());
    assert!(parse_collect_birthday("1990-02-30", today).is_none());
    assert!(parse_collect_birthday("12 Jan 1990", today).is_none());
    assert!(parse_collect_birthday("1900-01-01", today).is_none());
}

#[test]
fn messaging_window_meta_24h_human_agent_7d_whatsapp_template() {
    let hour = 3_600_000i64;
    let now = 100 * 24 * hour;
    // Messenger/Instagram: <24h open, 24h..7d human-agent tag, then closed.
    assert_eq!(
        messaging_window(Channel::Messenger, Some(now - 23 * hour), now),
        MessagingWindow::Open
    );
    assert_eq!(
        messaging_window(Channel::Instagram, Some(now - 25 * hour), now),
        MessagingWindow::HumanAgent
    );
    assert_eq!(
        messaging_window(Channel::Messenger, Some(now - 6 * 24 * hour), now),
        MessagingWindow::HumanAgent
    );
    assert_eq!(
        messaging_window(Channel::Messenger, Some(now - 8 * 24 * hour), now),
        MessagingWindow::Closed
    );
    assert_eq!(
        messaging_window(Channel::Messenger, None, now),
        MessagingWindow::Closed
    );
    // WhatsApp: <24h open, then approved template only.
    assert_eq!(
        messaging_window(Channel::WhatsApp, Some(now - hour), now),
        MessagingWindow::Open
    );
    assert_eq!(
        messaging_window(Channel::WhatsApp, Some(now - 25 * hour), now),
        MessagingWindow::TemplateOnly
    );
    // Website/TikTok carry no Meta window.
    assert_eq!(
        messaging_window(Channel::Website, None, now),
        MessagingWindow::None
    );
}

#[test]
fn echo_app_id_never_human() {
    use super::model::ActorKind;
    // Meta echo with app_id = sent via an app (bot/third-party/
    // own automation): never human_agent, never clears waiting.
    assert_eq!(ActorKind::derive_echo(Some("12345")), ActorKind::Bot);
    assert_eq!(ActorKind::derive_echo(Some("  ")), ActorKind::HumanAgent);
    assert_eq!(ActorKind::derive_echo(None), ActorKind::HumanAgent);
}

#[test]
fn waiting_priority_canonical_since() {
    let now = 100 * 60_000;
    // waitingSince = first unreplied customer inbound (canonical),
    // unread/lastMessageAt no longer inputs.
    assert_eq!(
        waiting_priority(ConversationStatus::Open, Some(0), true, now),
        (Some(100), "urgent")
    );
    assert_eq!(
        waiting_priority(ConversationStatus::Open, None, false, now),
        (None, "normal")
    );
    assert_eq!(
        waiting_priority(ConversationStatus::Resolved, Some(0), false, now),
        (None, "normal")
    );
}
