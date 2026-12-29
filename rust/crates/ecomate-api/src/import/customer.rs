//! Node CustomersService.findOrCreateCustomer as used by order
//! import (phone + name, no email/ip): linked-phone resolution,
//! existing CustomerProfile, legacy UserProfile, else create
//! User + UserSettings + CustomerProfile with the same id.
//! Existing identity is never rewritten.
use super::dto::{Ctx, Fail, SResult};
use ecomate_domain::orders::normalize_phone;
use uuid::Uuid;

/// Node normalize-or-fallback: BD normalize, else cleaned
/// `+digits` when 7..=15 chars, else None. Shared by order import
/// preload/process and find-or-create.
pub(super) fn normalize_or_fallback(phone: &str) -> Option<String> {
    if let Some(n) = normalize_phone(phone) {
        return Some(n);
    }
    let cleaned: String = ecomate_core::phone::fold_bangla_digits(phone)
        .chars()
        .filter(|c| c.is_ascii_digit() || *c == '+')
        .collect();
    if (7..=15).contains(&cleaned.len()) {
        Some(if cleaned.starts_with('+') {
            cleaned
        } else {
            format!("+{cleaned}")
        })
    } else {
        None
    }
}

async fn link_phone(ctx: &Ctx, customer_id: &str, phone: &str) -> SResult<()> {
    // Node linkPhones normalizes first; un-normalizable numbers are
    // silently not linked. Conflict with another owner throws, but
    // every find-or-create call site catches and ignores it.
    let Some(normalized) = normalize_phone(phone) else {
        return Ok(());
    };
    let t = ctx.tenant;
    let (cid, ph) = (customer_id.to_string(), normalized);
    ctx.run(|conn| {
        Box::pin(async move {
            let owner: Option<(String,)> = sqlx::query_as(
                r#"SELECT "customerProfileId" FROM "CustomerPhone"
                   WHERE tenant_id=$1::uuid AND phone=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&ph)
            .fetch_optional(&mut *conn)
            .await?;
            match owner {
                Some((o,)) if o != cid => Err(Fail::from(
                    "This phone number is already linked to another customer.",
                )),
                Some(_) => Ok(()),
                None => {
                    sqlx::query(
                        r#"INSERT INTO "CustomerPhone"
                             (tenant_id, id, "customerProfileId", phone, source, "createdAt")
                           VALUES ($1::uuid,$2,$3,$4,'primary',now())"#,
                    )
                    .bind(t)
                    .bind(Uuid::new_v4().to_string())
                    .bind(&cid)
                    .bind(&ph)
                    .execute(&mut *conn)
                    .await?;
                    Ok(())
                }
            }
        })
    })
    .await
}

