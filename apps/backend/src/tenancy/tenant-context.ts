import { AsyncLocalStorage } from 'node:async_hooks';
import { forbidden } from '../common/errors/forbidden';
import { ForbiddenException } from '@nestjs/common';

export interface TenantContext {
  tenantId: string;
  slug: string;
  status?: string;
  baseDomain?: string;
  canonicalHost?: string;
  isAlias?: boolean;
  /**
   * Platform-owned system tenant (console Sales & support inbox).
   * Set ONLY by trusted server-side paths: the service-token-guarded
   * internal console-inbox controller, or TenantMiddleware from the
   * platform registry record. Never from a client header/body — a
   * customer tenant cannot claim it. Entitlements resolve internal
   * inbox grants from this flag even before/without a registry
   * record, so a registry-sync gap can never re-break console
   * channel connect (2026-12-13 production incident).
   */
  isSystem?: boolean;
  /**
   * Set by the auth guard when the request authenticates as impersonated
   * (legacy JWT `imp: true`, or a central BA session with
   * `impersonatedBy`). The security-event emitter stamps it into the
   * tenant audit trail so impersonated actions are attributable.
   * `actor` is the platform operator identity: the operator EMAIL on the
   * legacy bridge, the CENTRAL USER ID on the central guard (Phase 1 §6
   * — the two guards carry different identity shapes; see
   * BUILD-SUMMARY.md).
   */
  impersonation?: {
    impersonated: boolean;
    actor?: string | null;
  };
}

export const tenantStorage = new AsyncLocalStorage<TenantContext>();

export function runWithTenant<T>(context: TenantContext, fn: () => T): T {
  if (!context?.tenantId) {
    throw new Error('runWithTenant requires a tenantId');
  }
  return tenantStorage.run(context, fn);
}

export function getTenantContext(): TenantContext | undefined {
  return tenantStorage.getStore();
}

export function requireTenant(): TenantContext {
  const context = tenantStorage.getStore();
  if (!context?.tenantId) {
    throw forbidden('TENANT_CONTEXT_REQUIRED', 'Tenant context is required');
  }
  return context;
}

export function requireTenantId(): string {
  return requireTenant().tenantId;
}

/**
 * Build the tenant-composite unique-key payload:
 *   tenantCompound({ key }) -> { tenantId: <current>, key }
 * Used for update/delete/upsert where clauses whose old unique key is now
 * [tenantId, ...fields].
 *
 * The hardcoded fallback tenant is TEST-ONLY (same gating as
 * tenant-job.ts / page-view-buffer.service.ts): in production a missing
 * tenant context fails closed instead of silently targeting the fallback
 * tenant's rows. An explicitly configured DEFAULT_TENANT_ID remains the
 * operator's maintenance bridge in every environment.
 */
export function tenantCompound<T extends Record<string, unknown>>(
  fields: T,
): T & { tenantId: string } {
  // Same placeholder rule as PrismaService: in production the compose
  // default (fallback UUID) must fail closed, not silently scope writes
  // to the empty fallback tenant.
  const configuredDefault = process.env.DEFAULT_TENANT_ID;
  const tenantId =
    getTenantContext()?.tenantId ||
    (process.env.NODE_ENV === 'production' &&
    configuredDefault === '00000000-0000-4000-8000-000000000000'
      ? undefined
      : configuredDefault) ||
    (process.env.NODE_ENV === 'test'
      ? '00000000-0000-4000-8000-000000000000'
      : undefined);
  if (!tenantId) {
    throw new Error(
      'Tenant context is required (no tenant in context and no DEFAULT_TENANT_ID configured)',
    );
  }
  return { tenantId, ...fields };
}
