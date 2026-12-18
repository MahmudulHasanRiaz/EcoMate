import type { ClosureKey } from '../flags/closure-flags.registry';
import {
  shadowCohortEnvName,
  shadowOverrideEnvName,
  shadowSampleRateEnvName,
} from './shadow-config';

/**
 * Per-closure shadow companions (packet38-G, CUTOVER-GATES C1 prep).
 *
 * Packet37-I pinned the gap: the 9 global DRIZZLE_SHADOW_* companions
 * exist OFF in every env surface, but no per-closure
 * DRIZZLE_SHADOW_CLOSURE_<KEY>(+_TENANTS+_SAMPLE_RATE) pass-through
 * does — so cohort-scoped shadow (C-G1: ONE closure, ONE staging test
 * tenant) is not expressible via compose/portainer today.
 *
 * This manifest is the C1 scope Boss approved in the checklist
 * recommendation: money/stock + high-traffic closures get the
 * automated harness; low-traffic reads keep sampled canonical
 * comparison and need no companions. Packet39-C applied the
 * rendered lines below to all four shared surfaces
 * (docker-compose.yml, both .env.example,
 * portainer/portainer-stack.json), all defaults empty/OFF, wired
 * departments.reads through runRead(), and added the readback-only
 * runReadback() path for money/stock writes.
 *
 * Modes — the safety line of this packet:
 * - 'dual-read': read closure. ShadowCompareService.runRead() may
 *   dual-run Prisma (live truth) vs Drizzle (detached compare,
 *   hashed diffs only) once Boss gates a staging shadow.
 * - 'readback-only': money/stock WRITE closure. Companions exist so
 *   cohort/sample intent is expressible and auditable, but the write
 *   must NEVER be dual-executed (double money/stock movement).
 *   assertDualReadEligible() throws for these keys; their soak is
 *   golden + staging test-tenant cohort flip (SOAK-RUNBOOK §2) with
 *   sampled read-back comparison through a dual-read companion.
 *
 * Packet41-G added pos.customer-lookup-create (packet40-D closure)
 * as the 32nd companion / 96 env names, readback-only, OFF.
 * Packet42-G adds the next dual-read tranche — 6 storefront
 * catalogue reads (categories/brands/attributes/tags/reviews/
 * shipping) wired via shadowReadOrNull — 38 companions / 114 env
 * names, OFF. Packet43-G adds the remaining public-route class
 * (cms-pages/store-locations/job-postings/landing-pages, C-P2)
 * plus size-charts/suppliers adjunct reads, same wiring —
 * 44 companions / 132 env names, OFF. Packet44-G adds the
 * customer/checkout-adjacent tranche (customers/addresses/
 * coupons/discounts/combos/notifications pure reads), same
 * wiring — 50 companions / 150 env names, OFF. Their money/
 * stock legs (coupon validate/apply, discount evaluate,
 * customer money aggregate, combo stock-guard, notification
 * send, address writes) are NOT shadowed. Packet45-G adds the
 * admin/ops tranche (designations/expense-categories/
 * access-presets/campaigns/sales-channel/tasks pure reads),
 * same wiring — 56 companions / 168 env names, OFF. Their
 * write/money legs (expense money, campaign send, task timer,
 * source-platform seed writes) are NOT shadowed. Packet46-G adds
 * the HR/admin tranche (employees/activity-logs/hr-leave/
 * hr-shifts/hr-attendance/job-applications pure reads), same
 * wiring — 62 companions / 186 env names, OFF. Their write legs
 * (salary/bank, activity record/flush/prune, leave decisions,
 * rotation writes, attendance punches/adjust, application
 * apply/update/CV) are NOT shadowed. The +18 env names are
 * reported to the packet46 coordinator for the shared surfaces
 * (compose/.env.example/portainer append, empty/OFF); until that
 * append landed at packet46 integration (surfaces carry 186).
 * Packet47-G adds the ops/admin tranche (block-settings/
 * hr-schedule/shipment/media/search/expenses pure reads), same
 * wiring — 68 companions / 204 env names, OFF. Their write/money
 * legs (settings update/create-if-missing, schedule set, shipment
 * createOrUpdate, media writes/ingest/remove, expense journal/
 * summary) are NOT shadowed; search is read-only. The +18 env
 * names are reported to the packet47 coordinator for the shared
 * surfaces (append empty/OFF); packet47 integration appended
 * them (surfaces carry 204). Packet48-G adds the finance/ops
 * tranche (accounts/financial-periods/opening-balances/
 * cod-mismatch/refunds/purchases pure reads), same wiring —
 * 74 companions / 222 env names, OFF. Their money/write legs
 * (account/period writes + close/open, set-balance, COD
 * resolve/recompute, refund create/approve/cancel, purchase
 * create/GRN/stock) are NOT shadowed/dual-executed. The +18
 * env names are reported to the packet48 coordinator for the
 * shared surfaces (append empty/OFF); packet48 integration
 * appended them (surfaces carry 222). Packet49-G adds the
 * ops tranche (delivery-areas/referrals/order-sms/dispatch/
 * packing/returns pure reads), same wiring — 80 companions /
 * 240 env names, OFF, appended empty/OFF to all 4 surfaces in
 * this batch. Their write/money/stock legs (referral claim/
 * convert + settings, SMS enqueue/send + settings writes,
 * dispatch create/status/stock, packing locks/scan/mark,
 * return create/receive/restock/refund-link) are NOT
 * shadowed/dual-executed. Packet50-G adds the admin/identity/ops
 * tranche (channel-entities/scanner/dashboard/users/feed/
 * backup pure reads), same wiring — 86 companions / 258 env
 * names, OFF, appended empty/OFF to all 4 surfaces in this batch.
 * Their write/money/stock legs (entity create/update/remove/
 * day-close + ensure/backfill, scanner execute/purpose handlers,
 * user create/update/delete + central-auth, feed config create/
 * update/token-regenerate + generation touch/log writes, backup
 * create/restore/download/queue) are NOT shadowed/dual-executed.
 * settings.reads deliberately deferred: its repo legs INSERT
 * create-if-missing, so dual-running it would dual-execute a
 * write. Packet51-G adds the finance/ops tranche (accounting/
 * analytics/customer-credit/payroll/security/exchange pure
 * reads), same wiring — 92 companions / 276 env names, OFF.
 * Their write/money/stock legs (journal posting/delete,
 * credit grant/apply, payroll generate/approve/status/salary
 * writes, security record/block/cleanup, exchange create/
 * settle/display-id mint) are NOT shadowed/dual-executed;
 * analytics cache writes stay live-only outside the compared
 * aggregates. settings.reads stays deferred (write-in-read).
 * The +18 env names are reported to the packet51 coordinator
 * for the shared surfaces (append empty/OFF); packet51
 * integration appended them (surfaces carry 276).
 * Packet52-G adds the ops/identity tranche (cache-purge/
 * security-dashboard/rtn/tracking/entitlements/feature-flags
 * pure reads), same wiring — 98 companions / 294 env names,
 * OFF, appended empty/OFF to all 4 surfaces in this batch.
 * Their write/money/stock legs (cache purge/version-bump/
 * revalidate, retention update, RTN create/finalize stock
 * restore, tracking capture/dispatch/replay/DLQ, limit
 * enforcement decisions, quota cache writes) are NOT
 * shadowed/dual-executed; feature-flags quota count compares
 * on cache miss only, cache set stays live-only.
 * settings.reads stays deferred (write-in-read).
 * Packet53-G adds the HR/config tranche (hr/hr-self-service/
 * pos-analytics/gateways/system-settings/commissions pure
 * reads), same wiring — 104 companions / 312 env names, OFF.
 * Their write/money/secret legs (payroll/staff-performance/
 * identity assembly, salary/bank resolve + performance inputs,
 * POS order-chunk scan, gateway credential values + writes +
 * options self-heal, secret setting values + writes, commission
 * engine/rule writes) are NOT shadowed/dual-executed; gateway
 * compare uses the masked credentialKeys shape only and
 * system-settings only allowlisted non-secret keys.
 * settings.reads stays deferred (write-in-read). Packet53
 * integration appended them (surfaces carry 312).
 * Packet54-G adds the courier/store/marketing/analytics/import/
 * settlement tranche (courier-manager/stores/marketing/
 * business-analytics/import/courier-settlement pure reads), same
 * wiring — 110 companions / 330 env names, OFF, appended
 * empty/OFF to all 4 surfaces in this batch. Their write/money/
 * stock/secret legs (courier booking/credentials/webhook writes,
 * store connect/credentials/sync/stock, marketing funding post/
 * allocation/send/OAuth secrets, analytics rollup writes, import
 * product/order/stock writes, settlement import/finalize/
 * adjustments/accounting) are NOT shadowed/dual-executed; compare
 * shapes are secret-free projections only (default-note, store
 * availability inputs, funding summary id/name accounts,
 * unattributed order ids, import preload, settlement activity).
 * settings.reads stays deferred (write-in-read).
 * Packet55-G adds the reconciliation/catalogue/HR/tasks/
 * employees tranche (reconciliation.reads received-returns leg
 * non-pinned only/size-charts.product-resolution/
 * hr-attendance.history/hr-attendance.daily-overview/
 * tasks.reports time-entries page/employees.employee-existence
 * pure reads), same wiring — 116 companions / 348 env names,
 * OFF, appended empty/OFF to all 4 surfaces in this batch.
 * Their write/money/stock legs (reconciliation apply/fix-all/
 * q8-settle stock writes + prismaPinned decision pre-read,
 * size-chart writes, attendance punches/adjust/report,
 * task timer/writes, employee/bank writes) are NOT
 * shadowed/dual-executed; compare shapes are the assembled
 * read legs only (existence is id-only).
 * settings.reads stays deferred (write-in-read).
 * Packet56-G adds the presence/gate tranche (hr-shifts.
 * employee-existence/feed.update-config-presence/feed.
 * regenerate-token-presence/employees.attendance-method-gate/
 * hr-attendance.settings-mode/gateways.payment-form-presence
 * pure reads), same wiring — 122 companions / 366 env names,
 * OFF. Their write/secret legs (rotation writes, feed config
 * update + token regenerate writes, employee/attendance
 * writes, gateway writes + credential values) are NOT
 * shadowed/dual-executed; compare shapes are secret-free
 * projections only (id-only, hasSecureToken/pipraPayConfigured
 * presence booleans, mode-only). settings.reads stays
 * deferred (write-in-read). The +18 env names are reported
 * to the packet56 coordinator for the shared surfaces
 * (append empty/OFF); packet56 integration appended them
 * (surfaces carry 366).
 * Packet57-G adds the presence/gate/balances tranche
 * (hr-shifts.preset-assignment-gate/feed.create-config-
 * presence/courier-manager.webhook-status-presence/hr-leave.
 * balances-calendar/hr-attendance.day-state/system-settings.
 * secret-presence pure reads), same wiring — 128 companions /
 * 384 env names, OFF, appended empty/OFF to all 4 surfaces in
 * this batch. Their write/secret legs (rotation/assignment
 * writes, feed config create + token write, courier credential
 * writes/reveal/generate-secret, leave decisions, attendance
 * punches/adjust, secret setting values + writes) are NOT
 * shadowed/dual-executed; compare shapes are secret-free
 * projections only (name+isActive, hasSecureToken/hasSecret
 * presence booleans, balances rows, day+sessions row, masked
 * SMTP map). settings.reads stays deferred (write-in-read).
 * Packet58-G adds the presence/gate/report tranche
 * (hr-schedule.employee-existence/gateways.bank-gateway-
 * presence/hr-shifts.rotation-resolution/inbox.disconnect-
 * presence/attendance-devices.device-existence-presence/
 * hr-attendance.report pure reads), same wiring — 134
 * companions / 402 env names, OFF, appended empty/OFF to
 * all 4 surfaces in this batch. Their write/secret legs
 * (schedule/history writes, bank-account/credential writes,
 * rotation/assignment writes, disconnect token-nulling/
 * release/audit, device mapping/ingest writes, attendance
 * punches/adjust) are NOT shadowed/dual-executed; compare
 * shapes are secret-free projections only (id-only,
 * hasCredentials/hasAccessToken/hasRefreshToken presence
 * booleans, rotation rows, report rollup). settings.reads
 * stays deferred (write-in-read).
 * Packet59-G adds the presence/gate/evaluate tranche
 * (hr-ledgers.employee-existence/marketing.remove-
 * connection-presence/accounting.gate/stock.gate/dispatch-
 * cancel.evaluate/notifications.send-log setting-enabled
 * read leg pure reads), same wiring — 140 companions /
 * 420 env names, OFF, appended empty/OFF to all 4 surfaces
 * in this batch. Their write/money/stock/secret legs
 * (earning/deduction money creates, disconnect/delete/
 * audit + token values, journal posting, stock operate,
 * courier cancel push/apply, notification log create +
 * email dispatch) are NOT shadowed/dual-executed; compare
 * shapes are secret-free projections only (id-only,
 * hasAccessToken/hasRefreshToken presence booleans +
 * ad-account count, gate booleans, dispatch rows,
 * setting enabled boolean). settings.reads stays
 * deferred (write-in-read).
 * Packet60-G adds the presence/settings/existence tranche
 * (storage.config-presence/attendance-devices.sync-status-
 * presence device read leg/job-postings.department-
 * designation-existence/auth.verify-email-token-presence/
 * tracking.settings-read/courier-settlement.settings raw
 * setting read leg pure reads), same wiring — 146
 * companions / 438 env names, OFF, appended empty/OFF to
 * all 4 surfaces in this batch. Their write/money/stock/
 * secret legs (storage config writes + secret value, sync
 * status writes + TCP probe, posting create/update/salary,
 * profile/central/consume token writes, tracking dispatch,
 * settlement ensure-account create-if-missing + finalize/
 * accounting) are NOT shadowed/dual-executed; compare
 * shapes are secret-free projections only (masked config
 * presence, id/host/port/lastSyncAt/hasCredentials, id-only,
 * id/email/hasToken, setting value hashed-diff only).
 * settings.reads stays deferred (write-in-read).
 * Packet61-G adds the gate/presence/scan tranche
 * (hr-leave.overlap-gate existence boolean/inbox.link-
 * connection-presence/marketing.connection-secret
 * platform read leg only/accounting.backfill-scan scan
 * read only/attendance-devices.credential-presence
 * existing-probe read leg only/courier-manager.legacy-
 * credential-secret masked-list read leg only, no seed
 * insert), same wiring — 152 companions / 456 env
 * names, OFF. Their write/money/stock/secret legs
 * (leave create/approve, entity link update/audit,
 * connection create/update/remove + token values,
 * journal posters/posting, device create/update/delete
 * + credential value, credential seed/upsert/toggle/
 * reveal + secret values) are NOT shadowed/dual-
 * executed; compare shapes are secret-free projections
 * only (existence boolean, id/channel/status/metadata +
 * token presence, platform id/slug, candidate id/amount
 * strings, id/hasCredentials, masked fieldsPresent
 * list). settings.reads stays deferred (write-in-read).
 * The +18 env names are reported to the packet61
 * coordinator for the shared surfaces (append empty/
 * OFF); packet61 integration appended them (surfaces
 * carry 456).
 * Packet62-G adds the resolution/presence/gate/coverage/
 * processor/scan tranche (employees.default-preset-
 * resolution id-only/inbox.connect-intent-presence/
 * tracking.eligibility-gate idempotency prefix only/
 * business-analytics.rollup-coverage coverage-report leg
 * only/stores.sync-processor-reads fanOut id/kind leg
 * only/media.queue-scans backfill page leg only), same
 * wiring — 158 companions / 474 env names, OFF. Their
 * write/money/stock/secret/send legs (employee create,
 * channel asserts/apps/OAuth, tracking capture/dispatch,
 * rollup refresh/backfill + earliest-order leg, sweep/
 * gate reads + sync enqueue/run writes, media enqueue +
 * other scan legs) are NOT shadowed/dual-executed;
 * compare shapes are secret-free projections only
 * (resolved id, channelView fields + token presence,
 * source fields + idempotency prefix, coverage dates/
 * count, store id/kind, media id page). settings.reads
 * stays deferred (write-in-read). The +18 env names are
 * reported to the packet62 coordinator for the shared
 * surfaces (append empty/OFF); surfaces still carry 456
 * in this batch.
 * Packet63-G adds the candidates/guard/scan/processor/list
 * tranche (scanner.linked-return-candidates loadLinked leg
 * only/combos.stock-guard ok-projection/stock.reconcile-
 * scan dry-run scan bundle only/stock.costing-restorable
 * no-tx quantity only/media.queue-processor load leg
 * only/blocked-entries.crud findAll list leg only), same
 * wiring — 164 companions / 492 env names, OFF, appended
 * empty/OFF to all 4 surfaces in this batch. Their write/
 * money/stock/secret/send legs (return receive/finalize,
 * combo create/update + stock movement, heal/repair
 * writes, FIFO/restore + caller-tx reads, media status
 * writes + derivative generation, block create/unblock/
 * expire) are NOT shadowed/dual-executed; compare shapes
 * are the read legs only (candidate rows, guard ok,
 * drift-scan bundle, restorable quantity, media load
 * row, blocked list rows — diffs hashed, raw values
 * never logged). settings.reads stays deferred
 * (write-in-read).
 * Packet64-G adds the probe/presence/payload/pre-read
 * tranche (job-postings.unique-slug-probe candidate
 * id probe only/inbox.internal-start-connection-
 * presence CONNECTED-WhatsApp probe only/attributes.
 * add-value-existence 404+409 id gates only/marketing.
 * disconnect-connection-presence disconnect probe
 * only/stores.bridge-config-push config payload
 * sources only/stores.distribution-bulk bulkSet
 * pre-reads only), same wiring — 170 companions /
 * 510 env names, OFF, appended empty/OFF to all 4
 * surfaces in this batch. Their write/money/stock/
 * secret/send legs (posting create/salary, operator
 * profile + conversation create/reopen, attribute
 * value create, provider revocation + token wipe/
 * deactivate/audit, bridge provider push + store
 * secrets, per-row assignment upserts) are NOT
 * shadowed/dual-executed; compare shapes are the
 * read legs only (candidate id, connection id/
 * channel/status + token presence, gate ids,
 * id/status/platformSlug + token presence, built
 * config payload, product-existence + store id/kind
 * list — diffs hashed, raw values never logged).
 * settings.reads stays deferred (write-in-read).
 * Packet65-G adds the probe/list/candidate/pre-read
 * tranche (attributes.create-name-existence 409 id
 * gate only/gateways.public-list-presence public list
 * projection only, context-less Prisma/dispatch-cancel.
 * confirm confirm-candidate row only/warehouses.
 * bin-manage update bin-row probe only/tasks.timer
 * start active-entry id probe only/import.ensure-
 * statuses existing-status list leg only), same
 * wiring — 176 companions / 528 env names, OFF,
 * appended empty/OFF to all 4 surfaces in this batch.
 * Their write/money/stock/secret/send legs (attribute
 * create+nested values, gateway writes + credential
 * values, CAS claim + timeline, bin move/delete +
 * stock guards, timer create/assign, status create-
 * missing) are NOT shadowed/dual-executed; compare
 * shapes are the read legs only (gate id, public
 * projection + pipraPayConfigured presence, candidate
 * row, bin row, active-entry id, status id/name list
 * — diffs hashed, raw values never logged).
 * settings.reads stays deferred (write-in-read).
 * Packet66-G adds the gate/presence/probe tranche
 * (attributes.update-existence update/updateValue 404
 * id gates only/smtp-settings.public-presence steady-
 * state public projection + hasPassword boolean only,
 * resolve create/migrate excluded/commissions.delete-
 * rule rule id gate only, delete cascade excluded/
 * payments.settlement-account existing-account probe
 * only, ensure create/mapping excluded/auth-settings.
 * secret presence list only, decrypt/upsert excluded/
 * storage.external-config masked config rows only,
 * secret/access values presence-only, deletes/writes
 * excluded), same wiring — 182 companions / 546 env
 * names, OFF, appended empty/OFF to all 4 surfaces in
 * this batch. Their write/money/stock/secret/send legs
 * are NOT shadowed/dual-executed; compare shapes are
 * the read legs only (gate ids, public projection +
 * hasPassword, rule id, account id/code/type/flags,
 * provider/isEnabled + credential presence booleans,
 * masked config rows — diffs hashed, raw values never
 * logged). settings.reads stays deferred (write-in-read).
 * Remaining read
 * closures stay sampled cohort-flip until their tranche;
 * money/stock writes stay readback-only, never dual-executed.
 *
 * OFF state is unchanged and zero-overhead (static data, no env
 * read, no allocation at request time). No flag is turned ON.
 */

