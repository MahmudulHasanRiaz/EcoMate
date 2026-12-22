//! Wave 18 pure courier-settlement logic. Node evidence (main):
//! parsing/{descriptors,file-detector,normalizer,helpers,
//! invoice-parser.service}.ts, reconciliation/rules.ts,
//! accounting/courier-accounting.ts, reconciliation.service.ts
//! (testFinanceRule), cost-projection.ts. Money exact Decimal
//! round2 HALF_UP; Node float round2 not replicated. Invalid
//! money cells: Node NaN (proven=false); here value 0 +
//! proven=false (documented divergence, never silently proven).

use rust_decimal::Decimal;
use serde_json::{Value, json};

use super::repo_courier::{num, round2};

/// One ruleset finding (Node RuleFinding shape).
#[derive(Debug, Clone)]
pub struct Finding {
    /// Rule id.
    pub id: &'static str,
    /// red|yellow.
    pub severity: &'static str,
    /// Blocking finalization.
    pub blocking: bool,
    /// Node reason text.
    pub message: String,
    /// Operator action.
    pub user_action: &'static str,
    /// Resolution path.
    pub resolution_path: &'static str,
    /// row|invoice|adjustment.
    pub scope: &'static str,
}

impl Finding {
    fn new(
        id: &'static str,
        severity: &'static str,
        blocking: bool,
        message: String,
        user_action: &'static str,
        resolution_path: &'static str,
        scope: &'static str,
    ) -> Self {
        Self {
            id,
            severity,
            blocking,
            message,
            user_action,
            resolution_path,
            scope,
        }
    }
    /// Wire JSON (Node evaluateRules return).
    pub fn to_json(&self) -> Value {
        json!({"id": self.id, "severity": self.severity,
            "blocking": self.blocking, "message": self.message,
            "userAction": self.user_action,
            "resolutionPath": self.resolution_path, "scope": self.scope})
    }
}

fn fmt(d: Decimal) -> String {
    format!("{:.2}", round2(d))
}
const EPS: fn() -> Decimal = || Decimal::new(1, 2);

/// Row-scope context (Node revalidateRow + import evaluateRow).
#[derive(Debug, Default)]
pub struct RowCtx {
    /// DATA/SUMMARY/FOOTER/UNKNOWN.
    pub row_class: String,
    /// DELIVERY/RETURN/...
    pub row_kind: String,
    /// Any identifier present.
    pub has_identifier: bool,
    /// matchMethod != NONE.
    pub matched: bool,
    /// Declared residual.
    pub residual: Decimal,
    /// Component-vs-declared charges delta.
    pub arithmetic_delta: Decimal,
    /// Declared charges.
    pub declared_charges: Decimal,
    /// Effective collected.
    pub effective_collected: Decimal,
    /// Effective net.
    pub effective_net: Decimal,
    /// Gross collected (import only).
    pub gross_collected: Option<Decimal>,
    /// Expected COD (import only).
    pub expected_cod: Option<Decimal>,
    /// Expected-COD divergence flag (order scope in Node; import
    /// passes it in row ctx where it never fires — kept faithful).
    #[allow(dead_code)]
    pub expected_cod_divergence: bool,
}

