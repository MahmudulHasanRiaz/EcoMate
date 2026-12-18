# Cautions append prep — Packet 42 note (packet 43 batch H, NOT appended)

Prep only: the line below is ready to append verbatim to
`~/workspace/ecomate-review/prisma-migration/CAUTIONS-TRACKER.md`
(coordinator appends at integration; tracker currently ends at the
Packet41 note, appended in packet 42H as "cautions 40+41"). Source:
`PACKET-42-REPORT.md` in the same review folder. No push in this batch.

- Packet42 note: 285 backend + 78 platform + auth 7 closures, push 4cff4a36 base dcac5730; tracking.settings-read golden 3/3, marketing.connection-secret token write-only sentinel golden 4/4, standalone Go sweep parity golden 16-claim→1 + 16-markFailed→1 (go test 22 pkg PASS, Go still 0 live), billing settleInvoice whole-op golden 4/4 + leads audit-null re-run 4/4, auth session harness hardening unit 41/41 both TZ + golden 47+309+24+19 both TZ, shadow tranche 6 catalogue dual-reads companions 32→38 (shadow 118/118, modules 221/221), drift false-pass closed planted 36/36 + Gate A backend 242/242 platform 65/65 auth 12/12 + trigger golden 81/81 + cautions 40+41 appended; base defects fixed (packet41 registry syntax error, shadow companions misplaced at compose EOF); recount backend 3,936/platform 870/auth 68 LB 333; integration drift OK 285+78, targeted jest 42/42, backend tsc 0, nest build OOM in cell not claimed; CI dispatch 403 exact, green not claimed; staging aae05615 unchanged sync no-op, main 41a03f93 untouched, flags OFF — no flag ON (DEC-27 soak, WAL/PITR, leads claim soak, DEC29 scan, drift adoption Boss-gated).
