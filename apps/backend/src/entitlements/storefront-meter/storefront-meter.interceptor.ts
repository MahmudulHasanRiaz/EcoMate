import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, tap } from 'rxjs';
import { isInternalRequest } from '../../common/rate-limit/internal-request';
import {
  classifyStorefrontRequest,
  SwuCounterField,
} from './storefront-meter.classify';
import { StorefrontMeterService } from './storefront-meter.service';

/**
 * SWU counting interceptor — the backend half of the SWU counting
 * point (pricing 2A; add. 1 §1.7.3).
 *
 * Runs globally (APP_INTERCEPTOR). For every request it asks the
 * pure classifier whether the request is storefront workload; on a
 * successful handler result it bumps the in-memory bucket. Only 2xx
 * responses count — a failed fetch delivered no data, so it never
 * bills (and a thrown error skips the tap entirely).
 *
 * The interceptor is deliberately transparent: any failure in
 * classification or recording is swallowed (metering must never break
 * a storefront request), and requests that are not storefront workload
 * pass through with zero work beyond the classifier's early exits.
 */
@Injectable()
export class StorefrontMeterInterceptor implements NestInterceptor {
  private readonly logger = new Logger(StorefrontMeterInterceptor.name);

  constructor(private readonly meter: StorefrontMeterService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    let field: SwuCounterField | null = null;
    let units = 1;
    let tenantId: string | undefined;
    try {
      const request = context.switchToHttp().getRequest() as {
        method?: string;
        url?: string;
        query?: Record<string, string | string[] | undefined>;
        headers?: Record<string, string | string[] | undefined>;
        tenantId?: string;
        socket?: { remoteAddress?: string };
        raw?: { socket?: { remoteAddress?: string } };
      };
      tenantId =
        typeof request.tenantId === 'string' ? request.tenantId : undefined;
      if (tenantId && typeof request.url === 'string') {
        const rawPath = request.url.split(/[?#]/, 1)[0];
        // The global prefix is /api; the tier table is written without it.
        const path = rawPath.startsWith('/api/')
          ? rawPath.slice(4)
          : rawPath === '/api'
            ? '/'
            : rawPath;
        const headers = request.headers ?? {};
        const userAgentHeader = headers['user-agent'];
        const userAgent = Array.isArray(userAgentHeader)
          ? userAgentHeader[0]
          : userAgentHeader;
        const classified = classifyStorefrontRequest({
          method: request.method ?? 'GET',
          path,
          query: request.query ?? {},
          isInternal: isInternalRequest(request as never),
          userAgent,
          hasAuthorization: headers.authorization !== undefined,
        });
        field = classified.field;
        units = classified.units ?? 1;
      }
    } catch (error) {
      this.logger.warn(
        `SWU classification failed (request uncounted): ${error instanceof Error ? error.message : String(error)}`,
      );
      field = null;
    }

    if (field === null || !tenantId) {
      return next.handle();
    }

    return next.handle().pipe(
      tap(() => {
        // The handler succeeded, so the work was delivered. A
        // non-2xx status set by the handler (e.g. a 304) is not a
        // delivered render — skip it.
        try {
          const reply = context.switchToHttp().getResponse() as {
            statusCode?: number;
          };
          const status = reply?.statusCode;
          if (status !== undefined && (status < 200 || status >= 300)) {
            return;
          }
          this.meter.record(tenantId as string, field as SwuCounterField, units);
        } catch {
          // Metering never breaks the response.
        }
      }),
    );
  }
}
