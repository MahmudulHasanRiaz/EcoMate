//! MarketingSyncStatus marks + finish/error bookkeeping
//! (wave 26): Node mark() stages, done/idle upsert, error upsert,
//! AdAccount lastSyncAt/lastError, sync.complete audit.

use ecomate_db::with_tenant;
use rust_decimal::Decimal;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::ApiError;
use super::handlers::{MarketingState, rw};
use super::handlers_money::num;
use super::handlers_sync::Account;
use super::repo;

/// MarketingSyncStatus stage mark (Node mark/upsert shape).
pub(super) async fn mark(
    s: &MarketingState,
    t: Uuid,
    acct: &Account,
    stage: &str,
    pct: i64,
) -> Result<(), ApiError> {
    let (id, slug, stage) = (acct.id, acct.slug.clone(), stage.to_string());
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO \"MarketingSyncStatus\" \
                 (id, tenant_id, \"adAccountId\", provider, stage, status, \
                  \"progressPct\", \"updatedAt\") \
                 VALUES (gen_random_uuid(), $1::uuid, $2, $3, $4, 'running', $5, now()) \
                 ON CONFLICT (\"adAccountId\") DO UPDATE SET stage=$4, \
                  \"progressPct\"=$5, status='running', \"lastError\"=NULL, \"updatedAt\"=now()",
            )
            .bind(t)
            .bind(id)
            .bind(&slug)
            .bind(&stage)
            .bind(pct)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await
}

pub(super) async fn finish_ok(
    s: &MarketingState,
    t: Uuid,
    acct: &Account,
    imported: i64,
    updated: i64,
    total_spend: Decimal,
) -> Result<Value, ApiError> {
    mark(s, t, acct, "done", 100).await?;
    let (id, slug) = (acct.id, acct.slug.clone());
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                "UPDATE \"AdAccount\" SET \"lastSyncAt\"=now(), \"lastError\"=NULL, \
                 \"updatedAt\"=now() WHERE tenant_id=$1::uuid AND id=$2",
            )
            .bind(t)
            .bind(id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            sqlx::query(
                "INSERT INTO \"MarketingSyncStatus\" (id, tenant_id, \"adAccountId\", \
                 provider, status, \"lastRunAt\", \"lastSuccessAt\", \"recordsImported\", \
                 \"recordsUpdated\", \"updatedAt\") VALUES (gen_random_uuid(), $1::uuid, \
                 $2, $3, 'idle', now(), now(), $4, $5, now()) \
                 ON CONFLICT (\"adAccountId\") DO UPDATE SET status='idle', \
                 \"lastRunAt\"=now(), \"lastSuccessAt\"=now(), \"lastError\"=NULL, \
                 \"recordsImported\"=$4, \"recordsUpdated\"=$5, \"progressPct\"=100, \
                 \"updatedAt\"=now()",
            )
            .bind(t)
            .bind(id)
            .bind(&slug)
            .bind(imported)
            .bind(updated)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            repo::audit(
                conn,
                t,
                "sync.complete",
                "ad_account",
                id,
                json!({"imported": imported, "updated": updated, "spend": num(total_spend)}),
            )
            .await?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(json!({
        "adAccountId": id.to_string(), "imported": imported,
        "updated": updated, "totalSpend": num(total_spend), "skipped": false,
    }))
}

pub(super) async fn mark_error(s: &MarketingState, t: Uuid, acct: &Account, message: &str) {
    let (id, slug, message) = (acct.id, acct.slug.clone(), message.to_string());
    let _ = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO \"MarketingSyncStatus\" (id, tenant_id, \"adAccountId\", \
                 provider, status, \"lastError\", \"lastRunAt\", \"updatedAt\") \
                 VALUES (gen_random_uuid(), $1::uuid, $2, $3, 'error', $4, now(), now()) \
                 ON CONFLICT (\"adAccountId\") DO UPDATE SET status='error', \
                 \"lastError\"=$4, \"lastRunAt\"=now(), \"updatedAt\"=now()",
            )
            .bind(t)
            .bind(id)
            .bind(&slug)
            .bind(&message)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            sqlx::query(
                "UPDATE \"AdAccount\" SET \"lastError\"=$3, \"updatedAt\"=now() \
                 WHERE tenant_id=$1::uuid AND id=$2",
            )
            .bind(t)
            .bind(id)
            .bind(&message)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await;
}