export type ShadowCompanionMode = 'dual-read' | 'readback-only';
export type ShadowCompanionClass =
  | 'high-traffic-read'
  | 'money'
  | 'stock'
  // packet41-G: POS lookup+create write — neither money nor stock,
  // but dual-executing it would create duplicate customers, so it
  // is readback-only like money/stock (no DEC-29 gate).
  | 'pos-write';

export interface ShadowCompanion {
  key: ClosureKey;
  mode: ShadowCompanionMode;
  class: ShadowCompanionClass;
  /** Why this closure is in C1 scope; one line, no raw values. */
  rationale: string;
}

const dual = (key: ClosureKey, rationale: string): ShadowCompanion => ({
  key,
  mode: 'dual-read',
  class: 'high-traffic-read',
  rationale,
});

const write = (
  key: ClosureKey,
  cls: 'money' | 'stock' | 'pos-write',
  rationale: string,
): ShadowCompanion => ({ key, mode: 'readback-only', class: cls, rationale });

export const SHADOW_COMPANIONS: readonly ShadowCompanion[] = [
  // High-traffic reads — dual-read eligible.
  dual('departments.reads', 'first soak candidate (packet37-I pin)'),
  dual('products.reads', 'storefront/admin product lists + detail'),
  dual('orders.reads', 'order list/detail, highest admin traffic'),
  dual('orders.others-read', 'packet36 order read residue'),
  dual('inbox.reads', 'unified inbox thread/message reads'),
  dual('checkout-leads.reads', 'lead list/detail reads'),
  dual('stock.reads', 'stock levels shown on every order surface'),
  dual('inventory.reads', 'inventory list/ledger reads'),
  dual('payments.reads', 'payment list/detail reads'),
  dual('pos.reads', 'POS catalogue/session reads'),
  dual('warehouses.reads', 'stock-adjacent warehouse reads'),
  // Money writes — companions only, never dual-execute.
  write('orders.create', 'money', 'exactly-once order create, exact money'),
  write('payments.create-verify', 'money', 'payment create/verify'),
  write('refunds.create-approve', 'money', 'refund create/approve/complete'),
  write('accounting.journal-posting', 'money', 'journal posting'),
  write('pos.sale-create', 'money', 'exactly-once POS sale'),
  write('checkout-leads.convert', 'money', 'lead convert-to-order'),
  write('coupons.validate-apply', 'money', 'coupon validate/apply + usage'),
  write('purchases.create', 'money', 'purchase totals + counter mint'),
  write('customer-credit.grant-spend', 'money', 'credit grant/spend'),
  write('commissions.engine', 'money', 'commission earning/reversal'),
  // Stock writes — companions only, never dual-execute.
  write('stock.managed-operate', 'stock', 'managed stock operate'),
  write('stock.physical-operate', 'stock', 'physical stock operate'),
  write('stock.physical-reservation', 'stock', 'physical reservation'),
  write('inventory.adjust', 'stock', 'inventory adjustment'),
  write('inventory.transfer', 'stock', 'inventory transfer legs'),
  write(
    'inventory.managed-ledger',
    'stock',
    'packet37 managed ledger (mode unproven read-only: conservative)',
  ),
  write('orders.status-transition', 'stock', 'status transition + stock legs'),
  write('orders.cancel-return-stock', 'stock', 'cancel return-stock restore'),
  write('purchases.grn', 'stock', 'GRN stock-in, exactly-once'),
  write('dispatch.create', 'stock', 'dispatch create + stock leaves'),
  // POS write added packet40-D, companion prep packet41-G (at end
  // so rendered env blocks stay contiguous appends on surfaces).
  write(
    'pos.customer-lookup-create',
    'pos-write',
    'POS customer lookup+create, duplicate-create risk',
  ),
  // Packet42-G tranche: storefront catalogue reads (dual-read, wired
  // at primary read sites; public routes without tenant context stay
  // Prisma-only via shadowReadOrNull's tenant requirement).
  dual('categories.reads', 'storefront category menu/tree/list/detail'),
  dual('brands.reads', 'storefront brand list/detail (public route)'),
  dual('attributes.reads', 'attribute + values list/detail'),
  dual('tags.reads', 'tag list/facets/detail (PLP facets)'),
  dual('reviews.reads', 'public product reviews + latest + admin list'),
  dual('shipping.reads', 'shipping options + zone groups (checkout)'),
  // Packet43-G tranche: remaining public-route reads + adjuncts.
  dual('cms-pages.reads', 'public CMS pages/footer/sitemap reads'),
  dual('store-locations.reads', 'public store location list/detail'),
  dual('job-postings.reads', 'public jobs list/detail + admin list'),
  dual('landing-pages.reads', 'landing list + published/preview slug reads'),
  dual('size-charts.reads', 'size chart list/detail (PDP adjunct)'),
  dual('suppliers.reads', 'supplier list/detail (purchases adjunct)'),
  // Packet44-G tranche: customer/checkout-adjacent pure reads.
  dual(
    'customers.reads',
    'customer list + profile header (money aggregate excluded)',
  ),
  dual('addresses.reads', 'user address list/detail'),
  dual(
    'coupons.reads',
    'coupon admin list/detail/usage (validate/apply excluded)',
  ),
  dual('discounts.reads', 'discount admin list/detail (evaluate excluded)'),
  dual('combos.reads', 'combo list/detail (stock-guard excluded)'),
  dual(
    'notifications.reads',
    'notification settings/log lists (send excluded)',
  ),
  // Packet45-G tranche: admin/ops pure reads.
  dual('designations.reads', 'designation list/detail (HR adjunct)'),
  dual(
    'expense-categories.reads',
    'expense category list/detail (expense money excluded)',
  ),
  dual('access-presets.reads', 'access preset list/detail'),
  dual('campaigns.reads', 'campaign/template admin reads (send excluded)'),
  dual(
    'sales-channel.reads',
    'source platform registry + website entity reads',
  ),
  dual('tasks.reads', 'task list/detail (timer/writes excluded)'),
  // Packet46-G tranche: HR/admin pure reads (pre-identity/name
  // assembled shapes compared; identity assembly stays live-only).
  dual(
    'employees.reads',
    'employee list/detail pre-identity (salary/bank writes excluded)',
  ),
  dual(
    'activity-logs.reads',
    'activity list/actors/categories (record/flush/prune excluded)',
  ),
  dual(
    'hr-leave.reads',
    'leave type/request lists (decisions/balances-calendar excluded)',
  ),
  dual(
    'hr-shifts.reads',
    'shift preset list/detail (rotation writes/resolution excluded)',
  ),
  dual(
    'hr-attendance.reads',
    'attendance day/adjustment lists (punches/adjust/report excluded)',
  ),
  dual(
    'job-applications.reads',
    'application admin list/detail (apply/update/CV excluded)',
  ),
  // Packet47-G tranche: ops/admin pure reads (assembled shapes
  // compared; write/money legs excluded, see header).
  dual(
    'block-settings.reads',
    'block settings singleton (update/create-if-missing excluded)',
  ),
  dual('hr-schedule.reads', 'weekly-off schedule/history (set excluded)'),
  dual('shipment.reads', 'shipment list/by-order (createOrUpdate excluded)'),
  dual('media.reads', 'media list/detail (writes/ingest/remove excluded)'),
  dual('search.reads', 'global search orders/products/customers'),
  dual(
    'expenses.reads',
    'expense list/detail (journal/summary/writes excluded)',
  ),
  // Packet48-G tranche: finance/ops pure reads (assembled shapes
  // compared; money/write legs excluded, see header).
  dual('accounts.reads', 'account list/detail/chart (writes excluded)'),
  dual(
    'financial-periods.reads',
    'period list/detail (create/close/open excluded)',
  ),
  dual(
    'opening-balances.reads',
    'opening balances by period (set-balance excluded)',
  ),
  dual(
    'cod-mismatch.reads',
    'COD mismatch alerts by order (resolve/recompute excluded)',
  ),
  dual('refunds.reads', 'refund list/detail (create/approve/cancel excluded)'),
  dual('purchases.reads', 'purchase list/detail (create/GRN/stock excluded)'),
  // Packet49-G tranche: ops pure reads (assembled shapes
  // compared; write/money/stock legs excluded, see header).
  dual(
    'delivery-areas.reads',
    'district charges setting read (public route, cache excluded)',
  ),
  dual(
    'referrals.reads',
    'referral list/detail/leads (claim/convert/settings excluded)',
  ),
  dual(
    'order-sms.reads',
    'SMS settings/status/log reads (enqueue/send excluded)',
  ),
  dual(
    'dispatch.reads',
    'dispatch list/detail/flagged/metrics (create/status/stock excluded)',
  ),
  dual(
    'packing.reads',
    'packing queue/detail/locks/check (lock/scan/mark excluded)',
  ),
  dual('returns.reads', 'return list/detail (create/receive/restock excluded)'),
  // Packet50-G tranche: admin/identity/ops pure reads (assembled
  // shapes compared; write/money/stock legs excluded, see header).
  dual(
    'channel-entities.reads',
    'channel entity list (create/update/remove/day-close excluded)',
  ),
  dual(
    'scanner.reads',
    'generic scan resolve (execute/purpose handlers excluded)',
  ),
  dual(
    'dashboard.reads',
    'pending refunds/payments + activity reads (read-only module)',
  ),
  dual(
    'users.reads',
    'user list/detail pre-role (create/update/delete excluded)',
  ),
  dual(
    'feed.reads',
    'feed config/log lists (config writes/token/generation excluded)',
  ),
  dual('backup.reads', 'backup job list/detail (create/restore excluded)'),
  // Packet51-G tranche: finance/ops pure reads (assembled shapes
  // compared; write/money/stock legs excluded, see header).
  dual(
    'accounting.reads',
    'journal entry list/detail (posting/delete/reports excluded)',
  ),
  dual(
    'analytics.reads',
    'sales/marketing KPI + trend/sources aggregates (cache excluded)',
  ),
  dual(
    'customer-credit.reads',
    'credit balance/profile ledger (grant/apply excluded)',
  ),
  dual(
    'payroll.reads',
    'payslip/structure/payment reads (generate/approve/writes excluded)',
  ),
  dual(
    'security.reads',
    'auto-block stats counts (record/block/cleanup excluded)',
  ),
  dual(
    'exchange.reads',
    'settlement preview (create/settle/mint/readiness excluded)',
  ),
  // Packet52-G tranche: ops/identity pure reads (assembled shapes
  // compared; write/money/stock legs excluded, see header).
  dual(
    'cache-purge.reads',
    'cache version setting read (purge/bump/revalidate excluded)',
  ),
  dual(
    'security-dashboard.reads',
    'summary/trend aggregates (retention update excluded)',
  ),
  dual('rtn.reads', 'RTN lookup/list/detail (create/finalize stock excluded)'),
  dual(
    'tracking.reads',
    'monitoring volume/funnel/histogram/failures (dispatch excluded)',
  ),
  dual(
    'entitlements.reads',
    'orders breakdown + courier counts (enforcement excluded)',
  ),
  dual(
    'feature-flags.reads',
    'quota order count on cache miss (cache write excluded)',
  ),
  // Packet53-G tranche: HR/config pure reads (assembled shapes
  // compared; write/money/secret legs excluded, see header).
  dual('hr.reads', 'HR overview legs (staff-performance/identity excluded)'),
  dual(
    'hr-self-service.reads',
    'self profile/performance userProfile (salary/bank excluded)',
  ),
  dual(
    'pos-analytics.reads',
    'POS session resolve (order-chunk scan excluded)',
  ),
  dual(
    'gateways.reads',
    'admin masked list + overrides (credential values excluded)',
  ),
  dual(
    'system-settings.reads',
    'branding + inventory flag (secret values/writes excluded)',
  ),
  dual(
    'commissions.reads',
    'purposes + rule list pre-display (engine/writes excluded)',
  ),
  // Packet54-G tranche: courier/store/marketing/analytics/import/
  // settlement pure reads (assembled shapes compared; write/money/
  // stock/secret legs excluded, see header).
  dual(
    'courier-manager.reads',
    'default office note (booking/credentials/webhook excluded)',
  ),
  dual(
    'stores.reads',
    'distribution availability inputs (connect/sync/stock excluded)',
  ),
  dual(
    'marketing.reads',
    'funding summary rows + account id/name (post/send/secrets excluded)',
  ),
  dual(
    'business-analytics.reads',
    'unattributed order ids (rollup writes excluded)',
  ),
  dual(
    'import.reads',
    'product-import preload legs (product/order/stock writes excluded)',
  ),
  dual(
    'courier-settlement.reads',
    'invoice activity list (import/finalize/accounting excluded)',
  ),
  // Packet55-G tranche: reconciliation/catalogue/HR/tasks/
  // employees pure reads (assembled shapes compared; write/
  // money/stock legs excluded, see header).
  dual(
    'reconciliation.reads',
    'received-returns report leg, non-pinned only (apply/stock excluded)',
  ),
  dual(
    'size-charts.product-resolution',
    'product slug chart resolution (chart writes excluded)',
  ),
  dual(
    'hr-attendance.history',
    'employee attendance history rows (punches/adjust excluded)',
  ),
  dual(
    'hr-attendance.daily-overview',
    'daily overview aggregates (punches/adjust/report excluded)',
  ),
  dual(
    'tasks.reports',
    'task time-entries page (timer/writes/identity excluded)',
  ),
  dual(
    'employees.employee-existence',
    'employee id existence gate (employee/bank writes excluded)',
  ),
  // Packet56-G tranche: presence/gate pure reads (secret-free
  // projections compared; write/secret legs excluded, see header).
  dual(
    'hr-shifts.employee-existence',
    'employee id existence gate (rotation writes excluded)',
  ),
  dual(
    'feed.update-config-presence',
    'feed activation presence gate (config update/token excluded)',
  ),
  dual(
    'feed.regenerate-token-presence',
    'feed token-regenerate presence gate (token write excluded)',
  ),
  dual(
    'employees.attendance-method-gate',
    'attendance mode gate read (employee writes excluded)',
  ),
  dual(
    'hr-attendance.settings-mode',
    'attendance settings mode read (punches/adjust excluded)',
  ),
  dual(
    'gateways.payment-form-presence',
    'payment-form gateway presence list (credentials/writes excluded)',
  ),
  // Packet57-G tranche: presence/gate/balances pure reads
  // (secret-free projections compared; write/secret legs
  // excluded, see header).
  dual(
    'hr-shifts.preset-assignment-gate',
    'preset name+isActive gate (rotation writes excluded)',
  ),
  dual(
    'feed.create-config-presence',
    'feed duplicate-probe presence gate (config create/token excluded)',
  ),
  dual(
    'courier-manager.webhook-status-presence',
    'webhook secret presence list (credentials/reveal excluded)',
  ),
  dual(
    'hr-leave.balances-calendar',
    'leave balances rows (decisions/calendar writes excluded)',
  ),
  dual(
    'hr-attendance.day-state',
    'day+sessions state row (punches/adjust/report excluded)',
  ),
  dual(
    'system-settings.secret-presence',
    'masked SMTP settings map (secret values/writes excluded)',
  ),
  // Packet58-G tranche: presence/gate/report pure reads
  // (secret-free projections compared; write/secret legs
  // excluded, see header).
  dual(
    'hr-schedule.employee-existence',
    'employee id existence gate (schedule/history writes excluded)',
  ),
  dual(
    'gateways.bank-gateway-presence',
    'bank gateway id/code/hasCredentials probe (credentials excluded)',
  ),
  dual(
    'hr-shifts.rotation-resolution',
    'rotation rows resolution (rotation/assignment writes excluded)',
  ),
  dual(
    'inbox.disconnect-presence',
    'connection existence + token presence gate (disconnect write excluded)',
  ),
  dual(
    'attendance-devices.device-existence-presence',
    'device id/hasCredentials gate (mapping/ingest writes excluded)',
  ),
  dual(
    'hr-attendance.report',
    'attendance report rollup (punches/adjust writes excluded)',
  ),
  // Packet59-G tranche: presence/gate/evaluate pure reads
  // (secret-free projections compared; write/money/stock/
  // secret legs excluded, see header).
  dual(
    'hr-ledgers.employee-existence',
    'employee id existence gate (earning/deduction money excluded)',
  ),
  dual(
    'marketing.remove-connection-presence',
    'connection existence + token presence probe (disconnect/delete excluded)',
  ),
  dual('accounting.gate', 'accounting_enabled gate boolean (journal excluded)'),
  dual('stock.gate', 'inventory_enabled gate boolean (stock operate excluded)'),
  dual(
    'dispatch-cancel.evaluate',
    'live dispatch eligibility rows (courier push/apply excluded)',
  ),
  dual(
    'notifications.send-log',
    'setting enabled read leg only (log create/dispatch excluded)',
  ),
  // Packet60-G tranche: presence/settings/existence pure reads
  // (secret-free projections compared; write/money/stock/
  // secret legs excluded, see header).
  dual(
    'storage.config-presence',
    'masked storage config presence (secret value/writes excluded)',
  ),
  dual(
    'attendance-devices.sync-status-presence',
    'device sync read leg only (status writes/TCP probe excluded)',
  ),
  dual(
    'job-postings.department-designation-existence',
    'department/designation id existence gates (posting writes excluded)',
  ),
  dual(
    'auth.verify-email-token-presence',
    'live token id/email/hasToken probe (consume/central excluded)',
  ),
  dual(
    'tracking.settings-read',
    'tracking setting value read (dispatch/secret use excluded)',
  ),
  dual(
    'courier-settlement.settings',
    'raw setting value read leg only (ensure-account/finalize excluded)',
  ),
  // Packet61-G tranche: gate/presence/scan pure reads
  // (secret-free projections compared; write/money/stock/
  // secret legs excluded, see header).
  dual(
    'hr-leave.overlap-gate',
    'overlap existence boolean gate (leave create/approve excluded)',
  ),
  dual(
    'inbox.link-connection-presence',
    'connection existence + token presence probe (link update excluded)',
  ),
  dual(
    'marketing.connection-secret',
    'platform id/slug read leg only (connection writes/tokens excluded)',
  ),
  dual(
    'accounting.backfill-scan',
    'backfill candidate scan rows only (journal posters excluded)',
  ),
  dual(
    'attendance-devices.credential-presence',
    'device id/hasCredentials probe leg only (device writes excluded)',
  ),
  dual(
    'courier-manager.legacy-credential-secret',
    'masked credential list read leg only (seed/upsert/reveal excluded)',
  ),
  // Packet62-G tranche: resolution/presence/gate/coverage/
  // processor/scan pure reads (secret-free projections
  // compared; write/money/stock/secret/send legs
  // excluded, see header).
  dual(
    'employees.default-preset-resolution',
    'default preset id resolution only (employee create excluded)',
  ),
  dual(
    'inbox.connect-intent-presence',
    'existing-accounts presence probe (asserts/apps/OAuth excluded)',
  ),
  dual(
    'tracking.eligibility-gate',
    'order source-fields gate read (capture/dispatch excluded)',
  ),
  dual(
    'business-analytics.rollup-coverage',
    'coverage report dates/count leg only (rollup writes excluded)',
  ),
  dual(
    'stores.sync-processor-reads',
    'fanOut store id/kind leg only (sweep/gate/enqueue excluded)',
  ),
  dual(
    'media.queue-scans',
    'backfill UPLOADED id page leg only (enqueue/other scans excluded)',
  ),
  // Packet63-G tranche: candidates/guard/scan/processor/list
  // pure reads (read legs only compared; write/money/stock/
  // secret/send legs excluded, see header).
  dual(
    'scanner.linked-return-candidates',
    'linked return candidate load leg only (receive/finalize excluded)',
  ),
  dual(
    'combos.stock-guard',
    'combo stock-guard ok projection only (combo writes/stock excluded)',
  ),
  dual(
    'stock.reconcile-scan',
    'dry-run drift-scan bundle only (heal/repair writes excluded)',
  ),
  dual(
    'stock.costing-restorable',
    'no-tx restorable quantity only (FIFO/restore/caller-tx excluded)',
  ),
  dual(
    'media.queue-processor',
    'processor media load leg only (status writes/derivatives excluded)',
  ),
  dual(
    'blocked-entries.crud',
    'blocked list leg only (create/unblock/expire excluded)',
  ),
  // Packet64-G tranche: probe/presence/payload/pre-read
  // pure reads (read legs only compared; write/money/stock/
  // secret/send legs excluded, see header).
  dual(
    'job-postings.unique-slug-probe',
    'slug candidate id probe only (posting create/salary excluded)',
  ),
  dual(
    'inbox.internal-start-connection-presence',
    'CONNECTED WhatsApp probe only (profile/conversation writes excluded)',
  ),
  dual(
    'attributes.add-value-existence',
    'attribute/value id gates only (value create excluded)',
  ),
  dual(
    'marketing.disconnect-connection-presence',
    'disconnect existence probe only (revoke/wipe/audit excluded)',
  ),
  dual(
    'stores.bridge-config-push',
    'config payload sources only (provider push/secrets excluded)',
  ),
  dual(
    'stores.distribution-bulk',
    'bulkSet pre-reads only (per-row assignment writes excluded)',
  ),
  // Packet65-G tranche: probe/list/candidate/pre-read
  // pure reads (read legs only compared; write/money/
  // stock/secret/send legs excluded, see header).
  dual(
    'attributes.create-name-existence',
    'create name 409 id gate only (create+nested values excluded)',
  ),
  dual(
    'gateways.public-list-presence',
    'public list projection only (gateway writes/credentials excluded)',
  ),
  dual(
    'dispatch-cancel.confirm',
    'confirm candidate row only (CAS claim/timeline excluded)',
  ),
  dual(
    'warehouses.bin-manage',
    'update bin-row probe only (bin move/delete/stock guards excluded)',
  ),
  dual(
    'tasks.timer',
    'start active-entry id probe only (timer create/assign excluded)',
  ),
  dual(
    'import.ensure-statuses',
    'existing status id/name list only (create-missing excluded)',
  ),
  // Packet66-G tranche: gate/presence/probe pure reads
  // (read legs only compared; write/money/stock/secret/
  // send legs excluded, see header).
  dual(
    'attributes.update-existence',
    'update/updateValue 404 id gates only (update legs excluded)',
  ),
  dual(
    'smtp-settings.public-presence',
    'steady-state public projection only (resolve create/migrate excluded)',
  ),
  dual(
    'commissions.delete-rule',
    'rule id existence gate only (delete cascade excluded)',
  ),
  dual(
    'payments.settlement-account',
    'existing account probe only (ensure create/mapping excluded)',
  ),
  dual(
    'auth-settings.secret',
    'provider presence list only (decrypt/upsert excluded)',
  ),
  dual(
    'storage.external-config',
    'masked config rows only (secret values/deletes/writes excluded)',
  ),
];

