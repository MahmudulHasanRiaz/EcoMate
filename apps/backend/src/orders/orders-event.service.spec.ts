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
