import { BillingModeService } from './billing-mode.service';

function makeService() {
  const grants: any[] = [];
  const invoiceRows: any[] = [];
  const prisma: any = {
    $transaction: jest.fn(async (cb: any) => cb(prisma)),
    invoice: {
      findMany: jest.fn(async ({ where }: any) =>
        invoiceRows.filter(
          (row) =>
            (where.tenantId?.in
              ? where.tenantId.in.includes(row.tenantId)
              : row.tenantId === where.tenantId) &&
            row.status === where.status &&
            (!where.OR ||
              where.OR.some(
                (cond: any) =>
                  row.metadata?.trustedDepositKind ===
                  cond.metadata.equals,
              )),
        ),
      ),
      findUnique: jest.fn(
        async ({ where }: any) =>
          invoiceRows.find((row) => row.id === where.id) ?? null,
      ),
      update: jest.fn(async ({ where, data }: any) => {
        const row = invoiceRows.find((r) => r.id === where.id);
        Object.assign(row, data);
        return row;
      }),
    },
    tenant: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === 'tenant-1' ? { id: 'tenant-1' } : null,
      ),
    },
    postpaidGrant: {
      findMany: jest.fn(async ({ where }: any) =>
        where.tenantId?.in
          ? grants.filter(
              (g) =>
                where.tenantId.in.includes(g.tenantId) &&
                where.metric.in.includes(g.metric),
            )
          : grants.filter(
              (g) =>
                g.tenantId === where.tenantId &&
                !g.revokedAt &&
                (g.metric === where.OR?.[0]?.metric || g.metric === '*'),
            ),
      ),
      findUnique: jest.fn(async ({ where }: any) =>
        grants.find(
          (g) =>
            g.tenantId === where.tenantId_metric.tenantId &&
            g.metric === where.tenantId_metric.metric,
        ) ?? null,
      ),
      create: jest.fn(async ({ data }: any) => {
        const row = {
          id: `grant-${grants.length + 1}`,
          depositHeldAmount: 0,
          peakMonthlyAmount: 0,
          createdAt: new Date(),
          ...data,
          revokedAt: null,
        };
        grants.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = grants.find((g) => g.id === where.id);
        for (const [key, value] of Object.entries(data)) {
          row[key] =
            value && typeof value === 'object' && 'increment' in (value as any)
              ? (row[key] ?? 0) + (value as any).increment
              : value;
        }
        return row;
      }),
    },
  };
  const audit: any = { record: jest.fn().mockResolvedValue(undefined) };
  const invoices: any = {
    createInvoice: jest.fn(async (input: any) => {
      const row = {
        id: `inv-${invoiceRows.length + 1}`,
        number: `INV-2612-${String(invoiceRows.length + 1).padStart(4, '0')}`,
        tenantId: input.tenantId,
        status: 'OPEN',
        kind: input.kind,
        total: input.lines[0].unitPrice,
        metadata: input.metadata ?? {},
      };
      invoiceRows.push(row);
      return row;
    }),
  };
  return {
    prisma,
    audit,
    invoices,
    invoiceRows,
    grants,
    service: new BillingModeService(prisma, audit, invoices),
  };
}