const BY_KEY: ReadonlyMap<string, ShadowCompanion> = new Map(
  SHADOW_COMPANIONS.map((c) => [c.key, c]),
);

export function shadowCompanionFor(key: string): ShadowCompanion | undefined {
  return BY_KEY.get(key);
}

/**
 * Call-site guard for runRead() wiring: only manifest dual-read
 * closures may pass a Drizzle thunk. A money/stock write key (or a
 * key outside C1 scope) throws before anything runs — dual-executing
 * a write is the one shadow failure that moves real money/stock.
 */
export function assertDualReadEligible(key: string): ShadowCompanion {
  const companion = BY_KEY.get(key);
  if (!companion) {
    throw new Error(
      `Closure "${key}" has no shadow companion (outside C1 ` +
        'money/stock + high-traffic scope); sampled comparison only.',
    );
  }
  if (companion.mode !== 'dual-read') {
    throw new Error(
      `Closure "${key}" is ${companion.class} write, readback-only: ` +
        'never dual-execute it in shadow; soak via staging cohort ' +
        'flip + sampled read-back comparison.',
    );
  }
  return companion;
}

/** The 3 companion env names for one closure, in surface order. */
export function shadowCompanionEnvNames(key: string): readonly string[] {
  return [
    shadowOverrideEnvName(key),
    shadowCohortEnvName(key),
    shadowSampleRateEnvName(key),
  ];
}

