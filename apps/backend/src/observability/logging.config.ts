import { randomUUID } from 'node:crypto';
import type { Params } from 'nestjs-pino';
import { correlationIdStorage } from '../common/middleware/correlation-id.middleware';
import { tenantStorage } from '../tenancy/tenant-context';

/**
 * Phase 8 Stage 2 item 19 — structured, tenant-tagged JSON logging.
 *
 * Every log line carries `tenantId` + `requestId` (the correlation id) via a
 * pino mixin that reads the two AsyncLocalStorage contexts at log time:
 *  - tenantId: set by TenantMiddleware (tenant ALS) for tenant requests.
 *  - requestId: set by CorrelationIdMiddleware from the incoming
 *    `x-correlation-id` header, or a fresh UUID. Also echoed back as the
 *    `x-correlation-id` response header, so a client can hand an operator
 *    the exact id to grep for.
 *
 * Lines logged outside any request (boot, queue workers without tenant
 * context) omit the missing fields rather than logging nulls.
 *
 * The pino logger satisfies Nest's LoggerService interface (nestjs-pino's
 * Logger), and main.ts installs it with app.useLogger(), so the 130+
 * existing `new Logger(X)` call sites keep working unchanged — Nest resolves
 * the delegate at call time (Logger.localInstance is a getter over the
 * static instance ref).
 */

/**
 * Secret-bearing request headers — values must NEVER reach a log line
 * (2026-12-08: x-platform-service-token was seen in plaintext in tenant-api
 * Portainer logs). Covers the internal service-token headers, auth/session
 * headers, API keys, and webhook signature headers present in this codebase.
 * Header names are lowercase: Node/Fastify normalise incoming names.
 */
export const SECRET_LOG_HEADERS = [
  'x-platform-service-token',
  'x-internal-secret',
  'x-api-key',
  'authorization',
  'cookie',
  'set-cookie',
  'x-revalidation-secret',
  'x-edge-token',
  'x-pos-session-id',
  'x-hub-signature-256',
  'x-shopify-hmac-sha256',
  'x-wc-webhook-signature',
  'x-signature',
  'x-redx-signature',
  'x-pathao-signature',
  'x-carrybee-webhook-signature',
  'x-ecomate-signature',
];

/**
 * Redact paths for every shape a header can take in a log payload:
 * pino-http's `req.headers.*`, a bare `headers.*` object, a headers object
 * logged directly (`["x-..."]`), and one level of nesting (`*.headers.*`,
 * e.g. an axios/fetch error config). The censor keeps the header NAME
 * visible as [REDACTED] so presence stays debuggable without the value.
 */
export const SECRET_HEADER_REDACT_PATHS = SECRET_LOG_HEADERS.flatMap((h) => [
  `req.headers["${h}"]`,
  `res.headers["${h}"]`,
  `headers["${h}"]`,
  `*.headers["${h}"]`,
  `["${h}"]`,
]);

// Never log secrets, even if a service passes a whole object to the logger.
export const LOG_REDACT_PATHS = [
  'password',
  'passwordHash',
  'newPassword',
  'currentPassword',
  'token',
  'accessToken',
  'refreshToken',
  'secret',
  'clientSecret',
  'mfaSecret',
  'verificationToken',
  'authorization',
  // One level of nesting (e.g. { user: { password } }, error configs).
  '*.password',
  '*.passwordHash',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.secret',
  '*.clientSecret',
  '*.authorization',
  ...SECRET_HEADER_REDACT_PATHS,
];

export function logMixin(): Record<string, string> {
  const fields: Record<string, string> = { service: 'backend' };
  const tenantId = tenantStorage.getStore()?.tenantId;
  if (tenantId) fields.tenantId = tenantId;
  const requestId = correlationIdStorage.getStore();
  if (requestId) fields.requestId = requestId;
  return fields;
}

export function logLevel(): string {
  return (
    process.env.LOG_LEVEL ||
    (process.env.NODE_ENV === 'test' ? 'silent' : 'info')
  );
}

/**
 * pino-http options for nestjs-pino. autoLogging stays OFF: the Fastify
 * onResponse hook in main.ts emits the access log itself, tagged with the
 * tenant/request ids read off the raw request (the hook runs outside the
 * middleware ALS scope, so the mixin cannot see them there).
 */
export function buildPinoHttpOptions(): Params['pinoHttp'] {
  return {
    level: logLevel(),
    autoLogging: false,
    genReqId: (req) =>
      (req.headers['x-request-id'] as string) ||
      (req.headers['x-correlation-id'] as string) ||
      randomUUID(),
    mixin: () => logMixin(),
    redact: { paths: LOG_REDACT_PATHS, censor: '[REDACTED]' },
  };
}