describe('BillingModeService — prepaid by default, postpaid by exception', () => {
  it('prepaid by default: no grant row means prepaid', async () => {
    const { service } = makeService();
    expect(await service.isPostpaid('tenant-1', 'orders_per_month')).toBe(false);
  });

  it('grant makes exactly that meter postpaid, nothing else', async () => {
    const { service } = makeService();
    await service.grant('tenant-1', 'orders_per_month', 'op-1', 'Key client');
    expect(await service.isPostpaid('tenant-1', 'orders_per_month')).toBe(true);
    expect(await service.isPostpaid('tenant-1', 'swu')).toBe(false);
  });

  it('a "*" grant makes every meter postpaid', async () => {
    const { service } = makeService();
    await service.grant('tenant-1', '*', 'op-1');
    expect(await service.isPostpaid('tenant-1', 'orders_per_month')).toBe(true);
    expect(await service.isPostpaid('tenant-1', 'storage_gb_months')).toBe(true);
  });

  it('revoke returns the meter to prepaid at once', async () => {
    const { service } = makeService();
    await service.grant('tenant-1', 'orders_per_month', 'op-1');
    await service.revoke('tenant-1', 'orders_per_month', 'op-1');
    expect(await service.isPostpaid('tenant-1', 'orders_per_month')).toBe(false);
  });

  it('re-grant after revoke reactivates the same row (no duplicate)', async () => {
    const { service, prisma } = makeService();
    await service.grant('tenant-1', 'orders_per_month', 'op-1');
    await service.revoke('tenant-1', 'orders_per_month', 'op-1');
    await service.grant('tenant-1', 'orders_per_month', 'op-1');
    expect(prisma.postpaidGrant.create).toHaveBeenCalledTimes(1);
    expect(await service.isPostpaid('tenant-1', 'orders_per_month')).toBe(true);
  });

  it('double grant is a 409 and unknown meters / tenants are rejected', async () => {
    const { service } = makeService();
    await service.grant('tenant-1', 'orders_per_month', 'op-1');
    await expect(
      service.grant('tenant-1', 'orders_per_month', 'op-1'),
    ).rejects.toThrow('already has an active postpaid grant');
    await expect(
      service.grant('tenant-1', 'unicorns', 'op-1'),
    ).rejects.toThrow('Unknown meter');
    await expect(
      service.grant('tenant-404', 'orders_per_month', 'op-1'),
    ).rejects.toThrow('Tenant not found');
  });

  it('revoking a grant that does not exist is a 404', async () => {
    const { service } = makeService();
    await expect(
      service.revoke('tenant-1', 'orders_per_month', 'op-1'),
    ).rejects.toThrow('No active postpaid grant');
  });
});

describe('BillingModeService — registryBillingState batch (audit P1 N+1)', () => {
  it('constant queries for many tenants, identical per-tenant semantics', async () => {
    const { service, prisma, grants, invoiceRows } = makeService();
    grants.push(
      {
        id: 'g1', tenantId: 't-star', metric: '*', revokedAt: null,
        depositHeldAmount: 500, peakMonthlyAmount: 900,
        reason: 'Key client', createdAt: new Date('2026-12-01T00:00:00Z'),
      },
      {
        id: 'g2', tenantId: 't-orders', metric: 'orders_per_month',
        revokedAt: null, depositHeldAmount: 0, peakMonthlyAmount: 0,
        reason: null, createdAt: new Date(),
      },
      {
        id: 'g3', tenantId: 't-revoked', metric: '*',
        revokedAt: new Date(), depositHeldAmount: 300,
        peakMonthlyAmount: 300, reason: null, createdAt: new Date(),
      },
    );
    invoiceRows.push(
      {
        id: 'i1', tenantId: 't-star', status: 'OPEN',
        metadata: { trustedDepositKind: 'topup', trustedDepositAmount: 400 },
      },
      {
        id: 'i2', tenantId: 't-star', status: 'OPEN',
        metadata: {
          trustedDepositKind: 'initial',
          trustedDepositAmount: 900,
          trustedDepositAppliedAt: '2026-12-02T00:00:00Z',
        },
      },
      {
        id: 'i3', tenantId: 't-orders', status: 'OPEN',
        metadata: { trustedDepositKind: 'topup', trustedDepositAmount: 999 },
      },
    );
    prisma.postpaidGrant.findMany.mockClear();
    prisma.invoice.findMany.mockClear();

    const state = await service.registryBillingState(
      ['t-star', 't-orders', 't-revoked', 't-none'],
      'orders_per_month',
    );

    // 2 queries total regardless of tenant count.
    expect(prisma.postpaidGrant.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.invoice.findMany).toHaveBeenCalledTimes(1);
    expect(state.get('t-star')).toMatchObject({
      postpaid: true,
      trusted: {
        enabled: true, depositHeld: 500, requiredDeposit: 900,
        unpaidDepositDue: 400,
      },
    });
    expect(state.get('t-orders')).toMatchObject({
      postpaid: true,
      trusted: { enabled: false, depositHeld: 0, unpaidDepositDue: 0 },
    });
    // Revoked '*' grant: not postpaid, trusted disabled but held
    // deposit still reported (registry publishes it when held > 0).
    expect(state.get('t-revoked')).toMatchObject({
      postpaid: false,
      trusted: { enabled: false, depositHeld: 300 },
    });
    expect(state.get('t-none')).toMatchObject({
      postpaid: false,
      trusted: { enabled: false, depositHeld: 0, unpaidDepositDue: 0 },
    });
    // Empty tenant list: no queries at all.
    prisma.postpaidGrant.findMany.mockClear();
    expect((await service.registryBillingState([], 'orders_per_month')).size).toBe(0);
    expect(prisma.postpaidGrant.findMany).not.toHaveBeenCalled();
  });

  it('billing.reads ON leg mints its system job (run94 internal.reads)', async () => {
    // Regression: registryBillingState has no operator, so
    // withBillingRead mints system job
    // 'billing.read:registryBillingState' — missing from
    // PLATFORM_PURPOSE_SYSTEM_JOBS it threw
    // PlatformPurposeMismatchError at mint, breaking internal
    // registry() whenever billing.reads was ON. Fake tx returns no
    // grants; the real mint inside withBillingRead is the point.
    const { prisma, audit, invoices } = makeService();
    const queries: string[] = [];
    const platformDb: any = {
      withPlatform: jest.fn(async (_ctx: any, fn: any) =>
        fn({
          query: jest.fn(async (sql: string) => {
            queries.push(sql);
            return [];
          }),
        }),
      ),
    };
    const closureFlags: any = {
      snapshot: () => [{ key: 'billing.reads' }],
      isEnabled: (key: string) => key === 'billing.reads',
    };
    const service = new BillingModeService(
      prisma,
      audit,
      invoices,
      platformDb,
      closureFlags,
    );
    const state = await service.registryBillingState(
      ['t-none'],
      'orders_per_month',
    );
    expect(platformDb.withPlatform).toHaveBeenCalledTimes(1);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('"PostpaidGrant"');
    expect(state.get('t-none')).toMatchObject({
      postpaid: false,
      trusted: { enabled: false, depositHeld: 0, unpaidDepositDue: 0 },
    });
    expect(prisma.postpaidGrant.findMany).not.toHaveBeenCalled();
  });
});

