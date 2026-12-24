//! Integration tests against a real Postgres. Ignored by default:
//! run with ECOMATE_TEST_DATABASE_URL set to a disposable DB, e.g.
//!   ECOMATE_TEST_DATABASE_URL=postgres://... cargo test -p ecomate-db -- --ignored
//! Never point this at staging/production.
//!
//! The RLS tests build their own scratch schema/table/policy
//! (FORCE RLS, `tenant_id = nullif(current_setting('app.tenant_id',
//! true),'')::uuid` for both USING and WITH CHECK — the production
//! policy shape) and `SET LOCAL ROLE` to a non-superuser probe role
//! inside each tx, so a superuser test login cannot silently bypass
//! RLS and fake a pass. Setup therefore needs a disposable DB whose
//! login may CREATE SCHEMA / CREATE ROLE (superuser or owner).
//! Pool max is pinned to 1 so "after" checks reuse the SAME
//! connection — with the default pool of 20 they could pass on a
//! fresh connection while the used one still carried state.

use std::collections::HashMap;

use ecomate_db::{
    DbError, DbKind, DbPool, PoolConfig, SystemLookupPurpose, TxOptions, with_system, with_tenant,
};
use sqlx::Row;
use uuid::Uuid;

const TENANT_A: &str = "11111111-1111-4111-8111-111111111111";
const TENANT_B: &str = "22222222-2222-4222-8222-222222222222";
const PROBE_ROLE: &str = "ecomate_rls_probe";

fn test_pool() -> Result<DbPool, DbError> {
    let url = std::env::var("ECOMATE_TEST_DATABASE_URL")
        .map_err(|_| DbError::NotConfigured(DbKind::Tenant))?;
    let mut env = HashMap::new();
    env.insert("TENANT_DATABASE_URL".to_string(), url);
    // One connection: leak checks must observe the same connection
    // the tenant tx ran on, not a fresh checkout.
    env.insert("TENANT_DB_POOL_MAX".to_string(), "1".to_string());
    DbPool::connect_lazy(PoolConfig::from_env_map(DbKind::Tenant, &env)?)
}

fn tenant(raw: &str) -> Result<Uuid, DbError> {
    Uuid::parse_str(raw).map_err(|_| DbError::InvalidTenantId)
}

/// Create (or reset) a per-test scratch schema with a FORCE-RLS
/// probe table. Raw pool access is test-setup only.
async fn setup_probe(db: &DbPool, schema: &str) -> Result<(), DbError> {
    let stmts = [
        format!("CREATE SCHEMA IF NOT EXISTS {schema}"),
        format!(
            "CREATE TABLE IF NOT EXISTS {schema}.probe \
             (tenant_id uuid NOT NULL, note text NOT NULL)"
        ),
        format!("ALTER TABLE {schema}.probe ENABLE ROW LEVEL SECURITY"),
        format!("ALTER TABLE {schema}.probe FORCE ROW LEVEL SECURITY"),
        format!("DROP POLICY IF EXISTS probe_isolation ON {schema}.probe"),
        format!(
            "CREATE POLICY probe_isolation ON {schema}.probe \
             USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) \
             WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)"
        ),
        format!(
            "DO $$ BEGIN CREATE ROLE {PROBE_ROLE} NOLOGIN; \
             EXCEPTION WHEN duplicate_object THEN NULL; END $$"
        ),
        format!("GRANT USAGE ON SCHEMA {schema} TO {PROBE_ROLE}"),
        format!("GRANT SELECT, INSERT, UPDATE, DELETE ON {schema}.probe TO {PROBE_ROLE}"),
        format!("TRUNCATE {schema}.probe"),
    ];
    for stmt in &stmts {
        sqlx::query(sqlx::AssertSqlSafe(stmt.as_str()))
            .execute(db.pool())
            .await
            .map_err(DbError::from)?;
    }
    Ok(())
}

async fn set_probe_role(conn: &mut sqlx::PgConnection) -> Result<(), DbError> {
    sqlx::query(sqlx::AssertSqlSafe(
        format!("SET LOCAL ROLE {PROBE_ROLE}").as_str(),
    ))
    .execute(&mut *conn)
    .await
    .map_err(DbError::from)?;
    Ok(())
}

