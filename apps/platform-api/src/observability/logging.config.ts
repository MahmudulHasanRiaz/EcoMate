import { randomUUID } from 'node:crypto';
import type { Params } from 'nestjs-pino';
import { getRequestId } from './request-context';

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

/**
 * Phase 8 Stage 2 item 19 — structured JSON logging for the platform API.
 * Every line carries `requestId` (from RequestIdMiddleware's ALS) and
 * `service`. The platform API has no tenant ALS — platform requests are
 * operator-scoped, not tenant-scoped — so there is no tenantId field here;
 * tenant ids appear in message payloads where a job acts on a tenant.
 *
 * Installed via app.useLogger() in main.ts, so the existing
 * `new Logger(X)` call sites keep working unchanged.
 */
export const LOG_REDACT_PATHS = [
  'password',
  'passwordHash',
  'newPassword',
  'currentPassword',
  'tempPassword',
  'token',
  'accessToken',
  'refreshToken',
  'secret',
  'mfaSecret',
  'verificationToken',
  'inviteToken',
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
  const fields: Record<string, string> = { service: 'platform-api' };
  const requestId = getRequestId();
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
 * autoLogging stays OFF: the Fastify onResponse hook in main.ts emits the
 * access log itself (the hook runs outside the middleware ALS scope, so it
 * reads the request id off the raw request instead of the mixin).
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
