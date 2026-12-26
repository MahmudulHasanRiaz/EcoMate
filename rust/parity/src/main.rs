//! CLI, three modes:
//!   live:    ecomate-parity --node <url> --rust <url> --corpus <dir>
//!   capture: ecomate-parity --capture <file> --target <url> --corpus <dir>
//!   compare: ecomate-parity --compare <file> --target <url> --corpus <dir>
//! Capture/compare serve replace-mode staging where Node and Rust are
//! never up together: capture in one phase, compare in the other.
//! Common: [--module <name>] [--seed <seed.json>] [--json]
//! [--include-writes]; live also [--node-db <url>] [--rust-db <url>]

use ecomate_parity::corpus::load_corpus;
use ecomate_parity::report::{print_json, print_text};
use ecomate_parity::runner::{CaptureFile, Targets, capture_case, client, compare_case, run_case};
use std::collections::BTreeMap;
use std::path::PathBuf;

fn arg(args: &[String], name: &str) -> Option<String> {
    args.windows(2).find(|w| w[0] == name).map(|w| w[1].clone())
}

const USAGE: &str = "usage: ecomate-parity (--node <url> --rust <url> | \
     --capture <file> --target <url> | --compare <file> --target <url>) \
     --corpus <dir> [--module <name>] [--node-db <url>] [--rust-db <url>] \
     [--seed <seed.json>] [--json] [--include-writes]";

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let Some(corpus) = arg(&args, "--corpus") else {
        eprintln!("{USAGE}");
        std::process::exit(2);
    };
    let seed: BTreeMap<String, String> = match arg(&args, "--seed") {
        Some(p) => match std::fs::read_to_string(&p)
            .map_err(anyhow::Error::from)
            .and_then(|t| Ok(serde_json::from_str(&t)?))
        {
            Ok(s) => s,
            Err(e) => {
                eprintln!("seed: {e}");
                std::process::exit(2);
            }
        },
        None => BTreeMap::new(),
    };
    let cases = match load_corpus(&PathBuf::from(corpus), arg(&args, "--module").as_deref()) {
        Ok(c) if !c.is_empty() => c,
        Ok(_) => {
            eprintln!("corpus empty: refusing to report parity pass");
            std::process::exit(2);
        }
        Err(e) => {
            eprintln!("corpus: {e}");
            std::process::exit(2);
        }
    };
    let include_writes = args.iter().any(|a| a == "--include-writes");
    let runnable: Vec<_> = cases
        .iter()
        .filter(|case| {
            if case.write && !include_writes {
                eprintln!(
                    "skip write case {} (needs --include-writes, synthetic tenant only)",
                    case.id
                );
                false
            } else {
                true
            }
        })
        .collect();
    if runnable.is_empty() {
        eprintln!("no runnable cases: refusing to report parity pass");
        std::process::exit(2);
    }
    let client = match client() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("client: {e}");
            std::process::exit(2);
        }
    };
    let json = args.iter().any(|a| a == "--json");

    if let (Some(file), Some(target)) = (arg(&args, "--capture"), arg(&args, "--target")) {
        let mut entries = Vec::new();
        for case in &runnable {
            entries.push(capture_case(&client, &target, case, &seed).await);
        }
        let captured = entries.iter().filter(|e| e.response.is_some()).count();
        let doc = CaptureFile {
            version: 1,
            target: target.clone(),
            captured_at_unix: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0),
            entries,
        };
        match serde_json::to_string_pretty(&doc)
            .map_err(anyhow::Error::from)
            .and_then(|t| std::fs::write(&file, t).map_err(anyhow::Error::from))
        {
            Ok(()) => println!(
                "captured {captured}/{} cases from {target} -> {file}",
                runnable.len()
            ),
            Err(e) => {
                eprintln!("capture write: {e}");
                std::process::exit(2);
            }
        }
        std::process::exit(if captured == runnable.len() { 0 } else { 1 });
    }

    if let (Some(file), Some(target)) = (arg(&args, "--compare"), arg(&args, "--target")) {
        let capture: CaptureFile = match std::fs::read_to_string(&file)
            .map_err(anyhow::Error::from)
            .and_then(|t| Ok(serde_json::from_str(&t)?))
        {
            Ok(c) => c,
            Err(e) => {
                eprintln!("capture file: {e}");
                std::process::exit(2);
            }
        };
        if capture.version != 1 {
            eprintln!(
                "capture file version {} unsupported (want 1)",
                capture.version
            );
            std::process::exit(2);
        }
        let by_id: BTreeMap<&str, _> = capture.entries.iter().map(|e| (e.id.as_str(), e)).collect();
        let extra: Vec<&str> = capture
            .entries
            .iter()
            .map(|e| e.id.as_str())
            .filter(|id| !runnable.iter().any(|c| c.id == *id))
            .collect();
        if !extra.is_empty() {
            eprintln!(
                "capture has {} case(s) not in this corpus run: {}",
                extra.len(),
                extra.join(", ")
            );
        }
        eprintln!(
            "compare vs capture from {} ({} entries) against {target}",
            capture.target,
            capture.entries.len()
        );
        let mut results = Vec::new();
        for case in &runnable {
            results.push(
                compare_case(
                    &client,
                    &target,
                    case,
                    &seed,
                    by_id.get(case.id.as_str()).copied(),
                )
                .await,
            );
        }
        if json {
            print_json(&results);
        } else {
            print_text(&results);
        }
        let all_pass = extra.is_empty() && !results.is_empty() && results.iter().all(|r| r.passed);
        std::process::exit(if all_pass { 0 } else { 1 });
    }

    let (Some(node), Some(rust)) = (arg(&args, "--node"), arg(&args, "--rust")) else {
        eprintln!("{USAGE}");
        std::process::exit(2);
    };
    let targets = Targets {
        node,
        rust,
        node_db: arg(&args, "--node-db"),
        rust_db: arg(&args, "--rust-db"),
        seed,
    };
    let mut results = Vec::new();
    for case in &runnable {
        results.push(run_case(&client, &targets, case).await);
    }
    if json {
        print_json(&results);
    } else {
        print_text(&results);
    }
    let all_pass = !results.is_empty() && results.iter().all(|r| r.passed);
    std::process::exit(if all_pass { 0 } else { 1 });
}
