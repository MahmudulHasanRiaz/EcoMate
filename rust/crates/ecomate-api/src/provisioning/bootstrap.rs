//! Tenant bootstrap seed + rollback + CMS template pages (Node
//! tenant-bootstrap.service.ts +
//! provisioning-bootstrap-drizzle.repository.ts +
//! cms-pages ensureTemplatePages). One write tx with a
//! tenant-scoped advisory lock; every leg create-only so retries
//! never duplicate or overwrite owner-changed rows. Secrets:
//! passwordHash never reaches this module; PaymentGateway
//! credentials are written only as the literal '{}' and never
//! selected; rollback deletes RETURNING id/key only.

use std::collections::HashMap;
use std::str::FromStr;

use rust_decimal::Decimal;

use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::{ApiError, ProvisionInput};
use super::repo::db_err;

const ORDER_STATUSES: &[(&str, &str, bool, bool, i64)] = &[
    ("Pending", "#F59E0B", true, false, 0),
    ("Payment Pending", "#F59E0B", false, false, 1),
    ("Payment Verifying", "#8B5CF6", false, false, 2),
    ("Hold", "#D97706", false, false, 3),
    ("Recall", "#F97316", false, false, 4),
    ("No Response", "#64748B", false, false, 5),
    ("Confirmed", "#3B82F6", false, false, 6),
    ("Packed", "#059669", false, false, 7),
    ("Packing Hold", "#D97706", false, false, 8),
    ("Shipping", "#06B6D4", false, false, 9),
    ("Delivered", "#10B981", false, true, 10),
    ("Partial", "#F59E0B", false, false, 11),
    ("Return Pending", "#EC4899", false, false, 12),
    ("Returned", "#DC2626", false, true, 13),
    ("Damaged", "#991B1B", false, true, 14),
    ("Cancelled", "#EF4444", false, true, 15),
];

const PAYMENT_OPTIONS: &[(&str, &str, &str, i64)] = &[
    (
        "FULL_PAYMENT",
        "Full Payment",
        "Pay the full order amount online",
        1,
    ),
    (
        "PARTIAL_PAYMENT",
        "Partial Payment",
        "Pay a partial amount online, rest on delivery",
        2,
    ),
    (
        "CASH_ON_DELIVERY",
        "Cash on Delivery",
        "Pay in cash when order is delivered",
        3,
    ),
];

const EMAIL_TEMPLATES: &[(&str, &str, &str, &[&str])] = &[
    (
        "Order Confirmation",
        "Your order {{orderNumber}} is confirmed",
        "<p>Hi {{customerName}},</p><p>We have received your order {{orderNumber}} for {{orderTotal}}.</p><p>We will let you know as soon as it ships.</p>",
        &["customerName", "orderNumber", "orderTotal"],
    ),
    (
        "Welcome",
        "Welcome to {{storeName}}",
        "<p>Hi {{customerName}},</p><p>Thanks for joining {{storeName}}. Browse the store any time.</p>",
        &["customerName", "storeName"],
    ),
];

/// Node ownerNameParts: first/last name + base username.
pub(super) fn owner_name_parts(
    owner_name: Option<&str>,
    name: &str,
    owner_email: &str,
    slug: &str,
) -> (String, String, String) {
    let full = owner_name
        .filter(|s| !s.is_empty())
        .unwrap_or(if name.is_empty() { "Store Owner" } else { name });
    let mut parts = full.split_whitespace();
    let first = parts.next().unwrap_or("Store").to_string();
    let rest: Vec<&str> = parts.collect();
    let last = if rest.is_empty() {
        "Owner".to_string()
    } else {
        rest.join(" ")
    };
    let local = owner_email.split('@').next().unwrap_or_default();
    let seed = if local.is_empty() { slug } else { local };
    let mut username = String::new();
    let mut last_dash = true;
    for ch in seed.to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            username.push(ch);
            last_dash = false;
        } else if !last_dash {
            username.push('-');
            last_dash = true;
        }
    }
    let username: String = username
        .trim_matches('-')
        .chars()
        .take(24)
        .collect::<String>()
        .trim_end_matches('-')
        .to_string();
    let username = if username.is_empty() {
        "owner".to_string()
    } else {
        username
    };
    (first, last, username)
}

