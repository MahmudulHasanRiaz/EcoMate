//! Settings handlers. Role gates (Node controller): reads
//! READ_ROLES, every write/test SUPERADMIN only, public routes
//! ungated. Writes run in one audit-mandatory platform tx:
//! load rows (secrets decrypted in memory) -> merge/validate ->
//! encrypt secret fields -> upsert -> public view of the result.
//! Audit payloads never carry secret values (the platform audit
//! sink records operator + purpose only).

use axum::Json;
use axum::extract::{Extension, Path, State};
use serde_json::{Map, Value, json};

use super::dto::{bad, is_email, js_len, opt_string};
use super::value::{Env, Rows, env_of};
use super::{apps, mail, repo, secret, sms, update, update_apps, value};
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, SUPERADMIN_ONLY, require_read, require_roles};
use crate::state::PlatformState;

type Ctx = Option<Extension<OperatorContext>>;

async fn load(
    state: &PlatformState,
    op: &OperatorContext,
    purpose: &str,
) -> Result<Rows, ApiError> {
    state
        .read(op, purpose, |conn| {
            Box::pin(async move { repo::load_rows(conn).await })
        })
        .await
}

async fn load_public(state: &PlatformState, purpose: &str) -> Result<Rows, ApiError> {
    state
        .system_read(purpose, |conn| {
            Box::pin(async move { repo::load_rows(conn).await })
        })
        .await
}

/// One PATCH section: merge inside the write tx, return its view.
async fn patch_section<F, V>(
    state: &PlatformState,
    ctx: &Ctx,
    purpose: &str,
    key: &'static str,
    body: Map<String, Value>,
    merge: F,
    view: V,
) -> HandlerResult
where
    F: FnOnce(&Rows, &Map<String, Value>, Env) -> Result<Value, ApiError> + Send + 'static,
    V: FnOnce(&Rows, Env) -> Value + Send + 'static,
{
    let op = require_roles(ctx, &SUPERADMIN_ONLY)?;
    let result = state
        .write(&op, purpose, |conn| {
            Box::pin(async move {
                let mut rows = repo::load_rows(conn).await?;
                let next = merge(&rows, &body, &env_of)?;
                let mut stored = next.clone();
                secret::encrypt_row(key, &mut stored, secret::cipher().as_ref())?;
                repo::upsert(conn, key, &stored).await?;
                rows.insert(key.to_string(), next);
                Ok::<_, ApiError>(view(&rows, &env_of))
            })
        })
        .await?;
    Ok(Json(result))
}

async fn get_section<V>(state: &PlatformState, ctx: &Ctx, purpose: &str, view: V) -> HandlerResult
where
    V: FnOnce(&Rows, Env) -> Value,
{
    let op = require_read(ctx)?;
    let rows = load(state, &op, purpose).await?;
    Ok(Json(view(&rows, &env_of)))
}

macro_rules! patch_handler {
    ($name:ident, $purpose:literal, $key:literal, $merge:expr, $view:expr) => {
        pub async fn $name(
            State(state): State<PlatformState>,
            ctx: Ctx,
            Json(body): Json<Map<String, Value>>,
        ) -> HandlerResult {
            patch_section(&state, &ctx, $purpose, $key, body, $merge, $view).await
        }
    };
}

macro_rules! get_handler {
    ($name:ident, $purpose:literal, $view:expr) => {
        pub async fn $name(State(state): State<PlatformState>, ctx: Ctx) -> HandlerResult {
            get_section(&state, &ctx, $purpose, $view).await
        }
    };
}

/// GET /api/settings (READ_ROLES) — Node getAll() effective shape.
pub async fn get_settings(State(state): State<PlatformState>, ctx: Ctx) -> HandlerResult {
    get_section(&state, &ctx, "settings.get", value::all_settings).await
}

