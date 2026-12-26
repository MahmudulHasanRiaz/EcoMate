//! Console in-app notifications — honest `supported: false`
//! (residual sweep lane B, 2026-12-27).
//!
//! DESIGN (ready to implement the day DDL can land):
//! - Platform DB table `"PlatformNotification"`:
//!   `id text PK, "operatorId" text NOT NULL` (central user id,
//!   == PlatformUser.id), `kind text NOT NULL` (tenant.signup /
//!   invoice.overdue / tenant.blocked / …), `title text`,
//!   `body text`, `href text` (console path, one click to the
//!   thing), `"readAt" timestamptz NULL`, `"createdAt"
//!   timestamptz NOT NULL DEFAULT now()`, index
//!   `("operatorId", "readAt", "createdAt" DESC)`.
//! - API (this module's routes, shapes already final):
//!   `GET /api/notifications` → `{supported, data:[{id, kind,
//!   title, body, href, readAt, createdAt}], unreadCount}`;
//!   `GET /api/notifications/unread-count` → `{supported,
//!   unreadCount}`; `POST /api/notifications/{id}/read` and
//!   `POST /api/notifications/read-all` → `{supported, success}`.
//!   Own rows only (operator id from session, never a param).
//! - Producers: existing platform write paths (signup approval,
//!   invoice overdue sweep, tenant lifecycle) insert one row per
//!   operator in the same tx as the audited write. No new queue.
//! - Tenant admin twin: same shape over a tenant-DB
//!   `"AdminNotification"` (tenant_id + FORCE RLS, userId) —
//!   NOT `/api/notifications/*`, which is the existing outbound
//!   notification-settings surface; use `/api/admin-notifications`.
//!   Until then the tenant bell badges real inbox unread instead.
//!
//! BLOCKER (why supported:false today, verified 2026-12-27):
//! this branch has NO schema-migration path. There are no
//! `migrations/` directories, no sqlx-migrate, and rust/PLAN.md
//! §4 rules "Rust runs no competing migration system — `.sql`
//! DDL is truth" while the only `.sql` files are staging proof
//! schemas. `apps/migration-runner` is a one-off central-auth
//! data-migration runner (scripts 01–03), not a DDL migrator.
//! Runtime `CREATE TABLE IF NOT EXISTS` from the app role would
//! break that rule, the ddl_guard allowlist, and (tenant side)
//! FORCE-RLS ownership. Inventing the table here would ship an
//! endpoint that 500s on every real DB — worse than honest
//! absence. The console bell stays hidden while
//! `supported:false` (absent = hidden, never a fake badge).
//!
//! TO ENABLE: land the DDL through the real migrator (Node main
//! Drizzle migration + rollback, applied to staging then
//! production), add the table to ddl_guard, then flip
//! `SUPPORTED` and implement repo queries behind these routes.

use axum::Json;
use axum::Router;
use axum::extract::{Extension, Path, State};
use axum::routing::{get, post};
use ecomate_core::error::HttpError;
use serde_json::{Value, json};

use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, require_roles};
use crate::state::PlatformState;

/// Flip only with the DDL + repo queries (see module docs).
const SUPPORTED: bool = false;

/// Every signed-in operator owns their notifications — READONLY
/// included (own rows only, same as /auth/me).
const OPERATOR_ROLES: [&str; 4] = ["SUPERADMIN", "BILLING", "SUPPORT", "READONLY"];

fn require_operator(ctx: &Option<Extension<OperatorContext>>) -> Result<OperatorContext, ApiError> {
    require_roles(ctx, &OPERATOR_ROLES)
}

fn unsupported_list() -> Value {
    json!({ "supported": SUPPORTED, "data": [], "unreadCount": null })
}

fn mark_read_seam() -> ApiError {
    ApiError(HttpError::new(
        501,
        "Platform notifications table is not migrated yet \
         (supported:false; no partial write)",
    ))
}

/// GET /api/notifications — own list (empty + supported:false
/// until the table exists; unreadCount null, never a fake 0).
pub async fn list(
    State(_state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    require_operator(&ctx)?;
    Ok(Json(unsupported_list()))
}

/// GET /api/notifications/unread-count — bell badge source.
pub async fn unread_count(
    State(_state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    require_operator(&ctx)?;
    Ok(Json(json!({ "supported": SUPPORTED, "unreadCount": null })))
}

/// POST /api/notifications/{id}/read — 501 until supported,
/// never a fake success.
pub async fn mark_read(
    State(_state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(_id): Path<String>,
) -> HandlerResult {
    require_operator(&ctx)?;
    Err(mark_read_seam())
}

/// POST /api/notifications/read-all — 501 until supported.
pub async fn mark_all_read(
    State(_state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    require_operator(&ctx)?;
    Err(mark_read_seam())
}

/// Notifications router (4 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/notifications", get(list))
        .route("/api/notifications/unread-count", get(unread_count))
        .route("/api/notifications/read-all", post(mark_all_read))
        .route("/api/notifications/{id}/read", post(mark_read))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unsupported_shape_is_honest() {
        let v = unsupported_list();
        assert_eq!(v["supported"], json!(false));
        assert_eq!(v["data"], json!([]));
        // null, not 0: "unknown" must never render as "all read".
        assert!(v["unreadCount"].is_null());
    }

    #[test]
    fn readonly_operator_may_read_own_notifications() {
        let ctx = Some(Extension(OperatorContext {
            id: "op-1".into(),
            role: "READONLY".into(),
            ..Default::default()
        }));
        assert!(require_operator(&ctx).is_ok());
        assert!(require_operator(&None).is_err());
    }
}
