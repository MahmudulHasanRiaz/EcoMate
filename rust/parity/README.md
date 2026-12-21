# Golden parity harness (PLAN section 11)

Same corpus -> Node (reference) + Rust; diff status/body/headers/
side-effects, normalizing only ids/timestamps/tokens. Money never
normalized.

    cargo run -p ecomate-parity -- \
      --node https://staging-node.example --rust https://staging-rust.example \
      --corpus parity/corpus [--module orders] \
      [--node-db <url> --rust-db <url>] [--seed seed.json] \
      [--json] [--include-writes]

Exit: 0 all pass, 1 diffs, 2 usage/infra (empty corpus = 2, never
a fake pass). Write cases skipped unless --include-writes
(synthetic tenant only). Corpus: one JSON per case, see corpus/
samples + SEED.md for the seed fixture spec.