describe('BillingModeService — trusted postpaid security deposit', () => {
  it('enable invoices the initial estimated deposit, untaxed, no subscription', async () => {
    const { service, invoices } = makeService();
    const result = await service.enableTrusted('tenant-1', 900, 'op-1', 'Key client');
    expect(result.depositDue).toBe(900);
    expect(result.invoice).toMatchObject({ total: 900, status: 'OPEN' });
    expect(invoices.createInvoice).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'MANUAL',
        taxRatePercent: 0,
        metadata: expect.objectContaining({
          trustedDepositAmount: 900,
          trustedDepositKind: 'initial',
        }),
      }),
      'op-1',
      undefined,
      // Packet39-F: standalone identity threaded (actor undefined
      // here — enableTrusted called without the actor param).
      { actor: undefined },
    );
    expect(invoices.createInvoice.mock.calls[0][0].subscriptionId).toBeUndefined();
    expect(result.status).toMatchObject({
      enabled: true,
      depositHeld: 0,
      peakMonthly: 900,
      requiredDeposit: 900,
      unpaidDepositDue: 900,
      currency: 'BDT',
    });
    // Every meter is postpaid under the '*' grant.
    expect(await service.isPostpaid('tenant-1', 'orders_per_month')).toBe(true);
  });

  it('re-enabling with the same estimate invoices nothing twice', async () => {
    const { service, invoices } = makeService();
    await service.enableTrusted('tenant-1', 900, 'op-1');
    const again = await service.enableTrusted('tenant-1', 900, 'op-1');
    expect(again.depositDue).toBe(0);
    expect(again.invoice).toBeNull();
    expect(invoices.createInvoice).toHaveBeenCalledTimes(1);
  });

  it('paid deposit lands in held exactly once; month-end tops up to the peak', async () => {
    const { service, prisma, invoiceRows } = makeService();
    await service.enableTrusted('tenant-1', 900, 'op-1');
    // Tenant pays the initial deposit invoice.
    invoiceRows[0].status = 'PAID';
    expect(await service.applyPaidDeposit(prisma, invoiceRows[0].id)).toEqual({
      applied: 900,
    });
    // Idempotent: a replay never double-holds.
    expect(await service.applyPaidDeposit(prisma, invoiceRows[0].id)).toEqual({
      applied: 0,
    });
    expect((await service.getTrustedStatus('tenant-1')).depositHeld).toBe(900);

    // Month bill 1200 → top-up 300, peak 1200.
    const month1 = await service.monthEndTopUp('tenant-1', 1200);
    expect(month1).toMatchObject({
      requiredDeposit: 1200,
      depositTopUpDue: 300,
      totalDue: 1500,
      newPeak: 1200,
    });
    // The 300 top-up invoice is OPEN (unpaid): next month bill 800
    // charges no further top-up.
    invoiceRows.push({
      id: 'inv-topup',
      tenantId: 'tenant-1',
      status: 'OPEN',
      metadata: { trustedDepositAmount: 300, trustedDepositKind: 'topup' },
    });
    const month2 = await service.monthEndTopUp('tenant-1', 800);
    expect(month2).toMatchObject({ depositTopUpDue: 0, totalDue: 800 });
    // Top-up paid → held 1200; month bill 1500 → another 300.
    invoiceRows[1].status = 'PAID';
    await service.applyPaidDeposit(prisma, 'inv-topup');
    const month3 = await service.monthEndTopUp('tenant-1', 1500);
    expect(month3).toMatchObject({
      requiredDeposit: 1500,
      depositTopUpDue: 300,
      totalDue: 1800,
    });
  });

  it('an OPEN deposit invoice is never applied as held', async () => {
    const { service, prisma, invoiceRows } = makeService();
    await service.enableTrusted('tenant-1', 900, 'op-1');
    expect(await service.applyPaidDeposit(prisma, invoiceRows[0].id)).toEqual({
      applied: 0,
    });
    expect((await service.getTrustedStatus('tenant-1')).depositHeld).toBe(0);
  });

  it('standalone applyPaidDeposit (tx=null, packet44-E): Prisma tx + gated audit once, replay no audit', async () => {
    const { service, audit, invoiceRows } = makeService();
    await service.enableTrusted('tenant-1', 900, 'op-1');
    audit.record.mockClear();
    invoiceRows[0].status = 'PAID';
    expect(
      await service.applyPaidDeposit(null, invoiceRows[0].id, {
        actor: { id: 'op-1', role: 'BILLING' } as never,
      }),
    ).toEqual({ applied: 900 });
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: 'op-1',
        tenantId: 'tenant-1',
        action: 'billing.trusted_postpaid.deposit_applied',
        entity: 'Invoice',
        entityId: invoiceRows[0].id,
        after: { applied: 900 },
      }),
    );
    // Replay + missing invoice: applied 0, no further audit rows.
    expect(await service.applyPaidDeposit(null, invoiceRows[0].id)).toEqual({
      applied: 0,
    });
    expect(await service.applyPaidDeposit(null, 'inv-missing')).toEqual({
      applied: 0,
    });
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect((await service.getTrustedStatus('tenant-1')).depositHeld).toBe(900);
  });

  it('disable revokes trusted but keeps held + peak recorded', async () => {
    const { service, prisma, invoiceRows } = makeService();
    await service.enableTrusted('tenant-1', 900, 'op-1');
    invoiceRows[0].status = 'PAID';
    await service.applyPaidDeposit(prisma, invoiceRows[0].id);
    const status = await service.disableTrusted('tenant-1', 'op-1');
    expect(status).toMatchObject({
      enabled: false,
      depositHeld: 900,
      peakMonthly: 900,
    });
    expect(await service.isPostpaid('tenant-1', 'orders_per_month')).toBe(false);
    expect(await service.monthEndTopUp('tenant-1', 5000)).toBeNull();
    await expect(service.disableTrusted('tenant-1', 'op-1')).rejects.toThrow(
      'does not have trusted postpaid enabled',
    );
  });

  it('rejects a negative initial deposit and unknown tenants', async () => {
    const { service } = makeService();
    await expect(service.enableTrusted('tenant-1', -1, 'op-1')).rejects.toThrow(
      'Initial deposit',
    );
    await expect(service.enableTrusted('tenant-404', 900, 'op-1')).rejects.toThrow(
      'Tenant not found',
    );
  });
});
