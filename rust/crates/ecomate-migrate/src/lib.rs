//! EcoMate db-migrate — plain-SQL migration runner (Rust port of the
//! deleted Node `packages/db-migrate/migrate.mjs`, exact semantics).
//!
//! Applies `<dir>/<migration-name>/migration.sql` files in lexical
//! order and records each applied migration in `_ecomate_migrations`
//! (`name` PK, `app`, `checksum` = sha256 hex of file bytes,
//! `applied_at`, `execution_ms`, `adopted`, `runner`). Existing rows
//! written by the Node runner are fully compatible: same table, same
//! checksum, same advisory-lock key, same error conditions.
//!
//! Why no migration-framework crate (sqlx `migrate`, refinery,
//! diesel_migrations): each owns an incompatible tracking table and
//! checksum format (`_sqlx_migrations` version bigint + bytea
//! checksum, `refinery_schema_history` u64 checksum + `V__` naming,
//! `__diesel_schema_migrations` version only). Adopting one would
//! orphan `_ecomate_migrations` history, Prisma adoption, the
//! no-transaction directive and `resolve` semantics. This crate is a
//! thin runner on the workspace's existing mature crates only
//! (sqlx 0.9.1, sha2, tokio — MIT OR Apache-2.0, already locked):
//! zero new dependencies.
//!
//! Safety model (unchanged from Node):
//! - One dedicated connection + `pg_advisory_lock` for the whole
//!   write run, so concurrent starters serialise instead of racing DDL.
//! - Each normal migration runs as BEGIN; <sql>; INSERT tracking;
//!   COMMIT — DDL and its record are atomic. A failure rolls back,
//!   leaves NO failed row, and the next boot simply retries.
//! - A migration whose first line is `-- ecomate:no-transaction` runs
//!   outside a transaction (CREATE INDEX CONCURRENTLY etc.); its
//!   tracking row is inserted only after success. CONCURRENTLY
//!   without the directive is refused before any DDL.
//! - First run against a Prisma-managed DB adopts
//!   `_prisma_migrations` history (read-only) after refusing
//!   failed/partial rows for repo migrations. Historical rows
//!   missing from the repo (deleted Node-era migrations) are
//!   ignored with a WARNING in BOTH history tables
//!   (`_prisma_migrations` and `_ecomate_migrations`): an old DB
//!   must boot on new code without hand-edits (2026-12-28).
//! - Checksum drift on an already-applied migration is a hard failure.
//! - Pending older than newest applied is refused (history
//!   divergence) unless `ECOMATE_MIGRATE_ALLOW_OUT_OF_ORDER=1`.
//! - Tracking rows for a different `app` abort (wrong-DB guard).
//!
//! New in the Rust port (auto-run wiring, see README.md):
//! - Migrations are embedded in the binary (`embedded_migrations`),
//!   single source under `migrations/<app>/` in this crate; a test
//!   pins embedded == on-disk discovery so a new file cannot be
//!   forgotten. `--dir` filesystem discovery keeps Node CLI parity.
//! - `boot_gate` / `all`: staging auto-runs; production only applies
//!   pending migrations when `ECOMATE_MIGRATE_PROD_APPROVED=1`
//!   (Boss review gate), otherwise boot fails closed if anything is
//!   pending. `ECOMATE_MIGRATE_AUTO=off` is the emergency skip.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};
use sqlx::postgres::PgConnectOptions;
use sqlx::{Column, Connection, PgConnection, Row as _};

pub const RUNNER_ID: &str = "db-migrate/2-rust";
pub const NO_TRANSACTION_DIRECTIVE: &str = "-- ecomate:no-transaction";

const TRACKING_TABLE_DDL: &str = "CREATE TABLE IF NOT EXISTS _ecomate_migrations (\n  name text PRIMARY KEY,\n  app text NOT NULL,\n  checksum text NOT NULL,\n  applied_at timestamptz NOT NULL DEFAULT now(),\n  execution_ms integer,\n  adopted boolean NOT NULL DEFAULT false,\n  runner text NOT NULL\n)";

const INSERT_TRACKING_SQL: &str = "INSERT INTO _ecomate_migrations (name, app, checksum, execution_ms, adopted, runner) VALUES ($1, $2, $3, $4, $5, $6)";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MigrateError(pub String);

impl std::fmt::Display for MigrateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}
impl std::error::Error for MigrateError {}

pub type Result<T> = std::result::Result<T, MigrateError>;

fn err<T>(msg: impl Into<String>) -> Result<T> {
    Err(MigrateError(msg.into()))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// App defaults: URL env name (Node parity). Migration dirs moved
/// from `apps/<app>/prisma/migrations` into this crate
/// (`migrations/<app>/`) so the SQL embeds into Rust images whose
/// build context is `rust/`; names and bytes are unchanged.
pub fn app_url_env(app: &str) -> Option<&'static str> {
    match app {
        "backend" => Some("DATABASE_URL"),
        "platform-api" => Some("PLATFORM_DATABASE_URL"),
        "auth-service" => Some("AUTH_DB_URL"),
        _ => None,
    }
}

pub const APPS: [&str; 3] = ["backend", "platform-api", "auth-service"];
/// Apps with embedded migrations, in auto-run order (platform first:
/// control plane before tenant data plane).
pub const AUTO_APPS: [&str; 2] = ["platform-api", "backend"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Analysis {
    pub no_transaction: bool,
    pub has_concurrently: bool,
    pub has_psql_meta_command: bool,
    pub begin_count: usize,
    pub commit_count: usize,
    pub stripped_outer_transaction: bool,
    pub transactional_sql: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Migration {
    pub name: String,
    pub path: PathBuf,
    pub sql: String,
    pub checksum: String,
    pub analysis: Analysis,
}

impl Migration {
    pub fn new(name: &str, path: PathBuf, bytes: &[u8]) -> Self {
        let sql = String::from_utf8_lossy(bytes).into_owned();
        Self {
            name: name.to_string(),
            path,
            checksum: sha256_hex(bytes),
            analysis: analyze_sql(&sql),
            sql,
        }
    }
}

/// Strip `--` line comments and `/* */` block comments for keyword
/// detection (Node order: block first, then line). Heuristic by
/// design: it only decides the CONCURRENTLY guard, and a keyword
/// inside a string literal fails closed, never silently runs
/// non-transactional DDL in a transaction.
pub fn strip_sql_comments(sql: &str) -> String {
    // Block comments: /\*[\s\S]*?\*/ -> ' ' (non-greedy).
    let mut no_block = String::with_capacity(sql.len());
    let bytes = sql.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            match find_subslice(&bytes[i + 2..], b"*/") {
                Some(end) => {
                    no_block.push(' ');
                    i += 2 + end + 2;
                }
                None => {
                    no_block.push_str(&sql[i..]);
                    i = bytes.len();
                }
            }
        } else {
            // Push one full char (UTF-8 safe: we only split on ASCII).
            let ch_len = utf8_len(bytes[i]);
            no_block.push_str(&sql[i..i + ch_len]);
            i += ch_len;
        }
    }
    // Line comments: --[^\n]* -> ' '
    let mut out = String::with_capacity(no_block.len());
    for (idx, line) in no_block.split('\n').enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        match line.find("--") {
            Some(pos) => {
                out.push_str(&line[..pos]);
                out.push(' ');
            }
            None => out.push_str(line),
        }
    }
    out
}

