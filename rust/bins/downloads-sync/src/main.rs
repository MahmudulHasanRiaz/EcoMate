//! downloads-sync binary: Rust port of the former inline Python
//! compose service (Boss order: backend Rust-only).
//!
//! Behaviour parity with the Python original:
//! - Polls `DOWNLOADS_MANIFEST_SOURCE` (public EcoMate-Downloads
//!   `downloads.json`; no secrets — the source repo is public) every
//!   `DOWNLOADS_SYNC_INTERVAL_SECONDS` (default 300), first sync
//!   immediately at boot, then sleep-after-sync (period = sync time
//!   + interval), forever. A failed sync is logged and retried next
//!     interval; the process never exits on a sync error.
//! - For each manifest `builds[]` entry: skip when `url` is empty or
//!   `file` contains `/`; skip the download when the local file
//!   already sha256-matches the manifest; otherwise stream to
//!   `<file>.tmp`, sha256-verify against the manifest (mismatch =
//!   delete tmp, log, continue), then atomic-rename into place.
//!   Entries with no `sha256` are accepted unverified, as before.
//! - The manifest itself is written LAST (tmp + atomic rename), so
//!   the landing `/download` page never lists a file that is not
//!   fully on disk. A malformed manifest/entry aborts the whole sync
//!   before the manifest write, leaving the previous manifest live.
//! - Timeouts: manifest fetch 30s; asset download 300s per read
//!   chunk (a slow-but-progressing download is not killed), matching
//!   urllib's socket timeouts. HTTP error statuses abort the sync
//!   (urllib raised); redirects are followed (release assets).
//!
//! Deliberate deviations (documented in the lane report):
//! - `file` values "", "." and ".." are also skipped (path-traversal
//!   hardening; Python would have errored or written outside DEST).
//! - The mirrored manifest is the exact source bytes (Python
//!   re-serialised with indent=2; consumers parse JSON either way).
//! - Interval 0 / non-numeric is a startup error instead of a busy
//!   loop / crash-loop; SIGTERM/SIGINT shut down cleanly between
//!   syncs (Python was killed mid-sleep; atomic rename made that
//!   safe, and still does).
//! - `DOWNLOADS_SYNC_DEST` may override the destination directory
//!   (default `/srv/downloads`, the downloads-data volume mount).
//!
//! Crates (all already pinned in the workspace; no new packages):
//! reqwest (HTTP, rustls) for fetching/streaming, sha2 for sha256,
//! hex for digest encoding, serde_json for manifest parsing, tokio
//! for the runtime/timer/signals, ecomate-core for tracing init —
//! the same stack the other Rust binaries use.

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, bail};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const DEFAULT_DEST: &str = "/srv/downloads";
const DEFAULT_INTERVAL_SECONDS: u64 = 300;
const MANIFEST_TIMEOUT: Duration = Duration::from_secs(30);
const CHUNK_TIMEOUT: Duration = Duration::from_secs(300);
const CHUNK_BYTES: usize = 1 << 20;

#[derive(Debug, Clone, PartialEq, Eq)]
struct Build {
    file: String,
    url: String,
    sha256: String,
}

#[derive(Debug, Clone)]
struct Config {
    manifest_source: String,
    interval: Duration,
    dest: PathBuf,
}

impl Config {
    fn from_env() -> anyhow::Result<Self> {
        let manifest_source = std::env::var("DOWNLOADS_MANIFEST_SOURCE")
            .context("DOWNLOADS_MANIFEST_SOURCE is required")?;
        if manifest_source.trim().is_empty() {
            bail!("DOWNLOADS_MANIFEST_SOURCE must not be empty");
        }
        let interval = parse_interval(
            std::env::var("DOWNLOADS_SYNC_INTERVAL_SECONDS")
                .ok()
                .as_deref(),
        )?;
        let dest =
            std::env::var("DOWNLOADS_SYNC_DEST").unwrap_or_else(|_| DEFAULT_DEST.to_string());
        Ok(Self {
            manifest_source,
            interval,
            dest: PathBuf::from(dest),
        })
    }
}

