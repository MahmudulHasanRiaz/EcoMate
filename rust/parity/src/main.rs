//! CLI: ecomate-parity --node <url> --rust <url> --corpus <dir>
//! [--module <name>] [--node-db <url>] [--rust-db <url>]
//! [--seed <seed.json>] [--json] [--include-writes]

use ecomate_parity::corpus::load_corpus;
use ecomate_parity::report::{print_json, print_text};
use ecomate_parity::runner::{Targets, client, run_case};
use std::collections::BTreeMap;
use std::path::PathBuf;

fn arg(args: &[String], name: &str) -> Option<String> {
    args.windows(2).find(|w| w[0] == name).map(|w| w[1].clone())
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let (Some(node), Some(rust), Some(corpus)) = (
        arg(&args, "--node"),
        arg(&args, "--rust"),
        arg(&args, "--corpus"),
    ) else {
        eprintln!(
            "usage: ecomate-parity --node <base-url> --rust <base-url> \
             --corpus <dir> [--module <name>] [--node-db <url>] \
             [--rust-db <url>] [--seed <seed.json>] [--json] [--include-writes]"
        );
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
    let targets = Targets {
        node,
        rust,
        node_db: arg(&args, "--node-db"),
        rust_db: arg(&args, "--rust-db"),
        seed,
    };
    let client = match client() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("client: {e}");
            std::process::exit(2);
        }
    };
    let mut results = Vec::new();
    for case in &cases {
        if case.write && !include_writes {
            eprintln!(
                "skip write case {} (needs --include-writes, synthetic tenant only)",
                case.id
            );
            continue;
        }
        results.push(run_case(&client, &targets, case).await);
    }
    if args.iter().any(|a| a == "--json") {
        print_json(&results);
    } else {
        print_text(&results);
    }
    let all_pass = !results.is_empty() && results.iter().all(|r| r.passed);
    std::process::exit(if all_pass { 0 } else { 1 });
}
