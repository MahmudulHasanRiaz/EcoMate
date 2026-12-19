import {
  HttpException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { TenantEventsService } from '../realtime/tenant-events.service';
import { publishTenantTopic } from '../realtime/publish-tenant-topic';
import { SubmitProofDto } from './dto/submit-proof.dto';
import { correlationHeaders } from '../common/middleware/correlation-id.middleware';

const FETCH_TIMEOUT_MS = 10_000;

/**
 * Tenant billing, proxied to the platform API. The tenant backend never
 * owns billing data — it forwards the current tenant's id (from the tenant
 * context, never from the request body) to the platform's internal
 * endpoints with the service token.
 */
@Injectable()
export class TenantBillingService {
  constructor(
    // WS-first entitlements publisher (ADR-010). Optional so unit
    // constructions without RealtimeModule keep working.
    @Optional() private readonly tenantEvents?: TenantEventsService,
  ) {}

  /** Invalidation only (reason, never amounts): every staff member
   * receives the entitlements topic. tenantId is the proxy param the
   * controller resolved from tenant context, never the request body. */
  private publishEntitlements(tenantId: string, reason: string): void {
    publishTenantTopic(
      this.tenantEvents,
      'entitlements',
      { action: reason, reason },
      tenantId,
    );
  }

  private platformBase(): string {
    const base = process.env.PLATFORM_API_URL;
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    if (!base || !secret) {
      throw new ServiceUnavailableException(
        'Billing is not configured for this workspace (PLATFORM_API_URL / INTERNAL_SERVICE_SECRET)',
      );
    }
    return base.replace(/\/+$/, '');
  }

  private async platformFetch(path: string, init?: RequestInit): Promise<any> {
    const base = this.platformBase();
    const secret = process.env.INTERNAL_SERVICE_SECRET!;
    const response = await fetch(`${base}${path}`, {
      ...init,
      headers: {
        ...(init?.headers ?? {}),
        'x-platform-service-token': secret,
        ...correlationHeaders(),
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      const message =
        body?.message ??
        (typeof body === 'string' ? body : null) ??
        `Platform billing request failed (${response.status})`;
      throw new HttpException(message, response.status);
    }
    return response.json().catch(() => null);
  }

  methods() {
    return this.platformFetch('/internal/payment-methods');
  }

  invoices(
    tenantId: string,
    filter: { invoiceId?: string; status?: string; limit?: number; offset?: number } = {},
  ) {
    const params = new URLSearchParams();
    if (filter.invoiceId) params.set('invoiceId', filter.invoiceId);
    if (filter.status) params.set('status', filter.status);
    if (filter.limit !== undefined) params.set('limit', String(filter.limit));
    if (filter.offset !== undefined) params.set('offset', String(filter.offset));
    const query = params.toString();
    return this.platformFetch(
      `/internal/tenants/${encodeURIComponent(tenantId)}/invoices${query ? `?${query}` : ''}`,
    );
  }

  async invoice(tenantId: string, invoiceId: string) {
    // Ask the platform for this one invoice only (audit P1: this
    // used to download every invoice + lines/payments and search
    // locally). Tenant scoping stays server-side: an invoice of
    // another tenant simply does not match and 404s here.
    const invoices = (await this.invoices(tenantId, {
      invoiceId,
      limit: 1,
    })) as any[];
    const found = Array.isArray(invoices)
      ? invoices.find((invoice) => invoice.id === invoiceId)
      : undefined;
    if (!found) throw new NotFoundException('Invoice not found');
    return found;
  }

  /**
   * Redeem a coupon against one of the tenant's OPEN invoices at
   * billing checkout. The platform validates the code, applies the
   * discount and — when the coupon zeroes the invoice — settles it
   * PAID and activates the plan in the same transaction.
   */
  async applyCoupon(tenantId: string, invoiceId: string, code: string) {
    const result = await this.platformFetch(
      `/internal/tenants/${encodeURIComponent(tenantId)}/invoices/${encodeURIComponent(invoiceId)}/coupon`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code }),
      },
    );
    // A coupon can settle the invoice and activate the plan: staff
    // clients re-read /entitlements/me instead of waiting for a poll.
    this.publishEntitlements(tenantId, 'coupon_applied');
    return result;
  }

  async submitProof(tenantId: string, invoiceId: string, dto: SubmitProofDto) {
    const result = await this.platformFetch(
      `/internal/tenants/${encodeURIComponent(tenantId)}/proofs`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...dto, invoiceId }),
      },
    );
    this.publishEntitlements(tenantId, 'proof_submitted');
    return result;
  }

  /** Streams the platform-rendered invoice PDF through to the tenant. */
  async invoicePdf(tenantId: string, invoiceId: string): Promise<{
    stream: NodeJS.ReadableStream;
    filename: string;
  }> {
    const base = this.platformBase();
    const secret = process.env.INTERNAL_SERVICE_SECRET!;
    const response = await fetch(
      `${base}/internal/tenants/${encodeURIComponent(tenantId)}/invoices/${encodeURIComponent(invoiceId)}/pdf`,
      {
        headers: { 'x-platform-service-token': secret, ...correlationHeaders() },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new HttpException(
        body?.message ?? `Invoice PDF failed (${response.status})`,
        response.status,
      );
    }
    if (!response.body) {
      throw new ServiceUnavailableException('Invoice PDF had no body');
    }
    const { Readable } = await import('stream');
    const filename =
      response.headers
        .get('content-disposition')
        ?.match(/filename="([^"]+)"/)?.[1] ?? `invoice-${invoiceId}.pdf`;
    return { stream: Readable.fromWeb(response.body as any), filename };
  }
}
