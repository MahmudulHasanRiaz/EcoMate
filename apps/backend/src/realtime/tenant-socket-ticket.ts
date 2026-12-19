/**
 * Short-lived Socket.IO handshake ticket for the /tenant namespace
 * (60s), reusing the Unified Inbox ticket pattern
 * (inbox/inbox-state.ts signInboxSocketTicket): issued only by an
 * already-guarded HTTP endpoint, so the socket layer never accepts a
 * long-lived credential and reconnects mint a fresh ticket through
 * Socket.IO's auth callback.
 *
 * Deliberately a DISTINCT kind ('tenant-socket' vs 'inbox-socket'):
 * an inbox ticket (view_inbox only) must never join tenant topic
 * rooms, and vice versa. Signing secret reuses the same chain as
 * inbox-state (OAUTH_STATE_SECRET, then APP_ENCRYPTION_KEY /
 * LICENSE_ENCRYPTION_KEY); no secret configured -> sign throws,
 * verify fails closed.
 *
 * Topics are resolved from the staff member's effective permissions
 * at mint time and signed into the ticket; the gateway joins exactly
 * those topic rooms and never accepts client-supplied tenant/topic
 * ids. Sockets are force-disconnected after 15 minutes (gateway), so
 * a permission/feature revocation cannot ride a forever connection.
 */
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';

export const TENANT_SOCKET_TICKET_TTL_MS = 60 * 1000;

export const TENANT_TOPICS = [
  'orders',
  'packing',
  'payments',
  'dispatch',
  'inventory',
  'dashboard',
  'entitlements',
] as const;
export type TenantTopic = (typeof TENANT_TOPICS)[number];

/**
 * Topic -> permission keys that grant it (any one suffices). Keys are
 * catalogue keys from permissions/permission-catalogue.ts, including
 * the verbatim legacy keys controllers actually check
 * (manage_packing) alongside their generated doubled forms
 * (manage_packing_packing, manage_dispatch_dispatch).
 *
 * 'entitlements' has no permission gate: every staff member must
 * react to a plan/feature/billing change (lock/unlock) without a
 * reload. Publishers on this topic MUST send invalidation-only
 * payloads (e.g. { reason: 'plan_changed' }), never billing amounts
 * or payment details.
 */
export const TENANT_TOPIC_PERMISSIONS: Record<TenantTopic, readonly string[]> = {
  orders: ['view_orders', 'create_orders', 'edit_orders', 'change_status_orders'],
  packing: ['manage_packing', 'manage_packing_packing'],
  payments: ['view_payments', 'edit_payments', 'approve_payments'],
  dispatch: ['manage_dispatch', 'manage_dispatch_dispatch', 'book_courier_orders'],
  inventory: [
    'view_inventory',
    'edit_inventory',
    'manage_stock',
    'adjust_stock_inventory',
  ],
  dashboard: ['view_analytics', 'view_financial_summary'],
  entitlements: [],
};

/** Topics a staff member may join. Owner/admin roles hold every
 * catalogue key via the effective-permissions loader (same assumption
 * the inbox ticket relies on); the role check keeps that true even
 * if a principal arrives without the expanded permission list. */
export function topicsForStaff(
  role: string | undefined,
  permissions: readonly string[] | undefined,
): TenantTopic[] {
  if (role === 'superadmin' || role === 'admin') return [...TENANT_TOPICS];
  const granted = new Set(permissions ?? []);
  return TENANT_TOPICS.filter((topic) => {
    const keys = TENANT_TOPIC_PERMISSIONS[topic];
    return keys.length === 0 || keys.some((key) => granted.has(key));
  });
}

export interface TenantSocketTicket {
  kind: 'tenant-socket';
  tenantId: string;
  userId: string;
  role?: string;
  topics: TenantTopic[];
  nonce: string;
  exp: number;
}

function secret(): string {
  const value =
    process.env.OAUTH_STATE_SECRET ||
    process.env.APP_ENCRYPTION_KEY ||
    process.env.LICENSE_ENCRYPTION_KEY ||
    '';
  if (!value.trim()) {
    throw new Error(
      'OAUTH_STATE_SECRET / APP_ENCRYPTION_KEY is not configured; tenant socket tickets cannot be signed',
    );
  }
  return value;
}

export function signTenantSocketTicket(
  input: Omit<TenantSocketTicket, 'kind' | 'nonce' | 'exp'>,
): string {
  const payload: TenantSocketTicket = {
    kind: 'tenant-socket',
    ...input,
    // Never sign a topic outside the known set, whatever the caller did.
    topics: input.topics.filter((t) => TENANT_TOPICS.includes(t)),
    nonce: randomUUID(),
    exp: Date.now() + TENANT_SOCKET_TICKET_TTL_MS,
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const mac = createHmac('sha256', secret()).update(body).digest('base64url');
  return `${body}.${mac}`;
}

export function verifyTenantSocketTicket(
  token: string,
): TenantSocketTicket | null {
  const [body, mac] = String(token ?? '').split('.');
  if (!body || !mac) return null;
  let expected: string;
  try {
    expected = createHmac('sha256', secret()).update(body).digest('base64url');
  } catch {
    return null; // no secret configured: fail closed
  }
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8'),
    ) as TenantSocketTicket;
    if (payload.kind !== 'tenant-socket') return null;
    if (typeof payload.exp !== 'number' || payload.exp < Date.now()) return null;
    if (!payload.tenantId || !payload.userId) return null;
    if (!Array.isArray(payload.topics)) return null;
    // Re-validate the signed topic list against the known set so a
    // future/foreign topic name can never become a room name.
    payload.topics = payload.topics.filter((t) => TENANT_TOPICS.includes(t));
    return payload;
  } catch {
    return null;
  }
}
