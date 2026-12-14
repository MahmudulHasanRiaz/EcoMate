/**
 * Signed, self-contained tokens for Unified Inbox:
 * - OAuth `state` for channel connect callbacks (tenant + channel +
 *   nonce + expiry, 15 min). The callback arrives on the public API
 *   host with no tenant session, so the tenant MUST come from this
 *   HMAC-signed payload — forged/expired state fails closed.
 * - Website-chat visitor token (tenant + conversation + visitor id,
 *   30 days) so a storefront visitor can read/send only their own
 *   conversation.
 * Signing secret reuses the encryption-key chain (OAUTH_STATE_SECRET
 * first, then APP_ENCRYPTION_KEY / LICENSE_ENCRYPTION_KEY), same as
 * store-oauth-state.ts. No secret configured → throw (fail closed).
 */
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';

export const INBOX_STATE_TTL_MS = 15 * 60 * 1000;
export const VISITOR_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function secret(): string {
  const value =
    process.env.OAUTH_STATE_SECRET ||
    process.env.APP_ENCRYPTION_KEY ||
    process.env.LICENSE_ENCRYPTION_KEY ||
    '';
  if (!value.trim()) {
    throw new Error(
      'OAUTH_STATE_SECRET / APP_ENCRYPTION_KEY is not configured; inbox tokens cannot be signed',
    );
  }
  return value;
}

function sign(payload: Record<string, unknown>): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url',
  );
  const mac = createHmac('sha256', secret()).update(body).digest('base64url');
  return `${body}.${mac}`;
}

function verify<T extends Record<string, unknown>>(
  token: string,
  kind: string,
): T | null {
  const [body, mac] = String(token ?? '').split('.');
  if (!body || !mac) return null;
  let expected: string;
  try {
    expected = createHmac('sha256', secret()).update(body).digest('base64url');
  } catch {
    return null;
  }
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8'),
    ) as T;
    if (payload['kind'] !== kind) return null;
    if (typeof payload['exp'] !== 'number' || payload['exp'] < Date.now()) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export interface InboxOAuthState {
  kind: 'inbox-oauth';
  tenantId: string;
  channel: string;
  /** Sales Channels entity chosen before OAuth (optional). */
  salesChannelEntityId?: string;
  /** Admin origin to postMessage completion to (central connect page). */
  returnOrigin?: string;
  nonce: string;
  exp: number;
}

export function signInboxState(
  tenantId: string,
  channel: string,
  salesChannelEntityId?: string,
  returnOrigin?: string,
): string {
  return sign({
    kind: 'inbox-oauth',
    tenantId,
    channel,
    ...(salesChannelEntityId ? { salesChannelEntityId } : {}),
    ...(returnOrigin ? { returnOrigin } : {}),
    nonce: randomUUID(),
    exp: Date.now() + INBOX_STATE_TTL_MS,
  });
}

export function verifyInboxState(token: string): InboxOAuthState | null {
  return verify<InboxOAuthState & Record<string, unknown>>(
    token,
    'inbox-oauth',
  ) as InboxOAuthState | null;
}

export interface VisitorToken {
  kind: 'inbox-visitor';
  tenantId: string;
  conversationId: string;
  visitorId: string;
  exp: number;
}

export function signVisitorToken(
  tenantId: string,
  conversationId: string,
  visitorId: string,
): string {
  return sign({
    kind: 'inbox-visitor',
    tenantId,
    conversationId,
    visitorId,
    exp: Date.now() + VISITOR_TOKEN_TTL_MS,
  });
}

export function verifyVisitorToken(token: string): VisitorToken | null {
  return verify<VisitorToken & Record<string, unknown>>(
    token,
    'inbox-visitor',
  ) as VisitorToken | null;
}

/** Constant-time HMAC-SHA256 hex check (Meta X-Hub-Signature-256). */
export function verifyHmacSha256Hex(
  rawBody: Buffer,
  secretValue: string,
  providedHex: string,
): boolean {
  if (!secretValue || !providedHex) return false;
  const expected = createHmac('sha256', secretValue)
    .update(rawBody)
    .digest('hex');
  const a = Buffer.from(providedHex.toLowerCase());
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Short-lived Socket.IO handshake ticket (60s). Issued only by an
 * already-authenticated HTTP endpoint (admin session + feature +
 * permission, or visitor token + conversation), so the socket layer
 * never accepts a long-lived credential in a URL and reconnects fetch
 * a fresh ticket through Socket.IO's auth callback. */
export const INBOX_SOCKET_TICKET_TTL_MS = 60 * 1000;

export interface InboxSocketTicket {
  kind: 'inbox-socket';
  tenantId: string;
  actor: 'admin' | 'visitor';
  userId?: string;
  permissions?: string[];
  conversationId?: string;
  nonce: string;
  exp: number;
}

export function signInboxSocketTicket(
  input: Omit<InboxSocketTicket, 'kind' | 'nonce' | 'exp'>,
): string {
  return sign({
    kind: 'inbox-socket',
    ...input,
    nonce: randomUUID(),
    exp: Date.now() + INBOX_SOCKET_TICKET_TTL_MS,
  });
}

export function verifyInboxSocketTicket(
  token: string,
): InboxSocketTicket | null {
  const payload = verify<InboxSocketTicket & Record<string, unknown>>(
    token,
    'inbox-socket',
  );
  if (!payload?.tenantId) return null;
  if (payload.actor === 'admin' && !payload.userId) return null;
  if (payload.actor === 'visitor' && !payload.conversationId) return null;
  if (payload.actor !== 'admin' && payload.actor !== 'visitor') return null;
  return payload as InboxSocketTicket;
}
