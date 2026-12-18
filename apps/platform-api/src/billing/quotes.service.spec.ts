import { QuotesService } from './quotes.service';

function makeService() {
  const quotes: any[] = [];
  const prisma: any = {
    tenant: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === 'tenant-1' ? { id: 'tenant-1' } : null,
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
        Object.assign(row, data);
        return row;
      }),
    },
  };
  const audit: any = { record: jest.fn().mockResolvedValue(undefined) };
  const tenants: any = {
    changePlan: jest.fn(async () => ({ ok: true })),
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
    service: new QuotesService(prisma, audit, tenants, pricing),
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
    expect(pricing.setOverride).toHaveBeenCalledWith(
      'tenant-1',
      { key: 'per_order_rate', value: 5, note: `Quote ${quote.id}` },
      'op-1',
      undefined,
    );
    expect(tenants.changePlan).toHaveBeenCalledWith(
      'tenant-1',
      { planVersionId: 'pv-1', effectiveAt: 'immediate' },
      'op-1',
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
    const { service } = makeService();
    const q1 = await service.create('tenant-1', { planId: 'plan-1' }, 'op-1');
    const declined = await service.decline(q1.id, 'Too expensive', 'op-1');
    expect(declined.status).toBe('DECLINED');
    expect(declined.declineReason).toBe('Too expensive');

    const q2 = await service.create('tenant-1', { planId: 'plan-1' }, 'op-1');
    await service.send(q2.id, 'op-1');
    const expired = await service.expireDue(new Date(Date.now() + 31 * 86_400_000));
    expect(expired).toBe(1);
    expect(q2.status).toBe('EXPIRED');
  });
});
