//! SourcePlatform SQL (Node sales-channel-drizzle.repository.ts).
//! GLOBAL registry table: slug PK, NO tenant_id column / no RLS —
//! the tenant tx only carries the (inert) GUC, exactly as Node.
//! capabilities TEXT[] nullable; NULL maps to [] (Node toCapabilities).
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use sqlx::PgConnection;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "sales-channel query failed");
    ApiError(HttpError::internal())
}

/// Node SOURCE_PLATFORM_SEEDS (sales-channel.constants.ts):
/// (slug, displayName, capabilities, sortOrder).
const SEEDS: &[(&str, &str, &[&str], i32)] = &[
    (
        "facebook",
        "Facebook",
        &["MARKETING_SOURCE", "MESSAGING", "SOCIAL", "AD_PLATFORM"],
        10,
    ),
    (
        "instagram",
        "Instagram",
        &["MARKETING_SOURCE", "MESSAGING", "SOCIAL", "AD_PLATFORM"],
        20,
    ),
    (
        "whatsapp",
        "WhatsApp",
        &["MARKETING_SOURCE", "MESSAGING"],
        25,
    ),
    (
        "tiktok",
        "TikTok",
        &["MARKETING_SOURCE", "MESSAGING", "SOCIAL", "AD_PLATFORM"],
        30,
    ),
    (
        "telegram",
        "Telegram",
        &["MARKETING_SOURCE", "MESSAGING"],
        35,
    ),
    (
        "threads",
        "Threads",
        &["MARKETING_SOURCE", "MESSAGING", "SOCIAL"],
        40,
    ),
    (
        "google",
        "Google",
        &["MARKETING_SOURCE", "SOCIAL", "AD_PLATFORM"],
        50,
    ),
    (
        "youtube",
        "YouTube",
        &["MARKETING_SOURCE", "SOCIAL", "AD_PLATFORM"],
        55,
    ),
    ("bing", "Bing", &["MARKETING_SOURCE", "AD_PLATFORM"], 60),
    (
        "pinterest",
        "Pinterest",
        &["MARKETING_SOURCE", "SOCIAL", "AD_PLATFORM"],
        65,
    ),
    (
        "linkedin",
        "LinkedIn",
        &["MARKETING_SOURCE", "SOCIAL", "AD_PLATFORM"],
        70,
    ),
    ("x", "X", &["MARKETING_SOURCE", "SOCIAL"], 75),
    (
        "snapchat",
        "Snapchat",
        &["MARKETING_SOURCE", "SOCIAL", "AD_PLATFORM"],
        80,
    ),
    ("reddit", "Reddit", &["MARKETING_SOURCE", "SOCIAL"], 85),
    (
        "chatgpt",
        "ChatGPT",
        &["MARKETING_SOURCE", "AI_ASSISTANT"],
        90,
    ),
    ("other", "Other / Custom", &["MARKETING_SOURCE"], 999),
    ("direct", "Direct", &["MARKETING_SOURCE"], 1000),
];

/// Insert-only seed: ON CONFLICT (slug) DO NOTHING, operator
/// customisations never clobbered (Node ensureDefaults).
pub(super) async fn ensure_defaults(conn: &mut PgConnection) -> Result<(), ApiError> {
    let mut tuples = Vec::with_capacity(SEEDS.len());
    for i in 0..SEEDS.len() {
        let n = i * 5;
        tuples.push(format!(
            "(${}, ${}, ${}, ${}::text[], ${}, \
             (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))",
            n + 1,
            n + 2,
            n + 3,
            n + 4,
            n + 5
        ));
    }
    let sql = format!(
        r#"INSERT INTO "SourcePlatform"
           (slug, "displayName", enabled, capabilities,
            "sortOrder", "createdAt", "updatedAt")
           VALUES {} ON CONFLICT (slug) DO NOTHING RETURNING slug"#,
        tuples.join(", ")
    );
    let mut query = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
    for (slug, name, caps, sort) in SEEDS {
        let caps: Vec<String> = caps.iter().map(|c| (*c).to_string()).collect();
        query = query
            .bind(*slug)
            .bind(*name)
            .bind(true)
            .bind(caps)
            .bind(*sort);
    }
    query.fetch_all(&mut *conn).await.map_err(db_err)?;
    Ok(())
}

/// Enabled platforms, sortOrder/displayName/slug order; capability
/// filter = capabilities @> ARRAY[$1]::text[] (NULL caps excluded).
pub(super) async fn list(
    conn: &mut PgConnection,
    capability: Option<&str>,
) -> Result<Vec<Value>, ApiError> {
    let rows: Vec<(String, String, bool, Option<Vec<String>>)> = sqlx::query_as(
        r#"SELECT slug, "displayName", enabled, capabilities
           FROM "SourcePlatform"
           WHERE enabled = true
             AND ($1::text IS NULL OR capabilities @> ARRAY[$1]::text[])
           ORDER BY "sortOrder" ASC, "displayName" ASC, slug ASC"#,
    )
    .bind(capability)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(rows
        .into_iter()
        .map(|(slug, display_name, enabled, capabilities)| {
            json!({
                "slug": slug,
                "displayName": display_name,
                "enabled": enabled,
                "capabilities": capabilities.unwrap_or_default(),
            })
        })
        .collect())
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::SEEDS;

    #[test]
    fn seeds_match_node_registry() {
        assert_eq!(SEEDS.len(), 17);
        assert_eq!(SEEDS[0].0, "facebook");
        assert_eq!(SEEDS[16].0, "direct");
        // google/chatgpt deliberately carry no MESSAGING.
        for slug in ["google", "chatgpt"] {
            let seed = SEEDS.iter().find(|s| s.0 == slug).unwrap();
            assert!(!seed.2.contains(&"MESSAGING"));
        }
    }
}