/// Non-secret seed settings only (Node buildSettingsValues).
/// Delivery (Boss 2026-12-30): NO silent 60/1000 seed. Only a
/// merchant-confirmed inside/outside pair writes a rate (mode +
/// inside charge here, zone groups in `ensure_delivery_zones`);
/// unconfirmed tenants start with no rate and the admin
/// confirmation step collects it before orders can be placed.
pub(super) fn seed_settings(input: &ProvisionInput) -> Vec<(String, String)> {
    let mut values = vec![
        ("store_name".to_string(), input.name.clone()),
        ("store_email".to_string(), input.owner_email.clone()),
        (
            "store_phone".to_string(),
            input.owner_phone.clone().unwrap_or_default(),
        ),
        ("currency".to_string(), "BDT".to_string()),
        ("currency_symbol".to_string(), "৳".to_string()),
        ("search_engine_indexing".to_string(), "false".to_string()),
        ("homepage_sections".to_string(), "[]".to_string()),
    ];
    if let Some((inside, outside)) = &input.delivery_charges
        && let (Ok(inside), Ok(outside)) = (Decimal::from_str(inside), Decimal::from_str(outside))
    {
        let (settings, _) = ecomate_domain::settings::confirmed_delivery_config(
            inside,
            outside,
            &crate::delivery_areas::district_names(),
        );
        values.extend(settings);
    }
    if let Some(domain) = input.canonical_domain.as_deref().filter(|s| !s.is_empty()) {
        values.push(("canonical_domain".to_string(), domain.to_string()));
        values.push(("storefront_url".to_string(), domain.to_string()));
    }
    values
}

async fn lock_tenant(conn: &mut PgConnection, tenant_id: Uuid) -> Result<(), ApiError> {
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended('provisioning.tenant-bootstrap:' || $1, 0))",
    )
    .bind(tenant_id.to_string())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

async fn ensure_owner(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    input: &ProvisionInput,
    central_user_id: Option<&str>,
) -> Result<String, ApiError> {
    let existing: Option<(String, Option<String>)> = sqlx::query_as(
        r#"SELECT id, "betterAuthUserId" FROM "User"
           WHERE tenant_id = $1 AND email = $2 LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(&input.owner_email)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if let Some((id, better_auth_id)) = existing {
        if better_auth_id.is_none()
            && let Some(central) = central_user_id
        {
            sqlx::query(
                r#"UPDATE "User" SET "betterAuthUserId" = $3,
                     "emailVerified" = true, "updatedAt" = (now() AT TIME ZONE 'UTC')
                   WHERE tenant_id = $1 AND id = $2 RETURNING id"#,
            )
            .bind(tenant_id)
            .bind(&id)
            .bind(central)
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        }
        return Ok(id);
    }
    let (first, last, base_username) = owner_name_parts(
        input.owner_name.as_deref(),
        &input.name,
        &input.owner_email,
        &input.slug,
    );
    let mut username = base_username.clone();
    let mut suffix = 1;
    loop {
        let taken: Option<(String,)> = sqlx::query_as(
            r#"SELECT id FROM "User" WHERE tenant_id = $1 AND username = $2 LIMIT 1"#,
        )
        .bind(tenant_id)
        .bind(&username)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        if taken.is_none() {
            break;
        }
        username = format!("{base_username}-{suffix}");
        suffix += 1;
    }
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        r#"INSERT INTO "User" (tenant_id, id, "firstName", "lastName",
             username, email, "phoneNumber", "emailVerified",
             "betterAuthUserId", status, "createdAt", "updatedAt")
           VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8,
             'active'::"UserStatus", (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) RETURNING id"#
    )
    .bind(tenant_id)
    .bind(&id)
    .bind(&first)
    .bind(&last)
    .bind(&username)
    .bind(&input.owner_email)
    .bind(input.owner_phone.as_deref().unwrap_or_default())
    .bind(central_user_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(id)
}