/// Node rules.ts row scope, frozen order.
pub fn eval_row(c: &RowCtx) -> Vec<Finding> {
    let mut out = Vec::new();
    let mut push = |f: Finding| out.push(f);
    if c.row_class == "DATA" && !c.has_identifier {
        push(Finding::new(
            "MISSING_IDENTIFIER",
            "red",
            true,
            "Row carries no consignment / tracking / merchant identifier.".into(),
            "Map the identifier column or apply a class-A correction",
            "mapping / class-A correction",
            "row",
        ));
    }
    if c.row_class == "DATA" && !c.matched {
        push(Finding::new(
            "NO_MATCH",
            "red",
            true,
            "No order or dispatch could be resolved for this row.".into(),
            "Manually match the row (audited) or apply a class-A correction",
            "manual match / class-A correction",
            "row",
        ));
    }
    if let (Some(g), Some(e)) = (c.gross_collected, c.expected_cod)
        && g > e + EPS()
    {
        push(Finding::new(
            "OVER_COLLECTION",
            "red",
            true,
            format!("Collected {} exceeds expected COD {}.", fmt(g), fmt(e)),
            "Investigate or apply a class-C correction",
            "investigate / class-C correction",
            "row",
        ));
    }
    let tol = Decimal::ONE;
    if c.arithmetic_delta.abs() > tol {
        push(Finding::new(
            "ARITHMETIC_MISMATCH_HARD",
            "red",
            true,
            format!(
                "Declared vs derived charges differ by {} (tolerance {}).",
                fmt(c.arithmetic_delta),
                fmt(tol)
            ),
            "Correct the charge component mapping",
            "correct mapping",
            "row",
        ));
    } else if c.arithmetic_delta.abs() > Decimal::ZERO {
        push(Finding::new(
            "ARITHMETIC_MISMATCH_SOFT",
            "yellow",
            false,
            format!(
                "Small arithmetic difference {} within tolerance.",
                fmt(c.arithmetic_delta)
            ),
            "Acknowledge the rounding difference",
            "acknowledge",
            "row",
        ));
    }
    let threshold = Decimal::from(100);
    if c.residual.abs() > threshold {
        push(Finding::new(
            "RESIDUAL_LARGE",
            "red",
            true,
            format!(
                "Residual {} exceeds the {} threshold.",
                fmt(c.residual),
                fmt(threshold)
            ),
            "Fix the mapping or approve a provider rule",
            "mapping / finance-rule approval",
            "row",
        ));
    } else if c.residual.abs() > Decimal::new(5, 2) {
        push(Finding::new(
            "RESIDUAL_UNEXPLAINED",
            "yellow",
            false,
            format!(
                "Unexplained residual {} posted to the variance account.",
                fmt(c.residual)
            ),
            "Acknowledge; the amount is posted to variance",
            "acknowledge (variance line)",
            "row",
        ));
    }
    let neg_kind = matches!(
        c.row_kind.as_str(),
        "FEE_ONLY" | "BILLING_ONLY" | "RETURN" | "ADJUSTMENT"
    );
    if neg_kind && c.effective_net < -EPS() {
        push(Finding::new(
            "NEGATIVE_PAYOUT_VALID",
            "yellow",
            false,
            format!(
                "Negative payout {} on a billable row kind ({}).",
                fmt(c.effective_net),
                c.row_kind
            ),
            "Acknowledge as a courier bill",
            "acknowledge",
            "row",
        ));
    }
    if c.row_kind == "DELIVERY" && c.effective_net < -EPS() && c.effective_collected > Decimal::ZERO
    {
        push(Finding::new(
            "NEGATIVE_PAYOUT_UNEXPECTED",
            "red",
            true,
            "A delivery row that collected cash declares a negative payout.".into(),
            "Investigate the delivery row with a negative payout",
            "investigate",
            "row",
        ));
    }
    if c.row_kind == "UNKNOWN"
        && (c.declared_charges != Decimal::ZERO
            || c.effective_collected != Decimal::ZERO
            || c.effective_net != Decimal::ZERO)
    {
        push(Finding::new(
            "UNKNOWN_ROW_KIND_WITH_AMOUNT",
            "yellow",
            false,
            "An UNKNOWN row carries financial amounts.".into(),
            "Classify the row (class-A correction)",
            "class-A correction",
            "row",
        ));
    }
    out
}

/// Node invoice-scope findings used by import prepare().
pub fn eval_invoice(
    duplicate_file: bool,
    proven: bool,
    structure_only: bool,
    courier_mismatch: bool,
) -> Vec<Finding> {
    let mut out = Vec::new();
    if duplicate_file {
        out.push(Finding::new(
            "DUPLICATE_FILE",
            "red",
            true,
            "This file checksum was already imported.".into(),
            "Import as revision or discard the file",
            "revision / discard",
            "invoice",
        ));
    }
    if !proven || structure_only {
        out.push(Finding::new(
            "UNPROVEN_FINANCE_RULE",
            "red",
            true,
            "No approved finance rule exists for this provider/format; finalization is blocked."
                .into(),
            "Approve a finance rule for this provider/format",
            "finance-rule approval",
            "invoice",
        ));
    }
    if courier_mismatch {
        out.push(Finding::new(
            "COURIER_FORMAT_MISMATCH",
            "yellow",
            false,
            "The picked courier differs from the detected file format.".into(),
            "Confirm the selected courier matches the detected format",
            "confirm courier",
            "invoice",
        ));
    }
    out
}

