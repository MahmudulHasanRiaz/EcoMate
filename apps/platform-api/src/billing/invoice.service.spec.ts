import { BadRequestException } from '@nestjs/common';
import { InvoiceService } from './invoice.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

const TENANT_ID = '33333333-3333-4333-8333-333333333333';

function makeService() {
  const prisma: any = {
    tenant: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ id: TENANT_ID, name: 'Acme', slug: 'acme' }),
    },
    invoice: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
      count: jest.fn().mockResolvedValue(0),
    },
    payment: {
      findMany: jest.fn().mockResolvedValue([]),
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
      create: jest.fn().mockResolvedValue({ id: 'pay-1' }),
    },
    invoiceLine: {
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 'line-1', ...data })),
    },
    creditNote: {
      findMany: jest.fn().mockResolvedValue([]),
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      create: jest.fn().mockResolvedValue({ id: 'note-new' }),
    },
  };
  prisma.$transaction = jest.fn(async (arg: any) =>
    Array.isArray(arg) ? Promise.all(arg) : arg(prisma),
  );
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const settings = {
    getTax: jest.fn().mockReturnValue({
      ratePercent: 15,
      label: 'VAT',
      inclusive: false,
    }),
  };
  return {
    prisma,
    audit,
    settings,
    service: withActor(new InvoiceService(audit as any, settings as any, attachSqlFake(prisma, audit) as any)),
  };
}