async fn ensure_presets(conn: &mut PgConnection, tenant_id: Uuid) -> Result<i64, ApiError> {
    let presets: Vec<(&str, &str, Vec<String>, bool)> = vec![
        (
            "Manager",
            "Full store management access (built-in)",
            crate::guard::all_permissions(),
            true,
        ),
        (
            "Staff",
            "Everyday staff access (built-in)",
            crate::guard::EMPLOYEE_DEFAULT_PERMISSIONS
                .iter()
                .map(|s| s.to_string())
                .collect(),
            true,
        ),
        (
            "Packer",
            "Packing module access",
            crate::guard::module_permission_keys("packing")
                .iter()
                .map(|s| s.to_string())
                .collect(),
            false,
        ),
        (
            "Cashier",
            "POS module access",
            crate::guard::module_permission_keys("pos")
                .iter()
                .map(|s| s.to_string())
                .collect(),
            false,
        ),
        (
            "Order Manager",
            "Order management and courier booking access",
            crate::guard::module_permission_keys("orders")
                .iter()
                .map(|s| s.to_string())
                .collect(),
            false,
        ),
    ];
    let mut created = 0;
    for (name, description, permissions, is_system) in presets {
        let rows: Vec<(String,)> = sqlx::query_as(
            r#"INSERT INTO "AccessPreset" (tenant_id, id, name, description,
                 permissions, "isSystem", "createdAt", "updatedAt")
               VALUES ($1, $2, $3, $4,
                 ARRAY(SELECT jsonb_array_elements_text($5::jsonb)), $6,
                 (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))
               ON CONFLICT (tenant_id, name) DO NOTHING RETURNING id"#,
        )
        .bind(tenant_id)
        .bind(Uuid::new_v4().to_string())
        .bind(name)
        .bind(description)
        .bind(Value::Array(permissions.into_iter().map(Value::String).collect()).to_string())
        .bind(is_system)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        if !rows.is_empty() {
            created += 1;
        }
    }
    Ok(created)
}

async fn ensure_order_statuses(conn: &mut PgConnection, tenant_id: Uuid) -> Result<i64, ApiError> {
    let mut map: HashMap<String, String> = HashMap::new();
    let mut created: Vec<String> = Vec::new();
    for (name, color, is_initial, is_final, sort_order) in ORDER_STATUSES {
        let rows: Vec<(String,)> = sqlx::query_as(
            r#"INSERT INTO "OrderStatus" (tenant_id, id, name, color,
                 "nextStatuses", "isInitial", "isFinal", "sortOrder", "createdAt")
               VALUES ($1, $2, $3, $4, '[]'::jsonb, $5, $6, $7, (now() AT TIME ZONE 'UTC'))
               ON CONFLICT (tenant_id, name) DO NOTHING RETURNING id"#,
        )
        .bind(tenant_id)
        .bind(Uuid::new_v4().to_string())
        .bind(name)
        .bind(color)
        .bind(is_initial)
        .bind(is_final)
        .bind(sort_order)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        if let Some((id,)) = rows.into_iter().next() {
            map.insert(name.to_string(), id);
            created.push(name.to_string());
        } else {
            let existing: Option<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "OrderStatus" WHERE tenant_id = $1 AND name = $2 LIMIT 1"#,
            )
            .bind(tenant_id)
            .bind(name)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
            if let Some((id,)) = existing {
                map.insert(name.to_string(), id);
            }
        }
    }
    for (name, next_names) in ecomate_domain::orders::ORDER_TRANSITIONS {
        if !created.iter().any(|c| c == name) {
            continue;
        }
        let ids: Vec<String> = next_names
            .iter()
            .filter_map(|next| map.get(*next).cloned())
            .collect();
        if ids.is_empty() {
            continue;
        }
        sqlx::query(
            r#"UPDATE "OrderStatus" SET "nextStatuses" = $3::jsonb
               WHERE tenant_id = $1 AND id = $2 RETURNING id"#,
        )
        .bind(tenant_id)
        .bind(&map[*name])
        .bind(Value::Array(ids.into_iter().map(Value::String).collect()).to_string())
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    Ok(created.len() as i64)
}