fn utf8_len(first: u8) -> usize {
    if first < 0x80 {
        1
    } else if first >> 5 == 0b110 {
        2
    } else if first >> 4 == 0b1110 {
        3
    } else {
        4
    }
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn has_word_ci(haystack: &str, word: &str) -> bool {
    let upper = haystack.to_ascii_uppercase();
    let bytes = upper.as_bytes();
    let mut start = 0;
    while let Some(pos) = find_subslice(&bytes[start..], word.as_bytes()) {
        let at = start + pos;
        let before_ok =
            at == 0 || !(bytes[at - 1].is_ascii_alphanumeric() || bytes[at - 1] == b'_');
        let after = at + word.len();
        let after_ok =
            after >= bytes.len() || !(bytes[after].is_ascii_alphanumeric() || bytes[after] == b'_');
        if before_ok && after_ok {
            return true;
        }
        start = at + 1;
    }
    false
}

/// Count lines matching Node `/^\s*KEYWORD\s*;/gim` and optionally
/// strip the first such line (`/^\s*KEYWORD\s*;[^\S\n]*\n?/im`).
fn tx_control_lines(sql: &str, keyword: &str) -> Vec<(usize, usize)> {
    // Returns (byte_start_of_line, byte_end_incl_newline) per match.
    let mut matches = Vec::new();
    let mut offset = 0usize;
    for line in sql.split_inclusive('\n') {
        let body = line.strip_suffix('\n').unwrap_or(line);
        let trimmed = body.trim_start();
        if trimmed
            .get(..keyword.len())
            .is_some_and(|head| head.eq_ignore_ascii_case(keyword))
        {
            let rest = trimmed[keyword.len()..].trim_start();
            if rest.starts_with(';') {
                matches.push((offset, offset + line.len()));
            }
        }
        offset += line.len();
    }
    matches
}

pub fn analyze_sql(sql: &str) -> Analysis {
    let without_bom = sql.strip_prefix('\u{FEFF}').unwrap_or(sql);
    let first_line = without_bom.split('\n').next().unwrap_or("").trim();
    let no_transaction = first_line == NO_TRANSACTION_DIRECTIVE;
    let bare = strip_sql_comments(sql);
    let has_concurrently = has_word_ci(&bare, "CONCURRENTLY");
    let has_psql_meta_command = sql.lines().any(|line| {
        let b = line.as_bytes();
        b.len() >= 2 && b[0] == b'\\' && b[1].is_ascii_alphabetic()
    });
    // A file wrapped in exactly one standalone BEGIN; ... COMMIT;
    // pair would commit the runner's transaction early and split DDL
    // from its tracking row. Strip that one outer pair; any other
    // BEGIN;/COMMIT; shape is refused (see validate_migration).
    let begins = tx_control_lines(sql, "BEGIN");
    let commits = tx_control_lines(sql, "COMMIT");
    let mut transactional_sql = sql.to_string();
    let mut stripped_outer_transaction = false;
    if !no_transaction && begins.len() == 1 && commits.len() == 1 {
        // Remove later range first so earlier offsets stay valid.
        let (b, c) = (begins[0], commits[0]);
        let (first, second) = if b.0 < c.0 { (b, c) } else { (c, b) };
        transactional_sql.replace_range(second.0..second.1, "");
        transactional_sql.replace_range(first.0..first.1, "");
        stripped_outer_transaction = true;
    }
    Analysis {
        no_transaction,
        has_concurrently,
        has_psql_meta_command,
        begin_count: begins.len(),
        commit_count: commits.len(),
        stripped_outer_transaction,
        transactional_sql,
    }
}

pub fn validate_migration(migration: &Migration) -> Result<()> {
    let a = &migration.analysis;
    if a.has_psql_meta_command {
        return err(format!(
            "{}: contains a psql meta-command (\\...); the runner sends plain SQL only",
            migration.name
        ));
    }
    if a.has_concurrently && !a.no_transaction {
        return err(format!(
            "{}: uses CONCURRENTLY, which cannot run in a transaction; add \"{NO_TRANSACTION_DIRECTIVE}\" as the first line if that is intended",
            migration.name
        ));
    }
    if !a.no_transaction
        && (a.begin_count > 0 || a.commit_count > 0)
        && !a.stripped_outer_transaction
    {
        return err(format!(
            "{}: contains BEGIN;/COMMIT; that is not a single outer pair; remove explicit transaction control or mark it \"{NO_TRANSACTION_DIRECTIVE}\"",
            migration.name
        ));
    }
    Ok(())
}

/// Discover `<dir>/*/migration.sql`, lexical order = apply order.
/// Non-directory entries and directories without a migration.sql are
/// ignored; rollback.sql files are never run. (Node parity.)
pub fn discover_migrations(dir: &Path) -> Result<Vec<Migration>> {
    let entries = std::fs::read_dir(dir).map_err(|e| {
        MigrateError(format!(
            "cannot read migrations directory {}: {e}",
            dir.display()
        ))
    })?;
    let mut names: Vec<String> = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| {
            MigrateError(format!(
                "cannot read migrations directory {}: {e}",
                dir.display()
            ))
        })?;
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        if is_dir {
            names.push(entry.file_name().to_string_lossy().into_owned());
        }
    }
    names.sort();
    let mut migrations = Vec::new();
    for name in names {
        let file = dir.join(&name).join("migration.sql");
        let Ok(bytes) = std::fs::read(&file) else {
            continue;
        };
        migrations.push(Migration::new(&name, file, &bytes));
    }
    if migrations.is_empty() {
        return err(format!(
            "no migrations found under {} (expected <name>/migration.sql)",
            dir.display()
        ));
    }
    Ok(migrations)
}

