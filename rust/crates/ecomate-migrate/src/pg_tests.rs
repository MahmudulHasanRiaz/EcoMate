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

#[tokio::test]
#[ignore = "needs throwaway Postgres (rust-ci service)"]
async fn pg_order_edit_lock_heal_old_db() {
    // Staging 2026-12-28 shape: "OrderEditLock" without
    // "createdAt"/"updatedAt" (acquire 500s), duplicate rows
    // (no unique ever existed), FORCE RLS on. The embedded heal
    // migration must adopt it in code; absent table too.
    let heal: Vec<Migration> = embedded_migrations("backend")
        .expect("embedded")
        .into_iter()
        .filter(|m| m.name == "20261229050000_order_edit_lock_heal")
        .collect();
    assert_eq!(heal.len(), 1);
    for fixture in ["old", "absent"] {
        let (mut client, admin, db) = scratch_client().await;
        if fixture == "old" {
            client
                .query(
                    "CREATE TABLE \"OrderEditLock\" (tenant_id uuid, id text, \
                     \"orderId\" text, \"userId\" text, \
                     \"acquiredAt\" timestamp, \"heartbeatAt\" timestamp, \
                     \"expiresAt\" timestamp); \
                     ALTER TABLE \"OrderEditLock\" ENABLE ROW LEVEL SECURITY; \
                     ALTER TABLE \"OrderEditLock\" FORCE ROW LEVEL SECURITY; \
                     CREATE POLICY tenant_isolation ON \"OrderEditLock\" \
                       USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid); \
                     INSERT INTO \"OrderEditLock\" VALUES \
                       ('11111111-1111-1111-1111-111111111111','l1','o1','u1', \
                        now(), now(), now() - interval '1 minute'), \
                       ('11111111-1111-1111-1111-111111111111','l2','o1','u2', \
                        now(), now(), now() + interval '60 seconds')",
                    &[],
                )
                .await
                .expect("old fixture");
        }
        let summary = run_command(
            &mut client,
            &heal,
            &RunOptions::new(Command::Up, "backend"),
            &|_| {},
        )
        .await
        .expect("heal applies");
        assert_eq!(
            summary.newly_applied,
            vec!["20261229050000_order_edit_lock_heal"]
        );
        // Acquire-shaped insert (the exact staging failure) works.
        client
            .query(
                "SELECT set_config('app.tenant_id', \
                 '11111111-1111-1111-1111-111111111111', false)",
                &[],
            )
            .await
            .expect("tenant ctx");
        let rows = client
            .query(
                "INSERT INTO \"OrderEditLock\" AS l \
                   (tenant_id, id, \"orderId\", \"userId\", \"acquiredAt\", \
                    \"heartbeatAt\", \"expiresAt\", \"createdAt\", \"updatedAt\") \
                 VALUES ('11111111-1111-1111-1111-111111111111','l3','o2','u1', \
                         now(), now(), now() + interval '60 seconds', \
                         now(), now()) \
                 ON CONFLICT DO NOTHING RETURNING l.\"orderId\"",
                &[],
            )
            .await
            .expect("acquire insert after heal");
        // PgClient::query returns no rows for non-SELECT; read back.
        let _ = rows;
        let rows = client
            .query(
                "SELECT \"orderId\" AS name FROM \"OrderEditLock\" \
                 WHERE \"orderId\" = 'o2' \
                   AND \"createdAt\" IS NOT NULL \
                   AND \"updatedAt\" IS NOT NULL",
                &[],
            )
            .await
            .expect("acquire readback");
        assert_eq!(rows.len(), 1);
        if fixture == "old" {
            // Duplicates collapsed to the latest-expiry row (u2),
            // healed pair backfilled non-null.
            let rows = client
                .query(
                    "SELECT \"userId\" FROM \"OrderEditLock\" \
                     WHERE \"orderId\" = 'o1' \
                       AND \"createdAt\" IS NOT NULL \
                       AND \"updatedAt\" IS NOT NULL",
                    &[],
                )
                .await
                .expect("deduped row");
            assert_eq!(rows.len(), 1);
        }
        // Idempotent second run.
        let again = run_command(
            &mut client,
            &heal,
            &RunOptions::new(Command::Up, "backend"),
            &|_| {},
        )
        .await
        .expect("up again");
        assert!(again.newly_applied.is_empty());
        client.close().await;
        drop_scratch(&admin, &db).await;
    }
}