async fn ensure_settings(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    input: &ProvisionInput,
) -> Result<i64, ApiError> {
    let mut created = 0;
    for (key, value) in seed_settings(input) {
        let rows: Vec<(String,)> = sqlx::query_as(
            r#"INSERT INTO "SystemSetting" (tenant_id, key, value, "updatedAt")
               VALUES ($1, $2, $3, (now() AT TIME ZONE 'UTC'))
               ON CONFLICT (tenant_id, key) DO NOTHING RETURNING key"#,
        )
        .bind(tenant_id)
        .bind(&key)
        .bind(&value)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        if !rows.is_empty() {
            created += 1;
        }
    }
    Ok(created)
}

/// Confirmed onboarding zones (inside Dhaka / outside Dhaka).
/// Create-only like every bootstrap leg: a tenant that already
/// has zone groups keeps them untouched on re-provision.
async fn ensure_delivery_zones(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    input: &ProvisionInput,
) -> Result<i64, ApiError> {
    let Some((inside, outside)) = &input.delivery_charges else {
        return Ok(0);
    };
    let (Ok(inside), Ok(outside)) = (Decimal::from_str(inside), Decimal::from_str(outside)) else {
        return Ok(0);
    };
    let (existing,): (i64,) =
        sqlx::query_as(r#"SELECT count(*) FROM "ShippingZoneGroup" WHERE tenant_id = $1"#)
            .bind(tenant_id)
            .fetch_one(&mut *conn)
            .await
            .map_err(db_err)?;
    if existing > 0 {
        return Ok(0);
    }
    let (_, zones) = ecomate_domain::settings::confirmed_delivery_config(
        inside,
        outside,
        &crate::delivery_areas::district_names(),
    );
    let mut created = 0;
    for (label, amount, districts) in zones {
        sqlx::query(
            r#"INSERT INTO "ShippingZoneGroup"
               (tenant_id,id,label,type,amount,districts,"isActive","createdAt","updatedAt")
               VALUES ($1,$2,$3,'custom_amount',$4::numeric,$5::jsonb,true,
                       (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))"#,
        )
        .bind(tenant_id)
        .bind(Uuid::new_v4())
        .bind(label)
        .bind(amount.to_string())
        .bind(Value::Array(
            districts.into_iter().map(Value::String).collect(),
        ))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        created += 1;
    }
    Ok(created)
}

async fn ensure_warehouse(conn: &mut PgConnection, tenant_id: Uuid) -> Result<i64, ApiError> {
    let rows: Vec<(String,)> = sqlx::query_as(
        r#"INSERT INTO "Warehouse" (tenant_id, id, name, slug, type,
             address, city, "isActive", "createdAt", "updatedAt")
           VALUES ($1, $2, 'Main Showroom', 'main-showroom',
             'showroom'::"WarehouseType", 'Main Store Address', 'Dhaka',
             true, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))
           ON CONFLICT (tenant_id, slug) DO NOTHING RETURNING id"#,
    )
    .bind(tenant_id)
    .bind(Uuid::new_v4().to_string())
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(i64::from(!rows.is_empty()))
}

async fn ensure_store_location(conn: &mut PgConnection, tenant_id: Uuid) -> Result<i64, ApiError> {
    let existing: Option<(String,)> = sqlx::query_as(
        r#"SELECT id FROM "StoreLocation" WHERE tenant_id = $1 AND name = 'Main Store' LIMIT 1"#,
    )
    .bind(tenant_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if existing.is_some() {
        return Ok(0);
    }
    sqlx::query(
        r#"INSERT INTO "StoreLocation" (tenant_id, id, name, type, address,
             city, "isActive", "sortOrder", "createdAt", "updatedAt")
           VALUES ($1, $2, 'Main Store', 'SHOWROOM', 'Main Store Address',
             'Dhaka', true, 0, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) RETURNING id"#
    )
    .bind(tenant_id)
    .bind(Uuid::new_v4().to_string())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(1)
}

