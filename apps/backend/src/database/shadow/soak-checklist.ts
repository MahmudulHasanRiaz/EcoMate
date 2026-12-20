import {
  CLOSURE_REGISTRY,
  closureCohortEnvName,
  closureOverrideEnvName,
  type ClosureDefinition,
  type ClosureKey,
} from '../flags/closure-flags.registry';
import {
  shadowCompanionFor,
  shadowCompanionEnvNames,
  type ShadowCompanion,
} from './shadow-companions';
import {
  DEC27_SOAK_THRESHOLDS,
  resolveSoakThresholds,
  type SoakThresholdSet,
} from './soak-verdict';

/**
 * Per-closure DEC-27 soak checklist generation (packet40-G prep).
 *
 * Turns CUTOVER-GATES-CHECKLIST.md Track C (C-P1..C-G8) into an
 * executable, per-closure artifact: classification (dual-read /
 * readback-only / cohort-flip sampled), tailored gates (money/stock
 * DEC-29, public-route tenant-context, high-traffic concurrency),
 * exact env names, frozen thresholds, and the §7 evidence packet.
 * Pure generation — reads the registry + companion manifest only,
 * touches no env, enables nothing. Every generated checklist states
 * flag OFF until Boss gates the staging soak.
 */

export type SoakMode = 'dual-read' | 'readback-only' | 'cohort-flip-sampled';

/**
 * Dual-read call sites actually wired today: departments.reads
 * (packet39-C) + the other 10 manifest dual-read closures wired
 * packet40-B at 18 safe public read sites via shadowReadOrNull().
 * Packet41-G fixes the stale packet40-G pin (only departments,
 * false C-P8/blockers for the other 10). Packet42-G wires the
 * 6-closure storefront catalogue tranche (categories/brands/
 * attributes/tags/reviews/shipping), packet43-G the public-route
 * tranche, packet44-G the customer/checkout-adjacent tranche
 * (customers/addresses/coupons/discounts/combos/notifications),
 * packet45-G the admin/ops tranche (designations/
 * expense-categories/access-presets/campaigns/sales-channel/tasks),
 * packet46-G the HR/admin tranche (employees/activity-logs/
 * hr-leave/hr-shifts/hr-attendance/job-applications), packet47-G
 * the ops/admin tranche (block-settings/hr-schedule/shipment/
 * media/search/expenses), packet48-G the finance/ops tranche
 * (accounts/financial-periods/opening-balances/cod-mismatch/
 * refunds/purchases), packet49-G the ops tranche
 * (delivery-areas/referrals/order-sms/dispatch/packing/returns),
 * packet50-G the admin/identity/ops tranche (channel-entities/
 * scanner/dashboard/users/feed/backup), packet51-G the
 * finance/ops tranche (accounting/analytics/customer-credit/
 * payroll/security/exchange), packet52-G the ops/identity
 * tranche (cache-purge/security-dashboard/rtn/tracking/
 * entitlements/feature-flags), packet53-G the HR/config
 * tranche (hr/hr-self-service/pos-analytics/gateways/
 * system-settings/commissions), packet54-G the courier/store/
 * marketing/analytics/import/settlement tranche
 * (courier-manager/stores/marketing/business-analytics/import/
 * courier-settlement), packet55-G the reconciliation/catalogue/
 * HR/tasks/employees tranche (reconciliation.reads/
 * size-charts.product-resolution/hr-attendance.history/
 * hr-attendance.daily-overview/tasks.reports/
 * employees.employee-existence), packet56-G the presence/gate
 * tranche (hr-shifts.employee-existence/feed.update-config-
 * presence/feed.regenerate-token-presence/employees.
 * attendance-method-gate/hr-attendance.settings-mode/gateways.
 * payment-form-presence), packet57-G the presence/gate/
 * balances tranche (hr-shifts.preset-assignment-gate/feed.
 * create-config-presence/courier-manager.webhook-status-
 * presence/hr-leave.balances-calendar/hr-attendance.day-state/
 * system-settings.secret-presence), packet58-G the presence/
 * gate/report tranche (hr-schedule.employee-existence/
 * gateways.bank-gateway-presence/hr-shifts.rotation-resolution/
 * inbox.disconnect-presence/attendance-devices.device-
 * existence-presence/hr-attendance.report), packet59-G the
 * presence/gate/evaluate tranche (hr-ledgers.employee-
 * existence/marketing.remove-connection-presence/accounting.
 * gate/stock.gate/dispatch-cancel.evaluate/notifications.
 * send-log), packet60-G the presence/settings/existence
 * tranche (storage.config-presence/attendance-devices.
 * sync-status-presence/job-postings.department-designation-
 * existence/auth.verify-email-token-presence/tracking.
 * settings-read/courier-settlement.settings), packet61-G
 * the gate/presence/scan tranche (hr-leave.overlap-gate/
 * inbox.link-connection-presence/marketing.connection-
 * secret/accounting.backfill-scan/attendance-devices.
 * credential-presence/courier-manager.legacy-credential-
 * secret), packet62-G the resolution/presence/gate/
 * coverage/processor/scan tranche (employees.default-
 * preset-resolution/inbox.connect-intent-presence/
 * tracking.eligibility-gate/business-analytics.rollup-
 * coverage/stores.sync-processor-reads/media.queue-
 * scans), packet63-G the candidates/guard/scan/
 * processor/list tranche (scanner.linked-return-
 * candidates/combos.stock-guard/stock.reconcile-scan/
 * stock.costing-restorable/media.queue-processor/
 * blocked-entries.crud), packet64-G the probe/presence/
 * payload/pre-read tranche (job-postings.unique-slug-
 * probe/inbox.internal-start-connection-presence/
 * attributes.add-value-existence/marketing.disconnect-
 * connection-presence/stores.bridge-config-push/
 * stores.distribution-bulk), packet65-G the probe/
 * list/candidate/pre-read tranche (attributes.create-
 * name-existence/gateways.public-list-presence/
 * dispatch-cancel.confirm/warehouses.bin-manage/
 * tasks.timer/import.ensure-statuses), packet66-G
 * the gate/presence/probe tranche (attributes.update-
 * existence/smtp-settings.public-presence/commissions.
 * delete-rule/payments.settlement-account/auth-
 * settings.secret/storage.external-config).
 * Pinned by census test
 * against shadowReadOrNull/runRead keys in the source tree.
 */
