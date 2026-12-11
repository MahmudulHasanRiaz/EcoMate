import { Injectable, NestMiddleware } from '@nestjs/common';
import { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'async_hooks';

export const correlationIdStorage = new AsyncLocalStorage<string>();

/** Bounded, header/log-safe correlation ids only. */
export function isValidCorrelationId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(value);
}

/**
 * Inbound correlation id from request headers (x-correlation-id, then
 * x-request-id), or undefined when absent/invalid. Courier handlers
 * use this so a forwarded delivery keeps the id Go stamped on it.
 */
export function inboundCorrelationId(
  headers: Record<string, unknown> | undefined,
): string | undefined {
  const correlation = headers?.['x-correlation-id'];
  if (isValidCorrelationId(correlation)) return correlation;
  const request = headers?.['x-request-id'];
  if (isValidCorrelationId(request)) return request;
  return undefined;
}

/**
 * Outbound propagation (launch-gap audit 2026-12-10): internal HTTP
 * clients spread this into their headers so the ambient request id
 * traces across backend -> platform-api / auth. Empty outside a
 * request context (background jobs) — no fabricated id.
 */
export function correlationHeaders(): Record<string, string> {
  const id = correlationIdStorage.getStore();
  return id ? { 'x-correlation-id': id } : {};
}

@Injectable()
export class CorrelationIdMiddleware implements NestMiddleware {
  use(req: IncomingMessage, res: ServerResponse, next: () => void) {
    const correlationId = inboundCorrelationId(req.headers) || randomUUID();
    correlationIdStorage.run(correlationId, () => {
      res.setHeader('x-correlation-id', correlationId);
      next();
    });
  }
}