async fn ensure_payment(conn: &mut PgConnection, tenant_id: Uuid) -> Result<(), ApiError> {
    for (option_type, name, description, sort_order) in PAYMENT_OPTIONS {
        sqlx::query(
            r#"INSERT INTO "PaymentOption" (tenant_id, id, type, name,
                 description, enabled, "sortOrder", "createdAt", "updatedAt")
               VALUES ($1, $2, $3::"PaymentOptionType", $4, $5, true, $6,
                 (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))
               ON CONFLICT (tenant_id, type) DO NOTHING RETURNING id"#,
        )
        .bind(tenant_id)
        .bind(Uuid::new_v4().to_string())
        .bind(option_type)
        .bind(name)
        .bind(description)
        .bind(sort_order)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    // Credentials written only as literal '{}', never selected.
    sqlx::query(
        r#"INSERT INTO "PaymentGateway" (tenant_id, id, code, name, type,
             "paymentOptionType", enabled, mode, credentials, "sortOrder",
             "createdAt", "updatedAt")
           VALUES ($1, $2, 'cash', 'Cash', 'cash',
             'CASH_ON_DELIVERY'::"PaymentOptionType", true, 'personal',
             '{}'::jsonb, 1, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))
           ON CONFLICT (tenant_id, code) DO NOTHING RETURNING id"#,
    )
    .bind(tenant_id)
    .bind(Uuid::new_v4().to_string())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

async fn ensure_email_templates(conn: &mut PgConnection, tenant_id: Uuid) -> Result<i64, ApiError> {
    let mut created = 0;
    for (name, subject, body, variables) in EMAIL_TEMPLATES {
        let rows: Vec<(String,)> = sqlx::query_as(
            r#"INSERT INTO "EmailTemplate" (tenant_id, id, name, subject,
                 body, variables, "createdAt", "updatedAt")
               VALUES ($1, $2, $3, $4, $5, $6::jsonb, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))
               ON CONFLICT (tenant_id, name) DO NOTHING RETURNING id"#
        )
        .bind(tenant_id)
        .bind(Uuid::new_v4().to_string())
        .bind(name)
        .bind(subject)
        .bind(body)
        .bind(
            Value::Array(variables.iter().map(|v| json!(v)).collect()).to_string(),
        )
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        if !rows.is_empty() {
            created += 1;
        }
    }
    Ok(created)
}

/// Whole bootstrap seed in the caller's write tx.
pub(super) async fn bootstrap(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    input: &ProvisionInput,
    central_user_id: Option<&str>,
) -> Result<Value, ApiError> {
    lock_tenant(conn, tenant_id).await?;
    let owner_user_id = ensure_owner(conn, tenant_id, input, central_user_id).await?;
    let presets_created = ensure_presets(conn, tenant_id).await?;
    let order_statuses_created = ensure_order_statuses(conn, tenant_id).await?;
    let settings_created = ensure_settings(conn, tenant_id, input).await?;
    let delivery_zones_created = ensure_delivery_zones(conn, tenant_id, input).await?;
    let warehouses_created = ensure_warehouse(conn, tenant_id).await?;
    let store_locations_created = ensure_store_location(conn, tenant_id).await?;
    ensure_payment(conn, tenant_id).await?;
    let email_templates_created = ensure_email_templates(conn, tenant_id).await?;
    Ok(json!({
        "ownerUserId": owner_user_id,
        "presetsCreated": presets_created,
        "orderStatusesCreated": order_statuses_created,
        "settingsCreated": settings_created,
        "deliveryZonesCreated": delivery_zones_created,
        "warehousesCreated": warehouses_created,
        "storeLocationsCreated": store_locations_created,
        "emailTemplatesCreated": email_templates_created,
    }))
}