get_handler!(get_retention, "settings.retention", |rows, _| {
    value::retention_view(rows)
});
get_handler!(get_saas_smtp, "settings.saas-smtp", |rows, _| {
    value::saas_view(rows, "saas_smtp")
});
get_handler!(get_saas_sms, "settings.saas-sms", |rows, _| {
    value::saas_view(rows, "saas_sms")
});
get_handler!(get_sms_gateway, "settings.sms-gateway", value::sms_public);
get_handler!(get_oauth, "settings.oauth", apps::oauth_public);
get_handler!(get_shopify_oauth, "settings.shopify-oauth", |rows, _| {
    apps::shopify_public(rows)
});
get_handler!(
    get_inbox_apps,
    "settings.inbox-channel-apps",
    apps::inbox_public
);
get_handler!(
    get_marketing_apps,
    "settings.marketing-attribution-apps",
    apps::marketing_public
);
get_handler!(get_ad_tracking, "settings.ad-tracking", |rows, _| {
    apps::ad_tracking_public(rows)
});

patch_handler!(
    patch_smtp,
    "settings.smtp.update",
    "smtp",
    |rows, body, _| update::update_smtp(rows, body),
    value::smtp_public
);
patch_handler!(
    patch_trial,
    "settings.trial.update",
    "trial_defaults",
    |rows, body, _| update::update_trial(rows, body),
    |rows, _| value::trial_view(rows)
);
patch_handler!(
    patch_billing,
    "settings.billing.update",
    "billing_settings",
    |rows, body, _| update::update_billing(rows, body),
    |rows, _| value::billing_view(rows)
);
patch_handler!(
    patch_tax,
    "settings.tax.update",
    "tax",
    |rows, body, _| update::update_tax(rows, body),
    |rows, _| value::tax_view(rows)
);
patch_handler!(
    patch_branding,
    "settings.branding.update",
    "branding",
    |rows, body, _| update::update_branding(rows, body),
    |rows, _| value::branding_view(rows)
);
patch_handler!(
    patch_maintenance,
    "settings.maintenance.update",
    "maintenance",
    |rows, body, _| update::update_maintenance(rows, body),
    |rows, _| value::maintenance_view(rows)
);
patch_handler!(
    patch_landing,
    "settings.landing.update",
    "landing",
    |rows, body, env| update::update_landing(rows, body, env),
    value::landing_view
);
patch_handler!(
    patch_org_limit,
    "settings.organization-limit.update",
    "organization_limit",
    |_, body, _| update::update_org_limit(body),
    |rows, _| apps::org_limit_view(rows)
);
patch_handler!(
    patch_retention,
    "settings.retention.update",
    "retention_settings",
    |rows, body, _| update::update_retention(rows, body),
    |rows, _| value::retention_view(rows)
);
patch_handler!(
    patch_saas_smtp,
    "settings.saas-smtp.update",
    "saas_smtp",
    |rows, body, _| update::update_saas(rows, "saas_smtp", body),
    |rows, _| value::saas_view(rows, "saas_smtp")
);
patch_handler!(
    patch_saas_sms,
    "settings.saas-sms.update",
    "saas_sms",
    |rows, body, _| update::update_saas(rows, "saas_sms", body),
    |rows, _| value::saas_view(rows, "saas_sms")
);
patch_handler!(
    patch_sms_gateway,
    "settings.sms-gateway.update",
    "sms_gateway",
    |rows, body, _| update_apps::update_sms_gateway(rows, body),
    value::sms_public
);
patch_handler!(
    patch_oauth,
    "settings.oauth.update",
    "oauth",
    |rows, body, _| update_apps::update_oauth(rows, body),
    apps::oauth_public
);
patch_handler!(
    patch_shopify_oauth,
    "settings.shopify-oauth.update",
    "shopify_oauth",
    |rows, body, _| update_apps::update_shopify(rows, body),
    |rows, _| apps::shopify_public(rows)
);
patch_handler!(
    patch_inbox_apps,
    "settings.inbox-channel-apps.update",
    "inbox_channel_apps",
    |rows, body, _| update_apps::update_inbox(rows, body),
    apps::inbox_public
);
patch_handler!(
    patch_marketing_apps,
    "settings.marketing-attribution-apps.update",
    "marketing_attribution_apps",
    |rows, body, _| update_apps::update_marketing(rows, body),
    apps::marketing_public
);