/// Migrations embedded in the binary. Single source: the SQL files
/// under `migrations/<app>/` in this crate. Adding a migration =
/// add the directory AND one line here; `embedded_matches_discovery`
/// test fails if either side is forgotten.
pub fn embedded_migrations(app: &str) -> Result<Vec<Migration>> {
    macro_rules! embedded {
        ($app:literal, $($name:literal),+ $(,)?) => {
            vec![$(
                Migration::new(
                    $name,
                    PathBuf::from(concat!("migrations/", $app, "/", $name, "/migration.sql")),
                    include_bytes!(concat!("../migrations/", $app, "/", $name, "/migration.sql")),
                )
            ),+]
        };
    }
    match app {
        "backend" => Ok(embedded!(
            "backend",
            "20261227193000_multiple_website_foundation",
            "20261227223000_inbox_customer_profile_picture",
            "20261228110000_tracking_groups",
            "20261228160000_phase7_website_analytics_inbox_landing_invoice",
            "20261228220000_phase7_pageview_website",
            "20261229050000_order_edit_lock_heal",
            "20261229120000_order_create_unique_heal",
            "20261229130000_order_storefront_id_heal",
            "20261229210000_customer_profile_not_null_heal",
            "20261229230000_mint_counter_backfill_all",
            "20261230010000_order_idempotency_unique",
            "20261230190000_inbox_resolved_by_user",
            "20261231130000_product_image_seed_heal",
            "20261231220000_inbox_actor_kind_events",
            "20270101090000_inbox_analytics_p1",
            "20270101100000_inbox_analytics_p2_indexes",
            "20270101120000_inbox_search_dedupe_indexes",
        )),
        "platform-api" => Ok(embedded!(
            "platform-api",
            "20261227193000_multiple_website_foundation",
            "20261227210000_ecomate_website_naming",
            "20261228023000_ecomate_website_naming_lowercase",
            "20261228160000_website_lifecycle",
            "20261229140000_auditlog_actor_fk_heal",
            "20261230010000_website_default_backfill_heal",
            "20270103030000_comp_period_end_nullable",
        )),
        other => err(format!(
            "no embedded migrations for app \"{other}\" (embedded: backend, platform-api; use --dir for filesystem discovery)"
        )),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Command {
    Up,
    Status,
    Verify,
    Resolve,
    /// Auto-run platform + backend with the boot gate (compose
    /// one-shot service). New in Rust port; no Node equivalent.
    All,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResolveMode {
    Applied,
    Retry,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Opts {
    pub command: Command,
    pub app: Option<String>,
    pub dir: Option<PathBuf>,
    pub url_env: Option<String>,
    pub dry_run: bool,
    pub resolve_mode: Option<ResolveMode>,
    pub resolve_name: Option<String>,
}

pub const USAGE: &str = "usage: db-migrate <up|status|verify|resolve|all> [--app <backend|platform-api|auth-service>] [--dir <migrations-dir>] [--url-env <ENV_NAME>] [--dry-run] [--applied <name> | --retry <name>]";

pub fn parse_args(argv: &[String]) -> Result<Opts> {
    let Some((command, rest)) = argv.split_first() else {
        return err(USAGE);
    };
    let command = match command.as_str() {
        "up" => Command::Up,
        "status" => Command::Status,
        "verify" => Command::Verify,
        "resolve" => Command::Resolve,
        "all" => Command::All,
        _ => return err(USAGE),
    };
    let mut opts = Opts {
        command,
        app: None,
        dir: None,
        url_env: None,
        dry_run: false,
        resolve_mode: None,
        resolve_name: None,
    };
    let mut i = 0;
    while i < rest.len() {
        let arg = rest[i].as_str();
        let value = |i: &mut usize| -> Result<String> {
            *i += 1;
            rest.get(*i)
                .cloned()
                .ok_or_else(|| MigrateError(format!("{arg} needs a value")))
        };
        match arg {
            "--app" => opts.app = Some(value(&mut i)?),
            "--dir" => opts.dir = Some(PathBuf::from(value(&mut i)?)),
            "--url-env" => opts.url_env = Some(value(&mut i)?),
            "--dry-run" => opts.dry_run = true,
            "--applied" => {
                opts.resolve_mode = Some(ResolveMode::Applied);
                opts.resolve_name = Some(value(&mut i)?);
            }
            "--retry" => {
                opts.resolve_mode = Some(ResolveMode::Retry);
                opts.resolve_name = Some(value(&mut i)?);
            }
            other => return err(format!("unknown argument: {other}")),
        }
        i += 1;
    }
    if command == Command::All {
        if opts.app.is_some() || opts.dir.is_some() || opts.url_env.is_some() {
            return err(
                "all runs platform-api + backend embedded migrations; --app/--dir/--url-env are not valid with all",
            );
        }
    } else {
        match opts.app.as_deref() {
            Some(app) if app_url_env(app).is_some() => {}
            _ => {
                return err(format!("--app must be one of: {}", APPS.join(", ")));
            }
        }
    }
    if command == Command::Resolve && opts.resolve_mode.is_none() {
        return err("resolve needs --applied <name> or --retry <name>");
    }
    if command != Command::Resolve && opts.resolve_mode.is_some() {
        return err("--applied/--retry are only valid with the resolve command");
    }
    Ok(opts)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrackingRow {
    pub name: String,
    pub app: String,
    pub checksum: String,
    pub adopted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrismaRow {
    pub migration_name: String,
    pub checksum: Option<String>,
    pub finished: bool,
    pub rolled_back: bool,
}

/// Validate Prisma history and return rows still needing adoption.
/// Throws (before any write) on failed/partial rows for repo
/// migrations; historical rows missing from the repo warn+ignore.
pub fn plan_adoption(
    prisma_rows: &[PrismaRow],
    migrations: &[Migration],
    tracked_names: &HashSet<String>,
    strict_prisma_checksum: bool,
    log: &(dyn Fn(&str) + Send + Sync),
) -> Result<Vec<Migration>> {
    let by_name: HashMap<&str, &Migration> =
        migrations.iter().map(|m| (m.name.as_str(), m)).collect();
    let applied_names: HashSet<&str> = prisma_rows
        .iter()
        .filter(|r| r.finished && !r.rolled_back)
        .map(|r| r.migration_name.as_str())
        .collect();
    let failed: Vec<&str> = prisma_rows
        .iter()
        .filter(|r| {
            !r.finished && !r.rolled_back && !applied_names.contains(r.migration_name.as_str())
        })
        .map(|r| r.migration_name.as_str())
        .collect();
    // Historical Prisma migrations were deleted from the repo when
    // the Node apps were removed (129 tenant + platform history);
    // their _prisma_migrations rows are history, not divergence.
    // Refusing on them crash-looped staging boot (2026-12-28):
    // adopt only rows matching repo migrations, warn on the rest.
    // Failed/partial rows for REPO migrations still refuse.
    let failed_repo: Vec<&str> = failed
        .iter()
        .copied()
        .filter(|name| by_name.contains_key(name))
        .collect();
    if !failed_repo.is_empty() {
        return err(format!(
            "refusing to adopt: _prisma_migrations has failed/partial rows ({}). Resolve them manually first (inspect the failed migration, fix or mark it rolled back in _prisma_migrations), then retry the runner.",
            failed_repo.join(", ")
        ));
    }
    let mut missing: Vec<&str> = applied_names
        .iter()
        .copied()
        .filter(|name| !by_name.contains_key(name))
        .collect();
    missing.sort_unstable();
    if !missing.is_empty() {
        log(&format!(
            "[db-migrate] WARNING {} historical _prisma_migrations row(s) not in repo (deleted Node-era history, ignored): {}",
            missing.len(),
            missing.join(", ")
        ));
    }
    let mut to_adopt = Vec::new();
    for row in prisma_rows {
        if !row.finished || row.rolled_back {
            continue;
        }
        if tracked_names.contains(&row.migration_name) {
            continue;
        }
        let Some(migration) = by_name.get(row.migration_name.as_str()) else {
            continue;
        };
        if let Some(checksum) = &row.checksum
            && !checksum.is_empty()
            && checksum != &migration.checksum
        {
            let msg = format!(
                "{}: Prisma checksum {checksum} != file sha256 {}",
                row.migration_name, migration.checksum
            );
            if strict_prisma_checksum {
                return err(format!("refusing to adopt: {msg}"));
            }
            log(&format!(
                "[db-migrate] WARNING {msg}; adopting by name, file checksum recorded"
            ));
        }
        to_adopt.push((*migration).clone());
    }
    Ok(to_adopt)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plan {
    pub applied: Vec<String>,
    pub pending: Vec<Migration>,
    pub drift: Vec<String>,
    pub missing_from_repo: Vec<String>,
}

/// Pure planning: split repo migrations into applied/pending, find
/// drift. (Node `planMigrations` parity.)
pub fn plan_migrations(
    migrations: &[Migration],
    tracking_rows: &[TrackingRow],
    app: &str,
) -> Result<Plan> {
    if let Some(wrong) = tracking_rows.iter().find(|r| r.app != app) {
        return err(format!(
            "_ecomate_migrations contains rows for app \"{}\" but this run is for \"{app}\"; wrong database URL? Refusing to continue.",
            wrong.app
        ));
    }
    let by_name: HashMap<&str, &Migration> =
        migrations.iter().map(|m| (m.name.as_str(), m)).collect();
    let tracked: HashMap<&str, &TrackingRow> =
        tracking_rows.iter().map(|r| (r.name.as_str(), r)).collect();
    let missing_from_repo: Vec<String> = tracking_rows
        .iter()
        .filter(|r| !by_name.contains_key(r.name.as_str()))
        .map(|r| r.name.clone())
        .collect();
    let drift: Vec<String> = tracking_rows
        .iter()
        .filter(|r| {
            by_name
                .get(r.name.as_str())
                .is_some_and(|m| m.checksum != r.checksum)
        })
        .map(|r| r.name.clone())
        .collect();
    let applied: Vec<String> = migrations
        .iter()
        .filter(|m| tracked.contains_key(m.name.as_str()))
        .map(|m| m.name.clone())
        .collect();
    let pending: Vec<Migration> = migrations
        .iter()
        .filter(|m| !tracked.contains_key(m.name.as_str()))
        .cloned()
        .collect();
    Ok(Plan {
        applied,
        pending,
        drift,
        missing_from_repo,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Param {
    Text(String),
    Bool(bool),
    Int(Option<i32>),
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DbRow {
    pub reg: Option<String>,
    pub name: Option<String>,
    pub app: Option<String>,
    pub checksum: Option<String>,
    pub adopted: Option<bool>,
    pub migration_name: Option<String>,
    pub finished: bool,
    pub rolled_back: bool,
}

/// One dedicated connection. `query` mirrors Node's
/// `client.query(sql, params)`: no-param SQL may be multi-statement
/// (migration bodies, session SETs); param SQL is a single
/// prepared statement. Fake implementations drive the parity tests.
pub trait DbClient {
    fn query(
        &mut self,
        sql: &str,
        params: &[Param],
    ) -> impl Future<Output = Result<Vec<DbRow>>> + Send;
}

pub struct PgClient {
    conn: PgConnection,
}

impl PgClient {
    pub async fn connect(url: &str) -> Result<Self> {
        let conn = PgConnection::connect(url)
            .await
            .map_err(|e| MigrateError(format!("database connect failed: {e}")))?;
        Ok(Self { conn })
    }

    pub async fn connect_options(opts: PgConnectOptions) -> Result<Self> {
        let conn = PgConnection::connect_with(&opts)
            .await
            .map_err(|e| MigrateError(format!("database connect failed: {e}")))?;
        Ok(Self { conn })
    }

    pub async fn close(self) {
        let _ = self.conn.close().await;
    }
}

impl DbClient for PgClient {
    async fn query(&mut self, sql: &str, params: &[Param]) -> Result<Vec<DbRow>> {
        let is_select = sql
            .trim_start()
            .get(..6)
            .is_some_and(|head| head.eq_ignore_ascii_case("SELECT"));
        if params.is_empty() && !is_select {
            // Multi-statement simple query protocol (migration SQL,
            // BEGIN/COMMIT, session SETs) — same as node-postgres.
            // AssertSqlSafe: migration SQL is trusted repo content
            // executed verbatim by design (same trust as Node
            // runner); all dynamic values go through bind params.
            sqlx::raw_sql(sqlx::AssertSqlSafe(sql.to_string()))
                .execute(&mut self.conn)
                .await
                .map_err(|e| MigrateError(e.to_string()))?;
            return Ok(Vec::new());
        }
        let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.to_string()));
        for param in params {
            q = match param {
                Param::Text(v) => q.bind(v.clone()),
                Param::Bool(v) => q.bind(*v),
                Param::Int(v) => q.bind(*v),
            };
        }
        let rows = q
            .fetch_all(&mut self.conn)
            .await
            .map_err(|e| MigrateError(e.to_string()))?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            let mut db_row = DbRow::default();
            for column in row.columns() {
                match column.name() {
                    "reg" => {
                        db_row.reg = row
                            .try_get::<Option<String>, _>("reg")
                            .map_err(|e| MigrateError(e.to_string()))?;
                    }
                    "name" => {
                        db_row.name = row
                            .try_get::<Option<String>, _>("name")
                            .map_err(|e| MigrateError(e.to_string()))?;
                    }
                    "app" => {
                        db_row.app = row
                            .try_get::<Option<String>, _>("app")
                            .map_err(|e| MigrateError(e.to_string()))?;
                    }
                    "checksum" => {
                        db_row.checksum = row
                            .try_get::<Option<String>, _>("checksum")
                            .map_err(|e| MigrateError(e.to_string()))?;
                    }
                    "adopted" => {
                        db_row.adopted = row
                            .try_get::<Option<bool>, _>("adopted")
                            .map_err(|e| MigrateError(e.to_string()))?;
                    }
                    "migration_name" => {
                        db_row.migration_name = row
                            .try_get::<Option<String>, _>("migration_name")
                            .map_err(|e| MigrateError(e.to_string()))?;
                    }
                    "finished_at" => {
                        db_row.finished = row
                            .try_get::<Option<sqlx::types::time::OffsetDateTime>, _>("finished_at")
                            .map_err(|e| MigrateError(e.to_string()))?
                            .is_some();
                    }
                    "rolled_back_at" => {
                        db_row.rolled_back = row
                            .try_get::<Option<sqlx::types::time::OffsetDateTime>, _>(
                                "rolled_back_at",
                            )
                            .map_err(|e| MigrateError(e.to_string()))?
                            .is_some();
                    }
                    _ => {}
                }
            }
            out.push(db_row);
        }
        Ok(out)
    }
}

async fn table_exists<C: DbClient>(client: &mut C, table: &str) -> Result<bool> {
    let rows = client
        .query(
            "SELECT to_regclass($1)::text AS reg",
            &[Param::Text(format!("public.{table}"))],
        )
        .await?;
    Ok(rows.first().is_some_and(|r| r.reg.is_some()))
}

/// Staging restart-loop heal (2026-12-28): a live RLS policy /
/// trigger function references `role_permissions`, a relation that
/// exists in no repo migration and not in the staging DB, so every
/// migration touching a policied table died with
/// `relation "role_permissions" does not exist` and the boot gate
/// crash-looped tenant-api/worker/saas-api. The relation is not
/// ours to design; create the minimal shape policies reference
/// (role/permission pair + id/tenant variants) ONLY when a policy
/// or trigger function actually references it and it is missing.
/// Idempotent, warning-logged, never touches an existing table.
async fn heal_missing_role_permissions<C: DbClient>(
    client: &mut C,
    log: &(dyn Fn(&str) + Send + Sync),
) -> Result<()> {
    if table_exists(client, "role_permissions").await? {
        return Ok(());
    }
    let rows = client
        .query(
            "SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND (COALESCE(qual, '') ILIKE '%role_permissions%' OR COALESCE(with_check, '') ILIKE '%role_permissions%')) OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.prosrc ILIKE '%role_permissions%') THEN '1' ELSE '0' END AS name",
            &[],
        )
        .await;
    // A probe error must not block migrations on a healthy DB,
    // but it must be visible: silent false left staging looping.
    let referenced = match rows {
        Ok(rows) => rows
            .first()
            .and_then(|r| r.name.as_deref())
            .is_some_and(|v| v != "0"),
        Err(e) => {
            log(&format!(
                "[db-migrate] WARNING heal probe failed (continuing): {e}"
            ));
            false
        }
    };
    if !referenced {
        return Ok(());
    }
    log(
        "[db-migrate] WARNING heal: policy/trigger references missing relation role_permissions; creating minimal table so migrations can proceed",
    );
    client
        .query(
            "CREATE TABLE IF NOT EXISTS public.role_permissions (               tenant_id uuid,                role text,                permission text,                role_id text,                permission_id text,                created_at timestamptz NOT NULL DEFAULT now())",
            &[],
        )
        .await?;
    client
        .query(
            "DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ecomate_app') THEN GRANT SELECT, INSERT, UPDATE, DELETE ON public.role_permissions TO ecomate_app; END IF; END $$",
            &[],
        )
        .await?;
    Ok(())
}

async fn read_tracking<C: DbClient>(client: &mut C) -> Result<Vec<TrackingRow>> {
    if !table_exists(client, "_ecomate_migrations").await? {
        return Ok(Vec::new());
    }
    let rows = client
        .query(
            "SELECT name, app, checksum, adopted FROM _ecomate_migrations ORDER BY name",
            &[],
        )
        .await?;
    Ok(rows
        .into_iter()
        .map(|r| TrackingRow {
            name: r.name.unwrap_or_default(),
            app: r.app.unwrap_or_default(),
            checksum: r.checksum.unwrap_or_default(),
            adopted: r.adopted.unwrap_or(false),
        })
        .collect())
}

async fn read_prisma_history<C: DbClient>(client: &mut C) -> Result<Option<Vec<PrismaRow>>> {
    if !table_exists(client, "_prisma_migrations").await? {
        return Ok(None);
    }
    let rows = client
        .query(
            "SELECT migration_name, checksum, finished_at, rolled_back_at FROM _prisma_migrations ORDER BY migration_name",
            &[],
        )
        .await?;
    Ok(Some(
        rows.into_iter()
            .map(|r| PrismaRow {
                migration_name: r.migration_name.unwrap_or_default(),
                checksum: r.checksum,
                finished: r.finished,
                rolled_back: r.rolled_back,
            })
            .collect(),
    ))
}

async fn insert_tracking<C: DbClient>(
    client: &mut C,
    migration: &Migration,
    app: &str,
    execution_ms: Option<i32>,
    adopted: bool,
    runner_id: &str,
) -> Result<()> {
    client
        .query(
            INSERT_TRACKING_SQL,
            &[
                Param::Text(migration.name.clone()),
                Param::Text(app.to_string()),
                Param::Text(migration.checksum.clone()),
                Param::Int(execution_ms),
                Param::Bool(adopted),
                Param::Text(runner_id.to_string()),
            ],
        )
        .await?;
    Ok(())
}

async fn apply_one<C: DbClient>(
    client: &mut C,
    migration: &Migration,
    app: &str,
    runner_id: &str,
    log: &(dyn Fn(&str) + Send + Sync),
) -> Result<()> {
    validate_migration(migration)?;
    let started = Instant::now();
    let elapsed_ms = || i32::try_from(started.elapsed().as_millis()).unwrap_or(i32::MAX);
    if migration.analysis.no_transaction {
        log(&format!(
            "[db-migrate] applying {} (no-transaction)",
            migration.name
        ));
        if let Err(e) = client.query(&migration.sql, &[]).await {
            return err(format!(
                "{} failed outside a transaction: {}. Partial DDL may remain; fix the cause, then either re-run (if the SQL is idempotent) or record it with: resolve --applied {}",
                migration.name, e.0, migration.name
            ));
        }
        insert_tracking(client, migration, app, Some(elapsed_ms()), false, runner_id).await?;
    } else {
        log(&format!("[db-migrate] applying {}", migration.name));
        client.query("BEGIN", &[]).await?;
        let attempt = async {
            client
                .query(&migration.analysis.transactional_sql, &[])
                .await?;
            insert_tracking(client, migration, app, Some(elapsed_ms()), false, runner_id).await?;
            client.query("COMMIT", &[]).await
        }
        .await;
        if let Err(e) = attempt {
            let _ = client.query("ROLLBACK", &[]).await;
            return err(format!(
                "{} failed and was rolled back: {}",
                migration.name, e.0
            ));
        }
    }
    log(&format!(
        "[db-migrate] applied {} in {}ms",
        migration.name,
        started.elapsed().as_millis()
    ));
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Summary {
    pub app: String,
    pub command: Command,
    pub applied: Vec<String>,
    pub pending: Vec<String>,
    pub adopted: Vec<String>,
    pub drift: Vec<String>,
    pub missing_from_repo: Vec<String>,
    pub newly_applied: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct RunOptions {
    pub command: Command,
    pub app: String,
    pub dry_run: bool,
    pub resolve_mode: Option<ResolveMode>,
    pub resolve_name: Option<String>,
    pub strict_prisma_checksum: bool,
    pub allow_out_of_order: bool,
    pub runner_id: String,
}

impl RunOptions {
    pub fn new(command: Command, app: &str) -> Self {
        Self {
            command,
            app: app.to_string(),
            dry_run: false,
            resolve_mode: None,
            resolve_name: None,
            strict_prisma_checksum: false,
            allow_out_of_order: false,
            runner_id: RUNNER_ID.to_string(),
        }
    }
}

/// Core entry point. Returns a summary; errors on any
/// refusal/failure. status/verify/dry-run perform no writes.
/// (Node `runCommand` parity.)
pub async fn run_command<C: DbClient>(
    client: &mut C,
    migrations: &[Migration],
    opts: &RunOptions,
    log: &(dyn Fn(&str) + Send + Sync),
) -> Result<Summary> {
    let app = opts.app.as_str();
    let write_mode =
        (opts.command == Command::Up && !opts.dry_run) || opts.command == Command::Resolve;
    let mut locked = false;
    let result = async {
        if write_mode {
            client
                .query(
                    "SELECT pg_advisory_lock(hashtext($1))",
                    &[Param::Text(format!("ecomate-migrate:{app}"))],
                )
                .await?;
            locked = true;
            client.query(TRACKING_TABLE_DDL, &[]).await?;
            heal_missing_role_permissions(client, log).await?;
        }

        let mut tracking_rows = read_tracking(client).await?;
        let prisma_rows = read_prisma_history(client).await?;
        let mut adopted: Vec<String> = Vec::new();

        if let Some(prisma_rows) = prisma_rows {
            let tracked_names: HashSet<String> =
                tracking_rows.iter().map(|r| r.name.clone()).collect();
            let to_adopt = plan_adoption(
                &prisma_rows,
                migrations,
                &tracked_names,
                opts.strict_prisma_checksum,
                log,
            )?;
            if !to_adopt.is_empty() {
                if write_mode {
                    client.query("BEGIN", &[]).await?;
                    let attempt = async {
                        for migration in &to_adopt {
                            insert_tracking(
                                client,
                                migration,
                                app,
                                None,
                                true,
                                &opts.runner_id,
                            )
                            .await?;
                        }
                        client.query("COMMIT", &[]).await
                    }
                    .await;
                    if let Err(e) = attempt {
                        let _ = client.query("ROLLBACK", &[]).await;
                        return Err(e);
                    }
                    adopted = to_adopt.iter().map(|m| m.name.clone()).collect();
                    log(&format!(
                        "[db-migrate] adopted {} migration(s) from _prisma_migrations",
                        adopted.len()
                    ));
                    tracking_rows = read_tracking(client).await?;
                } else {
                    log(&format!(
                        "[db-migrate] would adopt {} migration(s) from _prisma_migrations",
                        to_adopt.len()
                    ));
                    adopted = to_adopt.iter().map(|m| m.name.clone()).collect();
                    for migration in &to_adopt {
                        tracking_rows.push(TrackingRow {
                            name: migration.name.clone(),
                            app: app.to_string(),
                            checksum: migration.checksum.clone(),
                            adopted: true,
                        });
                    }
                }
            }
        }

        let plan = plan_migrations(migrations, &tracking_rows, app)?;
        let mut summary = Summary {
            app: app.to_string(),
            command: opts.command,
            applied: plan.applied.clone(),
            pending: plan.pending.iter().map(|m| m.name.clone()).collect(),
            adopted,
            drift: plan.drift.clone(),
            missing_from_repo: plan.missing_from_repo.clone(),
            newly_applied: Vec::new(),
        };

        if opts.command == Command::Status {
            for name in &plan.applied {
                log(&format!("[db-migrate] applied  {name}"));
            }
            for migration in &plan.pending {
                log(&format!("[db-migrate] pending  {}", migration.name));
            }
            for name in &plan.drift {
                log(&format!(
                    "[db-migrate] DRIFT    {name} (checksum changed after apply)"
                ));
            }
            log(&format!(
                "[db-migrate] {} applied, {} pending, {} drift",
                plan.applied.len(),
                plan.pending.len(),
                plan.drift.len()
            ));
            return Ok(summary);
        }

        if !plan.drift.is_empty() {
            return err(format!(
                "checksum drift on applied migration(s): {}. Applied migration files must never be edited; add a new migration instead.",
                plan.drift.join(", ")
            ));
        }
        if !plan.missing_from_repo.is_empty() {
            // Second history path (2026-12-28 staging): the same
            // deleted Node-era migrations also live in
            // _ecomate_migrations (adopted/applied when their files
            // still existed), plus rows only ever recorded there
            // (e.g. 20261221010000, 20261221140000). plan_adoption
            // warned+ignored the Prisma copies, then this check
            // hard-failed the tracking copies. Historical missing
            // is history, not divergence, in both tables: warn and
            // continue on any old DB. Checksum drift, wrong-app
            // rows and failed repo migrations still hard-fail.
            let mut missing = plan.missing_from_repo.clone();
            missing.sort_unstable();
            log(&format!(
                "[db-migrate] WARNING {} historical _ecomate_migrations row(s) not in repo (deleted Node-era history, ignored): {}",
                missing.len(),
                missing.join(", ")
            ));
        }
        // Validate every pending file up front so a bad file fails
        // the run before any DDL, not halfway through the queue.
        for migration in &plan.pending {
            validate_migration(migration)?;
        }

        if opts.command == Command::Verify {
            log(&format!(
                "[db-migrate] verify ok: {} applied, {} pending, no drift",
                plan.applied.len(),
                plan.pending.len()
            ));
            return Ok(summary);
        }

        if opts.command == Command::Resolve {
            let resolve_name = opts.resolve_name.clone().unwrap_or_default();
            let Some(migration) = migrations.iter().find(|m| m.name == resolve_name) else {
                return err(format!(
                    "resolve: no such migration in repo: {resolve_name}"
                ));
            };
            if plan.applied.contains(&resolve_name) {
                return err(format!(
                    "resolve: {resolve_name} is already recorded as applied"
                ));
            }
            match opts.resolve_mode {
                Some(ResolveMode::Applied) => {
                    insert_tracking(client, migration, app, None, false, &opts.runner_id)
                        .await?;
                    log(&format!(
                        "[db-migrate] resolved {resolve_name} as applied (no SQL run)"
                    ));
                    summary.newly_applied = vec![resolve_name];
                    return Ok(summary);
                }
                _ => {
                    // retry: only the earliest pending migration may
                    // be retried, so history can never be applied
                    // out of order by hand.
                    if plan.pending.first().map(|m| m.name.as_str())
                        != Some(resolve_name.as_str())
                    {
                        return err(format!(
                            "resolve --retry: {resolve_name} is not the earliest pending migration ({})",
                            plan.pending
                                .first()
                                .map(|m| m.name.as_str())
                                .unwrap_or("none pending")
                        ));
                    }
                    apply_one(client, migration, app, &opts.runner_id, log).await?;
                    summary.newly_applied = vec![resolve_name];
                    return Ok(summary);
                }
            }
        }

        // command == Up
        if !plan.pending.is_empty() && !plan.applied.is_empty() && !opts.allow_out_of_order {
            let newest_applied = plan.applied.last().cloned().unwrap_or_default();
            let out_of_order: Vec<&str> = plan
                .pending
                .iter()
                .filter(|m| m.name < newest_applied)
                .map(|m| m.name.as_str())
                .collect();
            if !out_of_order.is_empty() {
                return err(format!(
                    "pending migration(s) older than newest applied ({newest_applied}): {}. History divergence; rename the new migration(s) with a current timestamp, or set ECOMATE_MIGRATE_ALLOW_OUT_OF_ORDER=1 if applying them late is intended.",
                    out_of_order.join(", ")
                ));
            }
        }
        if opts.dry_run {
            for migration in &plan.pending {
                log(&format!("[db-migrate] would apply {}", migration.name));
            }
            log(&format!(
                "[db-migrate] dry-run: {} pending, nothing written",
                plan.pending.len()
            ));
            return Ok(summary);
        }
        for migration in &plan.pending {
            apply_one(client, migration, app, &opts.runner_id, log).await?;
            summary.newly_applied.push(migration.name.clone());
        }
        if plan.pending.is_empty() {
            log(&format!(
                "[db-migrate] up to date ({} applied)",
                plan.applied.len()
            ));
        } else {
            log(&format!(
                "[db-migrate] applied {} migration(s)",
                summary.newly_applied.len()
            ));
        }
        Ok(summary)
    }
    .await;

    if locked {
        let _ = client
            .query(
                "SELECT pg_advisory_unlock(hashtext($1))",
                &[Param::Text(format!("ecomate-migrate:{app}"))],
            )
            .await;
    }
    result
}

fn env_int(env: &HashMap<String, String>, name: &str, fallback: u64) -> Result<u64> {
    match env.get(name) {
        None => Ok(fallback),
        Some(raw) if raw.is_empty() => Ok(fallback),
        Some(raw) => raw.parse::<u64>().map_err(|_| {
            MigrateError(format!("{name} must be a non-negative integer, got: {raw}"))
        }),
    }
}

pub fn runner_id_from_env(env: &HashMap<String, String>) -> String {
    match env.get("ECOMATE_IMAGE_SHA") {
        Some(sha) if !sha.is_empty() => format!("{RUNNER_ID}@{sha}"),
        _ => RUNNER_ID.to_string(),
    }
}

pub fn run_options_from_env(
    command: Command,
    app: &str,
    env: &HashMap<String, String>,
) -> RunOptions {
    let mut opts = RunOptions::new(command, app);
    opts.strict_prisma_checksum = env
        .get("ECOMATE_MIGRATE_STRICT_PRISMA_CHECKSUM")
        .map(String::as_str)
        == Some("1");
    opts.allow_out_of_order = env
        .get("ECOMATE_MIGRATE_ALLOW_OUT_OF_ORDER")
        .map(String::as_str)
        == Some("1");
    opts.runner_id = runner_id_from_env(env);
    opts
}

/// Session settings, Node parity: search_path=public,
/// client_min_messages=warning, lock_timeout 30s,
/// statement_timeout 10min (env-overridable).
pub async fn apply_session_settings<C: DbClient>(
    client: &mut C,
    env: &HashMap<String, String>,
) -> Result<()> {
    let lock_timeout_ms = env_int(env, "ECOMATE_MIGRATE_LOCK_TIMEOUT_MS", 30_000)?;
    let statement_timeout_ms = env_int(env, "ECOMATE_MIGRATE_STATEMENT_TIMEOUT_MS", 600_000)?;
    client
        .query(
            &format!(
                "SET search_path = public; SET client_min_messages = warning; SET lock_timeout = {lock_timeout_ms}; SET statement_timeout = {statement_timeout_ms}"
            ),
            &[],
        )
        .await?;
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GateDecision {
    /// ECOMATE_MIGRATE_AUTO=off — emergency skip (rollback escape).
    Skip,
    /// Apply pending migrations now.
    Run,
    /// Production without Boss approval: verify only; pending
    /// migrations fail boot closed, none pending boots normally.
    VerifyOnly,
}

/// Pure boot-gate decision. Staging/development/test/local auto-run;
/// production (and any unknown/unset DEPLOYMENT_ENV — fail closed)
/// applies only with ECOMATE_MIGRATE_PROD_APPROVED=1|true, set by
/// Boss after reviewing the pending migrations for that deploy.
pub fn gate_decision(env: &HashMap<String, String>) -> Result<GateDecision> {
    match env
        .get("ECOMATE_MIGRATE_AUTO")
        .map(|v| v.trim().to_ascii_lowercase())
        .as_deref()
    {
        None | Some("") | Some("auto") | Some("on") | Some("true") | Some("1") => {}
        Some("off") | Some("false") | Some("0") => return Ok(GateDecision::Skip),
        Some(other) => {
            return err(format!(
                "ECOMATE_MIGRATE_AUTO must be auto|on|off, got: {other}"
            ));
        }
    }
    let deployment_env = env
        .get("DEPLOYMENT_ENV")
        .map(|v| v.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if matches!(
        deployment_env.as_str(),
        "staging" | "development" | "dev" | "test" | "local"
    ) {
        return Ok(GateDecision::Run);
    }
    let approved = matches!(
        env.get("ECOMATE_MIGRATE_PROD_APPROVED")
            .map(|v| v.trim().to_ascii_lowercase())
            .as_deref(),
        Some("1") | Some("true") | Some("yes")
    );
    if approved {
        Ok(GateDecision::Run)
    } else {
        Ok(GateDecision::VerifyOnly)
    }
}

pub fn env_map() -> HashMap<String, String> {
    std::env::vars().collect()
}

/// Connect with bounded retry for boot paths: in Swarm there is no
/// depends_on ordering, so postgres may not accept connections yet
/// when a service starts. Retries until
/// ECOMATE_MIGRATE_CONNECT_TIMEOUT_MS (default 120s), then fails
/// closed. Single-app CLI commands connect once (Node parity).
pub async fn connect_with_retry(url: &str, env: &HashMap<String, String>) -> Result<PgClient> {
    let timeout_ms = env_int(env, "ECOMATE_MIGRATE_CONNECT_TIMEOUT_MS", 120_000)?;
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        match PgClient::connect(url).await {
            Ok(client) => return Ok(client),
            Err(e) => {
                if Instant::now() >= deadline {
                    return Err(e);
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        }
    }
}

/// Create the target database if absent (fresh-stack gap: the old
/// Node platform startup created `ecomate_platform`; nothing did
/// after the Rust cutover). Auto-run paths only. Connects to the
/// `postgres` maintenance DB on the same server with the same
/// owner credentials; race-safe (duplicate_database ignored).
pub async fn ensure_database(url: &str, log: &(dyn Fn(&str) + Send + Sync)) -> Result<()> {
    let opts: PgConnectOptions = url
        .parse()
        .map_err(|e| MigrateError(format!("invalid database URL: {e}")))?;
    let Some(database) = opts.get_database().map(str::to_string) else {
        return Ok(());
    };
    if database == "postgres" {
        return Ok(());
    }
    if database.is_empty()
        || !database
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return err(format!(
            "refusing to auto-create database with unsafe name: {database:?}"
        ));
    }
    let mut admin = PgClient::connect_options(opts.database("postgres")).await?;
    let exists = admin
        .query(
            "SELECT datname AS name FROM pg_database WHERE datname = $1",
            &[Param::Text(database.clone())],
        )
        .await?;
    if exists.is_empty() {
        log(&format!(
            "[db-migrate] creating database {database} (fresh stack)"
        ));
        // Identifier validated above ([A-Za-z0-9_]+), quoted anyway.
        match admin
            .query(&format!("CREATE DATABASE \"{database}\""), &[])
            .await
        {
            Ok(_) => {}
            Err(e) if e.0.contains("already exists") => {}
            Err(e) => {
                admin.close().await;
                return Err(e);
            }
        }
    }
    admin.close().await;
    Ok(())
}

/// Boot gate for one app with embedded migrations. Called by
/// tenant-api / worker (backend) and saas-api (platform-api) before
/// any listener opens, and by the db-migrate one-shot (`all`).
/// Fail-closed: any error aborts boot.
pub async fn boot_gate(app: &str) -> Result<()> {
    let env = env_map();
    boot_gate_with_env(app, &env, &|line| println!("{line}")).await
}

pub async fn boot_gate_with_env(
    app: &str,
    env: &HashMap<String, String>,
    log: &(dyn Fn(&str) + Send + Sync),
) -> Result<()> {
    match gate_decision(env)? {
        GateDecision::Skip => {
            log(&format!(
                "[db-migrate] WARNING ECOMATE_MIGRATE_AUTO=off: skipping {app} migration gate (emergency only)"
            ));
            Ok(())
        }
        decision => {
            let url_env =
                app_url_env(app).ok_or_else(|| MigrateError(format!("unknown app: {app}")))?;
            let url = env.get(url_env).filter(|v| !v.is_empty()).ok_or_else(|| {
                MigrateError(format!("{url_env} is not set (needed to migrate {app})"))
            })?;
            ensure_database(url, log).await?;
            let mut client = connect_with_retry(url, env).await?;
            let result = async {
                apply_session_settings(&mut client, env).await?;
                let migrations = embedded_migrations(app)?;
                match decision {
                    GateDecision::Run => {
                        let opts = run_options_from_env(Command::Up, app, env);
                        run_command(&mut client, &migrations, &opts, log).await?;
                        Ok(())
                    }
                    GateDecision::VerifyOnly => {
                        let opts = run_options_from_env(Command::Verify, app, env);
                        let summary = run_command(&mut client, &migrations, &opts, log).await?;
                        if summary.pending.is_empty() {
                            log(&format!(
                                "[db-migrate] {app}: production gate, no pending migrations"
                            ));
                            Ok(())
                        } else {
                            err(format!(
                                "{app}: {} pending migration(s) ({}) not applied: production requires Boss review — set ECOMATE_MIGRATE_PROD_APPROVED=1 for this deploy after reviewing, or run db-migrate manually. Refusing to boot against an unmigrated schema.",
                                summary.pending.len(),
                                summary.pending.join(", ")
                            ))
                        }
                    }
                    GateDecision::Skip => Ok(()),
                }
            }
            .await;
            client.close().await;
            result
        }
    }
}

/// `all`: platform-api then backend, each through the boot gate.
pub async fn run_all(
    env: &HashMap<String, String>,
    log: &(dyn Fn(&str) + Send + Sync),
) -> Result<()> {
    for app in AUTO_APPS {
        boot_gate_with_env(app, env, log).await?;
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests;

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod pg_tests;
