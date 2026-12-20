/**
 * Platform closure-flag registry (PLATFORM-INFRA-DESIGN §6, D3/D4).
 *
 * Per-app copy of the backend shape with the PLATFORM_DRIZZLE_* env
 * prefix, so a backend closure name and a platform closure name can
 * never collide in the shared compose/portainer env. No tenant-cohort
 * dimension: platform has no tenant cohort, a flip is all-operators
 * after staging soak.
 *
 * One flag per conversion unit — the tx/call closure, never per-file
 * or per-query. Adding a closure = one entry here + its env
 * pass-throughs (PLATFORM_DRIZZLE_CLOSURE_<KEY>, and the key in
 * PLATFORM_DRIZZLE_CLOSURES) in docker-compose.yml, .env.example,
 * apps/platform-api/.env.example and portainer/portainer-stack.json,
 * in the same change (change-completeness). Deleting a closure's
 * Prisma path (L3) removes its entry, flag check and env
 * pass-throughs together.
 *
 * Drift-check counts platform closures separately — never merged into
 * the backend number (design §6).
 */
export interface ClosureDefinition {
  /** Named owner of the flip decision. */
  owner: string;
  /** Conversion packet that owns this closure, once cut. */
  packetId?: string;
  /** What the closure covers; reads/writes split only at closure grain. */
  description: string;
  /** Closures that must also be enabled for this one to take effect. */
  requires?: readonly string[];
  /** Expiry: tied to L3 Prisma-path deletion for this closure. */
  expiry: string;
}

/**
 * Known platform closures. Keys are `<module>.<closure>` lower-case
 * dot paths; the env override name derives mechanically
 * (leads.reads -> PLATFORM_DRIZZLE_CLOSURE_LEADS_READS). Unknown keys
 * never enable anything: throw in dev/test, warn + fail-to-Prisma in
 * production.
 */