export const WIRED_DUAL_READ_KEYS: readonly ClosureKey[] = [
  'departments.reads',
  'products.reads',
  'orders.reads',
  'orders.others-read',
  'inbox.reads',
  'checkout-leads.reads',
  'stock.reads',
  'inventory.reads',
  'payments.reads',
  'pos.reads',
  'warehouses.reads',
  'categories.reads',
  'brands.reads',
  'attributes.reads',
  'tags.reads',
  'reviews.reads',
  'shipping.reads',
  'cms-pages.reads',
  'store-locations.reads',
  'job-postings.reads',
  'landing-pages.reads',
  'size-charts.reads',
  'suppliers.reads',
  'customers.reads',
  'addresses.reads',
  'coupons.reads',
  'discounts.reads',
  'combos.reads',
  'notifications.reads',
  'designations.reads',
  'expense-categories.reads',
  'access-presets.reads',
  'campaigns.reads',
  'sales-channel.reads',
  'tasks.reads',
  'employees.reads',
  'activity-logs.reads',
  'hr-leave.reads',
  'hr-shifts.reads',
  'hr-attendance.reads',
  'job-applications.reads',
  'block-settings.reads',
  'hr-schedule.reads',
  'shipment.reads',
  'media.reads',
  'search.reads',
  'expenses.reads',
  'accounts.reads',
  'financial-periods.reads',
  'opening-balances.reads',
  'cod-mismatch.reads',
  'refunds.reads',
  'purchases.reads',
  'delivery-areas.reads',
  'referrals.reads',
  'order-sms.reads',
  'dispatch.reads',
  'packing.reads',
  'returns.reads',
  'channel-entities.reads',
  'scanner.reads',
  'dashboard.reads',
  'users.reads',
  'feed.reads',
  'backup.reads',
  'accounting.reads',
  'analytics.reads',
  'customer-credit.reads',
  'payroll.reads',
  'security.reads',
  'exchange.reads',
  'cache-purge.reads',
  'security-dashboard.reads',
  'rtn.reads',
  'tracking.reads',
  'entitlements.reads',
  'feature-flags.reads',
  'hr.reads',
  'hr-self-service.reads',
  'pos-analytics.reads',
  'gateways.reads',
  'system-settings.reads',
  'commissions.reads',
  'courier-manager.reads',
  'stores.reads',
  'marketing.reads',
  'business-analytics.reads',
  'import.reads',
  'courier-settlement.reads',
  'reconciliation.reads',
  'size-charts.product-resolution',
  'hr-attendance.history',
  'hr-attendance.daily-overview',
  'tasks.reports',
  'employees.employee-existence',
  'hr-shifts.employee-existence',
  'feed.update-config-presence',
  'feed.regenerate-token-presence',
  'employees.attendance-method-gate',
  'hr-attendance.settings-mode',
  'gateways.payment-form-presence',
  'hr-shifts.preset-assignment-gate',
  'feed.create-config-presence',
  'courier-manager.webhook-status-presence',
  'hr-leave.balances-calendar',
  'hr-attendance.day-state',
  'system-settings.secret-presence',
  'hr-schedule.employee-existence',
  'gateways.bank-gateway-presence',
  'hr-shifts.rotation-resolution',
  'inbox.disconnect-presence',
  'attendance-devices.device-existence-presence',
  'hr-attendance.report',
  'hr-ledgers.employee-existence',
  'marketing.remove-connection-presence',
  'accounting.gate',
  'stock.gate',
  'dispatch-cancel.evaluate',
  'notifications.send-log',
  'storage.config-presence',
  'attendance-devices.sync-status-presence',
  'job-postings.department-designation-existence',
  'auth.verify-email-token-presence',
  'tracking.settings-read',
  'courier-settlement.settings',
  'hr-leave.overlap-gate',
  'inbox.link-connection-presence',
  'marketing.connection-secret',
  'accounting.backfill-scan',
  'attendance-devices.credential-presence',
  'courier-manager.legacy-credential-secret',
  'employees.default-preset-resolution',
  'inbox.connect-intent-presence',
  'tracking.eligibility-gate',
  'business-analytics.rollup-coverage',
  'stores.sync-processor-reads',
  'media.queue-scans',
  'scanner.linked-return-candidates',
  'combos.stock-guard',
  'stock.reconcile-scan',
  'stock.costing-restorable',
  'media.queue-processor',
  'blocked-entries.crud',
  'job-postings.unique-slug-probe',
  'inbox.internal-start-connection-presence',
  'attributes.add-value-existence',
  'marketing.disconnect-connection-presence',
  'stores.bridge-config-push',
  'stores.distribution-bulk',
  'attributes.create-name-existence',
  'gateways.public-list-presence',
  'dispatch-cancel.confirm',
  'warehouses.bin-manage',
  'tasks.timer',
  'import.ensure-statuses',
  'attributes.update-existence',
  'smtp-settings.public-presence',
  'commissions.delete-rule',
  'payments.settlement-account',
  'auth-settings.secret',
  'storage.external-config',
];

