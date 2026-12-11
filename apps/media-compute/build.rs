// napi-rs build setup (same as apps/analytics-compute): configures
// the cdylib for the host platform. Gated on the `napi` feature so
// the pure-core `cargo test` build stays free of any Node-API
// dependency.
fn main() {
    #[cfg(feature = "napi")]
    napi_build::setup();
}
