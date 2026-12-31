//! Catalog module (products/categories/brands/attributes/combos/
//! size-charts/tags): pure logic only, no IO. Public API re-exported
//! here; internals stay private per PLAN §2 hard rule.

mod errors;
mod model;
mod rules;

#[cfg(test)]
mod tests;

pub use errors::CatalogError;
pub use model::{ALLOWED_SORTS, AVAILABILITY_MODES, VariantPrice};
pub use rules::{
    build_category_tree, cartesian, clamp_page, clamp_per_page, duplicate_variant_sku,
    effective_price, generated_variant_sku, is_in_stock, is_valid_slug, normalise_sort,
    normalize_slug, publish_draft_error, slugify, strip_public_product, validate_create_product,
};
