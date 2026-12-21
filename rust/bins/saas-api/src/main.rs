//! saas-api binary: thin main (PLAN section 2). Same image/env/healthcheck
//! contract as the Node service it replaces; routes land per module batch.
//! TODO parity: health/readiness paths + body shape + default port must be
//! confirmed against Node inventory (Batch 0 lane A) before staging.

use axum::routing::get;
use axum::{Json, Router};
use serde_json::json;

async fn health() -> Json<serde_json::Value> {
    Json(json!({"status": "ok", "service": "saas-api", "runtime": "rust"}))
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    // Docker HEALTHCHECK entry (distroless has no shell/curl).
    if std::env::args().nth(1).as_deref() == Some("--healthcheck") {
        use std::io::{Read, Write};
        let port = std::env::var("PLATFORM_PORT").unwrap_or_else(|_| "4100".into());
        let mut stream =
            std::net::TcpStream::connect(("127.0.0.1", port.parse::<u16>().unwrap_or(4100)))?;
        stream.write_all(b"GET /health HTTP/1.0\r\n\r\n")?;
        let mut buf = String::new();
        stream.read_to_string(&mut buf)?;
        if buf.contains("200") {
            return Ok(());
        }
        anyhow::bail!("healthcheck failed: {buf}");
    }
    tracing_subscriber::fmt()
        .json()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let addr = ecomate_core::config::bind_addr("PLATFORM_PORT", 4100)?;
    let app = Router::new()
        .route("/api/health", get(health))
        .route("/api/health/ready", get(health));
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!(%addr, service = "saas-api", "listening");
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    Ok(())
}