/** All companion env names, manifest order, no duplicates by construction. */
export function allShadowCompanionEnvNames(): readonly string[] {
  return SHADOW_COMPANIONS.flatMap((c) => shadowCompanionEnvNames(c.key));
}

/**
 * Renderers for the shared env surfaces (applied packet39-C; tests
 * pin the surfaces to these renderers exactly). Every default is
 * empty (= OFF / unset); no behaviour change until an operator sets
 * values on staging under the DEC-27 runbook.
 */

/** docker-compose.yml tenant-api environment lines (6-space indent). */
export function renderComposeCompanions(): string {
  return allShadowCompanionEnvNames()
    .map((name) => `      ${name}: \${${name}:-}`)
    .join('\n');
}

/** .env.example + apps/backend/.env.example lines. */
export function renderEnvExampleCompanions(): string {
  return allShadowCompanionEnvNames()
    .map((name) => `${name}=`)
    .join('\n');
}

export interface PortainerEnvEntry {
  default: string;
  label: string;
  name: string;
}

/** portainer/portainer-stack.json env entries (empty default = OFF). */
export function renderPortainerCompanions(): PortainerEnvEntry[] {
  const entries: PortainerEnvEntry[] = [];
  for (const c of SHADOW_COMPANIONS) {
    const [override, cohort, sample] = shadowCompanionEnvNames(c.key);
    const mode =
      c.mode === 'dual-read'
        ? 'dual-read shadow'
        : `${c.class} write, readback-only, never dual-execute`;
    entries.push(
      {
        default: '',
        label: `Shadow override for ${c.key} (${mode}; true/false, empty = DRIZZLE_SHADOW_CLOSURES list decides, packet38)`,
        name: override,
      },
      {
        default: '',
        label: `Shadow tenant-cohort allowlist for ${c.key} (comma-separated tenant UUIDs; empty/* = all tenants, packet38)`,
        name: cohort,
      },
      {
        default: '',
        label: `Shadow sample rate 0..1 for ${c.key} (empty = global DRIZZLE_SHADOW_SAMPLE_RATE, packet38)`,
        name: sample,
      },
    );
  }
  return entries;
}