/// Whole rollback in the caller's write tx. PaymentOption rows
/// are deliberately left (Node parity).
pub(super) async fn rollback(conn: &mut PgConnection, tenant_id: Uuid) -> Result<Value, ApiError> {
    lock_tenant(conn, tenant_id).await?;
    sqlx::query(r#"LOCK TABLE "Order", "Product", "Employee" IN SHARE MODE"#)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    let (orders, products, employees): (i64, i64, i64) = sqlx::query_as(
        r#"SELECT
             (SELECT count(*)::bigint FROM "Order" WHERE tenant_id = $1),
             (SELECT count(*)::bigint FROM "Product" WHERE tenant_id = $1),
             (SELECT count(*)::bigint FROM "Employee" WHERE tenant_id = $1)"#,
    )
    .bind(tenant_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    if orders > 0 || products > 0 || employees > 0 {
        return Err(ApiError::conflict(
            "Tenant already contains business data; refusing to roll back the bootstrap seed",
        ));
    }
    let mut counts: Vec<(&str, i64)> = Vec::new();
    for (key, sql) in [
        (
            "cmsPages",
            r#"DELETE FROM "CmsPage" WHERE tenant_id = $1 RETURNING id"#,
        ),
        (
            "emailTemplates",
            r#"DELETE FROM "EmailTemplate" WHERE tenant_id = $1 RETURNING id"#,
        ),
        (
            "accessPresets",
            r#"DELETE FROM "AccessPreset" WHERE tenant_id = $1 RETURNING id"#,
        ),
        (
            "paymentGateways",
            r#"DELETE FROM "PaymentGateway" WHERE tenant_id = $1 RETURNING id"#,
        ),
        (
            "orderStatusTransitions",
            r#"DELETE FROM "OrderStatusTransition" WHERE tenant_id = $1 RETURNING id"#,
        ),
        (
            "orderStatuses",
            r#"DELETE FROM "OrderStatus" WHERE tenant_id = $1 RETURNING id"#,
        ),
        (
            "systemSettings",
            r#"DELETE FROM "SystemSetting" WHERE tenant_id = $1 RETURNING key"#,
        ),
        (
            "storeLocations",
            r#"DELETE FROM "StoreLocation" WHERE tenant_id = $1 RETURNING id"#,
        ),
        (
            "warehouses",
            r#"DELETE FROM "Warehouse" WHERE tenant_id = $1 RETURNING id"#,
        ),
        (
            "userSettings",
            r#"DELETE FROM "UserSettings" WHERE tenant_id = $1 AND "userId" IN
                 (SELECT id FROM "User" WHERE tenant_id = $1) RETURNING id"#,
        ),
        (
            "users",
            r#"DELETE FROM "User" WHERE tenant_id = $1 RETURNING id"#,
        ),
    ] {
        let rows: Vec<(String,)> = sqlx::query_as(sql)
            .bind(tenant_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(db_err)?;
        counts.push((key, rows.len() as i64));
    }
    let mut deleted = serde_json::Map::new();
    for (key, count) in counts {
        deleted.insert(key.to_string(), json!(count));
    }
    Ok(Value::Object(deleted))
}

/// Owner read for password reset: id/email only.
pub(super) async fn find_owner_by_email(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    email: &str,
) -> Result<Option<(String, String)>, ApiError> {
    sqlx::query_as(r#"SELECT id, email FROM "User" WHERE tenant_id = $1 AND email = $2 LIMIT 1"#)
        .bind(tenant_id)
        .bind(email)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)
}

// ── CMS template pages ─────────────────────────────────────────

pub(super) struct TemplatePage {
    pub key: &'static str,
    pub slug: &'static str,
    pub title: &'static str,
    pub default_config: Value,
    pub settings_keys: &'static [(&'static str, &'static [&'static str])],
}

