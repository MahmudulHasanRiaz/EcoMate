# Sweep batch 2 coverage (wave 10 lane B)

Node evidence: main 69d487c, all 7 module trees fetched via GitHub
connector (73 files, tests excluded) into wave10-sweep/node/.
Tenant id bound as Uuid everywhere (tenant_id uuid column);
money ::text; honest 501 for external legs, never faked.
Parity-ticked: 0 (no live-DB/golden proof yet).

## Counts: 69 implemented / 26 honest 501 (of 95)
- channel_entities 20/20 implemented
- packing 11/11 implemented*
- attendance_devices 11/13 (test/sync device-TCP 501)
- campaigns 9/11 (send/test email-queue 501)
- tenant_migration 7/16 (list/create/extend/revoke/claim/
  upload-status + idempotent re-upload; data-plane IO 501:
  export/import/rollback/delta x4/cutover/package-storage)
- entitlements 5/13 implemented (+refresh guard-real 501,
  internal-media 7 guard+validation then 501)
- users 3/11 (list/get/by-email; writes central-provisioning 501,
  list role-filter sub-case 501 bulk-members absent)

*Packing done/hold: status update direct in packing tx;
Node OrdersService.updateStatus side effects (timeline/stock/
courier hooks) NOT ported — named gap, parent decision.
Attendance ingest PROCESSED leg parks FAILED (Node failure path),
never fake PROCESSED. Entitlements me/public/usage planName null
(TenantRecord lacks it), SWU weighted used null (weights not in
evidence). Users invite: Node fake-returns success — not ported.
Migration upload-chunk new bytes -> 501 storage seam (validation
+ conflict + idempotent path real); package-chunk storage 501.

Sub-lane detail: wave10-sweep/sub-{a,b,c}/COVERAGE.md.
Bin wiring: all 7 routers state-wired in tenant-api.