async fn seed(db: &DbPool, schema: &str, owner: Uuid, note: &str) -> Result<(), DbError> {
    let schema = schema.to_string();
    let note = note.to_string();
    with_tenant(db, owner, TxOptions::default(), |conn| {
        Box::pin(async move {
            set_probe_role(conn).await?;
            sqlx::query(sqlx::AssertSqlSafe(
                format!("INSERT INTO {schema}.probe (tenant_id, note) VALUES ($1, $2)").as_str(),
            ))
            .bind(owner)
            .bind(&note)
            .execute(&mut *conn)
            .await
            .map_err(DbError::from)?;
            Ok::<(), DbError>(())
        })
    })
    .await
}

async fn visible_notes(db: &DbPool, schema: &str, viewer: Uuid) -> Result<Vec<String>, DbError> {
    let schema = schema.to_string();
    with_tenant(
        db,
        viewer,
        TxOptions {
            access_mode: ecomate_db::AccessMode::ReadOnly,
            ..TxOptions::default()
        },
        |conn| {
            Box::pin(async move {
                set_probe_role(conn).await?;
                let rows = sqlx::query(sqlx::AssertSqlSafe(
                    format!("SELECT note FROM {schema}.probe ORDER BY note").as_str(),
                ))
                .fetch_all(&mut *conn)
                .await
                .map_err(DbError::from)?;
                rows.iter()
                    .map(|r| r.try_get::<String, _>("note").map_err(DbError::from))
                    .collect::<Result<Vec<String>, DbError>>()
            })
        },
    )
    .await
}