export interface PublicRouteClosure {
  key: ClosureKey;
  module: string;
  /** @Public() routes served by this read closure (controller-verified). */
  publicRoutes: readonly string[];
  serviceFile: string;
  controllerFile: string;
}

/**
 * C-P2 public-route class named in CUTOVER-GATES: brands / cms-pages /
 * store-locations / job-postings / landing-pages. These reads serve
 * unauthenticated storefront traffic; tenant identity comes from host
 * resolution (TenantMiddleware), not a token. Selection shape in all
 * five services: cohort configured + no tenant context = Prisma
 * (safe); globally enabled + no tenant context = isClosureEnabled
 * true, then requireTenantId() throws (pinned in tests). Therefore
 * these closures are cohort-only until either host-context presence
 * is staging-proven for every public route or a context-less guard
 * lands — widening to global before that breaks public traffic.
 */
export const PUBLIC_ROUTE_CLOSURES: readonly PublicRouteClosure[] = [
  {
    key: 'brands.reads',
    module: 'brands',
    publicRoutes: ['GET /brands', 'GET /brands/:id'],
    serviceFile: 'apps/backend/src/brands/brands.service.ts',
    controllerFile: 'apps/backend/src/brands/brands.controller.ts',
  },
  {
    key: 'cms-pages.reads',
    module: 'cms-pages',
    publicRoutes: [
      'GET /cms-pages/public',
      'GET /cms-pages/footer',
      'GET /cms-pages/slug/:slug',
    ],
    serviceFile: 'apps/backend/src/cms-pages/cms-pages.service.ts',
    controllerFile: 'apps/backend/src/cms-pages/cms-pages.controller.ts',
  },
  {
    key: 'store-locations.reads',
    module: 'store-locations',
    publicRoutes: ['GET /store-locations', 'GET /store-locations/:id'],
    serviceFile: 'apps/backend/src/store-locations/store-locations.service.ts',
    controllerFile:
      'apps/backend/src/store-locations/store-locations.controller.ts',
  },
  {
    key: 'job-postings.reads',
    module: 'job-postings',
    publicRoutes: ['GET /jobs', 'GET /jobs/:slug'],
    serviceFile: 'apps/backend/src/job-postings/job-postings.service.ts',
    controllerFile: 'apps/backend/src/job-postings/job-postings.controller.ts',
  },
  {
    key: 'landing-pages.reads',
    module: 'landing-pages',
    publicRoutes: [
      'GET /landing-pages/published/:slug',
      'GET /landing-pages/preview/:slug (internal-gated)',
    ],
    serviceFile: 'apps/backend/src/landing-pages/landing-pages.service.ts',
    controllerFile:
      'apps/backend/src/landing-pages/landing-pages.controller.ts',
  },
];

