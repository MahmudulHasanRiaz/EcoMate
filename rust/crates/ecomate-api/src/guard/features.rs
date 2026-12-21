//! Feature entitlement check — Node `FeatureFlagsService.canUse`
//! (`packages/feature-flags`, main `69d487c`) over the tenant
//! registry snapshot's feature set.
//!
//! A child feature is usable only when the feature itself AND every
//! catalogue prerequisite (DEPENDENCY_MAP, transitively) are held.
//! `*` satisfies all EXCEPT explicit-only `store_migration`.
//! Unknown keys declare no prerequisites and stay flat. A dependency
//! cycle fails closed.

use std::collections::HashSet;

use super::feature_catalogue::{DEPENDENCY_MAP, FEATURE_KEYS};

/// Explicit-only keys `*` never satisfies (Boss 2026-12-21).
pub const EXPLICIT_ONLY: &[&str] = &["store_migration"];

/// Direct catalogue prerequisites of `feature` (empty when none).
pub fn dependencies_of(feature: &str) -> &'static [&'static str] {
    DEPENDENCY_MAP
        .iter()
        .find(|(key, _)| *key == feature)
        .map(|(_, deps)| *deps)
        .unwrap_or(&[])
}

/// True when `feature` is a catalogue key.
pub fn is_catalogue_feature(feature: &str) -> bool {
    FEATURE_KEYS.contains(&feature)
}

/// Node `canUse`: held set is the tenant's entitlement snapshot.
pub fn can_use(held: &HashSet<String>, feature: &str) -> bool {
    can_use_with_ancestors(held, feature, &mut Vec::new())
}

fn can_use_with_ancestors(held: &HashSet<String>, feature: &str, path: &mut Vec<String>) -> bool {
    if held.contains("*") && !EXPLICIT_ONLY.contains(&feature) {
        return true;
    }
    if !held.contains(feature) {
        return false;
    }
    if path.iter().any(|p| p == feature) {
        return false; // dependency cycle: fail closed
    }
    path.push(feature.to_string());
    let ok = dependencies_of(feature)
        .iter()
        .all(|dep| can_use_with_ancestors(held, dep, path));
    path.pop();
    ok
}

/// Node `validateDependencies`: iteratively drop features whose
/// prerequisites are unmet (`*` passes through untouched).
pub fn validate_dependencies(features: &[String]) -> Vec<String> {
    if features.iter().any(|f| f == "*") {
        return features.to_vec();
    }
    let mut result: Vec<String> = features.to_vec();
    loop {
        let current: HashSet<&str> = result.iter().map(String::as_str).collect();
        let next: Vec<String> = result
            .iter()
            .filter(|f| dependencies_of(f).iter().all(|d| current.contains(d)))
            .cloned()
            .collect();
        if next.len() == result.len() {
            return next;
        }
        result = next;
    }
}