/// PATCH /api/settings/ad-tracking/{platform} (SUPERADMIN).
pub async fn patch_ad_tracking(
    State(state): State<PlatformState>,
    ctx: Ctx,
    Path(platform): Path<String>,
    Json(body): Json<Map<String, Value>>,
) -> HandlerResult {
    let view_platform = platform.clone();
    patch_section(
        &state,
        &ctx,
        "settings.ad-tracking.update",
        "ad_tracking",
        body,
        move |rows, body, _| update_apps::update_ad_tracking(rows, &platform, body),
        move |rows, _| apps::ad_platform_public(rows, &view_platform),
    )
    .await
}

/// POST /api/settings/smtp/test (SUPERADMIN).
pub async fn test_smtp(
    State(state): State<PlatformState>,
    ctx: Ctx,
    Json(body): Json<Map<String, Value>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
    let to = opt_string(&body, "to", 255)?.unwrap_or_default();
    if !is_email(&to) {
        return Err(bad("to must be an email"));
    }
    let rows = load(&state, &op, "settings.smtp.test").await?;
    let smtp = value::smtp_effective(&rows, &env_of);
    let branding = value::branding_view(&rows);
    let name = branding["platformName"].as_str().unwrap_or("EcoMate");
    let support = branding["supportEmail"].as_str().unwrap_or("");
    mail::send_test(&smtp, name, support, &to).await?;
    Ok(Json(json!({ "delivered": true })))
}

/// POST /api/settings/sms-gateway/test (SUPERADMIN).
pub async fn test_sms_gateway(
    State(state): State<PlatformState>,
    ctx: Ctx,
    Json(body): Json<Map<String, Value>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
    let to = opt_string(&body, "to", 20)?.unwrap_or_default();
    if to.is_empty()
        || js_len(&to) > 20
        || !to.chars().enumerate().all(|(i, c)| {
            c.is_ascii_digit() || matches!(c, ' ' | '-' | '(' | ')') || (i == 0 && c == '+')
        })
    {
        return Err(bad("to must be a Bangladeshi mobile number"));
    }
    let rows = load(&state, &op, "settings.sms-gateway.test").await?;
    Ok(Json(sms::test_send(&rows, &env_of, &to).await?))
}

/// GET /api/settings/sms-gateway/balance (READ_ROLES).
pub async fn get_sms_balance(State(state): State<PlatformState>, ctx: Ctx) -> HandlerResult {
    let op = require_read(&ctx)?;
    let rows = load(&state, &op, "settings.sms-gateway.balance").await?;
    Ok(Json(sms::balance(&rows, &env_of).await))
}

/// GET /api/public/branding (public).
pub async fn public_branding(State(state): State<PlatformState>) -> HandlerResult {
    let rows = load_public(&state, "settings.public.branding").await?;
    let branding = value::branding_view(&rows);
    let opt = |v: &Value| {
        let s = v.as_str().unwrap_or("");
        if s.is_empty() { Value::Null } else { json!(s) }
    };
    Ok(Json(json!({
        "platformName": branding["platformName"],
        "logoUrl": opt(&branding["logoUrl"]),
        "logoUrlLight": opt(&branding["logoUrlLight"]),
        "logoUrlDark": opt(&branding["logoUrlDark"]),
        "faviconUrl": opt(&branding["faviconUrl"]),
    })))
}

/// GET /api/public/landing-settings (public).
pub async fn public_landing(State(state): State<PlatformState>) -> HandlerResult {
    let rows = load_public(&state, "settings.public.landing").await?;
    let landing = value::landing_view(&rows, &env_of);
    let (primary, _, landing_url) = value::domain_parts(&rows, &env_of);
    Ok(Json(json!({
        "defaultLocale": landing["defaultLocale"],
        "seoIndexingEnabled": landing["seoIndexingEnabled"],
        "landingUrl": landing_url,
        "tenantDomain": primary,
    })))
}

/// GET /api/public/oauth-providers (public).
pub async fn public_oauth_providers(State(state): State<PlatformState>) -> HandlerResult {
    let rows = load_public(&state, "settings.public.oauth-providers").await?;
    Ok(Json(apps::oauth_providers_public(&rows, &env_of)))
}
