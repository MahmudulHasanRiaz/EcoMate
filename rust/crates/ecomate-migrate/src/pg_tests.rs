//! Real-Postgres proof: rollback, drift, lock contention,
//! adoption, no-transaction CONCURRENTLY, tracking compat columns,
//! ensure_database. `#[ignore]`d locally (no Postgres on the VM);
//! rust-ci runs them against a postgres:16 service with
//! ECOMATE_MIGRATE_TEST_DATABASE_URL pointing at a maintenance DB
//! whose user can CREATE DATABASE (throwaway only).

use super::*;
use std::sync::atomic::{AtomicU64, Ordering};

static COUNTER: AtomicU64 = AtomicU64::new(0);

fn admin_url() -> String {
    std::env::var("ECOMATE_MIGRATE_TEST_DATABASE_URL")
        .expect("ECOMATE_MIGRATE_TEST_DATABASE_URL must point at a throwaway Postgres")
}

fn scratch_db_name() -> String {
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("ecomate_migrate_test_{}_{n}_{nanos}", std::process::id())
}

fn url_for_db(admin: &str, db: &str) -> String {
    // Swap the path (database) segment of the admin URL.
    let base = admin.split('?').next().unwrap_or(admin);
    let query = admin
        .split_once('?')
        .map(|(_, q)| format!("?{q}"))
        .unwrap_or_default();
    match base.rfind('/') {
        Some(pos) => format!("{}/{db}{query}", &base[..pos]),
        None => format!("{base}/{db}{query}"),
    }
}

async fn scratch_client() -> (PgClient, String, String) {
    let admin = admin_url();
    let db = scratch_db_name();
    ensure_database(&url_for_db(&admin, &db), &|_| {})
        .await
        .expect("ensure scratch db");
    let url = url_for_db(&admin, &db);
    let mut client = PgClient::connect(&url).await.expect("connect scratch");
    apply_session_settings(&mut client, &HashMap::new())
        .await
        .expect("session settings");
    (client, admin, db)
}

async fn drop_scratch(admin: &str, db: &str) {
    if let Ok(mut client) = PgClient::connect(admin).await {
        let _ = client
            .query(
                &format!("DROP DATABASE IF EXISTS \"{db}\" WITH (FORCE)"),
                &[],
            )
            .await;
        client.close().await;
    }
}

fn migration(name: &str, sql: &str) -> Migration {
    Migration::new(
        name,
        PathBuf::from(format!("{name}/migration.sql")),
        sql.as_bytes(),
    )
}

#[tokio::test]
#[ignore = "needs throwaway Postgres (rust-ci service)"]
async fn pg_apply_idempotent_tracking_columns() {
    let (mut client, admin, db) = scratch_client().await;
    let migrations = vec![
        migration("0001_a", "CREATE TABLE a (id int);"),
        migration("0002_b", "CREATE TABLE b (id int);"),
    ];
    let summary = run_command(
        &mut client,
        &migrations,
        &RunOptions::new(Command::Up, "backend"),
        &|_| {},
    )
    .await
    .expect("up");
    assert_eq!(summary.newly_applied, vec!["0001_a", "0002_b"]);
    // Idempotent second run.
    let again = run_command(
        &mut client,
        &migrations,
        &RunOptions::new(Command::Up, "backend"),
        &|_| {},
    )
    .await
    .expect("up again");
    assert!(again.newly_applied.is_empty());
    // Tracking compat: every Node column populated as contracted.
    let rows = client
        .query(
            "SELECT name FROM _ecomate_migrations WHERE app = 'backend' AND checksum = $1 AND applied_at IS NOT NULL AND execution_ms IS NOT NULL AND adopted = false AND runner = $2",
            &[
                Param::Text(migrations[0].checksum.clone()),
                Param::Text(RUNNER_ID.to_string()),
            ],
        )
        .await
        .expect("tracking query");
    assert_eq!(rows.len(), 1);
    client.close().await;
    drop_scratch(&admin, &db).await;
}

#[tokio::test]
#[ignore = "needs throwaway Postgres (rust-ci service)"]
async fn pg_failed_migration_rolls_back_then_retry_heals() {
    let (mut client, admin, db) = scratch_client().await;
    let bad = vec![migration(
        "0001_bad",
        "CREATE TABLE kept_out (id int); INSERT INTO missing_table VALUES (1);",
    )];
    let result = run_command(
        &mut client,
        &bad,
        &RunOptions::new(Command::Up, "backend"),
        &|_| {},
    )
    .await;
    assert!(result.is_err());
    // DDL rolled back with the tracking row: neither exists.
    assert!(
        !table_exists(&mut client, "kept_out")
            .await
            .expect("exists check")
    );
    let tracking = read_tracking(&mut client).await.expect("tracking");
    assert!(tracking.is_empty());
    // Fixed file (same name, new checksum — never applied, so no
    // drift) applies cleanly on retry.
    let fixed = vec![migration("0001_bad", "CREATE TABLE kept_out (id int);")];
    let summary = run_command(
        &mut client,
        &fixed,
        &RunOptions::new(Command::Up, "backend"),
        &|_| {},
    )
    .await
    .expect("retry");
    assert_eq!(summary.newly_applied, vec!["0001_bad"]);
    client.close().await;
    drop_scratch(&admin, &db).await;
}

