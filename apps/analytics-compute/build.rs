// napi-rs build setup (current napi-rs v3 guidance): configures the
// cdylib for the host platform (macOS dynamic lookup, Windows node.lib).
// Gated on the `napi` feature so the pure-core `cargo test` build stays
// free of any Node-API dependency (napi-build is an optional
// build-dependency tied to that feature, so the extern crate only
// exists when the feature is on).
fn main() {
    #[cfg(feature = "napi")]
    napi_build::setup();
}