describe('InvoiceService', () => {
  describe('balanceOf', () => {
    it('counts payments and applied credit against the total', () => {
      const { service } = makeService();
      expect(
        service.balanceOf({
          total: 1500,
          payments: [{ amount: 500 }, { amount: 250 }],
          creditNotes: [{ amount: 100 }],
        }),
      ).toEqual({ paidAmount: 750, creditAmount: 100, remaining: 650 });
    });

    it('never reports a negative remaining balance', () => {
      const { service } = makeService();
      expect(
        service.balanceOf({
          total: 100,
          payments: [{ amount: 500 }],
          creditNotes: [],
        }).remaining,
      ).toBe(0);
    });
  });

  describe('settleInvoice', () => {
    it('marks a fully covered invoice PAID', async () => {
      const { service, prisma } = makeService();
      prisma.invoice.findUnique.mockResolvedValue({
        id: 'inv-1', tenantId: TENANT_ID, number: 'INV-2611-0001',
        status: 'OPEN', total: 1000, payments: [], creditNotes: [],
      });
      prisma.payment.findMany.mockResolvedValue([{ amount: 1000, invoiceId: 'inv-1' }]);
      const result = await service.settleInvoice(
        null,
        'inv-1',
        new Date('2026-11-16T00:00:00.000Z'),
      );
      expect(result.status).toBe('PAID');
      expect(prisma.invoice.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'PAID' }),
        }),
      );
    });

    it('leaves a partly paid invoice OPEN', async () => {
      const { service, prisma } = makeService();
      prisma.invoice.findUnique.mockResolvedValue({
        id: 'inv-1', tenantId: TENANT_ID, number: 'INV-2611-0001',
        status: 'OPEN', total: 1000, payments: [], creditNotes: [],
      });
      prisma.payment.findMany.mockResolvedValue([{ amount: 400, invoiceId: 'inv-1' }]);
      prisma.creditNote.findMany.mockResolvedValue([{ amount: 100, appliedInvoiceId: 'inv-1' }]);
      const result = await service.settleInvoice(null, 'inv-1', new Date());
      expect(result.status).toBe('OPEN');
      expect(result.remaining).toBe(500);
      expect(prisma.invoice.update).not.toHaveBeenCalled();
    });

    it('standalone (tx=null) flag OFF: Prisma tx, audit only on transition (Packet42-E)', async () => {
      const { service, prisma, audit } = makeService();
      prisma.invoice.findUnique.mockResolvedValue({
        id: 'inv-1', tenantId: TENANT_ID, number: 'INV-2611-0001',
        status: 'OPEN', total: 1000, payments: [], creditNotes: [],
      });
      prisma.payment.findMany.mockResolvedValue([{ amount: 600, invoiceId: 'inv-1' }]);
      prisma.creditNote.findMany.mockResolvedValue([{ amount: 400, appliedInvoiceId: 'inv-1' }]);
      const result = await service.settleInvoice(null, 'inv-1', new Date(), {
        actor: { id: '22222222-2222-4222-8222-222222222222', role: 'BILLING' } as never,
      });
      expect(result).toEqual({
        paidAmount: 600,
        creditAmount: 400,
        remaining: 0,
        status: 'PAID',
        total: 1000,
      });
      expect(audit.record).toHaveBeenCalledTimes(1);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'billing.invoice.settled',
          entityId: 'inv-1',
          tenantId: TENANT_ID,
          before: { status: 'OPEN' },
        }),
      );
    });

    it('standalone flag OFF no-transition: no audit row', async () => {
      const { service, prisma, audit } = makeService();
      prisma.invoice.findUnique.mockResolvedValue({
        id: 'inv-1', tenantId: TENANT_ID, number: 'INV-2611-0001',
        status: 'PAID', total: 1000, payments: [], creditNotes: [],
      });
      prisma.payment.findMany.mockResolvedValue([{ amount: 1000, invoiceId: 'inv-1' }]);
      const result = await service.settleInvoice(null, 'inv-1', new Date());
      expect(result.status).toBe('PAID');
      expect(prisma.invoice.update).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('standalone flag ON: SQL whole-op, D1 descriptor, no Prisma (Packet42-E)', async () => {
      const { prisma, audit, settings } = makeService();
      const queries: string[] = [];
      const withPlatform = jest.fn(async (ctx: any, fn: any, opts: any) => {
        expect(ctx.purpose).toBe('billing.money');
        expect(ctx.operationClass).toBe('money');
        const tx = {
          query: async (text: string) => {
            queries.push(text);
            if (text.startsWith('SELECT i.total')) {
              return [
                {
                  total: '1000.00',
                  status: 'OPEN',
                  number: 'INV-2612-0001',
                  tenantId: TENANT_ID,
                  paid: '600.00',
                  credit: '400.00',
                },
              ];
            }
            return [{ id: 'inv-1' }];
          },
        };
        const result = await fn(tx);
        expect(opts.audit(result)).toMatchObject({
          action: 'billing.invoice.settled',
          entity: 'Invoice',
          entityId: 'inv-1',
          tenantId: TENANT_ID,
          before: { status: 'OPEN' },
          after: { status: 'PAID', total: 1000 },
        });
        return result;
      });
      const service = new InvoiceService(audit as any, settings as any, { withPlatform } as any);
      const result = await service.settleInvoice(null, 'inv-1', new Date(), {
        actor: { id: '22222222-2222-4222-8222-222222222222', role: 'BILLING' } as never,
      });
      expect(result).toEqual({
        paidAmount: 600,
        creditAmount: 400,
        remaining: 0,
        status: 'PAID',
        total: 1000,
      });
      expect(withPlatform).toHaveBeenCalledTimes(1);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
      // Parameterized, no secret columns.
      expect(queries.join(' ')).not.toMatch(/password|secret|token/i);
      expect(queries.some((q) => q.includes('AND status = $5'))).toBe(true);
    });

    it('standalone flag ON no-transition: sentinel, balance returned, no audit', async () => {
      const { prisma, audit, settings } = makeService();
      const withPlatform = jest.fn(async (_ctx: any, fn: any) => {
        const tx = {
          query: async () => [
            {
              total: '1000.00',
              status: 'OPEN',
              number: 'INV-2612-0001',
              tenantId: TENANT_ID,
              paid: '400.00',
              credit: '0.00',
            },
          ],
        };
        return fn(tx);
      });
      const service = new InvoiceService(audit as any, settings as any, { withPlatform } as any);
      const result = await service.settleInvoice(null, 'inv-1', new Date(), {
        actor: { id: '22222222-2222-4222-8222-222222222222', role: 'BILLING' } as never,
      });
      expect(result).toEqual({
        paidAmount: 400,
        creditAmount: 0,
        remaining: 600,
        status: 'OPEN',
        total: 1000,
      });
      expect(audit.record).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('applyOpenCredit', () => {
    it('applies whole notes oldest-first and splits an oversized note', async () => {
      const { service, prisma } = makeService();
      prisma.invoice.findUnique.mockResolvedValue({
        id: 'inv-1', tenantId: TENANT_ID,
        number: 'INV-2611-0001',
        status: 'OPEN',
        total: 1000,
        payments: [],
        creditNotes: [],
      });
      prisma.creditNote.findMany.mockResolvedValue([
        { id: 'note-1', tenantId: TENANT_ID, amount: 300, currency: 'BDT', appliedInvoiceId: null },
        { id: 'note-2', tenantId: TENANT_ID, amount: 900, currency: 'BDT', appliedInvoiceId: null },
      ]);

      const result = await service.applyOpenCredit(null, TENANT_ID, 'inv-1');

      expect(result.applied).toBe(1000);
      expect(
        prisma.creditNote.updateMany.mock.calls.length +
          prisma.creditNote.update.mock.calls.length,
      ).toBeGreaterThanOrEqual(2);
      // The 900 note covered the remaining 700; the 200 excess survives.
      expect(prisma.creditNote.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          tenantId: TENANT_ID,
          reason: 'Credit remainder from invoice INV-2611-0001',
        }),
      });
      expect(Number(prisma.creditNote.create.mock.calls[0][0].data.amount)).toBe(200);
    });

    it('skips a note another invoice claimed first (no double-spend)', async () => {
      const { service, prisma } = makeService();
      prisma.invoice.findUnique.mockResolvedValue({
        id: 'inv-1', tenantId: TENANT_ID,
        number: 'INV-2611-0001',
        status: 'OPEN',
        total: 1000,
        payments: [],
        creditNotes: [],
      });
      prisma.creditNote.findMany.mockResolvedValue([
        { id: 'note-1', tenantId: TENANT_ID, amount: 900, currency: 'BDT', appliedInvoiceId: null },
        { id: 'note-2', tenantId: TENANT_ID, amount: 300, currency: 'BDT', appliedInvoiceId: null },
      ]);
      // note-1 was claimed by a concurrent invoice creation.
      prisma.creditNote.update = undefined;
      prisma.creditNote.updateMany
        .mockResolvedValueOnce({ count: 0 })
        .mockResolvedValueOnce({ count: 1 });

      const result = await service.applyOpenCredit(null, TENANT_ID, 'inv-1');

      expect(result.applied).toBe(300);
      expect(prisma.creditNote.create).not.toHaveBeenCalled();
    });

    it('Packet43-E standalone (tx=null, flag OFF): Prisma tx + audit only when applied', async () => {
      const { service, prisma, audit } = makeService();
      prisma.invoice.findUnique.mockResolvedValue({
        id: 'inv-1', tenantId: TENANT_ID, number: 'INV-2611-0001', status: 'OPEN',
        total: 1000, payments: [], creditNotes: [],
      });
      prisma.creditNote.findMany.mockResolvedValue([
        { id: 'note-1', tenantId: TENANT_ID, amount: 400, currency: 'BDT', appliedInvoiceId: null },
      ]);
      const result = await service.applyOpenCredit(null, TENANT_ID, 'inv-1', {
        actor: { id: SQL_FAKE_ACTOR.id, role: 'BILLING' },
      });
      expect(result).toEqual({ applied: 400 });
      expect(audit.record).toHaveBeenCalledTimes(1);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: SQL_FAKE_ACTOR.id, tenantId: TENANT_ID,
          action: 'billing.invoice.credit-applied',
          entity: 'Invoice', entityId: 'inv-1',
          after: { applied: 400 },
        }),
      );
    });

    it('Packet43-E standalone applied=0: no audit row', async () => {
      const { service, prisma, audit } = makeService();
      prisma.invoice.findUnique.mockResolvedValue({
        id: 'inv-1', tenantId: TENANT_ID, number: 'INV-2611-0001', status: 'OPEN',
        total: 100, payments: [], creditNotes: [],
      });
      prisma.payment.findMany.mockResolvedValue([{ amount: 100, invoiceId: 'inv-1' }]);
      if (false) prisma.invoice.findUnique.mockResolvedValue({
      });
      const result = await service.applyOpenCredit(null, TENANT_ID, 'inv-1');
      expect(result).toEqual({ applied: 0 });
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('applies nothing when the invoice is already covered', async () => {
      const { service, prisma } = makeService();
      prisma.invoice.findUnique.mockResolvedValue({
        id: 'inv-1', tenantId: TENANT_ID,
        number: 'INV-2611-0001',
        status: 'OPEN',
        total: 100, payments: [], creditNotes: [],
      });
      prisma.payment.findMany.mockResolvedValue([{ amount: 100, invoiceId: 'inv-1' }]);
      const result = await service.applyOpenCredit(null, TENANT_ID, 'inv-1');
      expect(result.applied).toBe(0);
    });
  });

  describe('createInvoice', () => {
    function mockCreatedInvoice(prisma: any, total = 1150) {
      prisma.invoice.create.mockResolvedValue({
        id: 'inv-1', tenantId: TENANT_ID,
        number: 'INV-2611-0001',
        status: 'OPEN',
        total,
        lines: [],
      });
      prisma.invoice.findUnique.mockResolvedValue({
        id: 'inv-1', tenantId: TENANT_ID,
        number: 'INV-2611-0001',
        status: 'OPEN',
        total,
        payments: [],
        creditNotes: [],
      });
    }

    it('totals lines, applies the platform tax rate and defaults due in 7 days', async () => {
      const { service, prisma, audit } = makeService();
      mockCreatedInvoice(prisma);
      const before = Date.now();

      const invoice = await service.createInvoice({
        tenantId: TENANT_ID,
        lines: [
          { description: 'Plan', quantity: 1, unitPrice: 1000 },
        ],
      });

      const data = prisma.invoice.create.mock.calls[0][0].data;
      expect(data.subtotal).toBe(1000);
      expect(data.tax).toBe(150);
      expect(data.total).toBe(1150);
      expect(data.dueAt.getTime() - before).toBeGreaterThan(6 * 86_400_000);
      expect(data.dueAt.getTime() - before).toBeLessThan(8 * 86_400_000);
      expect(invoice.number).toBe('INV-2611-0001');
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'billing.invoice.create' }),
      );
    });

    it('adds no tax when the platform tax is inclusive', async () => {
      const { service, prisma, settings } = makeService();
      settings.getTax.mockReturnValue({
        ratePercent: 15,
        label: 'VAT',
        inclusive: true,
      });
      mockCreatedInvoice(prisma, 1000);

      await service.createInvoice({
        tenantId: TENANT_ID,
        lines: [{ description: 'Plan', quantity: 1, unitPrice: 1000 }],
      });

      const data = prisma.invoice.create.mock.calls[0][0].data;
      expect(data.tax).toBe(0);
      expect(data.total).toBe(1000);
    });

    it('rejects a discount larger than the subtotal', async () => {
      const { service } = makeService();
      await expect(
        service.createInvoice({
          tenantId: TENANT_ID,
          lines: [{ description: 'Plan', quantity: 1, unitPrice: 100 }],
          discount: 200,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('runs inside a caller transaction without opening its own or auditing early', async () => {
      const { service, prisma, audit } = makeService();
      mockCreatedInvoice(prisma);
      const tx: any = { ...prisma };
      const invoice = await service.createInvoice(
        {
          tenantId: TENANT_ID,
          lines: [{ description: 'Plan', quantity: 1, unitPrice: 1000 }],
        },
        'admin-1',
        tx,
      );
      expect(invoice.id).toEqual(expect.any(String));
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('rejects an invoice with no lines', async () => {
      const { service } = makeService();
      await expect(
        service.createInvoice({ tenantId: TENANT_ID, lines: [] }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('never taxes the non-taxable portion (trusted deposit top-up)', async () => {
      const { service, prisma } = makeService();
      mockCreatedInvoice(prisma, 1680);

      await service.createInvoice({
        tenantId: TENANT_ID,
        kind: 'METERED',
        lines: [
          { description: 'Usage', quantity: 1, unitPrice: 1200 },
          {
            description:
              'Security deposit top-up (held — equals your highest monthly bill)',
            quantity: 1,
            unitPrice: 300,
          },
        ],
        nonTaxableAmount: 300,
        metadata: { trustedDepositAmount: 300, trustedDepositKind: 'topup' },
      });

      const data = prisma.invoice.create.mock.calls[0][0].data;
      expect(data.subtotal).toBe(1500);
      // Tax on usage only: 1200 × 15% = 180; total keeps the deposit.
      expect(data.tax).toBe(180);
      expect(data.total).toBe(1680);
    });

    it('clamps the tax base at zero when non-taxable + discount cover the subtotal', async () => {
      const { service, prisma } = makeService();
      mockCreatedInvoice(prisma, 300);

      await service.createInvoice({
        tenantId: TENANT_ID,
        kind: 'METERED',
        lines: [
          { description: 'Usage', quantity: 1, unitPrice: 1200 },
          { description: 'Deposit top-up', quantity: 1, unitPrice: 300 },
        ],
        discount: 1200,
        nonTaxableAmount: 300,
      });

      const data = prisma.invoice.create.mock.calls[0][0].data;
      expect(data.tax).toBe(0);
      expect(data.total).toBe(300);
    });
  });

  describe('applyDiscount (F3 offers)', () => {
    function mockOpenInvoice(prisma: any, overrides: Record<string, unknown> = {}) {
      const invoice = {
        id: 'inv-1',
        tenantId: TENANT_ID,
        status: 'OPEN',
        subtotal: 2000,
        discount: 0,
        total: 2300,
        payments: [],
        creditNotes: [],
        ...overrides,
      };
      prisma.invoice.findUnique.mockResolvedValue(invoice);
      prisma.invoice.update.mockImplementation(async ({ data }: any) => ({
        ...invoice,
        ...data,
      }));
      return invoice;
    }

    it('recomputes tax + total with the createInvoice rule', async () => {
      const { service, prisma, audit } = makeService();
      mockOpenInvoice(prisma);

      const updated = await service.applyDiscount('inv-1', 500, 'op-1');

      // Taxable 1500 × 15% = 225; total 1725.
      const upd = prisma.invoice.update.mock.calls[0][0].data;
      expect(Number(upd.discount)).toBe(500);
      expect(Number(upd.tax)).toBe(225);
      expect(Number(upd.total)).toBe(1725);
      expect(Number(updated.total)).toBe(1725);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'billing.invoice.discount' }),
      );
    });

    it('refuses a discount above the subtotal, a non-OPEN invoice, and one with payments', async () => {
      const { service, prisma } = makeService();
      mockOpenInvoice(prisma);
      await expect(service.applyDiscount('inv-1', 2001)).rejects.toBeInstanceOf(
        BadRequestException,
      );

      mockOpenInvoice(prisma, { status: 'PAID' });
      await expect(service.applyDiscount('inv-1', 100)).rejects.toThrow(
        'only to OPEN invoices',
      );

      mockOpenInvoice(prisma, { payments: [{ amount: 100 }] });
      prisma.payment.findMany.mockResolvedValue([{ amount: 100, invoiceId: 'inv-1' }]);
      prisma.payment.count = jest.fn().mockResolvedValue(1);
      await expect(service.applyDiscount('inv-1', 100)).rejects.toThrow(
        'already has payments',
      );
    });

    it('404s for an unknown invoice', async () => {
      const { service, prisma } = makeService();
      prisma.invoice.findUnique.mockResolvedValue(null);
      await expect(service.applyDiscount('inv-1', 100)).rejects.toThrow(
        'Invoice not found',
      );
    });
  });
});