#[tokio::test]
#[ignore = "needs throwaway Postgres (rust-ci service)"]
async fn pg_checksum_drift_hard_fails() {
    let (mut client, admin, db) = scratch_client().await;
    let original = vec![migration("0001_a", "CREATE TABLE a (id int);")];
    run_command(
        &mut client,
        &original,
        &RunOptions::new(Command::Up, "backend"),
        &|_| {},
    )
    .await
    .expect("up");
    // Simulate an edited applied file.
    let edited = vec![
        migration("0001_a", "CREATE TABLE a (id int); -- edited after apply"),
        migration("0002_b", "CREATE TABLE b (id int);"),
    ];
    let result = run_command(
        &mut client,
        &edited,
        &RunOptions::new(Command::Up, "backend"),
        &|_| {},
    )
    .await;
    assert!(result.unwrap_err().0.contains("checksum drift"));
    assert!(!table_exists(&mut client, "b").await.expect("exists check"));
    client.close().await;
    drop_scratch(&admin, &db).await;
}

#[tokio::test]
#[ignore = "needs throwaway Postgres (rust-ci service)"]
async fn pg_advisory_lock_contention_serialises() {
    let (mut holder, admin, db) = scratch_client().await;
    let url = url_for_db(&admin, &db);
    holder
        .query(
            "SELECT pg_advisory_lock(hashtext($1))",
            &[Param::Text("ecomate-migrate:backend".into())],
        )
        .await
        .expect("hold lock");
    let migrations = vec![migration("0001_a", "CREATE TABLE a (id int);")];
    let runner = tokio::spawn(async move {
        let mut client = PgClient::connect(&url).await.expect("connect runner");
        apply_session_settings(&mut client, &HashMap::new())
            .await
            .expect("settings");
        let summary = run_command(
            &mut client,
            &migrations,
            &RunOptions::new(Command::Up, "backend"),
            &|_| {},
        )
        .await
        .expect("runner up");
        client.close().await;
        summary
    });
    // While the lock is held the runner must not complete.
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(!runner.is_finished(), "runner raced past advisory lock");
    holder
        .query(
            "SELECT pg_advisory_unlock(hashtext($1))",
            &[Param::Text("ecomate-migrate:backend".into())],
        )
        .await
        .expect("release lock");
    let summary = tokio::time::timeout(Duration::from_secs(10), runner)
        .await
        .expect("runner finishes after unlock")
        .expect("runner task");
    assert_eq!(summary.newly_applied, vec!["0001_a"]);
    holder.close().await;
    drop_scratch(&admin, &db).await;
}

#[tokio::test]
#[ignore = "needs throwaway Postgres (rust-ci service)"]
async fn pg_adoption_and_no_transaction_concurrently() {
    let (mut client, admin, db) = scratch_client().await;
    client
        .query(
            "CREATE TABLE _prisma_migrations (id varchar(36) PRIMARY KEY, checksum varchar(64) NOT NULL, finished_at timestamptz, migration_name varchar(255) NOT NULL, logs text, rolled_back_at timestamptz, started_at timestamptz NOT NULL DEFAULT now(), applied_steps_count integer NOT NULL DEFAULT 0)",
            &[],
        )
        .await
        .expect("prisma table");
    let old = migration("0001_a", "CREATE TABLE a (id int);");
    client
        .query(
            "INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name) VALUES ('x', $1, now(), '0001_a')",
            &[Param::Text(old.checksum.clone())],
        )
        .await
        .expect("prisma row");
    // Table `a` exists from the Prisma era; adopted SQL must not rerun
    // (it would fail: relation exists).
    client
        .query("CREATE TABLE a (id int);", &[])
        .await
        .expect("a");
    let idx = migration(
        "0002_idx",
        "-- ecomate:no-transaction\nCREATE INDEX CONCURRENTLY a_id_idx ON a (id);",
    );
    let summary = run_command(
        &mut client,
        &[old, idx],
        &RunOptions::new(Command::Up, "backend"),
        &|_| {},
    )
    .await
    .expect("adopt + concurrently");
    assert_eq!(summary.adopted, vec!["0001_a"]);
    assert_eq!(summary.newly_applied, vec!["0002_idx"]);
    let tracking = read_tracking(&mut client).await.expect("tracking");
    assert!(
        tracking
            .iter()
            .find(|r| r.name == "0001_a")
            .expect("row")
            .adopted
    );
    client.close().await;
    drop_scratch(&admin, &db).await;
}