/// Correction entry (accounting/courier-accounting.ts exact).
#[derive(Debug, Clone)]
pub struct Correction {
    /// (account, debit, credit) lines.
    pub lines: Vec<(&'static str, Decimal, Decimal)>,
    /// deltaR.
    pub delta_r: Decimal,
    /// Rejected (deltaR != 0, no counterpart).
    pub rejected: bool,
    /// Rejection message.
    pub rejection_reason: Option<String>,
    /// counterpart=variance over threshold.
    pub variance_over_threshold: bool,
}

fn push_signed(
    lines: &mut Vec<(&'static str, Decimal, Decimal)>,
    account: &'static str,
    value: Decimal,
    dr_on_positive: bool,
) {
    if value.abs() <= EPS() {
        return;
    }
    let is_dr = if dr_on_positive {
        value > Decimal::ZERO
    } else {
        value < Decimal::ZERO
    };
    if is_dr {
        lines.push((account, round2(value.abs()), Decimal::ZERO));
    } else {
        lines.push((account, Decimal::ZERO, round2(value.abs())));
    }
}

/// buildCorrectionEntry.
pub fn correction_entry(
    delta_g: Decimal,
    delta_c: Decimal,
    delta_n: Decimal,
    counterpart: Option<&str>,
    threshold: Decimal,
) -> Correction {
    let (g, c, n) = (round2(delta_g), round2(delta_c), round2(delta_n));
    let delta_r = round2(g - c - n);
    if delta_r.abs() > EPS() && counterpart.is_none() {
        return Correction {
            lines: vec![],
            delta_r,
            rejected: true,
            rejection_reason: Some(format!(
                "Correction residual delta {} is unexplained; declare a counterpart (net | gross | variance).",
                fmt(delta_r)
            )),
            variance_over_threshold: false,
        };
    }
    let mut lines = Vec::new();
    push_signed(&mut lines, "cash", n, true);
    push_signed(&mut lines, "expense", c, true);
    push_signed(&mut lines, "variance", delta_r, true);
    push_signed(&mut lines, "clearing", g, false);
    Correction {
        lines,
        delta_r,
        rejected: false,
        rejection_reason: None,
        variance_over_threshold: counterpart == Some("variance") && delta_r.abs() > threshold,
    }
}

/// Finalization entry lines (buildFinalizationEntry).
pub fn finalization_lines(
    gross: Decimal,
    charges: Decimal,
    net: Decimal,
) -> Vec<(&'static str, Decimal, Decimal)> {
    let (g, c, n) = (round2(gross), round2(charges), round2(net));
    let residual = round2(g - c - n);
    let mut lines = Vec::new();
    push_signed(&mut lines, "cash", n, true);
    push_signed(&mut lines, "expense", c, true);
    push_signed(&mut lines, "variance", residual, true);
    push_signed(&mut lines, "clearing", g, false);
    lines
}

/// adjustments/preview response (previewCorrection).
pub fn preview_correction(
    delta_g: Decimal,
    delta_c: Decimal,
    delta_n: Decimal,
    counterpart: Option<&str>,
) -> Value {
    let r = correction_entry(delta_g, delta_c, delta_n, counterpart, Decimal::from(100));
    let mut findings = Vec::new();
    if r.delta_r.abs() > EPS() && counterpart.is_none() {
        findings.push(Finding::new(
            "CORRECTION_COUNTERPART_REQUIRED",
            "red",
            true,
            format!(
                "Correction residual delta {} is unexplained; a counterpart is required.",
                fmt(r.delta_r)
            ),
            "Declare the counterpart (net / gross / variance) in the adjustment dialog",
            "declare counterpart",
            "adjustment",
        ));
    }
    if counterpart == Some("variance") {
        let red = r.delta_r.abs() > Decimal::from(100);
        findings.push(Finding::new(
            "UNEXPLAINED_CORRECTION_DELTA",
            if red { "red" } else { "yellow" },
            false,
            format!(
                "Correction delta {} parked in variance (counterpart=variance).",
                fmt(r.delta_r)
            ),
            "Acknowledge; the amount is parked in the variance account",
            "acknowledge",
            "adjustment",
        ));
    }
    let td: Decimal = r.lines.iter().map(|l| l.1).sum();
    let tc: Decimal = r.lines.iter().map(|l| l.2).sum();
    let mut v = json!({
        "lines": r.lines.iter().map(|(a, d, c)| json!({
            "account": a, "debit": num(*d), "credit": num(*c)})).collect::<Vec<_>>(),
        "residual": num(r.delta_r),
        "totalDebit": num(td), "totalCredit": num(tc),
        "balanced": (td - tc).abs() <= EPS(),
        "deltaR": num(r.delta_r),
        "counterpart": counterpart,
        "counterpartUsed": r.delta_r.abs() > EPS(),
        "rejected": r.rejected,
        "varianceOverThreshold": r.variance_over_threshold,
        "findings": findings.iter().map(Finding::to_json).collect::<Vec<_>>(),
    });
    if let Some(reason) = r.rejection_reason
        && let Value::Object(m) = &mut v
    {
        m.insert("rejectionReason".into(), json!(reason));
    }
    v
}

fn sample_num(v: Option<&Value>) -> Decimal {
    match v {
        Some(Value::Number(n)) => n.to_string().parse().unwrap_or(Decimal::ZERO),
        Some(Value::String(s)) => s.trim().replace(',', "").parse().unwrap_or(Decimal::ZERO),
        _ => Decimal::ZERO,
    }
}

/// finance-rules/test (reconciliation.testFinanceRule, exact).
pub fn test_finance_rule(body: &Value) -> Value {
    let net_rule = body
        .get("netRule")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let sample = body.get("sample").cloned().unwrap_or_else(|| json!({}));
    let collected = sample_num(sample.get("collected"));
    let tol_in = sample_num(body.get("tolerance"));
    let tolerance = if tol_in == Decimal::ZERO {
        Decimal::ONE
    } else {
        tol_in
    };
    let thr_in = sample_num(body.get("residualThreshold"));
    let threshold = if thr_in == Decimal::ZERO {
        Decimal::from(100)
    } else {
        thr_in
    };
    let components = body.get("chargeComponents").and_then(Value::as_array);
    let comp_values = sample.get("components");
    let mut charges = sample_num(sample.get("charges"));
    if let (Some(comps), Some(Value::Object(vals))) = (components, comp_values)
        && !comps.is_empty()
        && !vals.is_empty()
    {
        charges = comps.iter().fold(Decimal::ZERO, |acc, c| {
            let key = c
                .get("header")
                .and_then(Value::as_str)
                .or_else(|| c.get("field").and_then(Value::as_str))
                .unwrap_or_default();
            let sign = sample_num(c.get("sign"));
            let sign = if sign == Decimal::ZERO && c.get("sign").is_none() {
                Decimal::ONE
            } else {
                sign
            };
            acc + sign * sample_num(vals.get(key))
        });
    }
    let declared_net = sample
        .get("net")
        .filter(|v| !v.is_null())
        .map(|v| sample_num(Some(v)));
    let billing = sample
        .get("billing")
        .filter(|v| !v.is_null())
        .map(|v| sample_num(Some(v)));
    let (mut net, mut proven) = (None, true);
    let explanation: String;
    match net_rule {
        "declared_field" => {
            net = declared_net;
            if net.is_none() {
                proven = false;
                explanation = "declared_field needs the sample payout/net value.".into();
            } else {
                explanation = "Net is the provider-declared payout exactly as pasted.".into();
            }
        }
        "collected_minus_charges" => {
            net = Some(round2(collected - charges));
            explanation = format!(
                "Net = collected ({}) − charges ({}).",
                num(collected),
                num(charges)
            );
        }
        "component_sum" => {
            net = Some(round2(collected - charges));
            explanation = format!(
                "Charges = Σ signed components ({}); net = collected − charges.",
                num(charges)
            );
        }
        "billing_when_no_collection" => {
            if collected > Decimal::ZERO {
                proven = false;
                explanation = "billing_when_no_collection is fail-closed: collected > 0 makes this branch unproven (net blocked).".into();
            } else if collected == Decimal::ZERO && billing.is_some() {
                net = billing.map(|b| -b);
                explanation = format!(
                    "Net = −billing ({}) with no collection.",
                    num(billing.unwrap_or_default())
                );
            } else {
                proven = false;
                explanation = "collected must be 0 or the billing value must be provided.".into();
            }
        }
        other => {
            proven = false;
            explanation = format!("Unknown netRule \"{other}\".");
        }
    }
    let Some(net) = net else {
        return json!({"ok": false, "proven": proven, "charges": num(charges),
            "net": null, "residual": null, "severity": null,
            "explanation": explanation});
    };
    let residual = round2(collected - charges - net);
    let severity = if residual.abs() <= tolerance {
        "ok"
    } else if residual.abs() <= threshold {
        "yellow"
    } else {
        "red"
    };
    let explanation = if severity == "ok" {
        format!(
            "{explanation} Residual {} is within tolerance ±{}.",
            num(residual),
            num(tolerance)
        )
    } else {
        format!(
            "{explanation} Residual {} exceeds tolerance ±{} ({severity}).",
            num(residual),
            num(tolerance)
        )
    };
    json!({"ok": proven && severity == "ok", "proven": proven,
        "charges": num(charges), "net": num(net), "residual": num(residual),
        "severity": severity, "explanation": explanation})
}