const PUBLIC_BY_KEY: ReadonlyMap<string, PublicRouteClosure> = new Map(
  PUBLIC_ROUTE_CLOSURES.map((p) => [p.key, p]),
);

export function publicRouteClosureFor(
  key: string,
): PublicRouteClosure | undefined {
  return PUBLIC_BY_KEY.get(key);
}

export interface SoakChecklistGate {
  id: string;
  text: string;
}

export interface SoakChecklist {
  key: ClosureKey;
  description: string;
  owner: string;
  packetId?: string;
  requires: readonly string[];
  mode: SoakMode;
  companion?: ShadowCompanion;
  publicRoute?: PublicRouteClosure;
  /** True only for dual-read keys with a live runRead() call site. */
  shadowWired: boolean;
  thresholds: SoakThresholdSet;
  /** Exact env names an operator would set on staging (all OFF today). */
  env: {
    closureOverride: string;
    closureCohort: string;
    shadowCompanions: readonly string[];
  };
  preconditions: readonly SoakChecklistGate[];
  soakSteps: readonly SoakChecklistGate[];
  /** Flip blockers that must clear before cohort widening. */
  blockers: readonly string[];
}

export interface BuildSoakChecklistOptions {
  thresholds?: Partial<SoakThresholdSet>;
}

export function buildSoakChecklist(
  key: ClosureKey,
  options: BuildSoakChecklistOptions = {},
): SoakChecklist {
  const definition = (
    CLOSURE_REGISTRY as Readonly<Record<string, ClosureDefinition>>
  )[key];
  if (!definition) {
    throw new Error(
      `Unknown closure "${key}"; soak checklist generation only covers ` +
        'registered closures (closure-flags.registry.ts).',
    );
  }
  const companion = shadowCompanionFor(key);
  const publicRoute = publicRouteClosureFor(key);
  const mode: SoakMode = companion ? companion.mode : 'cohort-flip-sampled';
  const shadowWired = WIRED_DUAL_READ_KEYS.includes(key);
  const moneyOrStock =
    companion?.class === 'money' || companion?.class === 'stock';

  const preconditions: SoakChecklistGate[] = [
    {
      id: 'C-P1',
      text: 'Closure packet Boss-approved as code (approval != flip).',
    },
    {
      id: 'C-P2',
      text: publicRoute
        ? 'Golden green on packet head (zero-diff + isolation) INCLUDING ' +
          `public-route tenant-context proof for ${publicRoute.publicRoutes.join(', ')}: ` +
          'host-resolved tenant context present on staging for every ' +
          'route, wrong-tenant slug/id returns 404/empty, context-less ' +
          'caller behaviour recorded (cohort = Prisma; global = throws).'
        : 'Golden green on packet head (zero-diff + isolation).',
    },
    {
      id: 'C-P3',
      text:
        'Staging catalog proof (read-only): ENABLE+FORCE RLS, ' +
        'tenant_isolation policy, guard trigger, runtime role ' +
        'NOBYPASSRLS non-owner.',
    },
    {
      id: 'C-P4',
      text:
        `Env companions present on staging stack and OFF: ` +
        `DRIZZLE_DATABASE_ENABLED, DRIZZLE_CLOSURES, ` +
        `${closureOverrideEnvName(key)}, ${closureCohortEnvName(key)}` +
        (companion
          ? `, shadow ${shadowCompanionEnvNames(key).join(', ')}.`
          : ' (no shadow companions: outside C1 scope, sampled comparison).'),
    },
  ];
  if (moneyOrStock) {
    preconditions.push({
      id: 'C-P5',
      text:
        'Money/stock: DEC-29 full scan PASS + composite-FK applied ' +
        'on that DB before any flip (Track B); never dual-execute ' +
        'this write in shadow — readback comparison only.',
    });
  }
  if (companion?.class === 'high-traffic-read') {
    preconditions.push({
      id: 'C-P6',
      text:
        'Track P EXPLAIN/profile for flipped queries; per-tenant ' +
        'concurrency cap sized (DEC-12); shadow concurrency cap + ' +
        'sample rate set so dropped-ratio gate can pass at peak.',
    });
  }
  preconditions.push({
    id: 'C-P7',
    text:
      'Flip-time pinned divergences for this closure adjudicated by ' +
      'Boss (from its packet report) and copied into the evidence packet.',
  });
  if (mode === 'dual-read' && !shadowWired) {
    preconditions.push({
      id: 'C-P8-wiring',
      text:
        'Shadow call site NOT wired yet: add runRead() dual-read ' +
        '(departments.reads pattern, Prisma live truth, tenant ' +
        'context required) or record sampled-comparison-only soak ' +
        'as the Boss-accepted C1 route for this closure.',
    });
  }

  const soakSteps: SoakChecklistGate[] =
    mode === 'dual-read'
      ? [
          {
            id: 'C-G1',
            text:
              'Shadow ONE closure for ONE staging test tenant: ' +
              `DRIZZLE_SHADOW_ENABLED=true, ${shadowCompanionEnvNames(key)[0]}=true, ` +
              `${shadowCompanionEnvNames(key)[1]}=<test-tenant-uuid>; ` +
              'closure flag itself stays OFF (Prisma live truth). ' +
              'Never batch closures.',
          },
          {
            id: 'C-G2',
            text:
              'Collect >= minShadowRuns dual-runs covering list pages, ' +
              'filter variants, detail hit/miss/wrong-tenant (404); ' +
              'canonical JSON zero-diff (hashed diff log only).',
          },
        ]
      : mode === 'readback-only'
        ? [
            {
              id: 'C-G1',
              text:
                'Cohort-flip ONE staging test tenant ' +
                `(DRIZZLE_DATABASE_ENABLED=true, ${closureOverrideEnvName(key)}=1, ` +
                `${closureCohortEnvName(key)}=<test-tenant-uuid>); write ` +
                'executes exactly once on the live path; compare via ' +
                'runReadback() sampled read-back only.',
            },
            {
              id: 'C-G2',
              text:
                'Sampled read-back zero-diff incl. money strings / ' +
                'stock legs where applicable; exactly-once evidence ' +
                '(no duplicate journal/stock/order/customer rows) ' +
                'in the packet.',
            },
          ]
        : [
            {
              id: 'C-G1',
              text:
                'Cohort-flip ONE staging test tenant ' +
                `(DRIZZLE_DATABASE_ENABLED=true, ${closureOverrideEnvName(key)}=1, ` +
                `${closureCohortEnvName(key)}=<test-tenant-uuid>); ` +
                'sampled canonical comparison vs Prisma path, same ' +
                'tenant/data. Never batch closures.',
            },
            {
              id: 'C-G2',
              text:
                'Sampled comparison: all list pages + filter variants, ' +
                'detail hit/miss/wrong-tenant (404), write ' +
                'existence-check behaviour; canonical JSON zero-diff.',
            },
          ];
  soakSteps.push(
    {
      id: 'C-G3',
      text:
        'Isolation negatives: tenant A cannot read/write tenant B ' +
        'rows by id; lists never contain B rows; context-less ' +
        'callers stay Prisma where the closure design says so.',
    },
    {
      id: 'C-G4',
      text:
        'Error surface: Drizzle error surfaces; silent Prisma ' +
        'fallback on error = FAIL.',
    },
    {
      id: 'C-G5',
      text:
        'Rollback drill: flag off + redeploy, behaviour returns to ' +
        'Prisma, no data change; time it and record.',
    },
    {
      id: 'C-G6',
      text:
        'Widen cohort stepwise (test tenant -> staging tenants -> ' +
        'all staging) covering peak-shaped traffic or synthetic ' +
        'replay; evaluateSoakVerdict() must return pass (zero diff, ' +
        'error <= baseline, p95 not worse, no truncation/kill/' +
        'excess drops); pool snapshot vs T1-CONNECTION-BUDGET; ' +
        'boot audit line shows exactly the intended cohort.',
    },
    {
      id: 'C-G7',
      text:
        'DEC-25 stop: any tenant-leak or diff evidence -> flag off ' +
        'immediately, pause flip, report to Boss.',
    },
    {
      id: 'C-G8',
      text:
        'Evidence packet complete (renderSoakChecklistMarkdown ' +
        'template) before any flip request; no packet = no flip.',
    },
  );

  const blockers: string[] = [];
  if (publicRoute) {
    blockers.push(
      'Public-route cohort-only: do NOT widen to global (no cohort) ' +
        'until host tenant-context presence is staging-proven for ' +
        'every @Public route or a context-less guard lands — global ' +
        'enable + no context throws requireTenantId() today.',
    );
  }
  if (mode === 'dual-read' && !shadowWired) {
    blockers.push(
      'Automated shadow not wired for this closure yet (companions ' +
        'only); soak is sampled comparison until runRead() lands.',
    );
  }
  if (moneyOrStock) {
    blockers.push(
      'Money/stock flip waits on Track B (DEC-29 scan PASS + ' +
        'composite-FK) and, for production, Track A backup drill.',
    );
  }

  return {
    key,
    description: definition.description,
    owner: definition.owner,
    packetId: definition.packetId,
    requires: definition.requires ?? [],
    mode,
    companion,
    publicRoute,
    shadowWired,
    thresholds: resolveSoakThresholds(options.thresholds),
    env: {
      closureOverride: closureOverrideEnvName(key),
      closureCohort: closureCohortEnvName(key),
      shadowCompanions: companion ? shadowCompanionEnvNames(key) : [],
    },
    preconditions,
    soakSteps,
    blockers,
  };
}

