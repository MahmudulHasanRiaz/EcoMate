//! Human + JSON report. Exit code contract: 0 all pass, 1 diffs,
//! 2 usage/infra error — CI can never mistake infra for parity.

use crate::runner::CaseResult;

pub fn print_text(results: &[CaseResult]) {
    let passed = results.iter().filter(|r| r.passed).count();
    for r in results {
        if r.passed {
            println!("PASS {} ({})", r.id, r.module);
        } else {
            println!(
                "FAIL {} ({}) node={} rust={}",
                r.id, r.module, r.node_status, r.rust_status
            );
            if let Some(e) = &r.error {
                println!("  error: {e}");
            }
            for d in &r.diffs {
                println!("  {} node={} rust={}", d.path, d.node, d.rust);
            }
        }
        for se in &r.side_effects {
            if !se.note.is_empty() {
                println!("  side-effect {}: {}", se.name, se.note);
            } else if !se.passed {
                println!(
                    "  side-effect {} node={:?} rust={:?}",
                    se.name, se.node, se.rust
                );
            }
        }
    }
    println!("parity: {passed}/{} passed", results.len());
}

pub fn print_json(results: &[CaseResult]) {
    let passed = results.iter().filter(|r| r.passed).count();
    let doc = serde_json::json!({
        "passed": passed,
        "total": results.len(),
        "results": results,
    });
    println!("{}", serde_json::to_string_pretty(&doc).unwrap_or_default());
}