pub(super) async fn find_or_create_customer(ctx: &Ctx, phone: &str, name: &str) -> SResult<String> {
    let normalized =
        normalize_or_fallback(phone).ok_or_else(|| Fail::from("Invalid phone number format"))?;
    let t = ctx.tenant;

    // 1. Linked number (primary or secondary) resolves the customer.
    // Node resolveCustomerIdByPhones normalizes again: a fallback
    // (non-BD) number never resolves through the link table.
    if let Some(linkable) = normalize_phone(&normalized) {
        let linked: Option<(String,)> = ctx
            .run(|conn| {
                let ph = linkable.clone();
                Box::pin(async move {
                    let r = sqlx::query_as(
                        r#"SELECT "customerProfileId" FROM "CustomerPhone"
                           WHERE tenant_id=$1::uuid AND phone=$2 LIMIT 1"#,
                    )
                    .bind(t)
                    .bind(&ph)
                    .fetch_optional(&mut *conn)
                    .await?;
                    Ok(r)
                })
            })
            .await?;
        if let Some((customer_id,)) = linked {
            let owner: Option<(String, Option<String>)> = ctx
                .run(|conn| {
                    let cid = customer_id.clone();
                    Box::pin(async move {
                        let r = sqlx::query_as(
                            r#"SELECT id, phone FROM "CustomerProfile"
                               WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
                        )
                        .bind(t)
                        .bind(&cid)
                        .fetch_optional(&mut *conn)
                        .await?;
                        Ok(r)
                    })
                })
                .await?;
            if let Some((id, owner_phone)) = owner {
                if let Some(p) = owner_phone {
                    let _ = link_phone(ctx, &id, &p).await;
                }
                return Ok(id);
            }
        }
    }

    // 2. Existing CustomerProfile by phone.
    let existing: Option<(String, Option<String>)> = ctx
        .run(|conn| {
            let ph = normalized.clone();
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT id, phone FROM "CustomerProfile"
                       WHERE tenant_id=$1::uuid AND phone=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(&ph)
                .fetch_optional(&mut *conn)
                .await?;
                Ok(r)
            })
        })
        .await?;
    if let Some((id, profile_phone)) = existing {
        if let Some(p) = profile_phone {
            let _ = link_phone(ctx, &id, &p).await;
        }
        return Ok(id);
    }

    // 3. Legacy UserProfile by phone (tenant User carries no role
    // column; Node's role='customer' filter has no tenant twin):
    // create only
    // the missing CustomerProfile, keep the user's identity.
    let legacy: Option<(String,)> = ctx
        .run(|conn| {
            let ph = normalized.clone();
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT id FROM "User"
                       WHERE tenant_id=$1::uuid AND "phoneNumber"=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(&ph)
                .fetch_optional(&mut *conn)
                .await?;
                Ok(r)
            })
        })
        .await?;
    if let Some((id,)) = legacy {
        let (cid, ph, nm) = (id.clone(), normalized.clone(), name.to_string());
        ctx.run(|conn| {
            Box::pin(async move {
                sqlx::query(
                    r#"INSERT INTO "CustomerProfile"
                         (tenant_id, id, phone, name, "createdAt", "updatedAt")
                       VALUES ($1::uuid,$2,$3,$4,now(),now())
                       ON CONFLICT (id) DO UPDATE SET phone=EXCLUDED.phone"#,
                )
                .bind(t)
                .bind(&cid)
                .bind(&ph)
                .bind(&nm)
                .execute(&mut *conn)
                .await?;
                Ok(())
            })
        })
        .await?;
        let _ = link_phone(ctx, &id, &normalized).await;
        return Ok(id);
    }

    // 4. Create User + settings + profile (same id). Synthetic
    // email domain from APP_URL host (Node getEmailDomain).
    let name_trimmed = name.trim();
    let mut parts = name_trimmed.split_whitespace();
    let first = parts.next().unwrap_or("Unknown").to_string();
    let last = parts.collect::<Vec<_>>().join(" ");
    let phone_key: String = normalized.chars().filter(char::is_ascii_digit).collect();
    let domain = email_domain();
    let id = Uuid::new_v4().to_string();
    let (cid, ph, nm) = (id.clone(), normalized.clone(), name.to_string());
    ctx.run(|conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "User"
                     (tenant_id, id, "firstName", "lastName", username, email,
                      "phoneNumber", "createdAt", "updatedAt")
                   VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,now(),now())"#,
            )
            .bind(t)
            .bind(&cid)
            .bind(&first)
            .bind(&last)
            .bind(format!("cust_{phone_key}"))
            .bind(format!("cust_{phone_key}@{domain}"))
            .bind(&ph)
            .execute(&mut *conn)
            .await?;
            sqlx::query(
                r#"INSERT INTO "UserSettings" (tenant_id, id, "userId", "createdAt", "updatedAt")
                   VALUES ($1::uuid,$2,$3,now(),now())"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(&cid)
            .execute(&mut *conn)
            .await?;
            sqlx::query(
                r#"INSERT INTO "CustomerProfile"
                     (tenant_id, id, phone, name, "createdAt", "updatedAt")
                   VALUES ($1::uuid,$2,$3,$4,now(),now())"#,
            )
            .bind(t)
            .bind(&cid)
            .bind(&ph)
            .bind(&nm)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await?;
    let _ = link_phone(ctx, &id, &normalized).await;
    Ok(id)
}

fn email_domain() -> String {
    let app_url = std::env::var("APP_URL").unwrap_or_default();
    if let Ok(url) = app_url.parse::<reqwest::Url>()
        && let Some(host) = url.host_str()
        && !host.is_empty()
    {
        return host.to_string();
    }
    let stripped = app_url
        .strip_prefix("https://")
        .or_else(|| app_url.strip_prefix("http://"))
        .unwrap_or(&app_url);
    let host = stripped.split(':').next().unwrap_or("");
    if host.is_empty() {
        "localhost".to_string()
    } else {
        host.to_string()
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn normalize_fallback() {
        assert_eq!(
            normalize_or_fallback("01712345678").as_deref(),
            Some("+8801712345678")
        );
        assert_eq!(
            normalize_or_fallback("+1 415 555 0132").as_deref(),
            Some("+14155550132")
        );
        assert_eq!(normalize_or_fallback("123"), None);
        assert_eq!(normalize_or_fallback(""), None);
    }
}