export const PLATFORM_CLOSURE_REGISTRY = {
  'leads.reads': {
    owner: 'drizzle-migration',
    description:
      'Leads module read closures (list/detail/assignees/export rows) ' +
      'served by Drizzle instead of Prisma (platform pilot, design §9.2).',
    expiry: 'Remove with the leads Prisma read path at L3.',
  },
  'tenants.reads': {
    owner: 'drizzle-migration',
    description:
      'Tenants module read closures (list/detail/summary/lifecycle+impersonation pre-reads) served by Drizzle instead of Prisma (platform P2).',
    expiry: 'Remove with the tenants Prisma read path at L3.',
  },
  'plans.reads': {
    owner: 'drizzle-migration',
    description:
      'Plans module read closures (list/detail/version/rate reads) served by Drizzle instead of Prisma (platform P2).',
    expiry: 'Remove with the plans Prisma read path at L3.',
  },
  'billing.reads': {
    owner: 'drizzle-migration',
    description:
      'Billing module read closures (console list/detail/summary + read-only decision inputs; money writes stay Prisma) served by Drizzle instead of Prisma (platform P2).',
    expiry: 'Remove with the billing Prisma read path at L3.',
  },
  'blog.reads': {
    owner: 'drizzle-migration',
    description:
      'Blog module read closures (admin + public post/category/tag reads) served by Drizzle instead of Prisma (platform P2).',
    expiry: 'Remove with the blog Prisma read path at L3.',
  },
  'landing-content.reads': {
    owner: 'drizzle-migration',
    description:
      'Landing-content module read closures (admin/public/legal/health/revision reads) served by Drizzle instead of Prisma (platform P2).',
    expiry: 'Remove with the landing-content Prisma read path at L3.',
  },
  'case-studies.reads': {
    owner: 'drizzle-migration',
    description:
      'Case-studies module read closures (admin + public reads) served by Drizzle instead of Prisma (platform P2).',
    expiry: 'Remove with the case-studies Prisma read path at L3.',
  },
  'client-reviews.reads': {
    owner: 'drizzle-migration',
    description:
      'Client-reviews module read closures (admin + public reads) served by Drizzle instead of Prisma (platform P2).',
    expiry: 'Remove with the client-reviews Prisma read path at L3.',
  },
  'domains.reads': {
    owner: 'drizzle-migration',
    description:
      'Domains module read closures (console + edge/TLS/probe/internal/poll reads; verificationToken never selected) served by Drizzle instead of Prisma (platform P2).',
    expiry: 'Remove with the domains Prisma read path at L3.',
  },
  'features.reads': {
    owner: 'drizzle-migration',
    description:
      'Features module read closures (catalog/detail/plan-version reads) served by Drizzle instead of Prisma (platform P2).',
    expiry: 'Remove with the features Prisma read path at L3.',
  },
  'pricing.reads': {
    owner: 'drizzle-migration',
    description:
      'Pricing module read closures (add-ons/rate-card/commercial-config/pricing/purchases reads) served by Drizzle instead of Prisma (platform P2).',
    expiry: 'Remove with the pricing Prisma read path at L3.',
  },
  'users.reads': {
    owner: 'drizzle-migration',
    description:
      'users module read closures served by Drizzle instead of Prisma (platform P3; writes/money/secrets pinned).',
    expiry: 'Remove with the users Prisma read path at L3.',
  },
  'audit.reads': {
    owner: 'drizzle-migration',
    description:
      'audit module read closures served by Drizzle instead of Prisma (platform P3; writes/money/secrets pinned).',
    expiry: 'Remove with the audit Prisma read path at L3.',
  },
  'search.reads': {
    owner: 'drizzle-migration',
    description:
      'search module read closures served by Drizzle instead of Prisma (platform P3; writes/money/secrets pinned).',
    expiry: 'Remove with the search Prisma read path at L3.',
  },
  'media.reads': {
    owner: 'drizzle-migration',
    description:
      'media module read closures served by Drizzle instead of Prisma (platform P3; writes/money/secrets pinned).',
    expiry: 'Remove with the media Prisma read path at L3.',
  },
  'usage.reads': {
    owner: 'drizzle-migration',
    description:
      'usage module read closures served by Drizzle instead of Prisma (platform P3; writes/money/secrets pinned).',
    expiry: 'Remove with the usage Prisma read path at L3.',
  },
  'metrics.reads': {
    owner: 'drizzle-migration',
    description:
      'metrics module read closures served by Drizzle instead of Prisma (platform P3; writes/money/secrets pinned).',
    expiry: 'Remove with the metrics Prisma read path at L3.',
  },
  'retention.reads': {
    owner: 'drizzle-migration',
    description:
      'retention module read closures served by Drizzle instead of Prisma (platform P3; writes/money/secrets pinned).',
    expiry: 'Remove with the retention Prisma read path at L3.',
  },
  'plan-change-requests.reads': {
    owner: 'drizzle-migration',
    description:
      'plan-change-requests module read closures served by Drizzle instead of Prisma (platform P3; writes/money/secrets pinned).',
    expiry: 'Remove with the plan-change-requests Prisma read path at L3.',
  },
  'external-stores.reads': {
    owner: 'drizzle-migration',
    description:
      'external-stores module read closures served by Drizzle instead of Prisma (platform P3; writes/money/secrets pinned).',
    expiry: 'Remove with the external-stores Prisma read path at L3.',
  },
  'internal.reads': {
    owner: 'drizzle-migration',
    description:
      'internal module read closures served by Drizzle instead of Prisma (platform P3; writes/money/secrets pinned).',
    expiry: 'Remove with the internal Prisma read path at L3.',
  },
  'ad-dispatch.reads': {
    owner: 'drizzle-migration',
    description:
      'ad-dispatch module read closures served by Drizzle instead of Prisma (platform P3; writes/money/secrets pinned).',
    expiry: 'Remove with the ad-dispatch Prisma read path at L3.',
  },
  'settings.reads': {
    owner: 'drizzle-migration',
    description:
      'settings module read closures served by Drizzle instead of Prisma (platform P3; writes/money/secrets pinned).',
    expiry: 'Remove with the settings Prisma read path at L3.',
  },
  'config.reads': {
    owner: 'drizzle-migration',
    description:
      'config module read closures served by Drizzle instead of Prisma (platform P3; writes/money/secrets pinned).',
    expiry: 'Remove with the config Prisma read path at L3.',
  },
  'email-balance.reads': {
    owner: 'drizzle-migration',
    description:
      'email-balance module read closures served by Drizzle instead of Prisma (platform P3; writes/money/secrets pinned).',
    expiry: 'Remove with the email-balance Prisma read path at L3.',
  },
  'sms-balance.reads': {
    owner: 'drizzle-migration',
    description:
      'sms-balance module read closures served by Drizzle instead of Prisma (platform P3; writes/money/secrets pinned).',
    expiry: 'Remove with the sms-balance Prisma read path at L3.',
  },
  'blog.writes': {
    owner: 'drizzle-migration',
    description:
      'Blog write closures (post/category/tag create/update/delete, audit in-tx) served by Drizzle instead of Prisma (platform P4; flag OFF, money/secrets pinned).',
    expiry: 'Remove with the blog Prisma write path at L3.',
  },
  'case-studies.writes': {
    owner: 'drizzle-migration',
    description:
      'Case-studies write closures (create/update/delete, audit in-tx) served by Drizzle instead of Prisma (platform P4; flag OFF, money/secrets pinned).',
    expiry: 'Remove with the case-studies Prisma write path at L3.',
  },
  'client-reviews.writes': {
    owner: 'drizzle-migration',
    description:
      'Client-reviews write closures (create/update/delete, audit in-tx) served by Drizzle instead of Prisma (platform P4; flag OFF, money/secrets pinned).',
    expiry: 'Remove with the client-reviews Prisma write path at L3.',
  },
  'landing.writes': {
    owner: 'drizzle-migration',
    description:
      'Landing-content write closures (draft/publish/revision, audit in-tx) served by Drizzle instead of Prisma (platform P4; flag OFF, money/secrets pinned).',
    expiry: 'Remove with the landing Prisma write path at L3.',
  },
  'media.writes': {
    owner: 'drizzle-migration',
    description:
      'Media safe DB write closures (storage settings/folders/assets metadata; external storage pinned, audit in-tx) served by Drizzle instead of Prisma (platform P4; flag OFF, money/secrets pinned).',
    expiry: 'Remove with the media Prisma write path at L3.',
  },
  'external-stores.writes': {
    owner: 'drizzle-migration',
    description:
      'External-stores claim/release/status writes (system identity, audit in-tx; sync/forceUnbind pinned) served by Drizzle instead of Prisma (platform P4; flag OFF, money/secrets pinned).',
    expiry: 'Remove with the external-stores Prisma write path at L3.',
  },
  'domains.writes': {
    owner: 'drizzle-migration',
    description:
      'Domains write closures (console/internal domain mutations; verificationToken never selected, audit in-tx) served by Drizzle instead of Prisma (platform P4; flag OFF, money/secrets pinned).',
    expiry: 'Remove with the domains Prisma write path at L3.',
  },
  'features.writes': {
    owner: 'drizzle-migration',
    description:
      'Features write closures (catalog mutations, audit in-tx) served by Drizzle instead of Prisma (platform P4; flag OFF, money/secrets pinned).',
    expiry: 'Remove with the features Prisma write path at L3.',
  },
  'settings.writes': {
    owner: 'drizzle-migration',
    description:
      'Settings write closure (allowlisted non-secret keys only, audit in-tx; secret keys pinned) served by Drizzle instead of Prisma (platform P4; flag OFF, money/secrets pinned).',
    expiry: 'Remove with the settings Prisma write path at L3.',
  },
  'config.writes': {
    owner: 'drizzle-migration',
    description:
      'Domain-config write closure (PlatformSetting.domains upsert, audit in-tx) served by Drizzle instead of Prisma (platform P4; flag OFF, money/secrets pinned).',
    expiry: 'Remove with the config Prisma write path at L3.',
  },
  'plans.writes': {
    owner: 'drizzle-migration',
    description:
      'Plans non-money write closures (metadata/set-default; price/money writes pinned, audit in-tx) served by Drizzle instead of Prisma (platform P4; flag OFF, money/secrets pinned).',
    expiry: 'Remove with the plans Prisma write path at L3.',
  },
  'plan-change-requests.writes': {
    owner: 'drizzle-migration',
    description:
      'Plan-change-requests safe writes (create insert + reject claim; approval/money pinned, audit in-tx) served by Drizzle instead of Prisma (platform P4; flag OFF, money/secrets pinned).',
    expiry: 'Remove with the plan-change-requests Prisma write path at L3.',
  },
  'billing.writes': {
    owner: 'drizzle-migration',
    description:
      'billing.writes harder-write safe subset dual-path, audit in-tx (platform P5; flag OFF, money-posting/secrets/exactly-once pinned).',
    expiry: 'Remove with the billing.writes Prisma write path at L3.',
  },
  'tenants.writes': {
    owner: 'drizzle-migration',
    description:
      'tenants.writes harder-write safe subset dual-path, audit in-tx (platform P5; flag OFF, money-posting/secrets/exactly-once pinned).',
    expiry: 'Remove with the tenants.writes Prisma write path at L3.',
  },
  'pricing.writes': {
    owner: 'drizzle-migration',
    description:
      'pricing.writes harder-write safe subset dual-path, audit in-tx (platform P5; flag OFF, money-posting/secrets/exactly-once pinned).',
    expiry: 'Remove with the pricing.writes Prisma write path at L3.',
  },
  'pricing-config.writes': {
    owner: 'drizzle-migration',
    description:
      'pricing-config.writes harder-write safe subset dual-path, audit in-tx (platform P5; flag OFF, money-posting/secrets/exactly-once pinned).',
    expiry: 'Remove with the pricing-config.writes Prisma write path at L3.',
  },
  'usage.writes': {
    owner: 'drizzle-migration',
    description:
      'usage.writes harder-write safe subset dual-path, audit in-tx (platform P5; flag OFF, money-posting/secrets/exactly-once pinned).',
    expiry: 'Remove with the usage.writes Prisma write path at L3.',
  },
  'users.writes': {
    owner: 'drizzle-migration',
    description:
      'users.writes harder-write safe subset dual-path, audit in-tx (platform P5; flag OFF, money-posting/secrets/exactly-once pinned).',
    expiry: 'Remove with the users.writes Prisma write path at L3.',
  },
  'auth.writes': {
    owner: 'drizzle-migration',
    description:
      'auth.writes harder-write safe subset dual-path, audit in-tx (platform P5; flag OFF, money-posting/secrets/exactly-once pinned).',
    expiry: 'Remove with the auth.writes Prisma write path at L3.',
  },
  'jobs.writes': {
    owner: 'drizzle-migration',
    description:
      'jobs.writes harder-write safe subset dual-path, audit in-tx (platform P5; flag OFF, money-posting/secrets/exactly-once pinned).',
    expiry: 'Remove with the jobs.writes Prisma write path at L3.',
  },
  'internal.writes': {
    owner: 'drizzle-migration',
    description:
      'internal.writes harder-write safe subset dual-path, audit in-tx (platform P5; flag OFF, money-posting/secrets/exactly-once pinned).',
    expiry: 'Remove with the internal.writes Prisma write path at L3.',
  },
  'ad-dispatch.writes': {
    owner: 'drizzle-migration',
    description:
      'ad-dispatch.writes harder-write safe subset dual-path, audit in-tx (platform P5; flag OFF, money-posting/secrets/exactly-once pinned).',
    expiry: 'Remove with the ad-dispatch.writes Prisma write path at L3.',
  },
  'leads.public-capture': {
    owner: 'drizzle-migration',
    description:
      'leads.public-capture harder-write safe subset dual-path, audit in-tx (platform P5; flag OFF, money-posting/secrets/exactly-once pinned).',
    expiry: 'Remove with the leads.public-capture Prisma write path at L3.',
  },
  'leads.writes': {
    owner: 'drizzle-migration',
    packetId: 'packet40',
    description:
      'leads write closures (force-open/status/assign/follow-up/notes/convert claim-guarded audit in-tx; claim/heartbeat/release/request audit-null parity via PLATFORM_AUDIT_NULL_PURPOSES, holder change audits) served by Drizzle instead of Prisma (packet40-E/41-E; flag OFF claim-soak gate, flip Boss/coordinator-gated).',
    expiry: 'Remove with the leads Prisma write path at L3.',
  },
  'billing.money': {
    owner: 'drizzle-migration',
    description:
      'billing money safe subset (deposit/refund approve mint, open credit, trusted enable/month-end, standalone settleInvoice packet42-E / applyOpenCredit packet43-E / applyPaidDeposit packet44-E / recordRedemption packet45-E whole-ops gated audit) dual-path, audit in-tx (platform P6; flag OFF).',
    expiry: 'Remove with the billing.money Prisma path at L3.',
  },
  'pricing.money': {
    owner: 'drizzle-migration',
    description:
      'pricing money safe subset (add-on next-period/confirm/detach, purchase cancel) dual-path, audit in-tx (platform P6; flag OFF, paid-effects/secrets/exactly-once pinned).',
    expiry: 'Remove with the pricing.money Prisma path at L3.',
  },
  'pricing-config.money': {
    owner: 'drizzle-migration',
    description:
      'pricing-config money (rate-card publish/activateDue) dual-path, audit in-tx (platform P6; flag OFF, paid-effects/secrets/exactly-once pinned).',
    expiry: 'Remove with the pricing-config.money Prisma path at L3.',
  },
  'usage.balances': {
    owner: 'drizzle-migration',
    description:
      'usage balances snapshot writes (daily/held, exact 4dp) dual-path, audit in-tx (platform P6; flag OFF, paid-effects/secrets/exactly-once pinned).',
    expiry: 'Remove with the usage.balances Prisma path at L3.',
  },
  'email-balance.money': {
    owner: 'drizzle-migration',
    description:
      'email-balance money-posting (grant/consume/create+credit top-up/adjust/expire/reconcile/ensure) dual-path, audit in-tx (platform P7; flag OFF, relay external/secrets pinned).',
    expiry: 'Remove with the email-balance.money Prisma path at L3.',
  },
  'sms-balance.money': {
    owner: 'drizzle-migration',
    description:
      'sms-balance money-posting (grant/consume/refund/create+credit top-up/adjust/expire/reconcile/availability) dual-path, audit in-tx (platform P7; flag OFF, relay external/secrets pinned).',
    expiry: 'Remove with the sms-balance.money Prisma path at L3.',
  },
  'plan-change-requests.money': {
    owner: 'drizzle-migration',
    description:
      'plan-change-requests money legs (create/approvePayment/amountDue, exact bignumber) dual-path, audit in-tx (platform P8; flag OFF, apply pinned on tenants changePlan tx form).',
    expiry: 'Remove with the plan-change-requests.money Prisma path at L3.',
  },
  'tenants.provisioning': {
    owner: 'drizzle-migration',
    description:
      'tenants provisioning/lifecycle safe subset (softDelete/restore, signup+provisioning sweeps/claim/fail/retry) dual-path, audit in-tx (platform P6; flag OFF, paid-effects/secrets/exactly-once pinned).',
    expiry: 'Remove with the tenants.provisioning Prisma path at L3.',
  },
  'jobs.reads': {
    owner: 'drizzle-migration',
    description:
      'jobs scan/decision read closures (billing-job + TLS + email-expiry scans, dedupe/invoice guards, exact mid-cycle credit; system identity, secrets never selected) served by Drizzle instead of Prisma (platform P9; flag OFF).',
    expiry: 'Remove with the jobs Prisma read path at L3.',
  },
  'jobs.sweeps': {
    owner: 'drizzle-migration',
    description:
      'jobs sweep write closures (subscription/tenant transitions, period rolls, reminder once-only claims, audit in-tx; system identity) served by Drizzle instead of Prisma (platform P9; flag OFF, delegated module legs pinned).',
    expiry: 'Remove with the jobs Prisma sweep path at L3.',
  },
  'tenants.money': {
    owner: 'drizzle-migration',
    description:
      'tenants money whole-op (changePlan PlatformTx form: proration credit, plan/subscription switch, plan + metered close-out invoices, coupon redemption, exact bignumber, audit in-tx) dual-path (platform P9; flag OFF, external usage fetch prepared pre-tx).',
    expiry: 'Remove with the tenants.money Prisma path at L3.',
  },
  'signup.reads': {
    owner: 'drizzle-migration',
    description:
      'signup public-read closures (subdomain availability, assertAvailable, status, retry decision read; public-capture identity, secret hashes never selected) served by Drizzle instead of Prisma (platform P10-B; flag OFF, create/verify/resend pinned).',
    expiry: 'Remove with the signup Prisma read path at L3.',
  },
  'auth.reads': {
    owner: 'drizzle-migration',
    description:
      'auth self-read closures (me/MFA-status/backup-marker, secrets never selected) served by Drizzle instead of Prisma (platform P10-C; flag OFF, secret/session legs pinned).',
    expiry: 'Remove with the auth Prisma read path at L3.',
  },
  'tenants.lifecycle': {
    owner: 'drizzle-migration',
    description:
      'tenants lifecycle status whole-op PlatformTx form (updateStatus tenant + subscription follow-transition, audit in-tx; operator or SYSTEM job identity) dual-path (platform P10-D; flag OFF, mail/refresh post-commit).',
    expiry: 'Remove with the tenants.lifecycle Prisma path at L3.',
  },
  'plans.public-reads': {
    owner: 'drizzle-migration',
    description:
      'plans public catalogue reads (public plans + add-ons; SYSTEM-only public identity) served by Drizzle instead of Prisma (platform P10-D; flag OFF).',
    expiry: 'Remove with the plans public Prisma read path at L3.',
  },
  'audit.export': {
    owner: 'drizzle-migration',
    description:
      'audit bulk export rows (SUPERADMIN/BILLING, audited export row in-tx) served by Drizzle instead of Prisma (platform P10-D; flag OFF).',
    expiry: 'Remove with the audit export Prisma path at L3.',
  },
  'auth.identity': {
    owner: 'drizzle-migration',
    description:
      'auth guard identity reads (platform/central/mfa-pending guards; system identity minted after JWT/central verification, role/status from DB, secrets never selected) served by Drizzle instead of Prisma (platform P12-D; flag OFF, secret/session legs pinned).',
    expiry: 'Remove with the auth guard Prisma identity path at L3.',
  },
  'auth.login': {
    owner: 'drizzle-migration',
    description:
      'auth login secret legs (credential read, failed/success counters, lockout, refresh insert; strict auth.credential.read/auth.login.write purposes, audit in-tx, secrets never logged) dual-path (platform P12-A; flag OFF).',
    expiry: 'Remove with the auth.login Prisma path at L3.',
  },
  'auth.session': {
    owner: 'drizzle-migration',
    description:
      'auth session secret legs (refresh rotate exactly-once, logout, central local revoke; tokenHash WHERE-bind only, audit in-tx) dual-path (platform P12-A; flag OFF).',
    expiry: 'Remove with the auth.session Prisma path at L3.',
  },
  'auth.password': {
    owner: 'drizzle-migration',
    description:
      'auth password secret legs (self changePassword + central dual-write; operator=self in SQL, audit in-tx) dual-path (platform P12-A; flag OFF).',
    expiry: 'Remove with the auth.password Prisma path at L3.',
  },
  'auth.mfa.secrets': {
    owner: 'drizzle-migration',
    description:
      'auth MFA secret legs (setup/verify/recovery-consume/regenerate/disable; exactly-once consume, audit in-tx) dual-path (platform P12-B; flag OFF).',
    expiry: 'Remove with the auth.mfa.secrets Prisma path at L3.',
  },
  'users.secrets': {
    owner: 'drizzle-migration',
    description:
      'users secret legs (create/resetPassword/resetMfa/invite/acceptInvite; exactly-once accept, audit in-tx) dual-path (platform P12-B; flag OFF).',
    expiry: 'Remove with the users.secrets Prisma path at L3.',
  },
  'signup.secret': {
    owner: 'drizzle-migration',
    description:
      'signup secret legs (create/verify-claim/resend rotation; exactly-once, audit in-tx) dual-path (platform P12-C; flag OFF).',
    expiry: 'Remove with the signup.secret Prisma path at L3.',
  },
  'provisioning.secret': {
    owner: 'drizzle-migration',
    description:
      'provisioning secret legs (signup hash bootstrap read, repairOwner safe legs; audit in-tx) dual-path (platform P12-C; flag OFF).',
    expiry: 'Remove with the provisioning.secret Prisma path at L3.',
  },
  'settings.secret': {
    owner: 'drizzle-migration',
    description:
      'settings secret-key branch + own-tracking apiSecret (strict settings.secret purposes, presence-only audit) dual-path (platform P12-C; flag OFF).',
    expiry: 'Remove with the settings.secret Prisma path at L3.',
  },
  'domains.secret': {
    owner: 'drizzle-migration',
    description:
      'domains token rows/verify/addDomain (token wire-shape only, never logged/audited, audit in-tx) dual-path (platform P12-C; flag OFF).',
    expiry: 'Remove with the domains.secret Prisma path at L3.',
  },
  'console-inbox.writes': {
    owner: 'drizzle-migration',
    description:
      'console-inbox system-tenant ensure exactly-once whole-op, audit in-tx (platform P12-C; flag OFF).',
    expiry: 'Remove with the console-inbox.writes Prisma path at L3.',
  },
  'audit.writes': {
    owner: 'drizzle-migration',
    packetId: 'packet33',
    description:
      'standalone audit writer closure (packet33, descriptor-as-row in own tx, gated actorId override, fail-open record contract preserved; flag OFF) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the audit.writes Prisma path at L3.',
  },
} as const satisfies Record<string, ClosureDefinition>;

/** Backend-shape alias for mechanical parity with the backend facade. */
export const CLOSURE_REGISTRY = PLATFORM_CLOSURE_REGISTRY;

export type PlatformClosureKey = keyof typeof PLATFORM_CLOSURE_REGISTRY;
export type ClosureKey = PlatformClosureKey;

/** `<segment>.<segment>[.<segment>...]`, lower-case, hyphen allowed. */
export const CLOSURE_KEY_PATTERN =
  /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;

/** leads.reads -> PLATFORM_DRIZZLE_CLOSURE_LEADS_READS */
export function closureOverrideEnvName(key: string): string {
  return `PLATFORM_DRIZZLE_CLOSURE_${key
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')}`;
}