pub(super) fn template_pages() -> Vec<TemplatePage> {
    vec![
        TemplatePage {
            key: "careers",
            slug: "careers",
            title: "Careers",
            default_config: json!({"hero": {"title": "", "subtitle": "", "image": ""}, "jobs": [], "benefits": [], "application": {"email": "", "ctaText": "Send Spontaneous CV"}}),
            settings_keys: &[],
        },
        TemplatePage {
            key: "about",
            slug: "about",
            title: "About Us",
            default_config: json!({"story": "", "tagline": "", "values": [], "image": ""}),
            settings_keys: &[("story", &["about_us_text"])],
        },
        TemplatePage {
            key: "company",
            slug: "company",
            title: "Company",
            default_config: json!({"name": "", "registration": "", "certifications": "", "teamSize": "", "ceoName": "", "established": "", "tagline": "", "philosophy": "", "vision": "", "impact": "", "image": ""}),
            settings_keys: &[
                ("registration", &["company_registration"]),
                ("certifications", &["company_certifications"]),
                ("teamSize", &["company_team_size"]),
                ("ceoName", &["company_ceo_name"]),
            ],
        },
        TemplatePage {
            key: "faq",
            slug: "faq",
            title: "FAQ",
            default_config: json!({"items": []}),
            settings_keys: &[("items", &["faq_items"])],
        },
        TemplatePage {
            key: "contact",
            slug: "support",
            title: "Contact / Support",
            default_config: json!({"phone": "", "email": "", "address": "", "whatsapp": "", "hours": []}),
            settings_keys: &[
                ("phone", &["store_phone"]),
                ("email", &["store_email"]),
                ("address", &["store_address"]),
                ("whatsapp", &["social_whatsapp"]),
                ("hours", &["hours_details"]),
            ],
        },
        TemplatePage {
            key: "stores",
            slug: "stores",
            title: "Stores",
            default_config: json!({"stores": []}),
            settings_keys: &[],
        },
        TemplatePage {
            key: "delivery-areas",
            slug: "delivery-areas",
            title: "Delivery Areas",
            default_config: json!({"areas": [], "freeDeliveryMin": 0}),
            settings_keys: &[],
        },
        TemplatePage {
            key: "terms-conditions",
            slug: "terms-conditions",
            title: "Terms & Conditions",
            default_config: json!({"intro": "", "sections": []}),
            settings_keys: &[],
        },
        TemplatePage {
            key: "privacy-policy",
            slug: "privacy-policy",
            title: "Privacy Policy",
            default_config: json!({"intro": "", "sections": []}),
            settings_keys: &[],
        },
        TemplatePage {
            key: "refund-policy",
            slug: "refund-policy",
            title: "Refund Policy",
            default_config: json!({"intro": "", "sections": [], "notice": {"title": "", "body": ""}, "contactEmail": ""}),
            settings_keys: &[],
        },
        TemplatePage {
            key: "exchange-policy",
            slug: "exchange-policy",
            title: "Exchange Policy",
            default_config: json!({"intro": "", "quote": "", "sections": []}),
            settings_keys: &[],
        },
        TemplatePage {
            key: "shipping-policy",
            slug: "shipping-policy",
            title: "Shipping Policy",
            default_config: json!({"intro": "", "sections": [], "deliveryCharge": 0, "freeDeliveryMin": 0}),
            settings_keys: &[("sections", &["shipping_info"])],
        },
        TemplatePage {
            key: "download",
            slug: "download",
            title: "Download App",
            default_config: json!({"androidUrl": "", "iosUrl": "", "heading": "", "description": "", "image": "", "features": [], "qrCodeUrl": "", "version": "", "apkUrl": ""}),
            settings_keys: &[],
        },
    ]
}

/// Node migrateTemplateConfig intent: first non-empty setting
/// wins; JSON object/array/null parses, else plain string.
/// (Node queries config-field names instead of setting keys, so
/// its migration never matches — implemented as intended here.)
pub(super) fn migrate_config(page: &TemplatePage, settings: &HashMap<String, String>) -> Value {
    let mut config = page.default_config.clone();
    for (field, setting_keys) in page.settings_keys {
        for key in *setting_keys {
            let Some(raw) = settings.get(*key).filter(|v| !v.is_empty()) else {
                continue;
            };
            let value = match serde_json::from_str::<Value>(raw) {
                Ok(parsed) if parsed.is_object() || parsed.is_array() || parsed.is_null() => parsed,
                _ => Value::String(raw.clone()),
            };
            config[field] = value;
            break;
        }
    }
    config
}

