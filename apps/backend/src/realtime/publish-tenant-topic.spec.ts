import {
  publishTenantTopic,
  publishTenantTopics,
} from './publish-tenant-topic';
import { runWithTenant } from '../tenancy/tenant-context';
import type { TenantEventInput } from './tenant-events.service';

function harness() {
  const published: TenantEventInput[] = [];
  const events = {
    publish: (input: TenantEventInput) => published.push(input),
  } as never;
  return { events, published };
}

describe('publishTenantTopic (WS publishers, tenant isolation)', () => {
  it('publishes <topic>.updated to the ALS tenant only', () => {
    const { events, published } = harness();
    runWithTenant({ tenantId: 'tenant-a', slug: 'a' }, () =>
      publishTenantTopic(events, 'packing', {
        action: 'lock_released',
        orderId: 'o1',
      }),
    );
    expect(published).toEqual([
      {
        tenantId: 'tenant-a',
        topic: 'packing',
        type: 'packing.updated',
        data: { action: 'lock_released', orderId: 'o1' },
      },
    ]);
  });

  it('drops the event without tenant context (fail closed)', () => {
    const { events, published } = harness();
    publishTenantTopic(events, 'payments', { action: 'verified', id: 'p1' });
    expect(published).toHaveLength(0);
  });

  it('uses the trusted override when there is no tenant ALS', () => {
    const { events, published } = harness();
    publishTenantTopic(
      events,
      'entitlements',
      { action: 'registry_changed', reason: 'registry_changed' },
      'tenant-b',
    );
    expect(published).toEqual([
      {
        tenantId: 'tenant-b',
        topic: 'entitlements',
        type: 'entitlements.updated',
        data: { action: 'registry_changed', reason: 'registry_changed' },
      },
    ]);
  });

  it('is a no-op when TenantEventsService is not wired', () => {
    expect(() =>
      runWithTenant({ tenantId: 'tenant-a', slug: 'a' }, () =>
        publishTenantTopic(undefined, 'inventory', { action: 'adjusted' }),
      ),
    ).not.toThrow();
  });

  it('never throws into the write path when publish fails', () => {
    const events = {
      publish: () => {
        throw new Error('redis down');
      },
    } as never;
    expect(() =>
      runWithTenant({ tenantId: 'tenant-a', slug: 'a' }, () =>
        publishTenantTopic(events, 'dispatch', { action: 'created' }),
      ),
    ).not.toThrow();
  });

  it('co-publishes dashboard with an action-only payload', () => {
    const { events, published } = harness();
    runWithTenant({ tenantId: 'tenant-a', slug: 'a' }, () =>
      publishTenantTopics(events, ['payments', 'dashboard'], {
        action: 'verified',
        id: 'p1',
        orderId: 'o1',
        status: 'PAID',
      }),
    );
    expect(published).toEqual([
      {
        tenantId: 'tenant-a',
        topic: 'payments',
        type: 'payments.updated',
        data: { action: 'verified', id: 'p1', orderId: 'o1', status: 'PAID' },
      },
      {
        tenantId: 'tenant-a',
        topic: 'dashboard',
        type: 'dashboard.updated',
        data: { action: 'verified' },
      },
    ]);
  });
});
