import { createHmac } from 'crypto';
import {
  signTenantSocketTicket,
  topicsForStaff,
  verifyTenantSocketTicket,
  TENANT_TOPICS,
} from './tenant-socket-ticket';
import {
  TenantEventsService,
  tenantRoom,
  tenantTopicRoom,
  TENANT_NAMESPACE,
} from './tenant-events.service';
import { TENANT_GATEWAY_OPTIONS } from './tenant-realtime.gateway';

const savedEnv = { ...process.env };
beforeAll(() => {
  process.env.OAUTH_STATE_SECRET = 'test-secret-for-tenant-ticket-signing';
});
afterAll(() => {
  process.env = { ...savedEnv };
});

describe('tenant socket ticket (inbox pattern, distinct kind)', () => {
  it('round-trips tenant/user/topics', () => {
    const token = signTenantSocketTicket({
      tenantId: 'tenant-a',
      userId: 'user-1',
      role: 'employee',
      topics: ['orders', 'entitlements'],
    });
    const ticket = verifyTenantSocketTicket(token);
    expect(ticket?.tenantId).toBe('tenant-a');
    expect(ticket?.userId).toBe('user-1');
    expect(ticket?.topics).toEqual(['orders', 'entitlements']);
  });

  it('rejects tampered, empty and foreign-kind tickets', () => {
    const token = signTenantSocketTicket({
      tenantId: 'tenant-a',
      userId: 'user-1',
      topics: ['orders'],
    });
    const [body, mac] = token.split('.');
    const forgedBody = Buffer.from(
      JSON.stringify({
        kind: 'tenant-socket',
        tenantId: 'tenant-b',
        userId: 'user-1',
        topics: ['orders'],
        nonce: 'x',
        exp: Date.now() + 60_000,
      }),
      'utf8',
    ).toString('base64url');
    expect(verifyTenantSocketTicket(`${forgedBody}.${mac}`)).toBeNull();
    expect(verifyTenantSocketTicket('')).toBeNull();
    expect(verifyTenantSocketTicket('not-a-ticket')).toBeNull();
    expect(body).toBeTruthy();
    // An inbox-kind payload signed with the same secret must not
    // verify here (kind check), and vice versa by construction.
    const inboxBody = Buffer.from(
      JSON.stringify({
        kind: 'inbox-socket',
        tenantId: 'tenant-a',
        actor: 'admin',
        userId: 'user-1',
        topics: ['orders'],
        nonce: 'x',
        exp: Date.now() + 60_000,
      }),
      'utf8',
    ).toString('base64url');
    const inboxMac = createHmac('sha256', process.env.OAUTH_STATE_SECRET!)
      .update(inboxBody)
      .digest('base64url');
    expect(verifyTenantSocketTicket(`${inboxBody}.${inboxMac}`)).toBeNull();
  });

  it('strips unknown topics at sign and verify time', () => {
    const token = signTenantSocketTicket({
      tenantId: 'tenant-a',
      userId: 'user-1',
      topics: ['orders', 'tenant-b:topic:orders' as never],
    });
    expect(verifyTenantSocketTicket(token)?.topics).toEqual(['orders']);
  });
});

describe('topicsForStaff', () => {
  it('owner/admin get every topic', () => {
    expect(topicsForStaff('admin', [])).toEqual([...TENANT_TOPICS]);
    expect(topicsForStaff('superadmin', undefined)).toEqual([...TENANT_TOPICS]);
  });

  it('employee topics follow effective permissions; entitlements always', () => {
    expect(topicsForStaff('employee', ['view_orders'])).toEqual([
      'orders',
      'entitlements',
    ]);
    expect(topicsForStaff('employee', ['manage_packing'])).toEqual([
      'packing',
      'entitlements',
    ]);
    expect(topicsForStaff('employee', ['manage_dispatch_dispatch'])).toEqual([
      'dispatch',
      'entitlements',
    ]);
    expect(topicsForStaff('employee', [])).toEqual(['entitlements']);
    expect(topicsForStaff('employee', ['view_inbox'])).toEqual([
      'entitlements',
    ]);
  });
});

describe('TenantEventsService.publish', () => {
  function harness() {
    // No Redis: local-server fallback path.
    const svc = new TenantEventsService(() => null, 30_000);
    const sent: Array<{ room: string; type: string; payload: any }> = [];
    svc.attachServer({
      to: (room: string) => ({
        emit: (type: string, payload: unknown) =>
          sent.push({ room, type, payload }),
      }),
    } as never);
    return { svc, sent };
  }

  it('emits the envelope to the tenant topic room only', () => {
    const { svc, sent } = harness();
    svc.publish({
      tenantId: 'tenant-a',
      topic: 'orders',
      type: 'order.created',
      data: { id: 'o1' },
    });
    // Typed event + generic tenant.invalidate, both to the topic room only.
    expect(sent).toHaveLength(2);
    expect(sent[1].room).toBe(tenantTopicRoom('tenant-a', 'orders'));
    expect(sent[1].type).toBe('tenant.invalidate');
    expect(sent[1].payload).toBe(sent[0].payload);
    expect(sent[0].room).toBe(tenantTopicRoom('tenant-a', 'orders'));
    expect(sent[0].room).not.toBe(tenantRoom('tenant-a'));
    expect(sent[0].type).toBe('order.created');
    expect(sent[0].payload).toMatchObject({
      tenantId: 'tenant-a',
      topic: 'orders',
      type: 'order.created',
      data: { id: 'o1' },
    });
    expect(sent[0].payload.id).toBeTruthy();
    expect(sent[0].payload.at).toBeTruthy();
  });

  it('fails closed without tenantId or with an unknown topic', () => {
    const { svc, sent } = harness();
    svc.publish({ tenantId: '', topic: 'orders', type: 'order.created' });
    svc.publish({
      tenantId: 'tenant-a',
      topic: 'nope' as never,
      type: 'order.created',
    });
    expect(sent).toHaveLength(0);
  });
});

describe('tenant gateway transport contract', () => {
  it('is /tenant, websocket-only, on the shared socket.io path', () => {
    expect(TENANT_NAMESPACE).toBe('/tenant');
    expect(TENANT_GATEWAY_OPTIONS.namespace).toBe('/tenant');
    expect(TENANT_GATEWAY_OPTIONS.path).toBe('/api/socket.io');
    expect(TENANT_GATEWAY_OPTIONS.transports).toEqual(['websocket']);
  });
});
