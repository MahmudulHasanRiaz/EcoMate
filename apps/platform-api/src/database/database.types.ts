import type { SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

/**
 * Context types for the platform Drizzle facade (PLATFORM-INFRA-DESIGN
 * §2/§3, decisions D2/D8).
 *
 * There is exactly one entry point — `withPlatform(ctx, fn)` — and no
 * bare `db`/pool handle in application code. Contexts are branded and
 * minted only by context.ts from validated identity; the tx handle is
 * a branded facade hiding `$client`/pool that throws StaleTxError once
 * its transaction ends.
 *
 * No tenant dimension: the platform DB has no tenant_id/RLS today, so
 * the tx-local GUCs the facade sets are defence-in-depth + future
 * policy hooks, NOT isolation proof (design §1). Until the §7 role
 * split lands, converted code runs on the existing runtime URL
 * (superuser posture today) — explicit predicates, purpose/role checks
 * and golden negatives are the mitigation, stated plainly.
 */

/**
 * Allowlisted purposes (D8: enum, never free text). Adding a purpose
 * is a reviewed change in the closure packet that needs it.
 * Naming: `<module>.<action-class>`; export is separate because bulk
 * PII must be distinguishable in audit from ordinary reads.
 */
export const PLATFORM_PURPOSES = [
  'leads.read',
  'leads.write',
  'leads.export',
  'leads.public-capture',
  'tenants.read',
  'plans.read',
  'billing.read',
  'blog.read',
  'landing-content.read',
  'case-studies.read',
  'client-reviews.read',
  'domains.read',
  'features.read',
  'pricing.read',
  'users.read',
  'audit.read',
  'search.read',
  'media.read',
  'usage.read',
  'metrics.read',
  'retention.read',
  'plan-change-requests.read',
  'external-stores.read',
  'internal.read',
  'ad-dispatch.read',
  'settings.read',
  'config.read',
  'email-balance.read',
  'sms-balance.read',
  'blog.write',
  'case-studies.write',
  'client-reviews.write',
  'landing.write',
  'media.write',
  'external-stores.write',
  'domains.write',
  'features.write',
  'settings.write',
  'config.write',
  'plans.write',
  'plan-change-requests.write',
  'billing.write',
  'tenants.write',
  'pricing.write',
  'pricing-config.write',
  'usage.write',
  'users.write',
  'auth.write',
  'jobs.write',
  'internal.write',
  'ad-dispatch.write',
  'billing.money',
  'pricing.money',
  'pricing-config.money',
  'usage.balances',
  'email-balance.money',
  'sms-balance.money',
  'tenants.provisioning.write',
  'plan-change-requests.money',
  'signup.write',
  'provisioning.write',
  'jobs.read',
  'tenants.money',
  'signup.public-capture',
  'auth.read',
  'tenants.lifecycle.write',
  'plans.public-read',
  'audit.export',
  // P12-D secret purposes (P10-C design, Boss approved): one strict
  // purpose per secret operation class, never a generic auth/secret
  // purpose. System-only where the design says so (roles [] +
  // PLATFORM_PURPOSE_SYSTEM_JOBS exact job); operator secret writes
  // carry exactly the operator set the Prisma leg already gates.
  'auth.identity.read',
  'auth.credential.read',
  'auth.login.write',
  'auth.session.write',
  'auth.password.write',
  'auth.mfa.secret.write',
  'users.password.write',
  'users.mfa.write',
  'users.create.write',
  'users.invite.write',
  'users.invite.accept',
  'signup.secret.write',
  'provisioning.secret.read',
  'provisioning.secret.write',
  'settings.secret.read',
  'settings.secret.write',
  'domains.secret.read',
  'domains.secret.write',
  'console-inbox.write',
  // Packet27 residue purposes: system-only exact jobs.
  'auth.mfa.challenge.read',
  'tenants.public-read',
  // Packet33-C standalone audit writer: system-only exact job
  // 'audit-record', gated actor override (see below).
  'audit.write',
] as const;

export type PlatformPurpose = (typeof PLATFORM_PURPOSES)[number];

/** PlatformUserRole enum values (prisma/schema.prisma). */
export const PLATFORM_ROLES = [
  'SUPERADMIN',
  'BILLING',
  'SUPPORT',
  'READONLY',
] as const;

export type PlatformRole = (typeof PLATFORM_ROLES)[number];

/**
 * Purpose -> operator roles allowed to mint it (design §2). The guard
 * (ConsoleAuthModeGuard/RolesGuard) stays the primary gate; this table
 * is defence-in-depth that catches a service called from the wrong
 * controller. `leads.public-capture` has NO operator roles: it is
 * minted only by mintPublicCaptureContext (design §3).
 */
/** Operator roles allowed to mint ordinary platform read purposes. */
export const PLATFORM_READ_ROLES: readonly PlatformRole[] = [
  'SUPERADMIN',
  'BILLING',
  'SUPPORT',
];

export const PLATFORM_PURPOSE_ROLES: Readonly<
  Record<PlatformPurpose, readonly PlatformRole[]>
> = {
  'leads.read': ['SUPERADMIN', 'BILLING', 'SUPPORT'],
  'leads.write': ['SUPERADMIN', 'BILLING', 'SUPPORT'],
  'leads.export': ['SUPERADMIN', 'BILLING'],
  'leads.public-capture': [],
  'tenants.read': PLATFORM_READ_ROLES,
  'plans.read': PLATFORM_READ_ROLES,
  'billing.read': PLATFORM_READ_ROLES,
  'blog.read': PLATFORM_READ_ROLES,
  'landing-content.read': PLATFORM_READ_ROLES,
  'case-studies.read': PLATFORM_READ_ROLES,
  'client-reviews.read': PLATFORM_READ_ROLES,
  'domains.read': PLATFORM_READ_ROLES,
  'features.read': PLATFORM_READ_ROLES,
  'pricing.read': PLATFORM_READ_ROLES,
  'users.read': ['SUPERADMIN'],
  'audit.read': PLATFORM_READ_ROLES,
  'search.read': PLATFORM_READ_ROLES,
  'media.read': PLATFORM_READ_ROLES,
  'usage.read': PLATFORM_READ_ROLES,
  'metrics.read': PLATFORM_READ_ROLES,
  'retention.read': PLATFORM_READ_ROLES,
  'plan-change-requests.read': PLATFORM_READ_ROLES,
  'external-stores.read': PLATFORM_READ_ROLES,
  'internal.read': PLATFORM_READ_ROLES,
  'ad-dispatch.read': PLATFORM_READ_ROLES,
  'settings.read': PLATFORM_READ_ROLES,
  'config.read': PLATFORM_READ_ROLES,
  'email-balance.read': PLATFORM_READ_ROLES,
  'sms-balance.read': PLATFORM_READ_ROLES,
  'blog.write': ['SUPERADMIN', 'BILLING'],
  'case-studies.write': ['SUPERADMIN', 'BILLING'],
  'client-reviews.write': ['SUPERADMIN', 'BILLING'],
  'landing.write': ['SUPERADMIN', 'BILLING'],
  'media.write': ['SUPERADMIN', 'BILLING'],
  'external-stores.write': ['SUPERADMIN'],
  'domains.write': ['SUPERADMIN', 'BILLING', 'SUPPORT'],
  'features.write': ['SUPERADMIN', 'BILLING'],
  'settings.write': ['SUPERADMIN'],
  'config.write': ['SUPERADMIN'],
  'plans.write': ['SUPERADMIN', 'BILLING'],
  'plan-change-requests.write': ['SUPERADMIN', 'BILLING'],
  'billing.write': ['SUPERADMIN', 'BILLING', 'SUPPORT'],
  'tenants.write': ['SUPERADMIN', 'BILLING'],
  'pricing.write': ['SUPERADMIN', 'BILLING'],
  'pricing-config.write': ['SUPERADMIN'],
  'usage.write': ['SUPERADMIN', 'BILLING'],
  'users.write': ['SUPERADMIN'],
  'auth.write': ['SUPERADMIN', 'BILLING', 'SUPPORT', 'READONLY'],
  'jobs.write': [],
  'internal.write': [],
  'ad-dispatch.write': ['SUPERADMIN', 'BILLING', 'SUPPORT'],
  'billing.money': ['SUPERADMIN', 'BILLING', 'SUPPORT'],
  'pricing.money': ['SUPERADMIN', 'BILLING'],
  'pricing-config.money': ['SUPERADMIN'],
  'usage.balances': ['SUPERADMIN', 'BILLING'],
  'email-balance.money': ['SUPERADMIN', 'BILLING'],
  'sms-balance.money': ['SUPERADMIN', 'BILLING'],
  'tenants.provisioning.write': ['SUPERADMIN', 'SUPPORT'],
  'plan-change-requests.money': ['SUPERADMIN', 'BILLING'],
  'signup.write': [],
  'provisioning.write': [],
  // System-only (hourly tick / operator trigger already guarded).
  'jobs.read': [],
  'tenants.money': ['SUPERADMIN', 'BILLING'],
  // Public-capture only (mintPublicCaptureContext), like leads.
  'signup.public-capture': [],
  // Own-profile self-read for every role (same set as auth.write).
  'auth.read': ['SUPERADMIN', 'BILLING', 'SUPPORT', 'READONLY'],
  // updateStatus controller roles; SYSTEM job identity for sweeps.
  'tenants.lifecycle.write': ['SUPERADMIN', 'BILLING', 'SUPPORT'],
  // SYSTEM-only public catalogue identity, no operator roles.
  'plans.public-read': [],
  // Bulk PII export: SUPERADMIN/BILLING only (leads.export rule).
  'audit.export': ['SUPERADMIN', 'BILLING'],
  // P12-D secret purposes: [] = system-only (exact job allowlist
  // below); self-service secret writes allow every operator role
  // with operator=self enforced in SQL vs the operator GUC at flip.
  'auth.identity.read': [],
  'auth.credential.read': [],
  'auth.login.write': [],
  'auth.session.write': [],
  'auth.password.write': ['SUPERADMIN', 'BILLING', 'SUPPORT', 'READONLY'],
  'auth.mfa.secret.write': ['SUPERADMIN', 'BILLING', 'SUPPORT', 'READONLY'],
  'users.password.write': ['SUPERADMIN'],
  'users.mfa.write': ['SUPERADMIN'],
  'users.create.write': ['SUPERADMIN'],
  'users.invite.write': ['SUPERADMIN'],
  'users.invite.accept': [],
  'signup.secret.write': [],
  'provisioning.secret.read': [],
  'provisioning.secret.write': [],
  'settings.secret.read': ['SUPERADMIN'],
  'settings.secret.write': ['SUPERADMIN'],
  'domains.secret.read': [],
  'domains.secret.write': ['SUPERADMIN', 'BILLING', 'SUPPORT'],
  'console-inbox.write': [],
  'auth.mfa.challenge.read': [],
  'tenants.public-read': [],
  'audit.write': [],
};

/**
 * P12-D secret purposes (P10-C design): the only purposes whose
 * closures may select/bind secret material (passwordHash, encrypted
 * MFA secrets, tokenHash as WHERE-bind only, setting secret values,
 * domain verificationToken, signup/provisioning passwordHash) and
 * the only purposes allowed a gated audit actorId override (see
 * PlatformAuditDescriptor.actorId). Every other purpose must keep
 * secrets unselected/unbound — golden grant shape in
 * database/platform-secret-role.sql.md is the DB-side mirror.
 */
export const PLATFORM_SECRET_PURPOSES: ReadonlySet<PlatformPurpose> =
  new Set<PlatformPurpose>([
    'auth.identity.read',
    'auth.credential.read',
    'auth.login.write',
    'auth.session.write',
    'auth.password.write',
    'auth.mfa.secret.write',
    'users.password.write',
    'users.mfa.write',
    'users.create.write',
    'users.invite.write',
    'users.invite.accept',
    'signup.secret.write',
    'provisioning.secret.read',
    'provisioning.secret.write',
    'settings.secret.read',
    'settings.secret.write',
    'domains.secret.read',
    'domains.secret.write',
    'auth.mfa.challenge.read',
  ]);

/**
 * Packet33-C: purposes allowed the gated audit actorId override
 * OUTSIDE the secret purposes (facade assertAuditActorOverride,
 * system identity + UUID still required). Only 'audit.write':
 * the standalone AuditService writer records the original actor
 * (PLATFORM + actorId parity with the Prisma writer). Secret
 * purposes keep their own override via PLATFORM_SECRET_PURPOSES.
 */
export const PLATFORM_AUDIT_ACTOR_OVERRIDE_PURPOSES: ReadonlySet<PlatformPurpose> =
  new Set<PlatformPurpose>(['audit.write']);

/**
 * Packet41-E: purposes allowed an explicit audit-null write
 * (`audit: null`, or a resolver returning null). D1 stays the
 * default — every write/money tx requires a descriptor — and
 * this set is the ONLY exception, deliberately narrow: operator
 * identity + operationClass 'write' only (never 'money', never
 * system/public-capture), purpose enumerated here. Only
 * 'leads.write': the Prisma claim legs (re-claim/heartbeat/
 * release/claim-request) write no AuditLog row by design
 * (heartbeat ~30s must never spam AuditLog), so audit parity
 * is no row; an actual holder change still returns a real
 * descriptor. Adding a purpose here is a Boss/coordinator D1
 * decision, not a caller choice. Flag OFF (leads.writes) means
 * no live behaviour change until flip + claim soak (D5/D6).
 */
export const PLATFORM_AUDIT_NULL_PURPOSES: ReadonlySet<PlatformPurpose> =
  new Set<PlatformPurpose>(['leads.write']);

/**
 * Purpose -> exact system job names allowed to mint it (P12-D,
 * fail-closed). Before this table any system job could mint any
 * non-public-capture purpose; now a system mint whose job is not
 * listed verbatim for the purpose throws at mint time, before
 * checkout. Empty list = system identity may NEVER mint the purpose
 * (operator-only or public-capture-only). No wildcards/prefixes:
 * composed job names (`billing.read:<fn>`) are enumerated exactly.
 * Every purpose MUST have an entry — adding a purpose without
 * deciding its system jobs is a compile error, by design.
 *
 * Existing entries are the P12-D census of every production
 * mintSystemContext caller (direct + helper-passed job literals).
 * Golden/spec stand-in job names are deliberately NOT listed (no
 * test backdoor in the production table); golden helpers must mint
 * with a production job name for their purpose.
 * Secret purposes list only their design jobs — a secret purpose
 * minted by any other job (incl. another secret job) fails closed.
 */
export const PLATFORM_PURPOSE_SYSTEM_JOBS: Readonly<
  Record<PlatformPurpose, readonly string[]>
> = {
  'leads.read': [],
  'leads.write': [],
  'leads.export': [],
  'leads.public-capture': [],
  'tenants.read': ['tenant-purge-sweep', 'change-plan-prepare', 'tenant-export'],
  'plans.read': [],
  'billing.read': [
    'billing.quote-expire-list',
    'billing.read:coupons',
    'billing.read:creditNotes',
    'billing.read:depositsForConsole',
    'billing.read:depositsForTenant',
    'billing.read:getTrustedStatus',
    'billing.read:invoiceBalance',
    'billing.read:invoiceDetail',
    'billing.read:invoices',
    'billing.read:isPostpaid',
    'billing.read:listGrants',
    'billing.read:listOffers',
    'billing.read:methods',
    'billing.read:payments',
    'billing.read:proofDetail',
    'billing.read:proofQueue',
    'billing.read:quoteGet',
    'billing.read:quotesForConsole',
    'billing.read:quotesForTenant',
    'billing.read:refundsForConsole',
    'billing.read:refundsForTenant',
    // registryBillingState (internal registry, no operator): added
    // after the P12-D census — its absence made registry() throw
    // PlatformPurposeMismatchError whenever billing.reads was ON
    // (run94 internal.reads FAIL-diff), Prisma leg unaffected.
    'billing.read:registryBillingState',
    'billing.read:subscriptions',
    'billing.read:summary',
    'billing.read:validateCoupon',
  ],
  'blog.read': ['public-blog'],
  'landing-content.read': ['public-landing-content'],
  'case-studies.read': ['public-case-studies'],
  'client-reviews.read': ['public-client-reviews'],
  'domains.read': [
    'domain-probe',
    'domain-recheck',
    'domain-verification',
    'domain-verification-poll',
    'domains-admin',
    'edge-redirect',
    'internal-domains',
    'tls-ask',
  ],
  'features.read': [],
  'pricing.read': [],
  'users.read': [],
  'audit.read': [],
  'search.read': [],
  'media.read': ['media-storage', 'public-media', 'tenant-media'],
  'usage.read': ['usage-refresh'],
  'metrics.read': [],
  'retention.read': ['internal-retention', 'media-retention-sweep'],
  'plan-change-requests.read': ['internal-plan-change-requests'],
  'external-stores.read': ['internal-external-stores'],
  'internal.read': ['internal-service'],
  'ad-dispatch.read': [],
  'settings.read': ['settings-load'],
  'config.read': ['domain-config-load'],
  'email-balance.read': ['internal-email-balance'],
  'sms-balance.read': ['internal-sms-balance'],
  'blog.write': [],
  'case-studies.write': [],
  'client-reviews.write': [],
  'landing.write': [],
  'media.write': ['retention-cleanup', 'media-storage'],
  'external-stores.write': ['internal-external-stores'],
  'domains.write': ['domain-verification', 'internal-domains'],
  'features.write': [],
  'settings.write': [],
  'config.write': [],
  'plans.write': [],
  'plan-change-requests.write': ['internal-plan-change-requests'],
  'billing.write': [
    'billing.deposit-request',
    'billing.proof-submit',
    'billing.quote-expire',
    'billing.refund-request',
  ],
  'tenants.write': [],
  'pricing.write': [],
  'pricing-config.write': [],
  'usage.write': [],
  'users.write': [],
  'auth.write': [],
  'jobs.write': [
    'billing-cancel-at-period-end',
    'billing-grace-suspend',
    'billing-margin-alerts',
    'billing-reminders',
    'billing-renewal-invoices',
    'billing-trial-expiry',
    'email-balance-expiry',
    'tls-health',
  ],
  'internal.write': ['internal-service'],
  'ad-dispatch.write': ['ad-dispatch'],
  'billing.money': [
    'billing-paid-effects',
    'billing-renewal-invoices',
    'billing-trusted-month-end',
    'billing.offer-tenant-redeem',
    'billing.trusted-deposit-sweep',
    'provisioning.purchase-invoice',
  ],
  'pricing.money': [
    'ceiling-check',
    'margin-fleet-read',
    'margin-trend-read',
    'max-held-read',
    'max-held-snapshot-scan',
    'pricing-fetch-period-usage',
    'pricing-resolve-subscription',
  ],
  'pricing-config.money': [
    'commercial-config-activate-due',
    'rate-card-activate-due',
  ],
  'usage.balances': ['max-held-snapshot', 'usage-refresh'],
  'email-balance.money': [
    'email-balance-consume',
    'email-balance-ensure-account',
    'email-balance-expire',
    'email-balance-free-grant',
    'email-balance-reconcile',
    'email-consume-duplicate',
    'email-count-sends',
    'email-low-balance-warn',
    'email-record-saas-send',
    'email-relay-guard',
    'email-spendable-balance',
    'internal-email-topup',
  ],
  'sms-balance.money': [
    'internal-sms-topup',
    'sms-availability',
    'sms-consume',
    'sms-consume-duplicate',
    'sms-expire-lots',
    'sms-expire-lots-scan',
    'sms-free-grant',
    'sms-low-balance-warn',
    'sms-reconcile',
    'sms-reconcile-scan',
    'sms-record-saas-send',
    'sms-refund',
    'sms-relay-guard',
    'sms-spendable-balance',
    'sms-balance-ensure-account',
  ],
  'tenants.provisioning.write': [],
  'plan-change-requests.money': ['internal-plan-change-requests'],
  'signup.write': ['signup-expire-stale'],
  'provisioning.write': ['provisioning'],
  'jobs.read': [
    'billing-cancel-at-period-end',
    'billing-ceiling-check',
    'billing-grace-suspend',
    'billing-held-limit-snapshots',
    'billing-margin-alerts',
    'billing-ops-alert',
    'billing-reminders',
    'billing-renewal-invoices',
    'billing-trial-expiry',
    'email-balance-expiry',
    'tls-health',
  ],
  'tenants.money': [],
  'signup.public-capture': [],
  'auth.read': [],
  'tenants.lifecycle.write': [
    'billing-grace-suspend',
    'billing-trial-expiry',
    'tenant-purge',
    'tenant-status',
  ],
  'plans.public-read': ['public-add-ons', 'public-plans'],
  'audit.export': [],
  // P12-D secret purposes — design jobs only, exact.
  // One job per guard so a guard compromise cannot mint another
  // guard's identity read; minted only AFTER JWT-signature /
  // central-session verification (guard files).
  'auth.identity.read': [
    'auth-guard-central',
    'auth-guard-legacy',
    'auth-guard-mfa-pending',
  ],
  'auth.credential.read': ['auth-login'],
  'auth.login.write': ['auth-login'],
  'auth.session.write': ['auth-logout', 'auth-logout-central', 'auth-refresh'],
  'auth.password.write': [],
  'auth.mfa.secret.write': [],
  'users.password.write': [],
  'users.mfa.write': [],
  'users.create.write': [],
  'users.invite.write': [],
  'users.invite.accept': ['invite-accept'],
  'signup.secret.write': ['signup-create', 'signup-resend', 'signup-verify'],
  'provisioning.secret.read': [
    'provisioning-bootstrap',
    'provisioning-repair-owner',
  ],
  'provisioning.secret.write': ['provisioning-repair-owner'],
  'settings.secret.read': ['internal-settings-secret', 'own-tracking'],
  'settings.secret.write': ['settings-migrate'],
  'domains.secret.read': ['domain-verification', 'internal-domains'],
  'domains.secret.write': ['domain-verification', 'internal-domains'],
  'console-inbox.write': ['console-inbox-ensure'],
  'auth.mfa.challenge.read': ['auth-mfa-challenge'],
  'tenants.public-read': ['public-tenant-host'],
  'audit.write': ['audit-record'],
};

export type OperationClass = 'read' | 'write' | 'money';

/** Default operationClass per purpose; minters may narrow/override
 *  within the combinations context.ts validates. `leads.export`
 *  defaults to 'read'; the audited export path overrides to 'write'
 *  so the AuditLog row lands in the same read-write tx (design §4). */
export const PLATFORM_PURPOSE_DEFAULT_OPERATION_CLASS: Readonly<
  Record<PlatformPurpose, OperationClass>
> = {
  'leads.read': 'read',
  'leads.write': 'write',
  'leads.export': 'read',
  'leads.public-capture': 'write',
  'tenants.read': 'read',
  'plans.read': 'read',
  'billing.read': 'read',
  'blog.read': 'read',
  'landing-content.read': 'read',
  'case-studies.read': 'read',
  'client-reviews.read': 'read',
  'domains.read': 'read',
  'features.read': 'read',
  'pricing.read': 'read',
  'users.read': 'read',
  'audit.read': 'read',
  'search.read': 'read',
  'media.read': 'read',
  'usage.read': 'read',
  'metrics.read': 'read',
  'retention.read': 'read',
  'plan-change-requests.read': 'read',
  'external-stores.read': 'read',
  'internal.read': 'read',
  'ad-dispatch.read': 'read',
  'settings.read': 'read',
  'config.read': 'read',
  'email-balance.read': 'read',
  'sms-balance.read': 'read',
  'blog.write': 'write',
  'case-studies.write': 'write',
  'client-reviews.write': 'write',
  'landing.write': 'write',
  'media.write': 'write',
  'external-stores.write': 'write',
  'domains.write': 'write',
  'features.write': 'write',
  'settings.write': 'write',
  'config.write': 'write',
  'plans.write': 'write',
  'plan-change-requests.write': 'write',
  'billing.write': 'write',
  'tenants.write': 'write',
  'pricing.write': 'write',
  'pricing-config.write': 'write',
  'usage.write': 'write',
  'users.write': 'write',
  'auth.write': 'write',
  'jobs.write': 'write',
  'internal.write': 'write',
  'ad-dispatch.write': 'write',
  'billing.money': 'money',
  'pricing.money': 'money',
  'pricing-config.money': 'money',
  'usage.balances': 'money',
  'email-balance.money': 'money',
  'sms-balance.money': 'money',
  'tenants.provisioning.write': 'write',
  'plan-change-requests.money': 'money',
  'signup.write': 'write',
  'provisioning.write': 'write',
  'jobs.read': 'read',
  'tenants.money': 'money',
  'signup.public-capture': 'write',
  'auth.read': 'read',
  'tenants.lifecycle.write': 'write',
  'plans.public-read': 'read',
  'audit.export': 'read',
  'auth.identity.read': 'read',
  'auth.credential.read': 'read',
  'auth.login.write': 'write',
  'auth.session.write': 'write',
  'auth.password.write': 'write',
  'auth.mfa.secret.write': 'write',
  'users.password.write': 'write',
  'users.mfa.write': 'write',
  'users.create.write': 'write',
  'users.invite.write': 'write',
  'users.invite.accept': 'write',
  'signup.secret.write': 'write',
  'provisioning.secret.read': 'read',
  'provisioning.secret.write': 'write',
  'settings.secret.read': 'read',
  'settings.secret.write': 'write',
  'domains.secret.read': 'read',
  'domains.secret.write': 'write',
  'console-inbox.write': 'write',
  'auth.mfa.challenge.read': 'read',
  'tenants.public-read': 'read',
  'audit.write': 'write',
};

/** Pre-auth public-capture surfaces (design §3, D2). Each source has
 *  exactly one matching purpose; a public-capture identity may mint
 *  only its own purpose, never the other surface's. */
export const PLATFORM_PUBLIC_CAPTURE_PURPOSES = {
  'public-leads': 'leads.public-capture',
  'public-signup': 'signup.public-capture',
} as const satisfies Record<string, PlatformPurpose>;

export type PlatformPublicCaptureSource =
  keyof typeof PLATFORM_PUBLIC_CAPTURE_PURPOSES;

export type PlatformPublicCapturePurpose =
  (typeof PLATFORM_PUBLIC_CAPTURE_PURPOSES)[PlatformPublicCaptureSource];

export type PlatformIdentity =
  | { kind: 'operator'; operatorId: string; role: PlatformRole }
  /** Pre-auth public capture (design §3). No operatorId — never
   *  mint a fake/system operator user for it. */
  | { kind: 'public-capture'; source: PlatformPublicCaptureSource }
  /** Jobs/webhooks, re-validated payload (later packets). */
  | { kind: 'system'; job: string };

/**
 * Branded, minted-only context. Application code cannot fabricate one:
 * context.ts registers every minted instance and the service rejects
 * unregistered objects before checkout. Identity never comes from
 * request body/query/header.
 */
export interface PlatformContext {
  readonly __brand: 'PlatformContext';
  readonly identity: PlatformIdentity;
  readonly purpose: PlatformPurpose;
  readonly operationClass: OperationClass;
  /** Tenants touched, when known up front; recorded in audit. */
  readonly tenantIds?: readonly string[];
  readonly ip?: string;
  readonly userAgent?: string;
}

/**
 * One AuditLog row per operation, inserted by the facade inside the
 * same tx after the mutation, before COMMIT (D1, design §4 option B).
 * `entityId` is required-but-nullable: updates/deletes know it up
 * front, export passes null, inserts resolve it via the function form
 * of `audit` in WithPlatformOptions. actorType/actorId/ip/userAgent
 * are derived from the context, never from the descriptor.
 */
export interface PlatformAuditDescriptor {
  /**
   * Gated actor override (P12-D, P10-C open call): ONLY for
   * PLATFORM_SECRET_PURPOSES under system identity, where the
   * pre-auth flow acts on a known PlatformUser (failed/successful
   * login, invite accept) and today's Prisma audit carries
   * actorType PLATFORM + actorId=user. The facade rejects the
   * override for every other purpose/identity (fail-closed) and
   * validates UUID shape; actorType becomes PLATFORM. Without it,
   * system/public-capture audits stay SYSTEM + actorId NULL.
   * Never a secret value; presence/counts only in before/after.
   */
  actorId?: string;
  action: string;
  entity: string;
  entityId: string | null;
  tenantId?: string | null;
  before?: unknown;
  after?: unknown;
}

export interface WithPlatformOptions<T = unknown> {
  /**
   * Audit descriptor, or a resolver receiving the closure result (for
   * insert closures whose entityId comes from RETURNING). Required
   * for operationClass 'write'/'money' — fail-closed (D1): a write
   * that cannot be audited does not run; explicit `null` only for
   * PLATFORM_AUDIT_NULL_PURPOSES (Packet41-E). Forbidden for 'read' (the tx
   * is READ ONLY; audited reads like export use operationClass
   * 'write' with a read closure, design §4).
   */
  audit?:
    | PlatformAuditDescriptor
    | null
    | ((result: T) => PlatformAuditDescriptor | null);
  /** Tx-local overrides; lock must stay below statement. Export gets
   *  a bounded purpose-level statement override here (design §5). */
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
  /**
   * Whole-tx retry bound for 40001/40P01 (default 3 attempts).
   * 'money' never auto-retries unless idempotencyKey is set.
   */
  maxAttempts?: number;
  idempotencyKey?: string;
}

/**
 * Tx facade surface. `query` is parameterized pure SQL ($1
 * placeholders, Rust/SQLx-shareable); `execute` takes a Drizzle `sql`
 * template only, never a raw string. Query-builder methods delegate
 * to the internal Drizzle instance bound to the checked-out client.
 * No `$client`, session, or pool accessor.
 */
export interface PlatformTx {
  readonly __brand: 'PlatformTx';
  readonly purpose: PlatformPurpose;
  readonly operationClass: OperationClass;
  readonly accessMode: 'read-only' | 'read-write';
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<T[]>;
  execute: (query: SQL) => ReturnType<NodePgDatabase['execute']>;
  select: NodePgDatabase['select'];
  insert: NodePgDatabase['insert'];
  update: NodePgDatabase['update'];
  delete: NodePgDatabase['delete'];
  with: NodePgDatabase['with'];
  $with: NodePgDatabase['$with'];
}
