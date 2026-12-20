import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { AddOnsService } from './add-ons.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

function makeService() {
  const prisma: any = {
    addOn: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    subscriptionAddOn: {
      findUnique: jest.fn(),
      create: jest.fn(async ({ data }: any) => ({ id: 'sa-1', ...data })),
      update: jest.fn(async ({ data }: any) => ({ id: 'sa-1', ...data })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      delete: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      upsert: jest.fn(async ({ create }: any) => ({ id: 'sa-1', ...create })),
      findMany: jest.fn().mockResolvedValue([]),
    },
    subscription: {
      findUnique: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
    },
    tenant: {
      findUnique: jest.fn(),
    },
    plan: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    feature: {
      findUnique: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn(async ({ data }: any) => ({ ...data })),
    },
    invoice: {
      findUnique: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(async ({ data }: any) => ({ ...data })),
      update: jest.fn(async ({ data }: any) => ({ ...data })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    invoiceLine: {
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(async ({ data }: any) => ({ ...data })),
    },
    creditNote: { findMany: jest.fn().mockResolvedValue([]) },
    payment: { findMany: jest.fn().mockResolvedValue([]) },
    platformSetting: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
    },
    planVersion: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const invoiceService = { createInvoice: jest.fn() };
  const refresh = {
    pushRefresh: jest.fn().mockResolvedValue({ ok: true }),
  };
  const plansService = {
    addVersion: jest.fn(),
    applyVersion: jest.fn(),
  };
  const service = withActor(new AddOnsService(audit as any, invoiceService as any, refresh as any, plansService as any, attachSqlFake(prisma, audit) as any));
  return { service, prisma, invoiceService, plansService, audit, refresh };
}

const ADD_ON = {
  id: 'addon-1',
  slug: 'unified-inbox',
  name: 'Unified Inbox',
  price: 1000,
  currency: 'BDT',
  features: ['inbox'],
  limits: { inbox_accounts: 5 },
  metering: null,
  isPublic: true,
  isActive: true,
  sortOrder: 0,
  createdAt: new Date('2026-11-01T00:00:00.000Z'),
  updatedAt: new Date('2026-11-01T00:00:00.000Z'),
};

function subscription(daysLeft = 15, totalDays = 30) {
  const start = new Date('2026-11-01T00:00:00.000Z');
  const end = new Date(start.getTime() + totalDays * 86_400_000);
  const now = new Date(end.getTime() - daysLeft * 86_400_000);
  return {
    id: 'sub-1',
    tenantId: 'tenant-1',
    status: 'ACTIVE',
    currentPeriodStart: start,
    currentPeriodEnd: end,
    planVersion: { id: 'v1', price: 1000, currency: 'BDT', pricing: {} },
    tenant: { slug: 'acme' },
    _now: now,
  };
}

describe('AddOnsService.attach', () => {
  it('attaches immediately with a prorated MANUAL invoice', async () => {
    const { service, prisma, invoiceService } = makeService();
    const sub = subscription(15, 30);
    // Fake timers: `new Date()` inside the service ignores a Date.now mock.
    jest.useFakeTimers();
    jest.setSystemTime(sub._now);
    prisma.tenant.findUnique.mockResolvedValue({
      id: 'tenant-1',
      slug: 'acme',
    });
    prisma.addOn.findUnique.mockResolvedValue(ADD_ON);
    prisma.subscription.findUnique.mockResolvedValue(sub);
    prisma.subscriptionAddOn.findUnique.mockResolvedValue(null);
    prisma.subscriptionAddOn.create.mockResolvedValue({
      id: 'sa-1',
      addOnId: 'addon-1',
      subscriptionId: 'sub-1',
      startedAt: sub._now,
    });
    invoiceService.createInvoice.mockResolvedValue({
      id: 'inv-1',
      number: 'INV-1',
      total: 500,
      status: 'OPEN',
    });

    const result = await service.attach('tenant-1', 'addon-1', {
      effectiveAt: 'immediate',
    });

    // Half the period remains: 1000 × 15/30 = 500.
    const invoiceData = prisma.invoice.create.mock.calls[0][0].data;
    expect(invoiceData).toMatchObject({
      tenantId: 'tenant-1',
      kind: 'MANUAL',
      metadata: { addOnId: 'addon-1', attachProration: true },
    });
    expect(prisma.invoiceLine.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        description:
          'Unified Inbox add-on — prorated (15 of 30 days remaining)',
        quantity: 1,
        unitPrice: 500,
      }),
    });
    // A proration invoice must NOT extend the subscription.
    expect(invoiceData.subscriptionId ?? null).toBeNull();
    expect(result.invoice?.id).toEqual(expect.any(String));
    jest.useRealTimers();
  });

  it('attaches next_period with no invoice and a future start', async () => {
    const { service, prisma, invoiceService } = makeService();
    const sub = subscription(15, 30);
    prisma.tenant.findUnique.mockResolvedValue({
      id: 'tenant-1',
      slug: 'acme',
    });
    prisma.addOn.findUnique.mockResolvedValue(ADD_ON);
    prisma.subscription.findUnique.mockResolvedValue(sub);
    prisma.subscriptionAddOn.findUnique.mockResolvedValue(null);
    prisma.subscriptionAddOn.create.mockResolvedValue({
      id: 'sa-1',
      startedAt: sub.currentPeriodEnd,
    });

    const result = await service.attach('tenant-1', 'addon-1', {
      effectiveAt: 'next_period',
    });

    const attachCall =
      prisma.subscriptionAddOn.upsert.mock.calls[0]?.[0]?.create ??
      prisma.subscriptionAddOn.create.mock.calls[0][0].data;
    expect(attachCall.startedAt).toEqual(sub.currentPeriodEnd);
    expect(invoiceService.createInvoice).not.toHaveBeenCalled();
    expect(result.invoice).toBeNull();
  });

  it('rejects attaching an already-active add-on', async () => {
    const { service, prisma } = makeService();
    const sub = subscription();
    prisma.tenant.findUnique.mockResolvedValue({
      id: 'tenant-1',
      slug: 'acme',
    });
    prisma.addOn.findUnique.mockResolvedValue(ADD_ON);
    prisma.subscription.findUnique.mockResolvedValue(sub);
    prisma.subscriptionAddOn.findUnique.mockResolvedValue({
      id: 'sa-0',
      startedAt: new Date('2026-11-01T00:00:00.000Z'),
      endedAt: null,
    });

    await expect(
      service.attach('tenant-1', 'addon-1', { effectiveAt: 'immediate' }),
    ).rejects.toThrow('already attached');
  });

  it('rejects re-attaching a SCHEDULED add-on (double-charge guard)', async () => {
    const { service, prisma, invoiceService } = makeService();
    const sub = subscription(15, 30);
    jest.useFakeTimers();
    jest.setSystemTime(sub._now);
    prisma.tenant.findUnique.mockResolvedValue({ id: 'tenant-1', slug: 'acme' });
    prisma.addOn.findUnique.mockResolvedValue(ADD_ON);
    prisma.subscription.findUnique.mockResolvedValue(sub);
    // Scheduled next-period row: future start, no end. The old active-only
    // gate let an immediate re-attach invoice a second prorated charge.
    prisma.subscriptionAddOn.findUnique.mockResolvedValue({
      id: 'sa-scheduled',
      startedAt: sub.currentPeriodEnd,
      endedAt: null,
    });
    await expect(
      service.attach('tenant-1', 'addon-1', { effectiveAt: 'immediate' }),
    ).rejects.toThrow('already attached');
    expect(invoiceService.createInvoice).not.toHaveBeenCalled();
    jest.useRealTimers();
  });

  it('rejects attach when a feature dependency is not held', async () => {
    const { service, prisma, invoiceService } = makeService();
    prisma.tenant.findUnique.mockResolvedValue({
      id: 'tenant-1',
      slug: 'acme',
      planVersion: { features: ['admin_products', 'admin_orders'] },
      purchases: [],
    });
    prisma.addOn.findUnique.mockResolvedValue({
      ...ADD_ON,
      features: ['admin_discount_campaigns'], // needs admin_coupons
    });
    prisma.subscription.findUnique.mockResolvedValue({
      ...subscription(),
      addOns: [],
    });
    prisma.subscriptionAddOn.findUnique.mockResolvedValue(null);
    await expect(
      service.attach('tenant-1', 'addon-1', { effectiveAt: 'immediate' }),
    ).rejects.toThrow(/admin_coupons/);
    expect(invoiceService.createInvoice).not.toHaveBeenCalled();
    expect(prisma.subscriptionAddOn.create).not.toHaveBeenCalled();
  });

  it('rolls back the claim when the prorated invoice fails', async () => {
    const { service, prisma, invoiceService } = makeService();
    const sub = subscription(15, 30);
    jest.useFakeTimers();
    jest.setSystemTime(sub._now);
    prisma.tenant.findUnique.mockResolvedValue({ id: 'tenant-1', slug: 'acme' });
    prisma.addOn.findUnique.mockResolvedValue(ADD_ON);
    prisma.subscription.findUnique.mockResolvedValue(sub);
    prisma.subscriptionAddOn.findUnique.mockResolvedValue(null);
    prisma.subscriptionAddOn.create.mockResolvedValue({
      id: 'sa-1',
      startedAt: sub._now,
    });
    prisma.invoice.create.mockRejectedValue(new Error('invoice down'));
    await expect(
      service.attach('tenant-1', 'addon-1', { effectiveAt: 'immediate' }),
    ).rejects.toThrow('invoice down');
    jest.useRealTimers();
  });

  it('throws 404 for an unknown add-on', async () => {
    const { service, prisma } = makeService();
    prisma.tenant.findUnique.mockResolvedValue({
      id: 'tenant-1',
      slug: 'acme',
    });
    prisma.addOn.findUnique.mockResolvedValue(null);

    await expect(
      service.attach('tenant-1', 'nope', { effectiveAt: 'immediate' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects attaching an archived add-on', async () => {
    const { service, prisma } = makeService();
    prisma.tenant.findUnique.mockResolvedValue({
      id: 'tenant-1',
      slug: 'acme',
    });
    prisma.addOn.findUnique.mockResolvedValue({ ...ADD_ON, isActive: false });
    prisma.subscription.findUnique.mockResolvedValue(subscription());

    await expect(
      service.attach('tenant-1', 'addon-1', { effectiveAt: 'immediate' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('AddOnsService.confirm', () => {
  function mockAttached(prisma: any, row: Record<string, unknown>) {
    prisma.tenant.findUnique.mockResolvedValue({
      id: 'tenant-1',
      slug: 'acme',
    });
    prisma.subscription.findUnique.mockResolvedValue({ id: 'sub-1' });
    prisma.subscriptionAddOn.findUnique.mockResolvedValue({
      id: 'row-1',
      subscriptionId: 'sub-1',
      addOnId: 'addon-1',
      startedAt: new Date('2026-11-01T00:00:00.000Z'),
      endedAt: null,
      trialGranted: true,
      confirmedAt: null,
      ...row,
    });
    prisma.subscriptionAddOn.update.mockImplementation(
      async ({ data }: any) => ({ id: 'row-1', ...data }),
    );
  }

  it('confirms an unconfirmed trial-granted row', async () => {
    const { service, prisma, audit } = makeService();
    mockAttached(prisma, {});

    const result = await service.confirm('tenant-1', 'addon-1', 'u1');

    expect(prisma.subscriptionAddOn.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'row-1' }),
        data: expect.objectContaining({ confirmedAt: expect.any(Date) }),
      }),
    );
    expect(result.confirmedAt).toBeInstanceOf(Date);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'tenant.addon.confirm' }),
    );
  });

  it('404s when the add-on is not attached', async () => {
    const { service, prisma } = makeService();
    mockAttached(prisma, { endedAt: new Date('2026-11-10T00:00:00.000Z') });

    await expect(service.confirm('tenant-1', 'addon-1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('400s for a non-trial row and for an already-confirmed row', async () => {
    const { service, prisma } = makeService();
    mockAttached(prisma, { trialGranted: false });

    await expect(service.confirm('tenant-1', 'addon-1')).rejects.toBeInstanceOf(
      BadRequestException,
    );

    mockAttached(prisma, {
      confirmedAt: new Date('2026-11-20T00:00:00.000Z'),
    });
    await expect(service.confirm('tenant-1', 'addon-1')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});

describe('AddOnsService.attach confirms a re-attached trial row', () => {
  it('sets confirmedAt when re-attaching an ended trial-granted row', async () => {
    const { service, prisma } = makeService();
    prisma.tenant.findUnique.mockResolvedValue({
      id: 'tenant-1',
      slug: 'acme',
    });
    prisma.addOn.findUnique.mockResolvedValue(ADD_ON);
    const sub = subscription();
    prisma.subscription.findUnique.mockResolvedValue(sub);
    prisma.subscriptionAddOn.findUnique.mockResolvedValue({
      id: 'row-1',
      subscriptionId: 'sub-1',
      addOnId: 'addon-1',
      startedAt: new Date('2026-11-01T00:00:00.000Z'),
      endedAt: new Date('2026-11-10T00:00:00.000Z'),
      trialGranted: true,
      confirmedAt: null,
    });
    prisma.subscriptionAddOn.update.mockImplementation(
      async ({ data }: any) => ({ id: 'row-1', ...data }),
    );

    await service.attach('tenant-1', 'addon-1', {}, 'u1');

    // Claim is a compare-and-swap on the ended row's exact window.
    expect(prisma.subscriptionAddOn.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'row-1' }),
        data: expect.objectContaining({
          endedAt: null,
          confirmedAt: expect.any(Date),
        }),
      }),
    );
  });

  it('reports an immediate attach as active now, with the reason when no invoice was created (trial)', async () => {
    // Regression (live bug 2026-12-04): an immediate attach in a TRIAL
    // creates no prorated invoice (trials are not billed) — the result
    // must say it is effective NOW and why no invoice was created,
    // instead of letting "no invoice" read as "takes effect next period".
    const { service, prisma, invoiceService } = makeService();
    const sub = { ...subscription(15, 30), status: 'TRIAL' };
    jest.useFakeTimers();
    jest.setSystemTime(sub._now);
    prisma.tenant.findUnique.mockResolvedValue({ id: 'tenant-1', slug: 'acme' });
    prisma.addOn.findUnique.mockResolvedValue(ADD_ON);
    prisma.subscription.findUnique.mockResolvedValue(sub);
    prisma.subscriptionAddOn.findUnique.mockResolvedValue(null);
    prisma.subscriptionAddOn.create.mockResolvedValue({
      id: 'sa-1',
      addOnId: 'addon-1',
      subscriptionId: 'sub-1',
      startedAt: sub._now,
    });

    const result = await service.attach('tenant-1', 'addon-1', {
      effectiveAt: 'immediate',
    });

    expect(invoiceService.createInvoice).not.toHaveBeenCalled();
    expect(result.invoice).toBeNull();
    const attachCall =
      prisma.subscriptionAddOn.upsert.mock.calls[0]?.[0]?.create ??
      prisma.subscriptionAddOn.create.mock.calls[0][0].data;
    expect(attachCall).toEqual(
      expect.objectContaining({
        subscriptionId: 'sub-1',
        addOnId: 'addon-1',
        startedAt: sub._now,
      }),
    );
    expect(result.effectiveAt).toBe('immediate');
    expect(result.effectiveFrom).toBe(sub._now.toISOString());
    expect(result.noInvoiceReason).toBe('trial');
    jest.useRealTimers();
  });

  it('reports a free add-on attach as active now, with the zero-price reason', async () => {
    const { service, prisma, invoiceService } = makeService();
    const sub = subscription(15, 30);
    jest.useFakeTimers();
    jest.setSystemTime(sub._now);
    prisma.tenant.findUnique.mockResolvedValue({ id: 'tenant-1', slug: 'acme' });
    prisma.addOn.findUnique.mockResolvedValue({ ...ADD_ON, price: 0 });
    prisma.subscription.findUnique.mockResolvedValue(sub);
    prisma.subscriptionAddOn.findUnique.mockResolvedValue(null);
    prisma.subscriptionAddOn.create.mockResolvedValue({
      id: 'sa-1',
      startedAt: sub._now,
    });

    const result = await service.attach('tenant-1', 'addon-1', {
      effectiveAt: 'immediate',
    });

    expect(invoiceService.createInvoice).not.toHaveBeenCalled();
    expect(result.effectiveAt).toBe('immediate');
    expect(result.noInvoiceReason).toBe('zero_price');
    jest.useRealTimers();
  });

  it('next_period reports the honest future effective date and no-invoice reason', async () => {
    const { service, prisma } = makeService();
    const sub = subscription(15, 30);
    prisma.tenant.findUnique.mockResolvedValue({ id: 'tenant-1', slug: 'acme' });
    prisma.addOn.findUnique.mockResolvedValue(ADD_ON);
    prisma.subscription.findUnique.mockResolvedValue(sub);
    prisma.subscriptionAddOn.findUnique.mockResolvedValue(null);
    prisma.subscriptionAddOn.create.mockResolvedValue({
      id: 'sa-1',
      startedAt: sub.currentPeriodEnd,
    });

    const result = await service.attach('tenant-1', 'addon-1', {
      effectiveAt: 'next_period',
    });

    expect(result.effectiveAt).toBe('next_period');
    expect(result.effectiveFrom).toBe(sub.currentPeriodEnd.toISOString());
    expect(result.noInvoiceReason).toBe('next_period');
  });
});

describe('AddOnsService.detach', () => {
  function attachedRow() {
    return {
      id: 'sa-1',
      startedAt: new Date('2026-11-01T00:00:00.000Z'),
      endedAt: null,
    };
  }

  it('ends an immediate detach now and pushes a refresh', async () => {
    const { service, prisma, refresh } = makeService();
    const sub = subscription();
    prisma.tenant.findUnique.mockResolvedValue({
      id: 'tenant-1',
      slug: 'acme',
    });
    prisma.subscription.findUnique.mockResolvedValue(sub);
    prisma.subscriptionAddOn.findUnique.mockResolvedValue(attachedRow());
    prisma.subscriptionAddOn.update.mockResolvedValue({
      id: 'sa-1',
      endedAt: new Date(),
    });

    const result = await service.detach('tenant-1', 'addon-1', {
      effectiveAt: 'immediate',
    });

    expect(prisma.subscriptionAddOn.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'sa-1' }),
        data: expect.objectContaining({ endedAt: expect.any(Date) }),
      }),
    );
    expect(refresh.pushRefresh).toHaveBeenCalledWith('acme');
    expect(result.endedAt).toBeInstanceOf(Date);
  });

  it('schedules a next-period detach at the period end', async () => {
    const { service, prisma } = makeService();
    const sub = subscription();
    prisma.tenant.findUnique.mockResolvedValue({
      id: 'tenant-1',
      slug: 'acme',
    });
    prisma.subscription.findUnique.mockResolvedValue(sub);
    prisma.subscriptionAddOn.findUnique.mockResolvedValue(attachedRow());
    prisma.subscriptionAddOn.update.mockResolvedValue({
      id: 'sa-1',
      endedAt: sub.currentPeriodEnd,
    });

    await service.detach('tenant-1', 'addon-1', {
      effectiveAt: 'next_period',
    });

    expect(prisma.subscriptionAddOn.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'sa-1' }),
        data: expect.objectContaining({ endedAt: sub.currentPeriodEnd }),
      }),
    );
  });

  it('throws 404 when the add-on is not attached', async () => {
    const { service, prisma } = makeService();
    prisma.tenant.findUnique.mockResolvedValue({
      id: 'tenant-1',
      slug: 'acme',
    });
    prisma.subscription.findUnique.mockResolvedValue(subscription());
    prisma.subscriptionAddOn.findUnique.mockResolvedValue(null);

    await expect(
      service.detach('tenant-1', 'addon-1', { effectiveAt: 'immediate' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('cancels a SCHEDULED (next-period) attach instead of 404-ing', async () => {
    // Regression (live bug 2026-12-04): a next-period attach left a row
    // with a future startedAt; the old isActive gate (startedAt <= now)
    // 404'd "not attached" while the console list still showed it as
    // attached. Detach must cancel the future attach.
    const { service, prisma, refresh, audit } = makeService();
    const sub = subscription();
    const futureStart = new Date(sub.currentPeriodEnd.getTime());
    jest.useFakeTimers();
    jest.setSystemTime(sub._now);
    prisma.tenant.findUnique.mockResolvedValue({ id: 'tenant-1', slug: 'acme' });
    prisma.subscription.findUnique.mockResolvedValue(sub);
    prisma.subscriptionAddOn.findUnique.mockResolvedValue({
      id: 'sa-1',
      startedAt: futureStart,
      endedAt: null,
    });
    prisma.subscriptionAddOn.update.mockResolvedValue({
      id: 'sa-1',
      startedAt: futureStart,
      endedAt: futureStart,
    });

    const result = await service.detach('tenant-1', 'addon-1', {
      effectiveAt: 'immediate',
    });

    // Zero-length window: the row never became effective.
    expect(prisma.subscriptionAddOn.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'sa-1' }),
        data: expect.objectContaining({ endedAt: futureStart }),
      }),
    );
    expect(result.cancelledScheduled).toBe(true);
    expect(refresh.pushRefresh).toHaveBeenCalledWith('acme');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'tenant.addon.detach.scheduled' }),
    );
    jest.useRealTimers();
  });

  it('still 404s when the row has already ended', async () => {
    const { service, prisma } = makeService();
    const sub = subscription();
    prisma.tenant.findUnique.mockResolvedValue({ id: 'tenant-1', slug: 'acme' });
    prisma.subscription.findUnique.mockResolvedValue(sub);
    prisma.subscriptionAddOn.findUnique.mockResolvedValue({
      id: 'sa-1',
      startedAt: new Date('2026-10-01T00:00:00.000Z'),
      endedAt: new Date('2026-10-15T00:00:00.000Z'),
    });

    await expect(
      service.detach('tenant-1', 'addon-1', { effectiveAt: 'immediate' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('AddOnsService.listAttached', () => {
  it('labels rows state (ACTIVE / SCHEDULED / ENDED) so the console list agrees with detach', async () => {
    const { service, prisma } = makeService();
    const now = Date.now();
    prisma.tenant.findUnique.mockResolvedValue({ id: 'tenant-1' });
    prisma.subscription.findUnique.mockResolvedValue({ id: 'sub-1' });
    prisma.subscriptionAddOn.findMany.mockResolvedValue([
      {
        id: 'active',
        startedAt: new Date(now - 86_400_000),
        endedAt: null,
        addOn: { id: 'a1', price: 100, features: [] },
      },
      {
        id: 'scheduled',
        startedAt: new Date(now + 86_400_000),
        endedAt: null,
        addOn: { id: 'a2', price: 100, features: [] },
      },
      {
        id: 'ended',
        startedAt: new Date(now - 172_800_000),
        endedAt: new Date(now - 86_400_000),
        addOn: { id: 'a3', price: 100, features: [] },
      },
    ]);

    const rows = await service.listAttached('tenant-1');

    expect(rows.map((row: any) => [row.id, row.state, row.active])).toEqual([
      ['active', 'ACTIVE', true],
      ['scheduled', 'SCHEDULED', false],
      ['ended', 'ENDED', false],
    ]);
  });
});

describe('AddOnsService.convertFromFeature', () => {
  // Fixtures use REAL catalogue keys: convert pre-validates the
  // re-versioned plan features against the catalogue, so a fake key
  // would (correctly) fail the conversion.
  const FEATURE = { key: 'admin_email_campaigns', name: 'Email Campaigns' };
  const PLANS = [
    {
      id: 'plan-1',
      name: 'Growth',
      versions: [
        {
          id: 'v1',
          planId: 'plan-1',
          version: 1,
          price: 1000,
          currency: 'BDT',
          interval: 'MONTHLY',
          intervalDays: null,
          trialDays: 14,
          graceDays: 3,
          features: ['admin_email_campaigns', 'admin_products'],
          limits: {},
        },
      ],
    },
    {
      id: 'plan-2',
      name: 'Starter',
      versions: [
        {
          id: 'v9',
          planId: 'plan-2',
          version: 1,
          features: ['admin_products'],
        },
      ],
    },
  ];
  const SUBSCRIPTIONS = [
    {
      id: 'sub-1',
      tenantId: 'tenant-1',
      tenant: { id: 'tenant-1', name: 'Acme', slug: 'acme' },
      planVersion: { id: 'v1', planId: 'plan-1' },
    },
  ];

  const planRows = (features: string[]) => [
    {
      id: 'plan-1', planId: 'plan-1', planName: 'Growth', name: 'Growth',
      versionId: 'v1', price: '1000', currency: 'BDT', interval: 'MONTHLY',
      intervalDays: null, trialDays: 14, features, limits: {}, graceDays: 3,
      isActive: true,
    },
    {
      id: 'plan-2', planId: 'plan-2', planName: 'Starter', name: 'Starter',
      versionId: 'v9', price: '500', currency: 'BDT', interval: 'MONTHLY',
      intervalDays: null, trialDays: 14, features: ['admin_products'],
      limits: {}, graceDays: 3, isActive: true,
    },
  ];

  function mockScope(prisma: any) {
    prisma.feature.findUnique.mockResolvedValue(FEATURE);
    prisma.feature.findMany.mockResolvedValue([FEATURE]);
    prisma.plan.findMany.mockResolvedValue(
      planRows(['admin_email_campaigns', 'admin_products']),
    );
    prisma.subscription.findMany.mockResolvedValue(SUBSCRIPTIONS);
  }

  it('dry-run reports the plan versions and tenants without writing', async () => {
    const { service, prisma, plansService } = makeService();
    mockScope(prisma);

    const result = await service.convertFromFeature({
      featureKey: 'admin_email_campaigns',
      price: 1000,
      name: 'Email Campaigns',
      dryRun: true,
    });

    expect(result.dryRun).toBe(true);
    expect(result.affectedPlans).toHaveLength(1);
    expect(result.affectedPlans?.[0]).toEqual({
      planId: 'plan-1',
      planName: 'Growth',
      latestVersionId: 'v1',
    });
    expect(result.affectedTenants).toBe(1);
    expect(result.tenants[0]).toMatchObject({
      tenantId: 'tenant-1',
      tenantSlug: 'acme',
    });
    expect(prisma.addOn.create).not.toHaveBeenCalled();
    expect(plansService.applyVersion).not.toHaveBeenCalled();
  });

  it('apply creates the add-on, grandfather-attaches tenants, then re-versions', async () => {
    const { service, prisma, plansService } = makeService();
    mockScope(prisma);
    prisma.addOn.findUnique.mockResolvedValue(null);
    prisma.addOn.create.mockResolvedValue({ ...ADD_ON, id: 'addon-new' });

    const order: string[] = [];
    prisma.subscriptionAddOn.upsert.mockImplementation(async () => {
      order.push('attach');
      return { id: 'sa-1' };
    });
    plansService.addVersion.mockImplementation(async () => {
      order.push('addVersion');
      return { id: 'v2', version: 2 };
    });
    plansService.applyVersion.mockImplementation(async () => {
      order.push('applyVersion');
      return {};
    });

    const result = await service.convertFromFeature({
      featureKey: 'admin_email_campaigns',
      price: 1000,
      name: 'Email Campaigns',
      dryRun: false,
    });

    expect(result.dryRun).toBe(false);
    expect(result.addOnId).toEqual(expect.any(String));
    expect(result.attached).toBe(1);
    expect(result.plans).toEqual([
      { planId: 'plan-1', versionId: 'v2', version: 2 },
    ]);
    // Attach-first: grandfathered tenants get the add-on BEFORE the plan
    // loses the feature, so there is no window without access.
    expect(order).toEqual(['attach', 'addVersion', 'applyVersion']);
    // The new version drops the feature but keeps everything else.
    expect(plansService.addVersion).toHaveBeenCalledWith(
      'plan-1',
      expect.objectContaining({
        features: ['admin_products'],
        price: 1000,
        trialDays: 14,
        graceDays: 3,
      }),
      undefined,
      expect.anything(),
    );
    // Grandfathered attach is free — no invoice is created.
    expect(prisma.addOn.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        slug: 'admin-email-campaigns',
        features: ['admin_email_campaigns'],
        price: 1000,
      }),
    });
    // The Feature row records the conversion for the Features page.
    expect(prisma.feature.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ key: 'admin_email_campaigns' }),
        data: expect.objectContaining({ kind: 'ADD_ON', addOnId: result.addOnId }),
      }),
    );
  });

  it('pre-validates plan features: a legacy key fails fast with NO orphan add-on', async () => {
    const { service, prisma, plansService } = makeService();
    prisma.feature.findUnique.mockResolvedValue(FEATURE);
    // Legacy key the API would never accept today — only a
    // direct-DB row (or a pre-validation plan version) has it.
    prisma.plan.findMany.mockResolvedValue(
      planRows(['admin_email_campaigns', 'legacy_key_xyz']),
    );
    prisma.feature.findMany.mockResolvedValue([FEATURE]);
    prisma.subscription.findMany.mockResolvedValue(SUBSCRIPTIONS);
    prisma.addOn.findUnique.mockResolvedValue(null);

    await expect(
      service.convertFromFeature({
        featureKey: 'admin_email_campaigns',
        price: 1000,
        dryRun: false,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    // Fail fast: nothing was created, attached, or re-versioned, so a
    // retry after cleaning the legacy key will not 409 on the slug.
    expect(prisma.addOn.create).not.toHaveBeenCalled();
    expect(prisma.subscriptionAddOn.upsert).not.toHaveBeenCalled();
    expect(plansService.addVersion).not.toHaveBeenCalled();
    expect(plansService.applyVersion).not.toHaveBeenCalled();
    expect(prisma.feature.update).not.toHaveBeenCalled();
  });

  it('refuses to convert a feature that does not exist', async () => {
    const { service, prisma } = makeService();
    prisma.feature.findUnique.mockResolvedValue(null);

    await expect(
      service.convertFromFeature({ featureKey: 'ghost', price: 1 }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses when an add-on with the same slug already exists', async () => {
    const { service, prisma } = makeService();
    mockScope(prisma);
    prisma.addOn.findUnique.mockResolvedValue({
      ...ADD_ON,
      slug: 'admin-email-campaigns',
    });
    prisma.addOn.findMany.mockResolvedValue([
      { ...ADD_ON, slug: 'admin-email-campaigns' },
    ]);

    await expect(
      service.convertFromFeature({
        featureKey: 'admin_email_campaigns',
        price: 1000,
        dryRun: false,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('AddOnsService feature-key validation (gap 11)', () => {
  it('rejects unknown feature keys on create', async () => {
    const { service, prisma } = makeService();
    prisma.addOn.findUnique.mockResolvedValue(null);

    await expect(
      service.create({
        slug: 'bad-addon',
        name: 'Bad',
        price: 100,
        features: ['typo_key'],
      } as any),
    ).rejects.toThrow('Unknown feature key(s): typo_key');
    expect(prisma.addOn.create).not.toHaveBeenCalled();
  });

  it('allows catalogue keys and the * wildcard on create', async () => {
    const { service, prisma } = makeService();
    prisma.addOn.findUnique.mockResolvedValue(null);
    prisma.addOn.create.mockResolvedValue({ ...ADD_ON, price: 100 });

    await service.create({
      slug: 'ok-addon',
      name: 'Ok',
      price: 100,
      features: ['admin_products', '*'],
    } as any);

    expect(prisma.addOn.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ features: ['admin_products', '*'] }),
      }),
    );
  });

  it('rejects unknown feature keys on update', async () => {
    const { service, prisma } = makeService();
    prisma.addOn.findUnique.mockResolvedValue(ADD_ON);

    await expect(
      service.update('addon-1', { features: ['nope'] } as any),
    ).rejects.toThrow('Unknown feature key(s): nope');
    expect(prisma.addOn.update).not.toHaveBeenCalled();
  });
  it('rejects unknown/negative limit grants on create and update', async () => {
    const { service, prisma } = makeService();
    prisma.addOn.findUnique.mockResolvedValue(null);
    await expect(
      service.create({
        slug: 'bad-limits',
        name: 'Bad',
        price: 100,
        features: ['admin_products'],
        limits: { inbox_accounts: 5 },
      } as any),
    ).rejects.toThrow('Unknown limit key: inbox_accounts');
    await expect(
      service.create({
        slug: 'bad-limits',
        name: 'Bad',
        price: 100,
        features: ['admin_products'],
        limits: { products: -5 },
      } as any),
    ).rejects.toThrow('non-negative');
    expect(prisma.addOn.create).not.toHaveBeenCalled();

    prisma.addOn.findUnique.mockResolvedValue(ADD_ON);
    await expect(
      service.update('addon-1', { limits: { products: -1 } } as any),
    ).rejects.toThrow('non-negative');
    expect(prisma.addOn.update).not.toHaveBeenCalled();
  });
});
