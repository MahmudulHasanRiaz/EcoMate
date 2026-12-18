import type {
  ClosureFlagsService,
  ClosureKey,
} from '../database/flags';
import {
  getTenantContext,
  requireTenantId,
} from '../tenancy/tenant-context';
import type { TrackingDrizzleRepository } from './tracking-drizzle.repository';

/**
 * Dual-path read selection for the 'tracking.reads' closure
 * (packet9 batch A + packet11-B, checkout-leads pattern),
 * shared by MonitoringService, DlqService, MonitoringController,
 * ReplayService, IdentityResolutionService, TrackingContextService,
 * OrderSourcePolicyService and ReconcilerService (audit count): the
 * closure-flag system is the only enable path —
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_TRACKING_READS (+ optional
 * tenant cohort), gated by the DRIZZLE_DATABASE_ENABLED master
 * switch. Anything else — flags unwired, default off, master
 * off, cohort mismatch — is the Prisma path. Rollback is flipping
 * the closure flag off.
 *
 * The cohort check uses the tenant from request context when one
 * is present (cohort configured + no tenant = off, per
 * closure-flag semantics); requireTenantId() runs only once
 * Drizzle is selected, so the Prisma path never gains a
 * tenant-context requirement it did not have (the tracking
 * Prisma reads predicate tenantId nowhere and rely on RLS).
 * Enabled but no DatabaseService wired is a misconfiguration and
 * throws — silently serving Prisma would mask it, and a Drizzle
 * error likewise surfaces instead of falling back.
 *
 * The 'tracking.reads' registry entry + env companions land in
 * the packet9 integration packet (not touched here); defaults
 * off (fail-to-Prisma) until then. NOTE: until the registry
 * entry lands, isClosureEnabled('tracking.reads') is an unknown
 * key — throw in dev/test, warn + fail-to-Prisma in production —
 * so this code must not ship ahead of the integration packet
 * (same constraint every prior batch carried).
 */
export function selectTrackingReads(
  flags: ClosureFlagsService | undefined,
  repository: TrackingDrizzleRepository | undefined,
): { repository: TrackingDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  // Cast until the integration packet registers 'tracking.reads'
  // in CLOSURE_REGISTRY (then ClosureKey includes it and the cast
  // is a no-op the coordinator may drop).
  if (!flags?.isClosureEnabled('tracking.reads' as ClosureKey, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "tracking.reads" is enabled but DatabaseService ' +
        'is not wired into TrackingModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

/**
 * Packet18-E 'tracking.writes' selection (flag OFF; coordinator
 * registers + env). tenantOverride for per-tenant jobs
 * (page-view groups, retention runPerTenant already sets
 * context so override optional there).
 */
export function selectTrackingWrites(
  flags: ClosureFlagsService | undefined,
  repository: TrackingDrizzleRepository | undefined,
  tenantOverride?: string,
): { repository: TrackingDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = tenantOverride ?? getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled('tracking.writes' as ClosureKey, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "tracking.writes" is enabled but DatabaseService is not wired into TrackingModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: tenantOverride ?? requireTenantId() };
}
