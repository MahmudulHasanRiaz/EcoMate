//! Shared SQL->JSON row shaping (wave 8 lane C).
//!
//! Node billing/pricing/plan-change reads select exact Prisma
//! column sets, money `::text` wrapped in BigNumber (JSON string,
//! trailing zeros stripped: Decimal('123.40') -> "123.4"), dates
//! as UTC ISO instants. These helpers build the same shapes with
//! `jsonb_build_object` so handlers return contract-identical
//! JSON. Column names below are always compile-time constants
//! from Node col specs — never request input.

use serde_json::Value;
use sqlx::PgConnection;

use crate::error::ApiError;
use ecomate_core::error::HttpError;

/// Column kind in a Node col spec.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// Plain value.
    V,
    /// DateTime -> ISO-8601 UTC with millis.
    D,
    /// Decimal -> BigNumber JSON string (trailing zeros stripped).
    M,
}

/// One column spec entry: (name, kind).
pub type Col = (&'static str, Kind);

/// Date expression: naive UTC wall time -> `...T...Z` text.
pub fn date_expr(col: &str) -> String {
    format!("to_char({col} AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')")
}

/// Money expression: exact decimal text, BigNumber-normalised.
pub fn money_expr(col: &str) -> String {
    format!(
        "CASE WHEN {col} IS NULL THEN NULL ELSE \
         regexp_replace(regexp_replace({col}::text, '(\\.[0-9]*[1-9])0+$', '\\1'), '\\.0+$', '') END"
    )
}

/// `'name', expr, ...` pairs for `jsonb_build_object`, columns
/// qualified by `alias` (e.g. `"p."`, or `""` for unqualified).
pub fn cols_json(alias: &str, specs: &[Col]) -> String {
    specs
        .iter()
        .map(|(name, kind)| {
            let col = format!("{alias}\"{name}\"");
            let expr = match kind {
                Kind::V => col,
                Kind::D => date_expr(&col),
                Kind::M => money_expr(&col),
            };
            format!("'{name}', {expr}")
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// `jsonb_build_object(...)` for a col spec. Specs over 40 pairs
/// are merged from chunked objects: Postgres caps function
/// arguments at 100, so one call holds at most 50 pairs.
pub fn obj_json(alias: &str, specs: &[Col]) -> String {
    if specs.len() <= 40 {
        return format!("jsonb_build_object({})", cols_json(alias, specs));
    }
    let chunks: Vec<String> = specs
        .chunks(40)
        .map(|chunk| format!("jsonb_build_object({})", cols_json(alias, chunk)))
        .collect();
    format!("({})", chunks.join(" || "))
}

/// Joined relation object, or SQL NULL when the join missed
/// (Node `joinedSelect`: null when joined id is null).
pub fn joined_json(alias: &str, specs: &[Col]) -> String {
    format!(
        "CASE WHEN {alias}\"id\" IS NULL THEN NULL ELSE {} END",
        obj_json(alias, specs)
    )
}

/// DB error -> Node unhandled 500 (details logged only).
pub fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "platform query failed");
    ApiError(HttpError::internal())
}

/// Fetch JSON rows for a built query with text binds.
pub async fn fetch_json(
    conn: &mut PgConnection,
    sql: &str,
    binds: &[Option<String>],
) -> Result<Vec<Value>, ApiError> {
    let mut q = sqlx::query_scalar::<_, Value>(sqlx::AssertSqlSafe(sql));
    for b in binds {
        q = q.bind(b.as_deref());
    }
    q.fetch_all(conn).await.map_err(db_err)
}

/// Fetch one JSON row or None.
pub async fn fetch_json_one(
    conn: &mut PgConnection,
    sql: &str,
    binds: &[Option<String>],
) -> Result<Option<Value>, ApiError> {
    let mut q = sqlx::query_scalar::<_, Value>(sqlx::AssertSqlSafe(sql));
    for b in binds {
        q = q.bind(b.as_deref());
    }
    q.fetch_optional(conn).await.map_err(db_err)
}

/// Fetch a count (`count(*)::text` selected as one scalar).
pub async fn fetch_count(
    conn: &mut PgConnection,
    sql: &str,
    binds: &[Option<String>],
) -> Result<i64, ApiError> {
    let mut q = sqlx::query_scalar::<_, String>(sqlx::AssertSqlSafe(sql));
    for b in binds {
        q = q.bind(b.as_deref());
    }
    let text = q.fetch_one(conn).await.map_err(db_err)?;
    Ok(text.parse().unwrap_or(0))
}

/// Node `round2`: `Math.round((v + EPSILON) * 100) / 100`.
pub fn round2(v: f64) -> f64 {
    let r = ((v + f64::EPSILON) * 100.0).round() / 100.0;
    // Never emit -0 (console rendered "৳-0" on paid invoices).
    if r == 0.0 { 0.0 } else { r }
}

/// JSON number from f64 (Node Number(...) display values).
pub fn num(v: f64) -> Value {
    serde_json::Number::from_f64(v).map_or(Value::Null, Value::Number)
}

/// Parse a money JSON string/number to f64 (Node Number()).
pub fn money_f64(v: &Value) -> f64 {
    match v {
        Value::String(s) => s.parse().unwrap_or(0.0),
        Value::Number(n) => n.as_f64().unwrap_or(0.0),
        _ => 0.0,
    }
}

/// Exact 2dp HALF_UP money text from an f64 input (Node
/// `moneyText`: BigNumber(String(value)) rounded once).
/// Err = Node 400 message for non-finite input.
pub fn money_text(value: f64) -> Result<String, &'static str> {
    if !value.is_finite() {
        return Err("Amount must be a finite number");
    }
    // String(value) in JS is shortest round-trip; Rust {} matches
    // for the magnitudes DTOs allow (<= 999_999_999, 2dp checked
    // by caller where Node DTO does).
    let text = format!("{value}");
    Ok(round_half_up_2dp(&text))
}

/// Round a decimal string HALF_UP to exactly 2dp, exact integer
/// arithmetic on the digit string (no float).
pub fn round_half_up_2dp(text: &str) -> String {
    let (sign, rest) = match text.strip_prefix('-') {
        Some(r) => ("-", r),
        None => ("", text),
    };
    let (int_part, frac_part) = match rest.split_once('.') {
        Some((i, f)) => (i, f),
        None => (rest, ""),
    };
    let int_part = if int_part.is_empty() { "0" } else { int_part };
    let mut digits: Vec<u8> = frac_part.bytes().collect();
    while digits.len() < 3 {
        digits.push(b'0');
    }
    let mut cents: u32 = (digits[0] - b'0') as u32 * 10 + (digits[1] - b'0') as u32;
    if digits[2] >= b'5' {
        cents += 1;
    }
    let mut whole: i128 = int_part.parse().unwrap_or(0);
    if cents == 100 {
        whole += 1;
        cents = 0;
    }
    if whole == 0 && cents == 0 {
        return "0.00".to_string();
    }
    format!("{sign}{whole}.{cents:02}")
}

/// Current UTC wall-time text for timestamp(3) binds.
pub fn wall_now() -> String {
    let n = time::OffsetDateTime::now_utc();
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}",
        n.year(),
        u8::from(n.month()),
        n.day(),
        n.hour(),
        n.minute(),
        n.second(),
        n.millisecond()
    )
}

