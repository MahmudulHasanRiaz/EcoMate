//! Spike server: axum + socketioxide gateway on 127.0.0.1:4499.
//! Run: cargo run -p ecomate-realtime --example spike_server

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let (layer, _io) = ecomate_realtime::socket_layer();
    let app = axum::Router::new().layer(layer);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:4499").await?;
    println!("spike server on 127.0.0.1:4499");
    axum::serve(listener, app).await?;
    Ok(())
}
