//! Proof server: production gateway wiring with stub DB seams on
//! 127.0.0.1:4499. Secret from OAUTH_STATE_SECRET (env chain);
//! REALTIME_PROOF_MAX_SESSION_MS shortens the 15min reauth timer.
//! Run: OAUTH_STATE_SECRET=proof-secret cargo run -p ecomate-realtime --example spike_server

use std::sync::Arc;
use std::time::Duration;

use ecomate_realtime::{InboxSeams, RealtimeConfig, ResumeOutput, socket_layer_with};
use serde_json::json;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut config = RealtimeConfig::from_env();
    if let Ok(ms) = std::env::var("REALTIME_PROOF_MAX_SESSION_MS")
        && let Ok(ms) = ms.parse::<u64>()
    {
        config.max_session = Duration::from_millis(ms);
    }
    let seams = InboxSeams {
        assert_conversation: Some(Arc::new(|(_tenant, conv)| {
            Box::pin(async move {
                if conv == "conv1" {
                    Ok(())
                } else {
                    Err("not found".to_owned())
                }
            })
        })),
        staff_name: Some(Arc::new(|(_tenant, user)| {
            Box::pin(async move { format!("Staff {user}") })
        })),
        send: Some(Arc::new(|input| {
            Box::pin(async move {
                Ok(json!({
                    "id": "m1",
                    "conversationId": input.conversation_id,
                    "direction": input.direction,
                    "body": input.body,
                    "status": "SENT",
                    "createdAt": "2026-12-22T00:00:00.000Z",
                }))
            })
        })),
        mark_read: Some(Arc::new(|_input| Box::pin(async move { Ok(()) }))),
        resume: Some(Arc::new(|input| {
            Box::pin(async move {
                Ok(ResumeOutput {
                    messages: vec![json!({
                        "id": "m0",
                        "conversationId": input.conversation_id,
                        "direction": "INBOUND",
                        "body": "missed",
                        "status": "DELIVERED",
                        "createdAt": "2026-12-22T00:00:00.000Z",
                    })],
                    next_cursor: None,
                })
            })
        })),
    };
    let (layer, io) = socket_layer_with(config, seams);
    // Publish probe: tenant topic event + inbox message after 1s,
    // so the client proof can observe server-side fanout.
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(3_000)).await;
        ecomate_realtime::publish_tenant_event(
            &io,
            ecomate_realtime::TenantEventInput {
                tenant_id: "t1".to_owned(),
                topic: "orders".to_owned(),
                kind: "order.created".to_owned(),
                data: Some(json!({ "orderId": "o1" })),
            },
        )
        .await;
        ecomate_realtime::publish_inbox_event(
            &io,
            json!({
                "type": "inbox.message",
                "tenantId": "t1",
                "conversationId": "conv1",
                "message": { "id": "m9", "conversationId": "conv1", "direction": "INBOUND", "body": "hi", "status": "DELIVERED", "createdAt": "2026-12-22T00:00:00.000Z" },
            }),
        )
        .await;
    });
    let app = axum::Router::new().layer(layer);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:4499").await?;
    println!("gateway proof server on 127.0.0.1:4499");
    axum::serve(listener, app).await?;
    Ok(())
}
