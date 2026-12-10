import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, tap } from 'rxjs';
import {
  ActivityLogsService,
  sanitizeMetadata,
  summarize,
} from './activity-logs.service';

const MUTATIONS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
const STAFF_ROLES = new Set([
  'superadmin',
  'admin',
  'employee',
  'packing_assistant',
  'manager',
]);
const SKIP_PATH =
  /^\/(api\/)?(activity-logs|health|auth\/refresh|better-auth|webhooks?|public)\b/;

/**
 * Recording layer for Total Activity Logs: every authenticated staff
 * mutation (order status, product price, stock adjustment, setting
 * change, …) is recorded with who/when/what. Recording runs regardless
 * of the `admin_activity_logs` plan feature so history exists when a
 * tenant upgrades; VIEWING is feature-gated in the controller.
 * Domain timelines (OrderStaffEvent, InventoryLog, …) stay separate.
 */
@Injectable()
export class ActivityLogInterceptor implements NestInterceptor {
  constructor(private readonly logs: ActivityLogsService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest();
    const method: string = req.method ?? '';
    const path: string = req.originalUrl ?? req.url ?? '';
    const user = req.user;
    const shouldRecord =
      MUTATIONS.has(method) &&
      user &&
      STAFF_ROLES.has(user.role) &&
      !SKIP_PATH.test(path);

    // Sign-in event: first /auth/me of a central session (deduped
    // server-side per session id, 12h window).
    if (
      method === 'GET' &&
      /\/(api\/)?auth\/me$/.test(path.split('?')[0]) &&
      user &&
      STAFF_ROLES.has(user.role) &&
      user.betterAuthSession?.session?.id
    ) {
      void this.logs.recordSession({
        userId: user.userId ?? user.id,
        name:
          [user.firstName, user.lastName].filter(Boolean).join(' ') ||
          user.username ||
          user.email ||
          'Unknown',
        email: user.email ?? null,
        role: user.role ?? null,
        sessionId: String(user.betterAuthSession.session.id),
        ipAddress: req.ip ?? null,
        userAgent: req.headers?.['user-agent'] ?? null,
      }).catch(() => undefined);
      return next.handle();
    }

    if (!shouldRecord) return next.handle();

    const write = (statusCode: number) => {
      const s = summarize(method, path, req.body);
      void this.logs.record({
        actorUserId: user.userId ?? user.id ?? null,
        actorName:
          [user.firstName, user.lastName].filter(Boolean).join(' ') ||
          user.name ||
          user.username ||
          user.email ||
          'Unknown',
        actorEmail: user.email ?? null,
        actorRole: user.role ?? null,
        action: s.action,
        category: s.category,
        entityType: s.entityType,
        entityId: s.entityId,
        summary: statusCode >= 400 ? `${s.summary} (failed ${statusCode})` : s.summary,
        method,
        path: path.split('?')[0],
        statusCode,
        ipAddress: req.ip ?? null,
        userAgent: req.headers?.['user-agent'] ?? null,
        metadata: sanitizeMetadata(req.body),
      });
    };

    return next.handle().pipe(
      tap({
        next: () => write(context.switchToHttp().getResponse().statusCode ?? 200),
        error: (err: any) => write(err?.status ?? err?.statusCode ?? 500),
      }),
    );
  }
}