fn parse_interval(raw: Option<&str>) -> anyhow::Result<Duration> {
    let Some(raw) = raw else {
        return Ok(Duration::from_secs(DEFAULT_INTERVAL_SECONDS));
    };
    let seconds: u64 = raw
        .trim()
        .parse()
        .with_context(|| format!("DOWNLOADS_SYNC_INTERVAL_SECONDS={raw:?} is not a number"))?;
    if seconds == 0 {
        bail!("DOWNLOADS_SYNC_INTERVAL_SECONDS must be at least 1");
    }
    Ok(Duration::from_secs(seconds))
}

/// Parse + validate the manifest. Any structural problem aborts the
/// sync (previous manifest stays live), mirroring the Python
/// KeyError/TypeError behaviour. A missing `builds` key means an
/// empty build list, as before.
fn parse_manifest(bytes: &[u8]) -> anyhow::Result<Vec<Build>> {
    let manifest: serde_json::Value =
        serde_json::from_slice(bytes).context("manifest is not valid JSON")?;
    let Some(builds) = manifest.get("builds") else {
        return Ok(Vec::new());
    };
    let builds = builds
        .as_array()
        .context("manifest builds is not an array")?;
    let mut out = Vec::with_capacity(builds.len());
    for entry in builds {
        let file = entry
            .get("file")
            .and_then(serde_json::Value::as_str)
            .context("manifest build entry missing string file")?
            .to_string();
        let url = optional_string(entry, "url")?;
        let sha256 = optional_string(entry, "sha256")?;
        out.push(Build { file, url, sha256 });
    }
    Ok(out)
}

fn optional_string(entry: &serde_json::Value, key: &str) -> anyhow::Result<String> {
    match entry.get(key) {
        None => Ok(String::new()),
        Some(value) => value
            .as_str()
            .map(str::to_string)
            .with_context(|| format!("manifest build {key} is not a string")),
    }
}

/// A build is syncable only with a URL and a plain file name (no
/// path separators or traversal). Everything else is skipped, never
/// fatal — same contract as the Python loop.
fn is_syncable(build: &Build) -> bool {
    !build.url.is_empty()
        && !build.file.is_empty()
        && build.file != "."
        && build.file != ".."
        && !build.file.contains('/')
}