export function buildAllSoakChecklists(
  options: BuildSoakChecklistOptions = {},
): readonly SoakChecklist[] {
  return (Object.keys(CLOSURE_REGISTRY) as ClosureKey[]).map((key) =>
    buildSoakChecklist(key, options),
  );
}

export interface RenderSoakChecklistOptions {
  /** Branch head SHA verified via PAT API; recorded, never invented. */
  headSha?: string;
  environment?: 'staging' | 'production';
}

/** Deterministic markdown: checklist + CUTOVER-GATES §7 evidence packet. */
export function renderSoakChecklistMarkdown(
  checklist: SoakChecklist,
  options: RenderSoakChecklistOptions = {},
): string {
  const t = checklist.thresholds;
  const lines: string[] = [
    `# DEC-27 soak checklist — ${checklist.key}`,
    '',
    `Mode: ${checklist.mode}` +
      (checklist.companion
        ? ` (${checklist.companion.class}; ${checklist.companion.rationale})`
        : ' (outside C1 shadow scope)') +
      `; shadow wired: ${checklist.shadowWired ? 'yes' : 'no'}` +
      (checklist.publicRoute
        ? `; public routes: ${checklist.publicRoute.publicRoutes.join(', ')}`
        : ''),
    `Owner: ${checklist.owner}` +
      (checklist.packetId ? `; packet: ${checklist.packetId}` : '') +
      (checklist.requires.length
        ? `; requires: ${checklist.requires.join(', ')}`
        : ''),
    '',
    'Flag state today: OFF (fail-to-Prisma). This checklist ' +
      'authorises nothing; staging soak needs its own Boss go.',
    '',
    '## Thresholds (frozen before soak; amend only before start)',
    '',
    `- minShadowRuns: ${t.minShadowRuns}`,
    `- maxErrorRateExcess: ${t.maxErrorRateExcess} (DEC-27: no increase)`,
    `- maxP95ExcessRatio: ${t.maxP95ExcessRatio}, maxP95ExcessMs: ${t.maxP95ExcessMs} (DEC-27: p95 not worse)`,
    `- maxTruncatedCompares: ${t.maxTruncatedCompares}`,
    `- maxDroppedRatio: ${t.maxDroppedRatio} (proposed prep gate)`,
    `- zero diff: required at any sample size (DEC-25/27)`,
    '',
    '## Preconditions',
    '',
    ...checklist.preconditions.map((g) => `- [ ] ${g.id} ${g.text}`),
    '',
    '## Shadow / soak steps',
    '',
    ...checklist.soakSteps.map((g) => `- [ ] ${g.id} ${g.text}`),
  ];
  if (checklist.blockers.length) {
    lines.push(
      '',
      '## Blockers before widening',
      '',
      ...checklist.blockers.map((b) => `- ${b}`),
    );
  }
  lines.push(
    '',
    '## Evidence packet (attach to every gate claim)',
    '',
    '```',
    `Gate:            C-G6 ${checklist.key}`,
    `Environment:     ${options.environment ?? '<staging|production, never inferred>'}`,
    `Head SHA:        ${options.headSha ?? '<branch SHA verified via PAT API>'}`,
    'Env diff:        <exact keys changed, values OFF/ON, no secret values>',
    'Commands run:    <exact commands, exit codes>',
    'Output:          <log path / verdict lines verbatim>',
    'Baseline vs now: <error rate, p95, pool, dropped ratio — measured>',
    'Rollback:        <drill time + result>',
    'Divergences:     <pinned list + Boss adjudication, or "none">',
    'Claim:           <exactly what this proves — and what it does not>',
    '```',
    '',
  );
  return lines.join('\n');
}

export { DEC27_SOAK_THRESHOLDS };
