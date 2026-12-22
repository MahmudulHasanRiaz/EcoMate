//! Node AppService.getHello: static string. Nest/Fastify serves a
//! returned string as text/html; charset=utf-8 — mirrored here.
use axum::http::header::CONTENT_TYPE;
use axum::response::IntoResponse;

pub async fn get_hello() -> impl IntoResponse {
    ([(CONTENT_TYPE, "text/html; charset=utf-8")], "Hello World!")
}
