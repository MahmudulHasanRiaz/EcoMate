# Parity harness (PLAN section 11)

- `corpus/` — one JSON case per file: id, module, method, path, headers,
  body, normalize[] (ids/timestamps/tokens only). Grows per module batch;
  every Node bugfix on main during the port adds a case here.
- Runner sends each case to Node (reference) and Rust, diffs
  status/body/headers + side-effects (DB rows, queue jobs, WS events, audit).
- Shadow mode (staging): mirrored reads diffed, writes only on synthetic tenant.
- Isolation suite: cross-tenant probes per module (read/write/WS/queue).
- Money suite: poisha-exact golden incl. rounding boundaries.
- A module tick requires diff 0 + isolation + money exact + p95 not worse.
  Stub runner exits 2 on purpose: never a fake pass.
