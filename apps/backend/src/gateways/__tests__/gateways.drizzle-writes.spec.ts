import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { GatewayConfigController } from '../gateway-config.controller';

/**
 * Dual-path write tests (packet20b, 'gateways.writes'). Real
 * ClosureFlagsService + injected registry; fakes only.
 * PIN: no SQL on the Drizzle path may reference the
 * credentials column; createGateway/upsertGateway stay Prisma
 * under THIS flag (packet41-C converts them under the separate
 * 'gateways.credential-merge' flag). Real-DB equivalence
 * is the packet20b golden spec (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';
const REGISTRY = {
  'gateways.reads': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'gateways.writes': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  // Packet41-C: controller now also checks this key; not enabled here.
  'gateways.credential-merge': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
const D = new Date('2026-12-01T10:00:00.000Z');
const optionRow = {
  tenantId: TENANT_ID,
  id: 'opt-1',
  type: 'FULL_PAYMENT',
  name: 'Full Payment',
  description: null,
  enabled: true,
  sortOrder: 1,
  createdAt: D,
  updatedAt: D,
};
const overrideRow = {
  tenantId: TENANT_ID,
  id: 'ov-1',
  productId: 'prod-1',
  comboId: null,
  paymentOptionType: 'PARTIAL_PAYMENT',
  enabled: true,
  partialFixedAmount: '250.00',
  partialPercentage: null,
  createdAt: D,
  updatedAt: D,
};
const bankRow = {
  tenantId: TENANT_ID,
  id: 'bank-1',
  gatewayId: 'gw-bank',
  bankName: 'BRAC',
  accountHolderName: 'Shop',
  accountNumber: '00123',
  branchName: 'Dhaka',
  routingNumber: '060000001',
  accountType: 'CURRENT',
  isActive: true,
  sortOrder: 0,
  createdAt: D,
  updatedAt: D,
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'gateways.writes',
  });
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
function makePrisma() {
  return {
    paymentOption: {
      upsert: jest.fn().mockResolvedValue(optionRow),
      findMany: jest.fn().mockResolvedValue([]),
    },
    paymentGateway: {
      findFirst: jest.fn().mockResolvedValue({ id: 'gw-bank', code: 'bank' }),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({
        id: 'gw-1',
        code: 'custom',
        accountId: 'acc-1',
        credentials: {},
      }),
      upsert: jest.fn().mockResolvedValue({
        id: 'gw-1',
        code: 'bkash',
        accountId: 'acc-1',
        credentials: {},
      }),
    },
    productPaymentOption: {
      upsert: jest.fn().mockResolvedValue(overrideRow),
      delete: jest.fn().mockResolvedValue(overrideRow),
      findMany: jest.fn().mockResolvedValue([]),
    },
    bankAccount: {
      create: jest.fn().mockResolvedValue(bankRow),
      update: jest.fn().mockResolvedValue(bankRow),
      delete: jest.fn().mockResolvedValue(bankRow),
      findFirst: jest.fn().mockResolvedValue(bankRow),
      findMany: jest.fn().mockResolvedValue([]),
    },
    account: { findFirst: jest.fn().mockResolvedValue(null) },
  };
}
const inTenant = <T>(fn: () => Promise<T>, t = TENANT_ID) =>
  runWithTenant({ tenantId: t, slug: 'test' }, fn);
const happy: Handler = (text) =>
  text.includes('"PaymentOption" AS o')
    ? [optionRow]
    : text.includes('SELECT p.id FROM')
      ? []
      : text.includes('"ProductPaymentOption"')
        ? [overrideRow]
        : text.includes("g.code = 'bank'")
          ? [{ id: 'gw-bank' }]
          : text.includes('"BankAccount"')
            ? [bankRow]
            : [];
function make(handler: Handler = happy, flags = enabled()) {
  const prisma = makePrisma();
  const db = makeDatabase(handler);
  const controller = new GatewayConfigController(
    prisma as never,
    undefined,
    db.database as never,
    flags,
  );
  return { controller, prisma, ...db };
}
const bankDto = {
  bankName: 'BRAC',
  accountHolderName: 'Shop',
  accountNumber: '00123',
  branchName: 'Dhaka',
  routingNumber: '060000001',
  accountType: 'CURRENT' as never,
};

describe('GatewayConfigController writes closure', () => {
  // createGateway/upsertGateway encrypt credentials via
  // EncryptionService, which throws when APP_ENCRYPTION_KEY is unset.
  let savedKey: string | undefined;
  beforeAll(() => {
    savedKey = process.env.APP_ENCRYPTION_KEY;
    process.env.APP_ENCRYPTION_KEY = 'a'.repeat(64);
  });
  afterAll(() => {
    if (savedKey === undefined) delete process.env.APP_ENCRYPTION_KEY;
    else process.env.APP_ENCRYPTION_KEY = savedKey;
  });

  it('default off + master off + cohort mismatch: Prisma; cohort match: Drizzle', async () => {
    const off = make(happy, makeFlags({}));
    await inTenant(() =>
      off.controller.upsertOption('FULL_PAYMENT' as never, { enabled: false }),
    );
    const masterOff = make(
      happy,
      makeFlags({ DRIZZLE_CLOSURES: 'gateways.writes' }),
    );
    await inTenant(() =>
      masterOff.controller.upsertOption('FULL_PAYMENT' as never, {
        enabled: false,
      }),
    );
    const cohort = make(
      happy,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'gateways.writes',
        DRIZZLE_CLOSURE_GATEWAYS_WRITES_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await inTenant(() =>
      cohort.controller.upsertOption('FULL_PAYMENT' as never, {
        enabled: false,
      }),
    );
    for (const m of [off, masterOff, cohort]) {
      expect(m.prisma.paymentOption.upsert).toHaveBeenCalledTimes(1);
      expect(m.withTenant).not.toHaveBeenCalled();
    }
    await inTenant(
      () =>
        cohort.controller.upsertOption('FULL_PAYMENT' as never, {
          enabled: false,
        }),
      OTHER_TENANT_ID,
    );
    expect(cohort.withTenant).toHaveBeenCalledTimes(1);
    expect(cohort.withTenant.mock.calls[0][0]).toBe(OTHER_TENANT_ID);
  });

  it('enabled upsertOption: ON CONFLICT DO UPDATE provided fields, tenant_id=$1, no credentials SQL', async () => {
    const { controller, prisma, calls, options } = make();
    await expect(
      inTenant(() =>
        controller.upsertOption('FULL_PAYMENT' as never, { enabled: false }),
      ),
    ).resolves.toEqual(optionRow);
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toContain('INSERT INTO "PaymentOption" AS o');
    expect(calls[0].text).toContain('ON CONFLICT (tenant_id, type) DO UPDATE');
    expect(calls[0].text).toContain('enabled = $8');
    expect(calls[0].params?.[0]).toBe(TENANT_ID);
    expect(prisma.paymentOption.upsert).not.toHaveBeenCalled();
    for (const c of calls) expect(c.text).not.toContain('credentials');
  });

  it('enabled override upsert: ensure folded in tx, decimal string bound, Decimal returned', async () => {
    const { controller, prisma, calls } = make();
    const result: any = await inTenant(() =>
      controller.upsertProductOverride('prod-1', 'PARTIAL_PAYMENT' as never, {
        enabled: true,
        partialFixedAmount: 250,
      }),
    );
    expect(result.partialFixedAmount).toBeInstanceOf(Prisma.Decimal);
    expect(result.partialFixedAmount.toString()).toBe('250');
    expect(calls[0].text).toContain('ON CONFLICT (tenant_id, type) DO NOTHING');
    const insert = calls.find((c) =>
      c.text.includes('"ProductPaymentOption" AS p'),
    );
    expect(insert?.params).toContain('250');
    expect(insert?.params?.[0]).toBe(TENANT_ID);
    expect(prisma.productPaymentOption.upsert).not.toHaveBeenCalled();
    expect(prisma.paymentOption.upsert).not.toHaveBeenCalled();
    for (const c of calls) expect(c.text).not.toContain('credentials');
  });

  it('enabled override delete missing -> exact NotFound (coded P2025 mapped)', async () => {
    const { controller } = make((text) =>
      text.includes('DELETE FROM "ProductPaymentOption"') ? [] : happy(text),
    );
    await expect(
      inTenant(() =>
        controller.deleteProductOverride('prod-1', 'PARTIAL_PAYMENT' as never),
      ),
    ).rejects.toThrow(
      'Product override not found for product prod-1, type PARTIAL_PAYMENT',
    );
    await expect(
      inTenant(() =>
        controller.deleteComboOverride('combo-1', 'PARTIAL_PAYMENT' as never),
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('enabled bank CRUD: gateway id-only guard + writes, public shape, no credentials SQL', async () => {
    const { controller, prisma, calls } = make();
    const created: any = await inTenant(() =>
      controller.createBankAccount(bankDto as never),
    );
    expect(created).toEqual({
      id: 'bank-1',
      bankName: 'BRAC',
      accountHolderName: 'Shop',
      accountNumber: '00123',
      branchName: 'Dhaka',
      routingNumber: '060000001',
      accountType: 'CURRENT',
      isActive: true,
      sortOrder: 0,
    });
    await inTenant(() =>
      controller.updateBankAccount('bank-1', { sortOrder: 2 } as never),
    );
    await expect(
      inTenant(() => controller.deleteBankAccount('bank-1')),
    ).resolves.toEqual({ deleted: true });
    expect(prisma.bankAccount.create).not.toHaveBeenCalled();
    expect(prisma.paymentGateway.findFirst).not.toHaveBeenCalled();
    const guard = calls.find((c) => c.text.includes("g.code = 'bank'"));
    expect(guard?.text).toContain('SELECT g.id FROM "PaymentGateway" g');
    for (const c of calls) {
      expect(c.text).not.toContain('credentials');
      // tenant bound as $1 everywhere (predicate or INSERT column)
      expect(c.params?.[0]).toBe(TENANT_ID);
    }
  });

  it('enabled bank write without bank gateway -> exact seed NotFound, no INSERT', async () => {
    const { controller, calls } = make(() => []);
    await expect(
      inTenant(() => controller.createBankAccount(bankDto as never)),
    ).rejects.toThrow(
      'Bank gateway is not configured yet (run the gateway seed)',
    );
    expect(calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
  });

  it('PIN: createGateway/upsertGateway stay Prisma when writes enabled (credential merge)', async () => {
    const { controller, prisma, withTenant } = make();
    await inTenant(() =>
      controller.createGateway({
        code: 'custom',
        name: 'Custom',
        type: 'manual',
        paymentOptionType: 'FULL_PAYMENT',
        credentials: { apiKey: 'x' },
      }),
    );
    prisma.paymentGateway.findFirst.mockResolvedValue({
      id: 'gw-1',
      credentials: { appSecret: 'stored' },
    });
    await inTenant(() =>
      controller.upsertGateway('bkash', {
        name: 'bKash',
        type: 'manual',
        paymentOptionType: 'FULL_PAYMENT',
        credentials: {},
      }),
    );
    expect(prisma.paymentGateway.create).toHaveBeenCalledTimes(1);
    expect(prisma.paymentGateway.upsert).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but unwired / Drizzle error: throws, never Prisma fallback', async () => {
    const prisma = makePrisma();
    const unwired = new GatewayConfigController(attachSqlFake(prisma as never), undefined, attachSqlFake(prisma as never) as never, enabled());
    await expect(
      inTenant(() =>
        unwired.upsertOption('FULL_PAYMENT' as never, { enabled: true }),
      ),
    ).rejects.toThrow('gateways.writes');
    const boom = make(() => {
      throw new Error('boom');
    });
    await expect(
      inTenant(() =>
        boom.controller.upsertOption('FULL_PAYMENT' as never, {
          enabled: true,
        }),
      ),
    ).rejects.toThrow('boom');
    expect(boom.prisma.paymentOption.upsert).not.toHaveBeenCalled();
  });
});