async fn sha256_file(path: &Path) -> anyhow::Result<String> {
    let mut file = tokio::fs::File::open(path)
        .await
        .with_context(|| format!("open {}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; CHUNK_BYTES];
    loop {
        let read = file.read(&mut buf).await?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// Fetch abstraction so parity tests run without a network. The
/// production implementation is reqwest; `download` streams the
/// body to `tmp` while hashing and returns the hex digest.
trait Fetch {
    async fn manifest(&self, url: &str) -> anyhow::Result<Vec<u8>>;
    async fn download(&self, url: &str, tmp: &Path) -> anyhow::Result<String>;
}

struct HttpFetch {
    client: reqwest::Client,
}

impl HttpFetch {
    fn new() -> anyhow::Result<Self> {
        let client = reqwest::Client::builder()
            .user_agent("ecomate-downloads-sync")
            .connect_timeout(MANIFEST_TIMEOUT)
            .build()
            .context("build HTTP client")?;
        Ok(Self { client })
    }
}

impl Fetch for HttpFetch {
    async fn manifest(&self, url: &str) -> anyhow::Result<Vec<u8>> {
        let response = self
            .client
            .get(url)
            .timeout(MANIFEST_TIMEOUT)
            .send()
            .await
            .context("fetch manifest")?
            .error_for_status()
            .context("fetch manifest")?;
        let bytes = response.bytes().await.context("read manifest body")?;
        Ok(bytes.to_vec())
    }

    async fn download(&self, url: &str, tmp: &Path) -> anyhow::Result<String> {
        let mut response = self
            .client
            .get(url)
            .send()
            .await
            .context("download asset")?
            .error_for_status()
            .context("download asset")?;
        let mut file = tokio::fs::File::create(tmp)
            .await
            .with_context(|| format!("create {}", tmp.display()))?;
        let mut hasher = Sha256::new();
        loop {
            // Per-chunk timeout, not a whole-download deadline:
            // urllib's timeout was per socket read, so a large APK
            // on a slow link keeps syncing while bytes flow.
            let chunk = tokio::time::timeout(CHUNK_TIMEOUT, response.chunk())
                .await
                .context("download asset chunk timed out")?
                .context("download asset body")?;
            let Some(chunk) = chunk else { break };
            hasher.update(&chunk);
            file.write_all(&chunk).await?;
        }
        file.flush().await?;
        Ok(hex::encode(hasher.finalize()))
    }
}

/// One sync pass. Returns Err on any failure that must abort before
/// the manifest write (fetch/parse/download/IO); per-file sha256
/// mismatches are logged and skipped, exactly as before.
async fn sync_once<F: Fetch>(fetch: &F, config: &Config) -> anyhow::Result<()> {
    let manifest_bytes = fetch.manifest(&config.manifest_source).await?;
    let builds = parse_manifest(&manifest_bytes)?;
    tokio::fs::create_dir_all(&config.dest)
        .await
        .with_context(|| format!("create {}", config.dest.display()))?;

    for build in &builds {
        if !is_syncable(build) {
            continue;
        }
        let target = config.dest.join(&build.file);
        if !build.sha256.is_empty()
            && tokio::fs::try_exists(&target).await.unwrap_or(false)
            && sha256_file(&target).await? == build.sha256
        {
            continue;
        }
        let tmp = config.dest.join(format!("{}.tmp", build.file));
        let digest = match fetch.download(&build.url, &tmp).await {
            Ok(digest) => digest,
            Err(error) => {
                let _ = tokio::fs::remove_file(&tmp).await;
                return Err(error);
            }
        };
        if !build.sha256.is_empty() && digest != build.sha256 {
            let _ = tokio::fs::remove_file(&tmp).await;
            tracing::warn!(file = %build.file, "sha256 mismatch, skipped");
            continue;
        }
        tokio::fs::rename(&tmp, &target)
            .await
            .with_context(|| format!("rename into {}", target.display()))?;
        tracing::info!(file = %build.file, "synced");
    }

    // Manifest last: /download must never list a file that is not
    // fully on disk.
    let tmp = config.dest.join("downloads.json.tmp");
    tokio::fs::write(&tmp, &manifest_bytes)
        .await
        .context("write manifest tmp")?;
    tokio::fs::rename(&tmp, config.dest.join("downloads.json"))
        .await
        .context("rename manifest into place")?;
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        () = ctrl_c => {},
        () = terminate => {},
    }
    tracing::info!(service = "downloads-sync", "shutdown signal received");
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    // Docker HEALTHCHECK entry (distroless has no shell/curl), same
    // convention as the other Rust binaries. This service has no
    // HTTP port; healthy = the destination volume is present. The
    // compose service defines no healthcheck today, so this only
    // backs the image-level HEALTHCHECK.
    if std::env::args().nth(1).as_deref() == Some("--healthcheck") {
        let dest =
            std::env::var("DOWNLOADS_SYNC_DEST").unwrap_or_else(|_| DEFAULT_DEST.to_string());
        if Path::new(&dest).is_dir() {
            return Ok(());
        }
        bail!("healthcheck failed: {dest} is not a directory");
    }
    ecomate_core::observability::init_tracing("downloads-sync");
    let config = Config::from_env()?;
    let fetch = HttpFetch::new()?;
    tracing::info!(
        interval_seconds = config.interval.as_secs(),
        dest = %config.dest.display(),
        "downloads-sync started"
    );
    loop {
        tokio::select! {
            result = sync_once(&fetch, &config) => {
                if let Err(error) = result {
                    tracing::error!(error = %error, "downloads sync failed");
                }
            }
            () = shutdown_signal() => return Ok(()),
        }
        tokio::select! {
            () = tokio::time::sleep(config.interval) => {},
            () = shutdown_signal() => return Ok(()),
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;

    fn sha256_hex(bytes: &[u8]) -> String {
        hex::encode(Sha256::digest(bytes))
    }

    fn temp_dest(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("downloads-sync-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// In-memory fetcher: manifest bytes + url -> body (or error).
    /// Records download calls and whether downloads.json existed at
    /// download time (manifest-last proof).
    struct FakeFetch {
        manifest: Vec<u8>,
        bodies: HashMap<String, Result<Vec<u8>, String>>,
        calls: Mutex<Vec<String>>,
        manifest_present_during_download: Mutex<Vec<bool>>,
        dest: PathBuf,
    }

    impl FakeFetch {
        fn new(dest: &Path, manifest: serde_json::Value) -> Self {
            Self {
                manifest: serde_json::to_vec(&manifest).unwrap(),
                bodies: HashMap::new(),
                calls: Mutex::new(Vec::new()),
                manifest_present_during_download: Mutex::new(Vec::new()),
                dest: dest.to_path_buf(),
            }
        }
    }

    impl Fetch for FakeFetch {
        async fn manifest(&self, _url: &str) -> anyhow::Result<Vec<u8>> {
            Ok(self.manifest.clone())
        }

        async fn download(&self, url: &str, tmp: &Path) -> anyhow::Result<String> {
            self.calls.lock().unwrap().push(url.to_string());
            self.manifest_present_during_download
                .lock()
                .unwrap()
                .push(self.dest.join("downloads.json").exists());
            match self.bodies.get(url) {
                Some(Ok(body)) => {
                    tokio::fs::write(tmp, body).await.unwrap();
                    Ok(sha256_hex(body))
                }
                Some(Err(message)) => bail!("{message}"),
                None => bail!("unexpected url {url}"),
            }
        }
    }

    fn config(dest: &Path) -> Config {
        Config {
            manifest_source: "https://example.invalid/downloads.json".into(),
            interval: Duration::from_secs(300),
            dest: dest.to_path_buf(),
        }
    }

    #[test]
    fn interval_defaults_and_rejects_zero_or_junk() {
        assert_eq!(parse_interval(None).unwrap(), Duration::from_secs(300));
        assert_eq!(parse_interval(Some("60")).unwrap(), Duration::from_secs(60));
        assert!(parse_interval(Some("0")).is_err());
        assert!(parse_interval(Some("-5")).is_err());
        assert!(parse_interval(Some("soon")).is_err());
    }

    #[test]
    fn syncable_requires_url_and_plain_name() {
        let build = |file: &str, url: &str| Build {
            file: file.into(),
            url: url.into(),
            sha256: String::new(),
        };
        assert!(is_syncable(&build("EcoMate.apk", "https://x/y")));
        assert!(!is_syncable(&build("EcoMate.apk", "")));
        assert!(!is_syncable(&build("sub/EcoMate.apk", "https://x/y")));
        assert!(!is_syncable(&build("../escape", "https://x/y")));
        assert!(!is_syncable(&build("..", "https://x/y")));
        assert!(!is_syncable(&build("", "https://x/y")));
    }

    #[test]
    fn manifest_parse_missing_builds_is_empty_malformed_aborts() {
        assert_eq!(parse_manifest(b"{}").unwrap(), Vec::new());
        assert!(parse_manifest(b"not json").is_err());
        assert!(parse_manifest(br#"{"builds":{}}"#).is_err());
        assert!(parse_manifest(br#"{"builds":[{"url":"u"}]}"#).is_err());
        assert!(parse_manifest(br#"{"builds":[{"file":"a.apk","url":7}]}"#).is_err());
        let builds =
            parse_manifest(br#"{"builds":[{"file":"a.apk","url":"u","sha256":"abc","extra":1}]}"#)
                .unwrap();
        assert_eq!(
            builds,
            vec![Build {
                file: "a.apk".into(),
                url: "u".into(),
                sha256: "abc".into(),
            }]
        );
    }

    #[tokio::test]
    async fn sync_downloads_verifies_and_writes_manifest_last() {
        let dest = temp_dest("happy");
        let body = b"apk-bytes".to_vec();
        let manifest = serde_json::json!({
            "version": "1.0.1+7",
            "builds": [{
                "file": "EcoMate.apk",
                "url": "https://example.invalid/EcoMate.apk",
                "sha256": sha256_hex(&body),
            }],
        });
        let mut fetch = FakeFetch::new(&dest, manifest);
        fetch.bodies.insert(
            "https://example.invalid/EcoMate.apk".into(),
            Ok(body.clone()),
        );
        sync_once(&fetch, &config(&dest)).await.unwrap();
        assert_eq!(std::fs::read(dest.join("EcoMate.apk")).unwrap(), body);
        assert!(!dest.join("EcoMate.apk.tmp").exists());
        let written: serde_json::Value =
            serde_json::from_slice(&std::fs::read(dest.join("downloads.json")).unwrap()).unwrap();
        assert_eq!(written["version"], "1.0.1+7");
        assert_eq!(
            *fetch.manifest_present_during_download.lock().unwrap(),
            vec![false],
            "manifest must not exist before the asset lands"
        );
        std::fs::remove_dir_all(&dest).unwrap();
    }

    #[tokio::test]
    async fn up_to_date_file_is_not_redownloaded() {
        let dest = temp_dest("uptodate");
        let body = b"already-here".to_vec();
        std::fs::write(dest.join("EcoMate.apk"), &body).unwrap();
        let manifest = serde_json::json!({
            "builds": [{
                "file": "EcoMate.apk",
                "url": "https://example.invalid/EcoMate.apk",
                "sha256": sha256_hex(&body),
            }],
        });
        let fetch = FakeFetch::new(&dest, manifest);
        sync_once(&fetch, &config(&dest)).await.unwrap();
        assert!(fetch.calls.lock().unwrap().is_empty());
        assert!(dest.join("downloads.json").exists());
        std::fs::remove_dir_all(&dest).unwrap();
    }

    #[tokio::test]
    async fn sha_mismatch_skips_file_but_still_writes_manifest() {
        // Parity: Python logged, removed the tmp, continued, and
        // still published the manifest (the listing then 404s until
        // the next good sync — pre-existing behaviour, kept).
        let dest = temp_dest("mismatch");
        let manifest = serde_json::json!({
            "builds": [{
                "file": "EcoMate.apk",
                "url": "https://example.invalid/EcoMate.apk",
                "sha256": sha256_hex(b"expected"),
            }],
        });
        let mut fetch = FakeFetch::new(&dest, manifest);
        fetch.bodies.insert(
            "https://example.invalid/EcoMate.apk".into(),
            Ok(b"corrupt".to_vec()),
        );
        sync_once(&fetch, &config(&dest)).await.unwrap();
        assert!(!dest.join("EcoMate.apk").exists());
        assert!(!dest.join("EcoMate.apk.tmp").exists());
        assert!(dest.join("downloads.json").exists());
        std::fs::remove_dir_all(&dest).unwrap();
    }

    #[tokio::test]
    async fn missing_sha_accepts_unverified_and_stale_file_replaced() {
        let dest = temp_dest("nosha");
        std::fs::write(dest.join("EcoMate.apk"), b"old").unwrap();
        let manifest = serde_json::json!({
            "builds": [{
                "file": "EcoMate.apk",
                "url": "https://example.invalid/EcoMate.apk",
            }],
        });
        let mut fetch = FakeFetch::new(&dest, manifest);
        fetch.bodies.insert(
            "https://example.invalid/EcoMate.apk".into(),
            Ok(b"new".to_vec()),
        );
        sync_once(&fetch, &config(&dest)).await.unwrap();
        assert_eq!(std::fs::read(dest.join("EcoMate.apk")).unwrap(), b"new");
        std::fs::remove_dir_all(&dest).unwrap();
    }

    #[tokio::test]
    async fn download_error_aborts_and_preserves_previous_manifest() {
        let dest = temp_dest("abort");
        std::fs::write(dest.join("downloads.json"), b"previous").unwrap();
        let manifest = serde_json::json!({
            "builds": [{
                "file": "EcoMate.apk",
                "url": "https://example.invalid/EcoMate.apk",
                "sha256": sha256_hex(b"x"),
            }],
        });
        let mut fetch = FakeFetch::new(&dest, manifest);
        fetch.bodies.insert(
            "https://example.invalid/EcoMate.apk".into(),
            Err("connection reset".into()),
        );
        assert!(sync_once(&fetch, &config(&dest)).await.is_err());
        assert_eq!(
            std::fs::read(dest.join("downloads.json")).unwrap(),
            b"previous"
        );
        assert!(!dest.join("EcoMate.apk.tmp").exists());
        std::fs::remove_dir_all(&dest).unwrap();
    }

    #[tokio::test]
    async fn skipped_entries_never_fetch() {
        let dest = temp_dest("skipped");
        let manifest = serde_json::json!({
            "builds": [
                {"file": "no-url.apk"},
                {"file": "sub/dir.apk", "url": "https://example.invalid/a"},
                {"file": "..", "url": "https://example.invalid/b"},
            ],
        });
        let fetch = FakeFetch::new(&dest, manifest);
        sync_once(&fetch, &config(&dest)).await.unwrap();
        assert!(fetch.calls.lock().unwrap().is_empty());
        assert!(dest.join("downloads.json").exists());
        std::fs::remove_dir_all(&dest).unwrap();
    }
}
