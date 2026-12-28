//! db-migrate binary: Rust port of Node `packages/db-migrate`.
//!
//!   db-migrate up      --app backend        # apply pending
//!   db-migrate status  --app backend        # no writes
//!   db-migrate verify  --app platform-api   # no writes
//!   db-migrate up      --app backend --dry-run
//!   db-migrate resolve --app backend --applied <name>
//!   db-migrate resolve --app backend --retry   <name>
//!   db-migrate all                          # compose one-shot:
//!     platform-api + backend embedded migrations through the boot
//!     gate (staging auto, production Boss-approval flag).
//!
//! Without `--dir`, embedded migrations are used. With `--dir`,
//! filesystem discovery (Node parity) reads `<dir>/<name>/migration.sql`.

use std::collections::HashMap;

use ecomate_migrate::{
    Command, PgClient, app_url_env, apply_session_settings, discover_migrations,
    embedded_migrations, env_map, parse_args, run_all, run_command, run_options_from_env,
};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    // Distroless image HEALTHCHECK entry: one-shot process, alive = ok.
    if argv.first().map(String::as_str) == Some("--healthcheck") {
        return Ok(());
    }
    if let Err(e) = run(argv).await {
        eprintln!("[db-migrate] ERROR: {e}");
        std::process::exit(1);
    }
    Ok(())
}

async fn run(argv: Vec<String>) -> anyhow::Result<()> {
    let opts = parse_args(&argv)?;
    let env: HashMap<String, String> = env_map();
    let log = |line: &str| println!("{line}");

    if opts.command == Command::All {
        run_all(&env, &log).await?;
        return Ok(());
    }

    let app = opts.app.clone().unwrap_or_default();
    let url_env = opts
        .url_env
        .clone()
        .unwrap_or_else(|| app_url_env(&app).unwrap_or_default().to_string());
    let url = env
        .get(&url_env)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| anyhow::anyhow!("{url_env} is not set (needed to migrate {app})"))?;
    let migrations = match &opts.dir {
        Some(dir) => discover_migrations(dir)?,
        None => embedded_migrations(&app)?,
    };
    let mut client = PgClient::connect(url).await?;
    let result = async {
        apply_session_settings(&mut client, &env).await?;
        let mut run_opts = run_options_from_env(opts.command, &app, &env);
        run_opts.dry_run = opts.dry_run;
        run_opts.resolve_mode = opts.resolve_mode;
        run_opts.resolve_name = opts.resolve_name.clone();
        run_command(&mut client, &migrations, &run_opts, &log).await
    }
    .await;
    client.close().await;
    result?;
    Ok(())
}
