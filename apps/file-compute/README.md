# file-compute

Pure Rust compute for EcoMate file pipelines (Go/Rust audit slice B).
Dark behind `FILE_COMPUTE_RUST=1`; JS implementations remain the
always-available fallback (see
`apps/backend/src/common/file-compute/file-compute-rs.adapter.ts`).

- `csv_parse` — PapaParse-parity import CSV parsing (product/order),
  off the event loop, rows pulled back in 2k slices under a handle.
- `feed_xml` — product-feed `<item>` XML rendering per 250-product
  chunk, byte-identical to `FeedService.mapToItemXml`.

Not here, by measured decision: image codecs (sharp/libvips), XLSX
writing (ExcelJS streaming writer), PDF (pdfkit), backup tar.gz
(already streaming). See the slice REPORT for evidence.

```bash
cargo test                      # pure core, no Node dependency
cargo run --release --example bench    # JS-comparison numbers
cargo run --release --example parity -- csv <file>   # parity harness
cargo check --features napi     # Node-API binding compiles
# Packaging the .node into the backend image follows the
# media-compute model (napi build --release, musl target).
```
