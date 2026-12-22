//! content module (wave 9 lane C SQL legs). Router = route table.
//! Node routes: 40 (inventory routes.csv, main 69d487c).
//! Implemented 40; landing-cache purge is the real revalidate
//! HTTP leg when LANDING_INTERNAL_URL is set, else a named
//! conditional 501. Parity-ticked 0 (no live DB/golden yet).

pub(crate) mod dto;
mod handlers;
mod handlers_landing;
mod handlers_studies;
mod repo;
mod repo_landing;
mod repo_studies;

use axum::Router;
use axum::routing::{delete, get, post};

use crate::state::PlatformState;

/// content router (40 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route(
            "/api/blog",
            get(handlers::blog_list).post(handlers::blog_create),
        )
        .route(
            "/api/blog/categories",
            get(handlers::category_list).post(handlers::category_create),
        )
        .route(
            "/api/blog/categories/{id}",
            delete(handlers::category_delete).patch(handlers::category_update),
        )
        .route(
            "/api/blog/tags",
            get(handlers::tag_list).post(handlers::tag_create),
        )
        .route(
            "/api/blog/tags/{id}",
            delete(handlers::tag_delete).patch(handlers::tag_update),
        )
        .route(
            "/api/blog/{id}",
            delete(handlers::blog_delete)
                .get(handlers::blog_get)
                .patch(handlers::blog_update),
        )
        .route(
            "/api/case-studies",
            get(handlers_studies::case_study_list).post(handlers_studies::case_study_create),
        )
        .route(
            "/api/case-studies/{id}",
            delete(handlers_studies::case_study_delete)
                .get(handlers_studies::case_study_get)
                .patch(handlers_studies::case_study_update),
        )
        .route(
            "/api/client-reviews",
            get(handlers_studies::review_list).post(handlers_studies::review_create),
        )
        .route(
            "/api/client-reviews/{id}",
            delete(handlers_studies::review_delete)
                .get(handlers_studies::review_get)
                .patch(handlers_studies::review_update),
        )
        .route(
            "/api/landing-cache/purge",
            post(handlers_landing::cache_purge),
        )
        .route(
            "/api/landing-content",
            get(handlers_landing::landing_list).post(handlers_landing::landing_create),
        )
        .route(
            "/api/landing-content/health",
            get(handlers_landing::landing_health),
        )
        .route(
            "/api/landing-content/{id}",
            delete(handlers_landing::landing_delete).patch(handlers_landing::landing_update),
        )
        .route(
            "/api/landing-content/{id}/publish",
            post(handlers_landing::landing_publish),
        )
        .route(
            "/api/landing-content/{id}/restore/{revisionId}",
            post(handlers_landing::landing_restore),
        )
        .route(
            "/api/landing-content/{id}/revisions",
            get(handlers_landing::landing_revisions),
        )
        .route("/api/public/blog", get(handlers::public_blog_list))
        .route(
            "/api/public/blog/categories",
            get(handlers::public_blog_categories),
        )
        .route(
            "/api/public/blog/{slug}",
            get(handlers::public_blog_by_slug),
        )
        .route(
            "/api/public/case-studies",
            get(handlers_studies::public_case_studies),
        )
        .route(
            "/api/public/case-studies/{slug}",
            get(handlers_studies::public_case_study),
        )
        .route(
            "/api/public/client-reviews",
            get(handlers_studies::public_reviews),
        )
        .route(
            "/api/public/landing-content",
            get(handlers_landing::public_landing),
        )
        .route(
            "/api/public/landing-content/legal/{doc}",
            get(handlers_landing::public_legal),
        )
        .with_state(state)
}
