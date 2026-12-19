import { OrdersEventService } from './orders-event.service';
import { runWithTenant } from '../tenancy/tenant-context';
import type { TenantEventInput } from '../realtime/tenant-events.service';

function harness() {
  const published: TenantEventInput[] = [];
  const svc = new OrdersEventService({
    publish: (input: TenantEventInput) => published.push(input),
  } as never);
  return { svc, published };
}

describe('OrdersEventService WS publish (tenant isolation, gorust-audit-c)', () => {
  it('publishes to the emitting tenant orders topic only', () => {
    const { svc, published } = harness();
    runWithTenant({ tenantId: 'tenant-a', slug: 'a' }, () =>
      svc.emit({ type: 'order.created', data: { id: 'o1' } }),
    );
    expect(published).toEqual([
      {
        tenantId: 'tenant-a',
        topic: 'orders',
        type: 'order.created',
        data: { id: 'o1' },
      },
    ]);
  });

  it('drops events emitted without tenant context (fail closed)', () => {
    const { svc, published } = harness();
    svc.emit({ type: 'order.created', data: { id: 'o2' } });
    expect(published).toHaveLength(0);
  });

  it('ignores a caller-supplied tenantId', () => {
    const { svc, published } = harness();
    runWithTenant({ tenantId: 'tenant-a', slug: 'a' }, () =>
      svc.emit({
        type: 'order.created',
        data: { id: 'o3' },
        tenantId: 'tenant-b',
      }),
    );
    expect(published).toHaveLength(1);
    expect(published[0].tenantId).toBe('tenant-a');
  });

  it('never throws into the order-write path when publish fails', () => {
    const svc = new OrdersEventService({
      publish: () => {
        throw new Error('redis down');
      },
    } as never);
    expect(() =>
      runWithTenant({ tenantId: 'tenant-a', slug: 'a' }, () =>
        svc.emit({ type: 'order.status_changed', data: { id: 'o4' } }),
      ),
    ).not.toThrow();
  });
});