/// New client-side UUID (Prisma @default(uuid()) parity).
pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn money_text_half_up_exact() {
        assert_eq!(money_text(10.005).unwrap(), "10.01");
        assert_eq!(money_text(10.004).unwrap(), "10.00");
        assert_eq!(money_text(0.01).unwrap(), "0.01");
        assert_eq!(money_text(999.999).unwrap(), "1000.00");
        assert_eq!(round_half_up_2dp("-1.005"), "-1.01");
        assert_eq!(round_half_up_2dp("5"), "5.00");
        assert!(money_text(f64::NAN).is_err());
    }

    #[test]
    fn round2_node() {
        assert_eq!(round2(1.005), 1.01);
        assert_eq!(round2(2.675), 2.68);
        assert_eq!(round2(0.0), 0.0);
    }

    /// Platform DB id/FK columns are all TEXT (gate-a schema,
    /// zero uuid columns): a uuid-cast comparison bind is PG
    /// "operator does not exist: text = uuid" at runtime, and
    /// "UsageDaily" has no createdAt (date/updatedAt only).
    /// Sweep sources so neither regresses.
    #[test]
    fn no_text_uuid_comparison_or_usagedaily_created_at() {
        fn walk(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
            for entry in std::fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    walk(&path, out);
                } else if path.extension().is_some_and(|e| e == "rs") {
                    out.push(path);
                }
            }
        }
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        walk(&src, &mut files);
        let mut bad = Vec::new();
        for file in files {
            let text = std::fs::read_to_string(&file).unwrap();
            for (i, line) in text.lines().enumerate() {
                // Comparison casts to uuid (INSERT VALUES uuid
                // casts are assignment casts, fine).
                if line.contains(concat!("= ", "$")) && line.contains(concat!("::", "uuid")) {
                    bad.push(format!("{}:{}: {}", file.display(), i + 1, line.trim()));
                }
                if line.contains("UsageDaily") && line.contains(concat!("u.\"", "createdAt\"")) {
                    bad.push(format!("{}:{}: {}", file.display(), i + 1, line.trim()));
                }
            }
        }
        assert!(bad.is_empty(), "text/uuid sweep:\n{}", bad.join("\n"));
    }


    /// PlanVersion/AddOn.features are TEXT[]; a bare select
    /// decoded as JSONB Value 500s at runtime (entitlement
    /// live root). Every direct select must to_jsonb() it;
    /// jsonb_build_object('features', pv.features) is safe.
    #[test]
    fn no_bare_text_array_features_select() {
        fn walk(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
            for entry in std::fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    walk(&path, out);
                } else if path.extension().is_some_and(|e| e == "rs") {
                    out.push(path);
                }
            }
        }
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        walk(&src, &mut files);
        let mut bad = Vec::new();
        for file in files {
            let text = std::fs::read_to_string(&file).unwrap();
            for (i, line) in text.lines().enumerate() {
                for pat in ["pv.features,", "spv.features,", "a.features FROM"] {
                    if line.contains(pat)
                        && !line.contains("to_jsonb")
                        && !line.contains("'features'")
                        && !line.contains("'planFeatures'")
                        && !line.contains("let Some")
                        && !line.contains("for pat")
                    {
                        bad.push(format!("{}:{}: {}", file.display(), i + 1, line.trim()));
                    }
                }
            }
        }
        assert!(bad.is_empty(), "bare TEXT[] features:\n{}", bad.join("\n"));
    }

    #[test]
    fn cols_json_shapes() {
        let s = obj_json("p.", &[("id", Kind::V), ("amount", Kind::M)]);
        assert!(s.contains("'id', p.\"id\""));
        assert!(s.contains("regexp_replace"));
    }

    #[test]
    fn obj_json_chunks_past_postgres_arg_cap() {
        // 82 pairs = 164 arguments in one call: over the
        // 100-argument function cap, so it must merge chunks.
        let specs: Vec<Col> = vec![("col", Kind::V); 82];
        let s = obj_json("o.", &specs);
        assert_eq!(s.matches("jsonb_build_object(").count(), 3, "{s}");
        assert!(s.starts_with('(') && s.ends_with(')'), "{s}");
        assert_eq!(s.matches("'col', o.\"col\"").count(), 82, "{s}");
    }
}