#[tokio::test]
#[ignore = "needs throwaway Postgres (rust-ci service)"]
async fn pg_ensure_database_idempotent() {
    let admin = admin_url();
    let db = scratch_db_name();
    let url = url_for_db(&admin, &db);
    ensure_database(&url, &|_| {}).await.expect("create");
    ensure_database(&url, &|_| {}).await.expect("again");
    drop_scratch(&admin, &db).await;
}

#[tokio::test]
#[ignore = "needs throwaway Postgres (rust-ci service)"]
async fn pg_heal_missing_role_permissions_trigger() {
    // Staging 2026-12-28: trigger function references a
    // role_permissions relation that does not exist; every
    // migration touching the table died and boot gate looped.
    let (mut client, admin, db) = scratch_client().await;
    client
        .query(
            "CREATE TABLE \"SystemSetting\" (tenant_id uuid, key text, value text); \
             CREATE FUNCTION audit_setting() RETURNS trigger AS $fn$ \
             BEGIN PERFORM 1 FROM role_permissions WHERE role = 'admin'; RETURN NEW; END; \
             $fn$ LANGUAGE plpgsql; \
             CREATE TRIGGER audit_setting_trg BEFORE INSERT ON \"SystemSetting\" \
             FOR EACH ROW EXECUTE FUNCTION audit_setting()",
            &[],
        )
        .await
        .expect("fixture");
    let migrations = vec![migration(
        "0001_seed",
        "INSERT INTO \"SystemSetting\" VALUES (gen_random_uuid(), 'k', 'v');",
    )];
    let summary = run_command(
        &mut client,
        &migrations,
        &RunOptions::new(Command::Up, "backend"),
        &|_| {},
    )
    .await
    .expect("heal then apply");
    assert_eq!(summary.newly_applied, vec!["0001_seed"]);
    // Idempotent: second run no-op, heal table untouched.
    let again = run_command(
        &mut client,
        &migrations,
        &RunOptions::new(Command::Up, "backend"),
        &|_| {},
    )
    .await
    .expect("up again");
    assert!(again.newly_applied.is_empty());
    client.close().await;
    drop_scratch(&admin, &db).await;
}

#[tokio::test]
#[ignore = "needs throwaway Postgres (rust-ci service)"]
async fn pg_historical_missing_both_tables_both_apps() {
    // Real-PG proof of the 2026-12-28 staging shape on BOTH apps:
    // historical rows in _prisma_migrations AND _ecomate_migrations
    // (incl. 20261221010000/20261221140000 only in tracking) must
    // warn+ignore; repo migration applies; second run idempotent.
    for app in ["platform-api", "backend"] {
        let (mut client, admin, db) = scratch_client().await;
        client
            .query(
                "CREATE TABLE _prisma_migrations (id varchar(36) PRIMARY KEY, checksum varchar(64) NOT NULL, finished_at timestamptz, migration_name varchar(255) NOT NULL, logs text, rolled_back_at timestamptz, started_at timestamptz NOT NULL DEFAULT now(), applied_steps_count integer NOT NULL DEFAULT 0)",
                &[],
            )
            .await
            .expect("prisma table");
        client
            .query(TRACKING_TABLE_DDL, &[])
            .await
            .expect("tracking");
        for name in ["20260101000000_old_a", "20261221010000", "20261221140000"] {
            client
                .query(
                    "INSERT INTO _ecomate_migrations (name, app, checksum, adopted, runner) VALUES ($1, $2, 'historical', true, 'node-era')",
                    &[Param::Text(name.into()), Param::Text(app.into())],
                )
                .await
                .expect("historical tracking row");
        }
        client
            .query(
                "INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name) VALUES ('x', 'historical', now(), '20260101000000_old_a')",
                &[],
            )
            .await
            .expect("historical prisma row");
        let migrations = vec![migration(
            "20261227193000_repo",
            "CREATE TABLE repo_t (id int);",
        )];
        let summary = run_command(
            &mut client,
            &migrations,
            &RunOptions::new(Command::Up, app),
            &|_| {},
        )
        .await
        .expect("up with historical history");
        assert_eq!(summary.newly_applied, vec!["20261227193000_repo"]);
        assert_eq!(summary.missing_from_repo.len(), 3);
        let again = run_command(
            &mut client,
            &migrations,
            &RunOptions::new(Command::Up, app),
            &|_| {},
        )
        .await
        .expect("idempotent");
        assert!(again.newly_applied.is_empty());
        run_command(
            &mut client,
            &migrations,
            &RunOptions::new(Command::Verify, app),
            &|_| {},
        )
        .await
        .expect("verify");
        client.close().await;
        drop_scratch(&admin, &db).await;
    }
}
