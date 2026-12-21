//! Integration tests against a real Postgres. Ignored by default:
//! run with ECOMATE_TEST_DATABASE_URL set to a disposable DB that has
//! the EcoMate schema + RLS applied, e.g.
//!   ECOMATE_TEST_DATABASE_URL=postgres://... cargo test -p ecomate-db -- --ignored
//! Never point this at staging/production.

use std::collections::HashMap;

use ecomate_db::{
    DbError, DbKind, DbPool, PoolConfig, SystemLookupPurpose, TxOptions, with_system, with_tenant,
};
use sqlx::Row;
use uuid::Uuid;

fn test_pool() -> Result<DbPool, DbError> {
    let url = std::env::var("ECOMATE_TEST_DATABASE_URL")
        .map_err(|_| DbError::NotConfigured(DbKind::Tenant))?;
    let mut env = HashMap::new();
    env.insert("TENANT_DATABASE_URL".to_string(), url);
    DbPool::connect_lazy(PoolConfig::from_env_map(DbKind::Tenant, &env)?)
}

#[tokio::test]
#[ignore = "needs ECOMATE_TEST_DATABASE_URL disposable Postgres"]
async fn tenant_guc_is_tx_local() -> Result<(), DbError> {
    let db = test_pool()?;
    let tenant = Uuid::parse_str("11111111-1111-4111-8111-111111111111")
        .map_err(|_| DbError::InvalidTenantId)?;
    let inside: String = with_tenant(&db, tenant, TxOptions::default(), |conn| {
        Box::pin(async move {
            let row = sqlx::query("SELECT current_setting('app.tenant_id', true) AS v")
                .fetch_one(&mut *conn)
                .await
                .map_err(DbError::from)?;
            row.try_get::<String, _>("v").map_err(DbError::from)
        })
    })
    .await?;
    assert_eq!(inside, tenant.to_string());
    // After COMMIT the GUC must be gone on a fresh checkout.
    let after: Option<String> = with_system(&db, SystemLookupPurpose::HealthCheck, |conn| {
        Box::pin(async move {
            let row = sqlx::query("SELECT current_setting('app.tenant_id', true) AS v")
                .fetch_one(&mut *conn)
                .await
                .map_err(DbError::from)?;
            row.try_get::<Option<String>, _>("v").map_err(DbError::from)
        })
    })
    .await?;
    assert!(after.is_none() || after.as_deref() == Some(""));
    db.ping().await
}
