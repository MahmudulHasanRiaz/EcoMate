import { QuotesService } from './quotes.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

function makeService() {
  const quotes: any[] = [];
  const prisma: any = {
    tenant: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === 'tenant-1' ? { id: 'tenant-1', slug: 'acme' } : null,
      ),
    },
    plan: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === 'plan-1' ? { id: 'plan-1', isActive: true } : null,
      ),
    },
    planVersion: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === 'pv-1'
          ? { id: 'pv-1', planId: 'plan-1', archivedAt: null }
          : null,
      ),
      findFirst: jest.fn(async () => ({ id: 'pv-1' })),
    },
    quote: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `q-${quotes.length + 1}`, ...data };
        quotes.push(row);
        return row;
      }),
      findUnique: jest.fn(async ({ where }: any) =>
        quotes.find((q) => q.id === where.id) ?? null,
      ),
      findMany: jest.fn(async ({ where }: any) =>
        quotes.filter((q) => !where?.status || q.status === where.status),
      ),
      update: jest.fn(async ({ where, data }: any) => {
        const row = quotes.find((q) => q.id === where.id);
        if (row) Object.assign(row, data);
        return row;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const q of quotes) {
          if (where?.id && q.id !== where.id) continue;
          if (where?.status && q.status !== where.status) continue;
          Object.assign(q, data);
          count += 1;
        }
        return { count };
      }),
    },
    tenantPricingOverride: {
      findFirst: jest.fn(async () => null),
      findUnique: jest.fn(async () => null),
      upsert: jest.fn(async ({ create }: any) => ({ id: 'ovr-1', ...create })),
      create: jest.fn(async ({ data }: any) => ({ id: 'ovr-1', ...data })),
    },
    auditLog: { create: jest.fn(async ({ data }: any) => ({ id: 'log-1', ...data })) },
  };
  const audit: any = { record: jest.fn().mockResolvedValue(undefined) };
  const tenants: any = {
    changePlan: jest.fn(async () => ({ ok: true })),
    prepareChangePlanRow: jest.fn(async () => ({ prepared: true })),
    changePlanRow: jest.fn(async () => ({ ok: true })),
  };
  const pricing: any = {
    setOverride: jest.fn(async () => ({ ok: true })),
  };
  return {
    prisma,
    audit,
    tenants,
    pricing,
    quotes,
    service: withActor(new QuotesService(audit as any, tenants as any, pricing as any, attachSqlFake(prisma, audit) as any)),
  };
}

describe('QuotesService (F2)', () => {
  it('creates a draft quote on the latest version when none is given', async () => {
    const { service } = makeService();
    const quote = await service.create(
      'tenant-1',
      { planId: 'plan-1', note: 'Tailored for Acme' },
      'op-1',
    );
    expect(quote.status).toBe('DRAFT');
    expect(quote.planVersionId).toBe('pv-1');
    expect(quote.validUntil!.getTime()).toBeGreaterThan(Date.now());
  });

  it('rejects an invalid quoted pricing document', async () => {
    const { service } = makeService();
    await expect(
      service.create('tenant-1', {
        planId: 'plan-1',
        pricing: { pricing: { bogusKey: true } },
      }),
    ).rejects.toThrow('Quoted pricing is invalid');
  });

  it('send moves DRAFT → SENT; accept applies overrides + plan change and marks ACCEPTED', async () => {
    const { service, tenants, pricing } = makeService();
    const quote = await service.create(
      'tenant-1',
      {
        planId: 'plan-1',
        pricing: { overrides: [{ key: 'per_order_rate', value: 5 }] },
      },
      'op-1',
    );
    const sent = await service.send(quote.id, 'op-1');
    expect(sent.status).toBe('SENT');
    const accepted = await service.accept(quote.id, 'op-1');
    expect(accepted.status).toBe('ACCEPTED');
    // Overrides now apply in-tx (TenantPricingOverride upsert +
    // audit row), plan change via the tenants tx form.
    expect(tenants.prepareChangePlanRow).toHaveBeenCalledWith(
      'tenant-1',
      { planVersionId: 'pv-1', effectiveAt: 'immediate' },
      'op-1',
    );
    expect(tenants.changePlanRow).toHaveBeenCalledWith(
      expect.anything(),
      'tenant-1',
      { planVersionId: 'pv-1', effectiveAt: 'immediate' },
      'op-1',
      { prepared: true },
    );
  });

  it('a draft cannot be accepted and an expired quote cannot be accepted', async () => {
    const { service, quotes } = makeService();
    const quote = await service.create('tenant-1', { planId: 'plan-1' }, 'op-1');
    await expect(service.accept(quote.id, 'op-1')).rejects.toThrow(
      'Only a sent quote can be accepted',
    );
    await service.send(quote.id, 'op-1');
    quotes[0].validUntil = new Date(Date.now() - 1000);
    await expect(service.accept(quote.id, 'op-1')).rejects.toThrow(
      'has expired',
    );
  });

  it('decline records a reason; expireDue expires stale sent quotes', async () => {
    const { service, quotes, prisma } = makeService();
    const q1 = await service.create('tenant-1', { planId: 'plan-1' }, 'op-1');
    const declined = await service.decline(q1.id, 'Too expensive', 'op-1');
    expect(declined.status).toBe('DECLINED');
    expect(declined.declineReason).toBe('Too expensive');

    const q2 = await service.create('tenant-1', { planId: 'plan-1' }, 'op-1');
    await service.send(q2.id, 'op-1');
    const expired = await service.expireDue(new Date(Date.now() + 31 * 86_400_000));
    expect(expired).toBe(1);
    expect(quotes.find((q: any) => q.id === q2.id).status).toBe('EXPIRED');
  });
});
