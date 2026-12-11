import { createHmac } from 'node:crypto';
import { ServiceUnavailableException } from '@nestjs/common';
import { OrdersEventService, OrderEvent } from './orders-event.service';
import { runWithTenant } from '../tenancy/tenant-context';

describe('OrdersEventService tenant isolation (gorust-audit-c)', () => {
  it('delivers only to the emitting tenant', () => {
    const svc = new OrdersEventService();
    const a: OrderEvent[] = [];
    const b: OrderEvent[] = [];
    svc.subscribe('tenant-a').subscribe((e) => a.push(e));
    svc.subscribe('tenant-b').subscribe((e) => b.push(e));

    runWithTenant({ tenantId: 'tenant-a', slug: 'a' }, () =>
      svc.emit({ type: 'order.created', data: { id: 'o1' } }),
    );

    expect(a).toHaveLength(1);
    expect(a[0].tenantId).toBe('tenant-a');
    expect(b).toHaveLength(0); // was: cross-tenant broadcast
  });

  it('drops events emitted without tenant context (fail closed)', () => {
    const svc = new OrdersEventService();
    const seen: OrderEvent[] = [];
    svc.subscribe('tenant-a').subscribe((e) => seen.push(e));
    svc.emit({ type: 'order.created', data: { id: 'o2' } });
    expect(seen).toHaveLength(0);
  });

  it('ignores a caller-supplied tenantId', () => {
    const svc = new OrdersEventService();
    const b: OrderEvent[] = [];
    svc.subscribe('tenant-b').subscribe((e) => b.push(e));
    runWithTenant({ tenantId: 'tenant-a', slug: 'a' }, () =>
      svc.emit({
        type: 'order.created',
        data: { id: 'o3' },
        tenantId: 'tenant-b',
      }),
    );
    expect(b).toHaveLength(0);
  });
});

describe('OrdersEventService.mintStreamToken (realtime-fanout, dark)', () => {
  const SECRET = 'test-secret-test-secret-test-secret-32';
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('fails closed (503) when unconfigured or secret too short', () => {
    const svc = new OrdersEventService();
    delete process.env['REALTIME_FANOUT_URL'];
    delete process.env['REALTIME_FANOUT_SECRET'];
    expect(() => svc.mintStreamToken('tenant-a', 'user-1')).toThrow(
      ServiceUnavailableException,
    );
    process.env['REALTIME_FANOUT_URL'] = 'http://realtime-fanout:4100';
    process.env['REALTIME_FANOUT_SECRET'] = 'short';
    expect(() => svc.mintStreamToken('tenant-a', 'user-1')).toThrow(
      ServiceUnavailableException,
    );
  });

  it('mints a tenant+user+exp bound token the Go verifier accepts', () => {
    process.env['REALTIME_FANOUT_URL'] = 'http://realtime-fanout:4100';
    process.env['REALTIME_FANOUT_SECRET'] = SECRET;
    const svc = new OrdersEventService();
    const out = svc.mintStreamToken('tenant-a', 'user-1');
    const q = new URLSearchParams(out.streamPath.split('?')[1]);
    expect(out.streamPath.startsWith('/api/realtime/stream?')).toBe(true);
    expect(q.get('tenantId')).toBe('tenant-a');
    expect(q.get('userId')).toBe('user-1');
    expect(Number(q.get('exp'))).toBe(out.exp);
    expect(out.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(out.exp).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 300);
    // Byte-identical payload to apps/realtime-fanout/server.go.
    const expected = createHmac('sha256', SECRET)
      .update(`stream.tenant-a.user-1.${out.exp}`)
      .digest('hex');
    expect(q.get('sig')).toBe(expected);
    // Wrong-tenant / wrong-user replay cannot reuse this signature.
    for (const payload of [
      `stream.tenant-b.user-1.${out.exp}`,
      `stream.tenant-a.user-2.${out.exp}`,
      `stream.tenant-a.user-1.${out.exp + 3600}`,
    ]) {
      expect(
        createHmac('sha256', SECRET).update(payload).digest('hex'),
      ).not.toBe(q.get('sig'));
    }
  });

  it('refuses dotted ids that could shift signed fields', () => {
    process.env['REALTIME_FANOUT_URL'] = 'http://realtime-fanout:4100';
    process.env['REALTIME_FANOUT_SECRET'] = SECRET;
    const svc = new OrdersEventService();
    expect(() => svc.mintStreamToken('tenant-a.user-1', 'user-1')).toThrow(
      ServiceUnavailableException,
    );
    expect(() => svc.mintStreamToken('tenant-a', 'user.1')).toThrow(
      ServiceUnavailableException,
    );
  });
});
