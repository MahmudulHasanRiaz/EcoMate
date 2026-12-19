/**
 * Shared publisher for tenant-topic invalidations (WS-first,
 * ADR-010): packing / payments / dispatch / inventory / dashboard /
 * entitlements write sites call this AFTER their write commits.
 *
 * Contract (mirrors OrdersEventService):
 * - Tenant isolation: the emitting tenant comes from ALS tenant
 *   context, never from a request body. `tenantIdOverride` exists
 *   ONLY for server-side paths with no tenant ALS whose tenant id
 *   comes from a trusted record (registry sync diff, billing /
 *   subscription proxy params already resolved from tenant context
 *   by their controllers) — never pass client-supplied ids.
 * - Fail closed: no tenant context (and no override) or no wired
 *   TenantEventsService (unit constructions) drops the event.
 * - Never throws and never blocks: realtime must not slow or fail
 *   the business write. TenantEventsService.publish already
 *   swallows its own errors; this guard covers the rest.
 * - Small invalidation payloads only: action + ids/status. Detail
 *   is refetched over the permission-guarded HTTP API. The
 *   'entitlements' topic reaches every staff member, so its
 *   payloads carry a reason only — never amounts or plan details.
 * - Wire type is `<topic>.updated`; TenantEventsService also emits
 *   `tenant.invalidate` with the same envelope, which is what the
 *   admin client keys its query invalidation on.
 */
import { getTenantContext } from '../tenancy/tenant-context';
import type {
  TenantEventsService,
  TenantTopic,
} from './tenant-events.service';

export interface TenantTopicInvalidation {
  /** What changed, e.g. 'created', 'verified', 'lock_released'. */
  action: string;
  /** Changed record id, when one record changed. */
  id?: string;
  orderId?: string;
  status?: string;
  /** Entitlements only: why clients should re-read /entitlements/me. */
  reason?: string;
}

export function publishTenantTopic(
  events: TenantEventsService | undefined,
  topic: TenantTopic,
  data: TenantTopicInvalidation,
  tenantIdOverride?: string,
): void {
  try {
    if (!events) return;
    const tenantId = tenantIdOverride ?? getTenantContext()?.tenantId;
    if (!tenantId) return; // fail closed, never broadcast
    events.publish({
      tenantId,
      topic,
      type: `${topic}.updated`,
      data,
    });
  } catch {
    // Realtime must never break the write that triggered it.
  }
}

/**
 * Publish to a primary topic plus derived topics (today: 'dashboard',
 * whose KPIs/alerts move with packing, payments, dispatch and
 * inventory writes but which has no writes of its own). Derived-topic
 * payloads are stripped to the action: a dashboard-only viewer needs
 * the invalidation, not the payment/dispatch record id.
 */
export function publishTenantTopics(
  events: TenantEventsService | undefined,
  topics: readonly TenantTopic[],
  data: TenantTopicInvalidation,
  tenantIdOverride?: string,
): void {
  for (const topic of topics) {
    publishTenantTopic(
      events,
      topic,
      topic === 'dashboard' && topics.length > 1
        ? { action: data.action }
        : data,
      tenantIdOverride,
    );
  }
}
