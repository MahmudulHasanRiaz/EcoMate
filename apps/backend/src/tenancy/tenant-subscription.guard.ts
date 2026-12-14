import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  TenantAccessState,
  TenantEntitlementsService,
} from './tenant-entitlements.service';
import { BILLING_AREA_KEY } from './billing-area.decorator';
import { REVENUE_WRITE_KEY } from './revenue-write.decorator';
import { SKIP_SUBSCRIPTION_KEY } from './skip-subscription.decorator';
import { forbidden } from '../common/errors/forbidden';
import { IS_PUBLIC_KEY } from '../common/decorators/public.decorator';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * R-4: these areas can NEVER be blocked — order intake and storefront
 * serving are never a payment lever. The platform enforces this
 * server-side too (pricing/blocking.ts); this filter is the defence
 * in depth for a stale registry payload.
 */
const FORBIDDEN_BLOCKING_AREAS = new Set([
  'orders',
  'storefront_checkout',
]);

/** Plain-language labels for the payment-required 403 (§9.2). */
const AREA_LABELS: Record<string, string> = {
  orders: 'order creation',
  pos: 'POS sales',
  storefront_checkout: 'storefront checkout',
  products: 'product creation',
  admin_writes: 'workspace changes',
};

/**
 * Blocks writes for tenants whose subscription is not in a writable state.
 *
 * `full` and `grace` keep the historic behaviour. `read_only` and `suspended`
 * can still read (GET/HEAD/OPTIONS) so the admin/storefront can render the
 * workspace and show an upgrade notice, but every mutation gets a clear 403.
 *
 * Auth, health and the entitlement endpoints opt out with @SkipSubscription:
 * a suspended tenant must still be able to sign in and learn why writes fail.
 *
 * Strict blocking (§9.2): a route that declares a billing area with
 * @BillingArea is ALSO blocked when that area is in the registry's
 * blockedAreas for the tenant — even in the grace state (a
 * block_immediately config blocks the moment the tenant is PAST_DUE).
 * The platform computes blockedAreas; this guard only enforces it.
 * Reads are never area-blocked.
 *
 * R-14 + Never Pause Policy (2C): revenue writes (@RevenueWrite —
 * order intake, fulfilment, dispatch, payment-proof submission, the
 * subscription hub) are NEVER blocked for usage/overage/unpaid. The
 * only exception is a terminally closed tenant (CANCELLED/DELETED).
 * POS order creation is the C2b carve-out: it carries @RevenueWrite
 * AND @BillingArea('pos'), so the guard applies the grace check to
 * it instead of the full bypass — grace remaining → allow, grace
 * exhausted → 403.
 *
 * C2b prepaid quota end (2C): when the quota is exhausted, non-revenue
 * (back-office) writes are blocked immediately even while the
 * subscription state is `full` — quota end is not a subscription
 * status change, so the access-state check alone would let them
 * through. The storefront is never blocked (C2c); orders past quota
 * accrue as due balance, settled when the tenant pays to unblock.
 */
@Injectable()
export class TenantSubscriptionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly entitlements: TenantEntitlementsService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const method = String(request?.method ?? 'GET').toUpperCase();

    // Payment-pending (Boss 2026-12-14): initial manual/cash buyer
    // before approval. This check runs BEFORE @SkipSubscription:
    // external webhooks, store bridge/install, inbox webhooks and
    // OAuth callbacks carry that decorator and must not bypass it.
    // Open only: login/auth, health, host resolve, status
    // (entitlements/subscription), billing (proof/coupon), internal
    // platform calls, metrics, cache version, and basic setup
    // (settings/branding/media/profile). Everything else — admin,
    // POS, inbox, orders, products, external intake, public
    // storefront, reads AND writes — waits for approval. Approval
    // flips the registry and this gate lifts at once on the
    // already-warmed workspace.
    if (this.entitlements.isPaymentPending()) {
      const path = String(request?.path ?? request?.url ?? '')
        .split('?')[0]
        .replace(/^\/api\//, '/');
      const open = [
        '/auth',
        '/health',
        '/billing',
        '/subscription',
        '/entitlements',
        '/internal',
        '/metrics',
        '/tenants/resolve',
        '/settings',
        '/auth-settings',
        '/block-settings',
        '/customization',
        '/media',
        '/images',
        '/files',
        '/users/me',
        '/profile',
      ];
      if (
        open.some(
          (prefix) => path === prefix || path.startsWith(`${prefix}/`),
        ) ||
        (READ_METHODS.has(method) && path === '/cache-purge/version')
      ) {
        return true;
      }
      const isPublic =
        this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
          context.getHandler(),
          context.getClass(),
        ]) === true;
      throw forbidden(
        'PAYMENT_PENDING',
        isPublic
          ? 'This store is not public yet. It opens as soon as the payment is approved.'
          : 'Payment approval is pending. Basic setup and billing are open; this opens as soon as the payment is approved.',
      );
    }

    const skip = this.reflector.getAllAndOverride<boolean>(
      SKIP_SUBSCRIPTION_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (skip) return true;

    // Reads are never blocked — by area, by access state, or by quota.
    if (READ_METHODS.has(method)) return true;

    const areas =
      this.reflector.getAllAndOverride<string[]>(BILLING_AREA_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? [];
    const isRevenueWrite =
      this.reflector.getAllAndOverride<boolean>(REVENUE_WRITE_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? false;

    // R-14: revenue writes are never blocked for usage/overage/unpaid.
    if (isRevenueWrite) {
      if (this.entitlements.isTerminallyClosed()) {
        throw forbidden('TENANT_ACCESS_DENIED', this.messageFor('suspended'));
      }
      // C2b carve-out: POS blocks only once the grace orders are used up.
      if (areas.includes('pos')) {
        const quota = await this.entitlements.getQuotaState();
        if (quota?.exhausted && quota.graceRemaining <= 0) {
          throw forbidden('TENANT_ACCESS_DENIED', 'Your plan quota has ended and the POS grace orders are used up. Please clear the payment or contact the admin to continue selling.');
        }
      }
      return true;
    }

    // Area check first: it applies in the grace state too, where the
    // access-state check below would otherwise let the write through.
    // R-4: orders / storefront_checkout can never be blocked areas.
    if (areas.length > 0) {
      const blocked = this.entitlements
        .getBlockedAreas()
        .filter((area) => !FORBIDDEN_BLOCKING_AREAS.has(area));
      const hit = areas.find((area) => blocked.includes(area));
      if (hit) {
        throw forbidden('TENANT_ACCESS_DENIED', this.areaMessage(hit));
      }
    }

    const state = this.entitlements.getAccessState();
    if (state === 'full' || state === 'grace') {
      // C2b: quota end blocks the back office immediately, even while
      // the subscription state is still `full`.
      const quota = await this.entitlements.getQuotaState();
      if (quota?.exhausted) {
        throw forbidden('TENANT_ACCESS_DENIED', 'Your plan quota has ended. Please clear the payment or contact the admin to continue using the workspace.');
      }
      return true;
    }

    throw forbidden('TENANT_ACCESS_DENIED', this.messageFor(state));
  }

  private messageFor(state: TenantAccessState): string {
    if (state === 'suspended') {
      return 'This workspace is suspended. Writes are disabled until the subscription is restored.';
    }
    return 'This workspace is read-only. Writes are disabled until the subscription is restored.';
  }

  private areaMessage(area: string): string {
    const label = AREA_LABELS[area] ?? 'this action';
    return `Payment required — your subscription payment is overdue. Complete the payment to resume ${label}.`;
  }
}