/// Existing template slugs + all settings the migration reads,
/// in the caller's read tx.
pub(super) async fn cms_snapshot(
    conn: &mut PgConnection,
    tenant_id: Uuid,
) -> Result<(Vec<String>, HashMap<String, String>), ApiError> {
    let slugs: Vec<String> =
        sqlx::query_scalar(r#"SELECT slug FROM "CmsPage" WHERE tenant_id = $1"#)
            .bind(tenant_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(db_err)?;
    let keys: Vec<String> = template_pages()
        .iter()
        .flat_map(|page| page.settings_keys.iter())
        .flat_map(|(_, keys)| keys.iter().map(|k| k.to_string()))
        .collect();
    let rows: Vec<(String, String)> = sqlx::query_as(
        r#"SELECT key, value FROM "SystemSetting"
           WHERE tenant_id = $1 AND key = ANY($2::text[])"#,
    )
    .bind(tenant_id)
    .bind(&keys)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok((slugs, rows.into_iter().collect()))
}

/// Insert one template page in the caller's write tx.
pub(super) async fn insert_template_page(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    page: &TemplatePage,
    config: &Value,
) -> Result<(), ApiError> {
    sqlx::query(
        r#"INSERT INTO "CmsPage" (tenant_id, id, slug, title, content,
             "isActive", "showInFooter", "sortOrder", type, "templateKey",
             config, "metaDescription", "ogImage", "effectiveDate", version,
             "createdAt", "updatedAt")
           VALUES ($1, $2, $3, $4, '', true, false, 0, 'template', $5,
             $6::jsonb, NULL, NULL, NULL, 1, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))
           RETURNING id"#,
    )
    .bind(tenant_id)
    .bind(Uuid::new_v4().to_string())
    .bind(page.slug)
    .bind(page.title)
    .bind(page.key)
    .bind(config.to_string())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn owner_parts_and_username() {
        let (first, last, user) = owner_name_parts(
            Some("  Jane  Doe Smith "),
            "Shop",
            "Jane.Doe+x@Example.com",
            "shop",
        );
        assert_eq!(first, "Jane");
        assert_eq!(last, "Doe Smith");
        assert_eq!(user, "jane-doe-x");
        let (first, last, user) = owner_name_parts(None, "", "@example.com", "my-shop");
        assert_eq!(first, "Store");
        assert_eq!(last, "Owner");
        assert_eq!(user, "my-shop");
        let (_, _, user) = owner_name_parts(None, "Shop", "!!!@example.com", "shop");
        assert_eq!(user, "owner");
    }

    #[test]
    fn cms_migration_intended_keys() {
        let pages = template_pages();
        assert_eq!(pages.len(), 13);
        let contact = pages.iter().find(|p| p.key == "contact").unwrap();
        let settings: HashMap<String, String> = [
            ("store_phone".to_string(), "0123".to_string()),
            ("store_email".to_string(), "a@example.com".to_string()),
            (
                "hours_details".to_string(),
                "[{\"day\":\"Sat\"}]".to_string(),
            ),
        ]
        .into_iter()
        .collect();
        let config = migrate_config(contact, &settings);
        assert_eq!(config["phone"], json!("0123"));
        assert_eq!(config["hours"][0]["day"], json!("Sat"));
        assert_eq!(config["address"], json!(""));
    }

    #[test]
    fn seed_settings_canonical() {
        let mut input = ProvisionInput {
            tenant_id: Uuid::new_v4().to_string(),
            slug: "shop".into(),
            name: "Shop".into(),
            owner_email: "a@example.com".into(),
            owner_phone: None,
            owner_name: None,
            canonical_domain: Some("shop.example.com".into()),
            delivery_charges: None,
        };
        let settings = seed_settings(&input);
        // No silent delivery seed: unconfirmed = no rate rows.
        assert!(
            !settings
                .iter()
                .any(|(k, _)| k == "delivery_charge" || k == "free_delivery_min")
        );
        // Confirmed pair (explicit free inside) seeds exactly it.
        input.delivery_charges = Some(("0".into(), "120".into()));
        let settings = seed_settings(&input);
        assert!(
            settings
                .iter()
                .any(|(k, v)| k == "delivery_charge" && v == "0")
        );
        assert!(
            settings
                .iter()
                .any(|(k, v)| k == "shipping_mode" && v == "auto_district")
        );
        assert!(!settings.iter().any(|(k, _)| k == "free_delivery_min"));
        assert!(
            settings
                .iter()
                .any(|(k, v)| k == "canonical_domain" && v == "shop.example.com")
        );
        assert!(
            settings
                .iter()
                .any(|(k, v)| k == "store_phone" && v.is_empty())
        );
    }
}
