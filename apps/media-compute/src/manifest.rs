//! Derivative-manifest scanning — exact port of
//! `manifestHasUsableDerivative` / `manifestMissingAvif`
//! (`apps/backend/src/media/media-queue/derivatives.ts`), in batch.
//!
//! The backfill passes (`backfillAvif`, `backfillMissingDerivatives`,
//! audit B4) cursor-page READY image rows 50–100 at a time, up to
//! 10 000 rows, classifying each row's `derivativeManifest` JSONB in JS.
//! This module classifies a whole page in one call. It deliberately
//! does NOT try to move the predicate into SQL: manifests predate P3,
//! can be null / non-object / carry non-string values, and the JS
//! predicate is the definition — reproducing it exactly here is the
//! safe optimisation; a SQL JSONB predicate remains a separate,
//! verify-against-real-rows change (audit B4).
//!
//! Input is the manifest as JSON text (or `None` for SQL NULL), exactly
//! as Prisma returns it stringified by the adapter. A manifest that is
//! not a JSON object (array, string, number, unparseable) classifies
//! as neither usable nor missing-AVIF — matching the TS
//! `!manifest || typeof manifest !== 'object'` guard. (TS arrays ARE
//! objects and would read `.small` as undefined → same verdict.)

use rayon::prelude::*;
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ManifestClass {
    pub has_usable_derivative: bool,
    pub missing_avif: bool,
}

fn is_string_field(manifest: &Value, field: &str) -> bool {
    manifest.get(field).map(|v| v.is_string()).unwrap_or(false)
}

/// Classify one manifest value (already-parsed JSON, `None` = null).
pub fn classify_manifest(manifest: Option<&Value>) -> ManifestClass {
    let Some(manifest) = manifest else {
        return ManifestClass::default();
    };
    if !manifest.is_object() {
        return ManifestClass::default();
    }
    let has_usable = is_string_field(manifest, "small") || is_string_field(manifest, "large");
    // TS manifestMissingAvif: false unless a WebP size exists; then true
    // only when BOTH avif siblings are absent/non-string.
    let missing_avif = has_usable
        && !is_string_field(manifest, "small_avif")
        && !is_string_field(manifest, "large_avif");
    ManifestClass {
        has_usable_derivative: has_usable,
        missing_avif,
    }
}

/// Classify one manifest from its JSON text. Unparseable text is
/// treated as a non-object manifest (both flags false) rather than an
/// error: a corrupt row must not fail the whole backfill page, and the
/// TS path — where Prisma hands over an already-parsed value — has no
/// parse-failure mode to mirror.
pub fn classify_manifest_json(json: Option<&str>) -> ManifestClass {
    match json {
        None => ManifestClass::default(),
        Some(text) => match serde_json::from_str::<Value>(text) {
            Ok(value) => classify_manifest(Some(&value)),
            Err(_) => ManifestClass::default(),
        },
    }
}

/// Batch classify a backfill page. Parallel above 64 rows; order and
/// results identical to one-by-one (asserted in tests).
pub fn classify_manifests_json(manifests: &[Option<&str>]) -> Vec<ManifestClass> {
    if manifests.len() >= 64 {
        manifests
            .par_iter()
            .map(|m| classify_manifest_json(*m))
            .collect()
    } else {
        manifests
            .iter()
            .map(|m| classify_manifest_json(*m))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn class(json: Option<&str>) -> (bool, bool) {
        let c = classify_manifest_json(json);
        (c.has_usable_derivative, c.missing_avif)
    }

    #[test]
    fn mirrors_ts_predicates() {
        assert_eq!(class(None), (false, false));
        assert_eq!(class(Some("null")), (false, false));
        assert_eq!(class(Some("{}")), (false, false));
        assert_eq!(class(Some(r#"{"thumbnail":"u"}"#)), (false, false));
        // WebP present, no AVIF → missing.
        assert_eq!(class(Some(r#"{"small":"u"}"#)), (true, true));
        assert_eq!(
            class(Some(r#"{"large":"u","thumbnail_avif":"u"}"#)),
            (true, true)
        );
        // Either avif sibling clears missing.
        assert_eq!(
            class(Some(r#"{"small":"u","small_avif":"u"}"#)),
            (true, false)
        );
        assert_eq!(
            class(Some(r#"{"large":"u","large_avif":"u"}"#)),
            (true, false)
        );
        // Non-string values do not count (legacy/corrupt rows).
        assert_eq!(class(Some(r#"{"small":123}"#)), (false, false));
        assert_eq!(
            class(Some(r#"{"small":"u","small_avif":null}"#)),
            (true, true)
        );
        // Non-objects and garbage.
        assert_eq!(class(Some(r#"["small"]"#)), (false, false));
        assert_eq!(class(Some(r#""small""#)), (false, false));
        assert_eq!(class(Some("not json")), (false, false));
    }

    #[test]
    fn batch_parallel_equals_sequential() {
        let rows: Vec<Option<String>> = (0..200)
            .map(|i| match i % 4 {
                0 => None,
                1 => Some(r#"{"small":"u"}"#.to_string()),
                2 => Some(r#"{"small":"u","large_avif":"u"}"#.to_string()),
                _ => Some("{}".to_string()),
            })
            .collect();
        let refs: Vec<Option<&str>> = rows.iter().map(|r| r.as_deref()).collect();
        let batch = classify_manifests_json(&refs);
        for (i, row) in refs.iter().enumerate() {
            assert_eq!(batch[i], classify_manifest_json(*row));
        }
    }
}
