# Cautions append prep — Packet 43 note (packet 44 batch H, NOT appended)

Prep only: the line below is ready to append verbatim to
`~/workspace/ecomate-review/prisma-migration/CAUTIONS-TRACKER.md`
(coordinator appends at integration; tracker currently ends at the
Packet42 note, appended after packet 43H prep). Source:
`PACKET-43-REPORT.md` in the same review folder. No push in this batch.

- Packet43 note: 287 backend + 78 platform + auth 7 closures, push b5635a17 base 4cff4a36 (72 files, feat/drizzle-migration only); size-charts.product-resolution golden 7/7 unit 73/73, system-settings.secret-presence presence-only sentinel golden 4/4 unit 96/96, standalone Go sweep caller+force re-enqueue golden (go test 22 pkg PASS, Go still 0 live), billing applyOpenCredit whole-op golden 5/5 + leads audit-null 4/4, auth harness hardening unit 44/44 both TZ + golden 47+309+24+19 both TZ, shadow tranche public-route dual-reads companions 38→44, drift false-pass closed planted 39/39 + Gate A backend 242/242 platform 65/65 auth 12/12 + trigger golden 104/104 + cautions packet42 appended; sync no-op heads verified; recount backend 3,936/platform 871/auth 68 LB 333; integration drift OK 287+78, targeted jest 40/40, backend tsc OOM in cell not claimed; CI dispatch 403 exact, green not claimed; staging aae05615 unchanged sync no-op, main 41a03f93 untouched, flags OFF — no flag ON (Packet43 approval, DEC-27 soak, WAL/PITR, leads claim soak, DEC29 scan, drift adoption Boss-gated).