#[tokio::test]
#[ignore = "needs ECOMATE_TEST_DATABASE_URL disposable Postgres"]
async fn tenant_guc_is_tx_local() -> Result<(), DbError> {
    let db = test_pool()?;
    let tenant = tenant(TENANT_A)?;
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
    // After COMMIT the GUC must be gone on the same (pool=1) checkout.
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

#[tokio::test]
#[ignore = "needs ECOMATE_TEST_DATABASE_URL disposable Postgres"]
async fn cross_tenant_rows_invisible_and_writes_checked() -> Result<(), DbError> {
    let db = test_pool()?;
    let schema = "rls_probe_cross";
    setup_probe(&db, schema).await?;
    let (a, b) = (tenant(TENANT_A)?, tenant(TENANT_B)?);
    seed(&db, schema, a, "a-row").await?;
    seed(&db, schema, b, "b-row").await?;

    // Read isolation: each tenant sees only its own row.
    assert_eq!(visible_notes(&db, schema, a).await?, vec!["a-row"]);
    assert_eq!(visible_notes(&db, schema, b).await?, vec!["b-row"]);

    // Update isolation: A cannot touch B's row even naming it.
    let updated: u64 = with_tenant(&db, a, TxOptions::default(), |conn| {
        Box::pin(async move {
            set_probe_role(conn).await?;
            let res = sqlx::query(sqlx::AssertSqlSafe(
                format!("UPDATE {schema}.probe SET note = 'hijacked' WHERE tenant_id = $1")
                    .as_str(),
            ))
            .bind(b)
            .execute(&mut *conn)
            .await
            .map_err(DbError::from)?;
            Ok::<u64, DbError>(res.rows_affected())
        })
    })
    .await?;
    assert_eq!(updated, 0);
    assert_eq!(visible_notes(&db, schema, b).await?, vec!["b-row"]);

    // Write isolation: A cannot insert a row owned by B (WITH CHECK).
    let forged = seed(&db, schema, a, "forged").await;
    assert!(forged.is_ok(), "own-tenant insert must pass: {forged:?}");
    let schema_owned = schema.to_string();
    let cross_insert: Result<(), DbError> = with_tenant(&db, a, TxOptions::default(), |conn| {
        Box::pin(async move {
            set_probe_role(conn).await?;
            sqlx::query(sqlx::AssertSqlSafe(
                format!(
                    "INSERT INTO {schema_owned}.probe (tenant_id, note) VALUES ($1, 'forged-b')"
                )
                .as_str(),
            ))
            .bind(b)
            .execute(&mut *conn)
            .await
            .map_err(DbError::from)?;
            Ok::<(), DbError>(())
        })
    })
    .await;
    assert!(
        cross_insert.is_err(),
        "cross-tenant insert must be rejected"
    );
    assert_eq!(visible_notes(&db, schema, b).await?, vec!["b-row"]);
    Ok(())
}

#[tokio::test]
#[ignore = "needs ECOMATE_TEST_DATABASE_URL disposable Postgres"]
async fn no_tenant_guc_is_fail_closed() -> Result<(), DbError> {
    let db = test_pool()?;
    let schema = "rls_probe_noguc";
    setup_probe(&db, schema).await?;
    seed(&db, schema, tenant(TENANT_A)?, "a-row").await?;
    // System lookup sets no app.tenant_id: zero rows, never all rows.
    let count: i64 = with_system(&db, SystemLookupPurpose::RlsCoverage, |conn| {
        Box::pin(async move {
            set_probe_role(conn).await?;
            let row = sqlx::query(sqlx::AssertSqlSafe(
                format!("SELECT count(*)::bigint AS n FROM {schema}.probe").as_str(),
            ))
            .fetch_one(&mut *conn)
            .await
            .map_err(DbError::from)?;
            row.try_get::<i64, _>("n").map_err(DbError::from)
        })
    })
    .await?;
    assert_eq!(count, 0);
    Ok(())
}

#[tokio::test]
#[ignore = "needs ECOMATE_TEST_DATABASE_URL disposable Postgres"]
async fn error_rollback_leaves_no_guc_or_row_on_same_connection() -> Result<(), DbError> {
    let db = test_pool()?;
    let schema = "rls_probe_rollback";
    setup_probe(&db, schema).await?;
    let a = tenant(TENANT_A)?;
    let schema_owned = schema.to_string();
    let result: Result<(), DbError> = with_tenant(&db, a, TxOptions::default(), |conn| {
        Box::pin(async move {
            set_probe_role(conn).await?;
            sqlx::query(sqlx::AssertSqlSafe(
                format!(
                    "INSERT INTO {schema_owned}.probe (tenant_id, note) VALUES ($1, 'rolled-back')"
                )
                .as_str(),
            ))
            .bind(a)
            .execute(&mut *conn)
            .await
            .map_err(DbError::from)?;
            // Sentinel error after the write: run_tx must roll back.
            Err::<(), DbError>(DbError::TimeoutHierarchy)
        })
    })
    .await;
    assert!(matches!(result, Err(DbError::TimeoutHierarchy)));
    // Same connection (pool=1): no stale GUC, no surviving row.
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
    assert!(after.is_none() || after.as_deref() == Some(""), "{after:?}");
    assert!(visible_notes(&db, schema, a).await?.is_empty());
    Ok(())
}

/// Regression (proof lane 2, 2026-12-25): dropping/aborting a
/// `with_tenant` future mid-tx — exactly what the 15s perf timeout
/// layer does to a slow handler — must not return the connection to
/// the sqlx pool with the transaction still open. The next checkout
/// would otherwise inherit the open tx: stale `app.tenant_id`
/// (visible to with_system/with_platform, which set no tenant GUC)
/// and the cancelled request's uncommitted writes, which the next
/// COMMIT would persist. Fixed by running the tx through sqlx
/// `Transaction::begin_with` (drop queues ROLLBACK) instead of a
/// bare `execute("BEGIN ...")`, which sqlx does not track.
#[tokio::test]
#[ignore = "needs ECOMATE_TEST_DATABASE_URL disposable Postgres"]
async fn cancelled_tx_does_not_leak_into_next_checkout() -> Result<(), DbError> {
    let db = test_pool()?;
    let schema = "rls_probe_cancel";
    setup_probe(&db, schema).await?;
    let a = tenant(TENANT_A)?;
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let task_db = db.clone();
    let task = tokio::spawn(async move {
        with_tenant(&task_db, a, TxOptions::default(), |conn| {
            Box::pin(async move {
                set_probe_role(conn).await?;
                sqlx::query(sqlx::AssertSqlSafe(
                    format!(
                        "INSERT INTO {schema}.probe (tenant_id, note) VALUES ($1, 'cancelled')"
                    )
                    .as_str(),
                ))
                .bind(a)
                .execute(&mut *conn)
                .await
                .map_err(DbError::from)?;
                let _ = tx.send(());
                std::future::pending::<()>().await;
                Ok::<(), DbError>(())
            })
        })
        .await
    });
    rx.await.map_err(|_| DbError::InvalidTenantId)?;
    task.abort();
    // Let the pool's return-to-pool task run.
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;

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
    assert!(
        after.is_none() || after.as_deref() == Some(""),
        "stale tenant GUC leaked into system checkout: {after:?}"
    );
    assert!(
        visible_notes(&db, schema, a).await?.is_empty(),
        "cancelled tx row must not survive"
    );
    Ok(())
}