#[tokio::test]
#[ignore = "needs throwaway Postgres (rust-ci service)"]
async fn pg_order_create_unique_heal_tenant_context() {
    // Staging 2026-12-29 shape: FORCE RLS + tenant_id_guard
    // trigger (raises 'tenant context missing' without
    // app.tenant_id) on "Order"/"OrderCounter", counter behind
    // existing displayIds, legacy single-column unique on
    // displayId. The first cut of this heal backfilled with a
    // cross-tenant INSERT...SELECT and rolled back on the
    // guard; the per-tenant set_config loop must apply clean.
    let heal: Vec<Migration> = embedded_migrations("backend")
        .expect("embedded")
        .into_iter()
        .filter(|m| m.name == "20261229120000_order_create_unique_heal")
        .collect();
    assert_eq!(heal.len(), 1);
    let (mut client, admin, db) = scratch_client().await;
    client
        .query(
            "CREATE FUNCTION enforce_tenant_id() RETURNS trigger AS $fn$ \
             DECLARE ctx text; \
             BEGIN \
               ctx := NULLIF(current_setting('app.tenant_id', true), ''); \
               IF ctx IS NULL OR ctx = '' THEN \
                 RAISE EXCEPTION 'tenant context missing'; \
               END IF; \
               NEW.tenant_id := ctx::uuid; \
               RETURN NEW; \
             END; $fn$ LANGUAGE plpgsql; \
             CREATE TABLE \"Order\" (tenant_id uuid, \"displayId\" text); \
             CREATE UNIQUE INDEX \"Order_displayId_key\" \
               ON \"Order\" (\"displayId\"); \
             CREATE TABLE \"OrderCounter\" (tenant_id uuid, date text, \
               family text, seq bigint NOT NULL DEFAULT 0); \
             INSERT INTO \"Order\" VALUES \
               ('11111111-1111-1111-1111-111111111111', 'ORD-261229-0003'), \
               ('11111111-1111-1111-1111-111111111111', 'ORD-261229-0007'), \
               ('22222222-2222-2222-2222-222222222222', 'ORD-261229-0005'); \
             INSERT INTO \"OrderCounter\" VALUES \
               ('11111111-1111-1111-1111-111111111111', '261229', 'ORD', 1), \
               ('11111111-1111-1111-1111-111111111111', '261229', 'ORD', 2); \
             ALTER TABLE \"Order\" ENABLE ROW LEVEL SECURITY; \
             ALTER TABLE \"Order\" FORCE ROW LEVEL SECURITY; \
             CREATE POLICY tenant_isolation ON \"Order\" \
               USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid) \
               WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid); \
             CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE \
               ON \"Order\" FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id(); \
             ALTER TABLE \"OrderCounter\" ENABLE ROW LEVEL SECURITY; \
             ALTER TABLE \"OrderCounter\" FORCE ROW LEVEL SECURITY; \
             CREATE POLICY tenant_isolation ON \"OrderCounter\" \
               USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid) \
               WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid); \
             CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE \
               ON \"OrderCounter\" FOR EACH ROW \
               EXECUTE FUNCTION enforce_tenant_id()",
            &[],
        )
        .await
        .expect("staging-shape fixture");
    // No tenant context on the runner connection, as in staging.
    let summary = run_command(
        &mut client,
        &heal,
        &RunOptions::new(Command::Up, "backend"),
        &|_| {},
    )
    .await
    .expect("heal applies under FORCE RLS + guard trigger");
    assert_eq!(
        summary.newly_applied,
        vec!["20261229120000_order_create_unique_heal"]
    );
    // Backfill landed per tenant (counter was behind at 2,
    // duplicate rows collapsed, tenant B row created).
    for (tenant, want) in [
        ("11111111-1111-1111-1111-111111111111", "7"),
        ("22222222-2222-2222-2222-222222222222", "5"),
    ] {
        client
            .query(
                &format!("SELECT set_config('app.tenant_id', '{tenant}', false)"),
                &[],
            )
            .await
            .expect("tenant ctx");
        // CI runner may be superuser (bypasses RLS even under
        // FORCE), so scope the readback explicitly.
        let rows = client
            .query(
                &format!(
                    "SELECT seq::text AS name FROM \"OrderCounter\" \
                     WHERE tenant_id = '{tenant}' \
                       AND date = '261229' AND family = 'ORD'"
                ),
                &[],
            )
            .await
            .expect("counter readback");
        assert_eq!(rows.len(), 1, "one counter row for {tenant}");
        assert_eq!(rows[0].name.as_deref(), Some(want));
    }
    // FORCE restored and guard still fail-closed without context.
    client
        .query("SELECT set_config('app.tenant_id', '', false)", &[])
        .await
        .expect("clear ctx");
    let rows = client
        .query(
            "SELECT relname AS name FROM pg_class \
             WHERE relname IN ('Order', 'OrderCounter') \
               AND relforcerowsecurity",
            &[],
        )
        .await
        .expect("force readback");
    assert_eq!(rows.len(), 2, "FORCE RLS restored on both tables");
    let err = client
        .query(
            "INSERT INTO \"OrderCounter\" VALUES \
             ('11111111-1111-1111-1111-111111111111', '261230', 'ORD', 1)",
            &[],
        )
        .await
        .expect_err("guard still raises without tenant context");
    assert!(
        err.to_string().contains("tenant context missing"),
        "unexpected error: {err}"
    );
    // Idempotent second run.
    let again = run_command(
        &mut client,
        &heal,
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
async fn pg_order_storefront_id_heal() {
    // Staging 2026-12-29 shape: legacy NOT NULL storefront_id
    // (uuid on "Order", text on lowercase orders/customer) that
    // no code sets, FORCE RLS + tenant_id_guard on "Order",
    // website_id still null on existing orders. Checkout insert
    // omitting storefront_id 23502'd. Heal must backfill, drop
    // NOT NULL, fill on insert, restore FORCE, stay idempotent.
    let heal: Vec<Migration> = embedded_migrations("backend")
        .expect("embedded")
        .into_iter()
        .filter(|m| m.name == "20261229130000_order_storefront_id_heal")
        .collect();
    assert_eq!(heal.len(), 1);
    let (mut client, admin, db) = scratch_client().await;
    client
        .query(
            "CREATE FUNCTION enforce_tenant_id() RETURNS trigger AS $fn$ \
             DECLARE ctx text; \
             BEGIN \
               ctx := NULLIF(current_setting('app.tenant_id', true), ''); \
               IF ctx IS NULL OR ctx = '' THEN \
                 RAISE EXCEPTION 'tenant context missing'; \
               END IF; \
               NEW.tenant_id := ctx::uuid; \
               RETURN NEW; \
             END; $fn$ LANGUAGE plpgsql; \
             CREATE TABLE \"Order\" (tenant_id uuid, id text, \
               website_id uuid, storefront_id uuid NOT NULL); \
             CREATE TABLE orders (tenant_id uuid, id text, \
               storefront_id text NOT NULL); \
             CREATE TABLE customer (tenant_id uuid, id text, \
               storefront_id text NOT NULL); \
             INSERT INTO \"Order\" VALUES \
               ('11111111-1111-1111-1111-111111111111', 'o1', NULL, \
                '99999999-9999-9999-9999-999999999999'); \
             INSERT INTO orders VALUES \
               ('11111111-1111-1111-1111-111111111111', 'o1', 'legacy'); \
             ALTER TABLE \"Order\" ENABLE ROW LEVEL SECURITY; \
             ALTER TABLE \"Order\" FORCE ROW LEVEL SECURITY; \
             CREATE POLICY tenant_isolation ON \"Order\" \
               USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid) \
               WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid); \
             CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE \
               ON \"Order\" FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()",
            &[],
        )
        .await
        .expect("staging-shape fixture");
    let summary = run_command(
        &mut client,
        &heal,
        &RunOptions::new(Command::Up, "backend"),
        &|_| {},
    )
    .await
    .expect("heal applies under FORCE RLS + guard trigger");
    assert_eq!(
        summary.newly_applied,
        vec!["20261229130000_order_storefront_id_heal"]
    );
    client
        .query(
            "SELECT set_config('app.tenant_id', \
             '11111111-1111-1111-1111-111111111111', false)",
            &[],
        )
        .await
        .expect("tenant ctx");
    // Existing order backfilled to deterministic default website.
    let rows = client
        .query(
            "SELECT website_id::text AS name FROM \"Order\" WHERE id = 'o1'",
            &[],
        )
        .await
        .expect("backfill readback");
    assert_eq!(rows.len(), 1);
    let default_id = rows[0].name.clone().expect("website backfilled");
    assert_ne!(default_id, "99999999-9999-9999-9999-999999999999");
    // Checkout-style insert omitting storefront_id now succeeds
    // and the fill trigger mirrors the website tag.
    client
        .query(
            "INSERT INTO \"Order\" (tenant_id, id, website_id) VALUES \
             ('11111111-1111-1111-1111-111111111111', 'o2', \
              '33333333-3333-3333-3333-333333333333')",
            &[],
        )
        .await
        .expect("insert without storefront_id");
    let rows = client
        .query(
            "SELECT storefront_id::text AS name FROM \"Order\" WHERE id = 'o2'",
            &[],
        )
        .await
        .expect("fill readback");
    assert_eq!(
        rows[0].name.as_deref(),
        Some("33333333-3333-3333-3333-333333333333")
    );
    // Legacy lowercase relations fill the default website.
    client
        .query(
            "INSERT INTO orders (tenant_id, id) VALUES \
             ('11111111-1111-1111-1111-111111111111', 'o2')",
            &[],
        )
        .await
        .expect("orders insert without storefront_id");
    client
        .query(
            "INSERT INTO customer (tenant_id, id) VALUES \
             ('11111111-1111-1111-1111-111111111111', 'c1')",
            &[],
        )
        .await
        .expect("customer insert without storefront_id");
    for sql in [
        "SELECT storefront_id AS name FROM orders WHERE id = 'o2'",
        "SELECT storefront_id AS name FROM customer WHERE id = 'c1'",
    ] {
        let rows = client.query(sql, &[]).await.expect("legacy fill readback");
        assert_eq!(rows[0].name.as_deref(), Some(default_id.as_str()));
    }
    // FORCE restored; guard still fail-closed without context.
    client
        .query("SELECT set_config('app.tenant_id', '', false)", &[])
        .await
        .expect("clear ctx");
    let rows = client
        .query(
            "SELECT relname AS name FROM pg_class \
             WHERE relname = 'Order' AND relforcerowsecurity",
            &[],
        )
        .await
        .expect("force readback");
    assert_eq!(rows.len(), 1, "FORCE RLS restored");
    let err = client
        .query(
            "INSERT INTO \"Order\" (tenant_id, id) VALUES \
             ('11111111-1111-1111-1111-111111111111', 'o3')",
            &[],
        )
        .await
        .expect_err("guard still raises without tenant context");
    assert!(
        err.to_string().contains("tenant context missing"),
        "unexpected error: {err}"
    );
    // Idempotent second run.
    let again = run_command(
        &mut client,
        &heal,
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
async fn pg_customer_profile_not_null_heal() {
    // Old-DB shape: legacy NOT NULL drift columns with no
    // default (storefront/website/user link), phone NOT NULL
    // (import leg omits it), a defaulted NOT NULL column that
    // must stay, identity columns that must stay NOT NULL.
    let heal: Vec<Migration> = embedded_migrations("backend")
        .expect("embedded")
        .into_iter()
        .filter(|m| m.name == "20261229210000_customer_profile_not_null_heal")
        .collect();
    assert_eq!(heal.len(), 1);
    let (mut client, admin, db) = scratch_client().await;
    client
        .query(
            "CREATE TABLE \"CustomerProfile\" (tenant_id uuid NOT NULL, \
             id text NOT NULL, phone text NOT NULL, name text, \
             email text, storefront_id uuid NOT NULL, \
             \"websiteId\" text NOT NULL, \"userId\" text NOT NULL, \
             tier text NOT NULL DEFAULT 'regular', \
             \"createdAt\" timestamp NOT NULL, \
             \"updatedAt\" timestamp NOT NULL)",
            &[],
        )
        .await
        .expect("old-db fixture");
    let summary = run_command(
        &mut client,
        &heal,
        &RunOptions::new(Command::Up, "backend"),
        &|_| {},
    )
    .await
    .expect("heal applies");
    assert_eq!(
        summary.newly_applied,
        vec!["20261229210000_customer_profile_not_null_heal"]
    );
    // Order-create insert shape now succeeds.
    client
        .query(
            "INSERT INTO \"CustomerProfile\" \
             (tenant_id, id, phone, name, email, \"createdAt\", \"updatedAt\") \
             VALUES ('11111111-1111-1111-1111-111111111111', 'c1', \
             '01700000000', 'QA', NULL, now(), now())",
            &[],
        )
        .await
        .expect("order-create insert after heal");
    // Import leg omitting phone succeeds too.
    client
        .query(
            "INSERT INTO \"CustomerProfile\" \
             (tenant_id, id, email, name, \"createdAt\", \"updatedAt\") \
             VALUES ('11111111-1111-1111-1111-111111111111', 'c2', \
             'qa@example.com', 'QA', now(), now())",
            &[],
        )
        .await
        .expect("import insert after heal");
    // Identity + defaulted columns keep NOT NULL.
    let rows = client
        .query(
            "SELECT column_name AS name FROM information_schema.columns \
             WHERE table_name = 'CustomerProfile' AND is_nullable = 'NO' \
             ORDER BY column_name",
            &[],
        )
        .await
        .expect("not-null readback");
    let kept: Vec<&str> = rows.iter().filter_map(|r| r.name.as_deref()).collect();
    assert_eq!(
        kept,
        vec!["createdAt", "id", "tenant_id", "tier", "updatedAt"]
    );
    // Idempotent second run.
    let again = run_command(
        &mut client,
        &heal,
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
async fn pg_mint_counter_backfill_all() {
    // Old-DB shape: counters behind existing display values in
    // every family, legacy orders mirror ahead of "Order".
    let heal: Vec<Migration> = embedded_migrations("backend")
        .expect("embedded")
        .into_iter()
        .filter(|m| m.name == "20261229230000_mint_counter_backfill_all")
        .collect();
    assert_eq!(heal.len(), 1);
    let (mut client, admin, db) = scratch_client().await;
    let t = "11111111-1111-1111-1111-111111111111";
    for stmt in [
        "CREATE TABLE \"Order\" (tenant_id uuid, \"displayId\" text)",
        "CREATE TABLE orders (tenant_id uuid, order_number text)",
        "CREATE TABLE \"JournalEntry\" (tenant_id uuid, \"entryNo\" text)",
        "CREATE TABLE \"Employee\" (tenant_id uuid, \"employeeId\" text)",
        "CREATE TABLE \"CourierSettlementInvoice\" (tenant_id uuid, \"displayId\" text)",
        "CREATE TABLE \"SupplierPaymentInvoice\" (tenant_id uuid, \"invoiceNo\" text)",
        "CREATE TABLE \"Return\" (tenant_id uuid, \"displayId\" text)",
        "CREATE TABLE \"Purchase\" (tenant_id uuid, \"referenceNo\" text)",
        "CREATE TABLE \"GoodsReceiptNote\" (tenant_id uuid, \"grnNumber\" text)",
        "CREATE TABLE \"OrderCounter\" (tenant_id uuid, date text, family text, seq bigint)",
        "CREATE TABLE \"ReturnCounter\" (tenant_id uuid, date text, seq bigint)",
        "CREATE TABLE \"PurchaseCounter\" (tenant_id uuid, date text, seq bigint)",
    ] {
        client.query(stmt, &[]).await.expect("fixture table");
    }
    for (tbl, _col, vals) in [
        (
            "\"Order\"",
            "\"displayId\"",
            vec!["ORD-261229-0007", "POS-261229-0003", "Ex-261229-0002"],
        ),
        ("orders", "order_number", vec!["ORD-261229-0012"]),
        (
            "\"JournalEntry\"",
            "\"entryNo\"",
            vec!["JE-261229-0005", "EXP-JE-261229-0009"],
        ),
        ("\"Employee\"", "\"employeeId\"", vec!["EMP-261229-0004"]),
        (
            "\"CourierSettlementInvoice\"",
            "\"displayId\"",
            vec!["CS-261229-0006"],
        ),
        (
            "\"SupplierPaymentInvoice\"",
            "\"invoiceNo\"",
            vec!["PINV-261229-0008"],
        ),
        ("\"Return\"", "\"displayId\"", vec!["RTN-261229-0011"]),
        ("\"Purchase\"", "\"referenceNo\"", vec!["PO-261229-0010"]),
        (
            "\"GoodsReceiptNote\"",
            "\"grnNumber\"",
            vec!["GRN-261229-0013"],
        ),
    ] {
        for v in vals {
            client
                .query(&format!("INSERT INTO {tbl} VALUES ('{t}', '{v}')"), &[])
                .await
                .expect("fixture row");
        }
    }
    client
        .query(
            &format!("INSERT INTO \"OrderCounter\" VALUES ('{t}', '261229', 'ORD', 2)"),
            &[],
        )
        .await
        .expect("behind counter");
    let summary = run_command(
        &mut client,
        &heal,
        &RunOptions::new(Command::Up, "backend"),
        &|_| {},
    )
    .await
    .expect("heal applies");
    assert_eq!(
        summary.newly_applied,
        vec!["20261229230000_mint_counter_backfill_all"]
    );
    let rows = client
        .query(
            "SELECT family || ':' || date || ':' || seq::text AS name \
             FROM \"OrderCounter\" ORDER BY family, date",
            &[],
        )
        .await
        .expect("counter readback");
    let got: Vec<&str> = rows.iter().filter_map(|r| r.name.as_deref()).collect();
    assert_eq!(
        got,
        vec![
            "EMP:261229:4",
            "EXP-JE:261229:9",
            "Ex:261229:2",
            "JE:261229:5",
            "ORD:261229:12",
            "ORD:CS261229:6",
            "PINV:261229:8",
            "POS:261229:3",
        ]
    );
    let rows = client
        .query("SELECT seq::text AS name FROM \"ReturnCounter\"", &[])
        .await
        .expect("return counter");
    assert_eq!(rows[0].name.as_deref(), Some("11"));
    // PO/GRN share one counter: max of both (13).
    let rows = client
        .query("SELECT seq::text AS name FROM \"PurchaseCounter\"", &[])
        .await
        .expect("purchase counter");
    assert_eq!(rows[0].name.as_deref(), Some("13"));
    let again = run_command(
        &mut client,
        &heal,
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
async fn pg_website_default_backfill_heal() {
    // Old-DB shapes: tenant with no Website row, tenant with
    // websites but none flagged default, tenant with duplicate
    // defaults (index missing), unattached custom domain, and
    // an untouched Classic single-default tenant.
    let heal: Vec<Migration> = embedded_migrations("platform-api")
        .expect("embedded")
        .into_iter()
        .filter(|m| m.name == "20261230010000_website_default_backfill_heal")
        .collect();
    assert_eq!(heal.len(), 1);
    let (mut client, admin, db) = scratch_client().await;
    client
        .query(
            "CREATE TABLE \"Tenant\" (id text PRIMARY KEY, slug text, status text); \
             CREATE TABLE \"Website\" (id text PRIMARY KEY, \"tenantId\" text NOT NULL, \
               slug text NOT NULL, name text, status text NOT NULL DEFAULT 'ACTIVE', \
               \"isDefault\" boolean NOT NULL DEFAULT false, \
               \"templateId\" text NOT NULL DEFAULT 'classic', \
               \"templateVersion\" text, \"sortOrder\" integer NOT NULL DEFAULT 0, \
               \"createdAt\" timestamptz NOT NULL DEFAULT now(), \
               \"updatedAt\" timestamptz NOT NULL DEFAULT now(), \
               UNIQUE (\"tenantId\", slug)); \
             CREATE TABLE \"TenantDomain\" (id text PRIMARY KEY, \"tenantId\" text, \
               host text, type text, \"isPrimary\" boolean, role text, \
               \"createdAt\" timestamptz NOT NULL DEFAULT now(), \
               \"websiteId\" text, \"websiteRole\" text)",
            &[],
        )
        .await
        .expect("old-db fixture");
    client
        .query(
            "INSERT INTO \"Tenant\" VALUES \
               ('t-none','none-shop','ACTIVE'), ('t-noflag','noflag','ACTIVE'), \
               ('t-dup','dup','ACTIVE'), ('t-classic','classic-shop','ACTIVE'); \
             INSERT INTO \"Website\" (id,\"tenantId\",slug,status,\"isDefault\",\"templateId\",\"sortOrder\") VALUES \
               ('w-a','t-noflag','noflag','ACTIVE',false,'classic',0), \
               ('w-b','t-noflag','noflag-b','ACTIVE',false,'food',1), \
               ('w-c','t-dup','dup','ACTIVE',true,'classic',0), \
               ('w-d','t-dup','dup-b','ACTIVE',true,'food',1), \
               ('w-e','t-classic','classic-shop','ACTIVE',true,'classic',0); \
             INSERT INTO \"TenantDomain\" VALUES \
               ('d1','t-noflag','custom.example.com','CUSTOM',true,'STANDARD',now(),NULL,NULL), \
               ('d2','t-noflag','noflag.faah.net','SUBDOMAIN',false,'STANDARD',now(),NULL,NULL), \
               ('d3','t-noflag','admin.example.com','CUSTOM',false,'ADMIN',now(),NULL,NULL)",
            &[],
        )
        .await
        .expect("seed drift shapes");
    let summary = run_command(
        &mut client,
        &heal,
        &RunOptions::new(Command::Up, "platform-api"),
        &|_| {},
    )
    .await
    .expect("heal applies");
    assert_eq!(
        summary.newly_applied,
        vec!["20261230010000_website_default_backfill_heal"]
    );
    // Exactly one live default per tenant, the right one.
    let rows = client
        .query(
            "SELECT \"tenantId\" || ':' || id || ':' || \"templateId\" AS name \
             FROM \"Website\" WHERE \"isDefault\" AND status <> 'DELETED' \
             ORDER BY \"tenantId\"",
            &[],
        )
        .await
        .expect("defaults readback");
    let defaults: Vec<&str> = rows.iter().filter_map(|r| r.name.as_deref()).collect();
    assert_eq!(defaults.len(), 4, "one default per tenant: {defaults:?}");
    assert!(defaults.contains(&"t-noflag:w-a:classic"), "{defaults:?}");
    assert!(defaults.contains(&"t-dup:w-c:classic"), "{defaults:?}");
    // Classic single-default tenant identical.
    assert!(defaults.contains(&"t-classic:w-e:classic"), "{defaults:?}");
    // Backfilled tenant: deterministic id, Classic.
    let rows = client
        .query(
            "SELECT id AS name FROM \"Website\" WHERE \"tenantId\" = 't-none'",
            &[],
        )
        .await
        .expect("backfill readback");
    assert_eq!(rows.len(), 1);
    let rows = client
        .query(
            "SELECT (id = md5('t-none' || ':default-website')::uuid::text)::text AS name \
             FROM \"Website\" WHERE \"tenantId\" = 't-none'",
            &[],
        )
        .await
        .expect("deterministic id readback");
    assert_eq!(rows[0].name.as_deref(), Some("true"));
    // Unattached domains attach to the default; ADMIN stays null.
    let rows = client
        .query(
            "SELECT id || ':' || COALESCE(\"websiteId\",'null') || ':' || \
                    COALESCE(\"websiteRole\",'null') AS name \
             FROM \"TenantDomain\" ORDER BY id",
            &[],
        )
        .await
        .expect("domain readback");
    let domains: Vec<&str> = rows.iter().filter_map(|r| r.name.as_deref()).collect();
    assert_eq!(
        domains,
        vec![
            "d1:w-a:PRIMARY",
            "d2:w-a:SUBDOMAIN_FALLBACK",
            "d3:null:null"
        ]
    );
    // Idempotent second run.
    let again = run_command(
        &mut client,
        &heal,
        &RunOptions::new(Command::Up, "platform-api"),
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
async fn pg_order_idempotency_unique_backstop() {
    // Old-DB shape: legacy single-column unique on
    // "idempotencyKey", FORCE RLS, a trashed order holding a
    // key, NULL keys. The migration must replace the global
    // unique with the tenant-composite partial one: same key
    // across tenants and key reuse after trash are allowed,
    // a second live order for one (tenant, key) is rejected.
    let heal: Vec<Migration> = embedded_migrations("backend")
        .expect("embedded")
        .into_iter()
        .filter(|m| m.name == "20261230010000_order_idempotency_unique")
        .collect();
    assert_eq!(heal.len(), 1);
    let (mut client, admin, db) = scratch_client().await;
    client
        .query(
            "CREATE TABLE \"Order\" (tenant_id uuid, id text, \
             \"idempotencyKey\" text, \"trashedAt\" timestamp); \
             CREATE UNIQUE INDEX \"Order_idempotencyKey_key\" \
               ON \"Order\" (\"idempotencyKey\"); \
             INSERT INTO \"Order\" VALUES \
               ('11111111-1111-1111-1111-111111111111', 'o1', 'key-1', NULL), \
               ('11111111-1111-1111-1111-111111111111', 'o2', 'key-trashed', now()), \
               ('11111111-1111-1111-1111-111111111111', 'o3', NULL, NULL), \
               ('22222222-2222-2222-2222-222222222222', 'o4', NULL, NULL); \
             ALTER TABLE \"Order\" ENABLE ROW LEVEL SECURITY; \
             ALTER TABLE \"Order\" FORCE ROW LEVEL SECURITY; \
             CREATE POLICY tenant_isolation ON \"Order\" \
               USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid) \
               WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)",
            &[],
        )
        .await
        .expect("old-shape fixture");
    let summary = run_command(
        &mut client,
        &heal,
        &RunOptions::new(Command::Up, "backend"),
        &|_| {},
    )
    .await
    .expect("migration applies under FORCE RLS");
    assert_eq!(
        summary.newly_applied,
        vec!["20261230010000_order_idempotency_unique"]
    );
    // Same key under another tenant: allowed now.
    client
        .query(
            "INSERT INTO \"Order\" VALUES \
             ('22222222-2222-2222-2222-222222222222', 'o5', 'key-1', NULL)",
            &[],
        )
        .await
        .expect("same key, other tenant");
    // Key of a trashed order is free again.
    client
        .query(
            "INSERT INTO \"Order\" VALUES \
             ('11111111-1111-1111-1111-111111111111', 'o6', 'key-trashed', NULL)",
            &[],
        )
        .await
        .expect("trashed key reuse");
    // Second live order for one (tenant, key): rejected.
    let err = client
        .query(
            "INSERT INTO \"Order\" VALUES \
             ('11111111-1111-1111-1111-111111111111', 'o7', 'key-1', NULL)",
            &[],
        )
        .await
        .expect_err("duplicate live key must violate the partial unique");
    assert!(
        err.to_string().contains("Order_tenant_idempotencyKey_key"),
        "unexpected error: {err}"
    );
    // NULL keys never collide.
    client
        .query(
            "INSERT INTO \"Order\" VALUES \
             ('11111111-1111-1111-1111-111111111111', 'o8', NULL, NULL)",
            &[],
        )
        .await
        .expect("null key");
    // FORCE restored + idempotent second run.
    let rows = client
        .query(
            "SELECT relname AS name FROM pg_class \
             WHERE relname = 'Order' AND relforcerowsecurity",
            &[],
        )
        .await
        .expect("force readback");
    assert_eq!(rows.len(), 1, "FORCE RLS restored");
    let again = run_command(
        &mut client,
        &heal,
        &RunOptions::new(Command::Up, "backend"),
        &|_| {},
    )
    .await
    .expect("up again");
    assert!(again.newly_applied.is_empty());
    client.close().await;
    drop_scratch(&admin, &db).await;
}
