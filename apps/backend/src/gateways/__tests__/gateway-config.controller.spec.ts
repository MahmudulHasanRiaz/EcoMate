import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { REQUIRES_FEATURE_KEY } from '@ecomate/feature-flags';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { GatewayConfigController } from '../gateway-config.controller';

describe('GatewayConfigController', () => {
  it('adds RequiresFeature(admin_payments) on findAllForPaymentForm', () => {
    const meta = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      GatewayConfigController.prototype.findAllForPaymentForm,
    );
    expect(meta).toBe('admin_payments');
  });

  it('D17: payment-form list is readable by employee staff AND never exposes credentials', () => {
    const roles = Reflect.getMetadata(
      ROLES_KEY,
      GatewayConfigController.prototype.findAllForPaymentForm,
    );
    expect(roles).toEqual(['superadmin', 'admin', 'employee']);
    // The admin CRUD endpoints return keys-only (F8) and stay admin-only —
    // the payment-form mapper must not copy credential fields. Asserted
    // on the source: the mapper's key list.
    const src = GatewayConfigController.prototype.findAllForPaymentForm.toString();
    // Packet49-C/56-G: credentials may only feed the configured
    // boolean, never be copied as a field into the response.
    expect(src).not.toMatch(/credentials\s*:/);
    expect(src).toMatch(/findAllForPaymentForm/);
    expect(src).toMatch(/showOnAdmin/);
  });
  it('adds RequiresFeature(admin_payments) on findAllOptions', () => {
    const meta = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      GatewayConfigController.prototype.findAllOptions,
    );
    expect(meta).toBe('admin_payments');
  });

  it('adds RequiresFeature(admin_payments) on upsertOption', () => {
    const meta = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      GatewayConfigController.prototype.upsertOption,
    );
    expect(meta).toBe('admin_payments');
  });

  it('adds RequiresFeature(admin_payments) on findAllAdmin', () => {
    const meta = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      GatewayConfigController.prototype.findAllAdmin,
    );
    expect(meta).toBe('admin_payments');
  });

  it('adds RequiresFeature(admin_payments) on createGateway', () => {
    const meta = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      GatewayConfigController.prototype.createGateway,
    );
    expect(meta).toBe('admin_payments');
  });

  it('adds RequiresFeature(admin_payments) on upsertGateway', () => {
    const meta = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      GatewayConfigController.prototype.upsertGateway,
    );
    expect(meta).toBe('admin_payments');
  });

  it('adds RequiresFeature(admin_payments) on findProductOverrides', () => {
    const meta = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      GatewayConfigController.prototype.findProductOverrides,
    );
    expect(meta).toBe('admin_payments');
  });

  it('adds RequiresFeature(admin_payments) on upsertProductOverride', () => {
    const meta = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      GatewayConfigController.prototype.upsertProductOverride,
    );
    expect(meta).toBe('admin_payments');
  });

  it('adds RequiresFeature(admin_payments) on deleteProductOverride', () => {
    const meta = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      GatewayConfigController.prototype.deleteProductOverride,
    );
    expect(meta).toBe('admin_payments');
  });

  it('adds RequiresFeature(admin_payments) on findComboOverrides', () => {
    const meta = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      GatewayConfigController.prototype.findComboOverrides,
    );
    expect(meta).toBe('admin_payments');
  });

  it('adds RequiresFeature(admin_payments) on upsertComboOverride', () => {
    const meta = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      GatewayConfigController.prototype.upsertComboOverride,
    );
    expect(meta).toBe('admin_payments');
  });

  it('adds RequiresFeature(admin_payments) on deleteComboOverride', () => {
    const meta = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      GatewayConfigController.prototype.deleteComboOverride,
    );
    expect(meta).toBe('admin_payments');
  });

  it('adds RequiresFeature(admin_payments) on findOne', () => {
    const meta = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      GatewayConfigController.prototype.findOne,
    );
    expect(meta).toBe('admin_payments');
  });

  it('does not add RequiresFeature on public findAll', () => {
    const meta = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      GatewayConfigController.prototype.findAll,
    );
    expect(meta).toBeUndefined();
  });

  // D7 (owner-locked 2026-10-24): PaymentOption.enabled is a
  // storefront-only flag. The POS surface must ignore it; the website
  // surface must honor it.
  describe('findAll surface filtering (D7)', () => {
    const gatewayRow = {
      id: 'g1',
      code: 'bkash',
      name: 'bKash',
      type: 'manual',
      paymentOptionType: 'FULL_PAYMENT',
      paymentOption: { name: 'Full Payment', enabled: false },
      enabled: true,
      mode: 'personal',
      phoneNumber: null,
      logoUrl: null,
    };
    const makeController = () => {
      const findMany = jest.fn().mockResolvedValue([gatewayRow]);
      const db: any = attachSqlFake({ paymentGateway: { findMany } } as any);
      const controller = new GatewayConfigController(db, undefined, db as never);
      return { controller, findMany, db };
    };

    it('storefront surface (default) honors paymentOption.enabled', async () => {
      const { controller, findMany, db } = makeController();
      await controller.findAll(undefined);
      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ enabled: true, showOnStorefront: true }),
        }),
      );
      // PaymentOption.enabled honored in SQL join leg.
      expect(db.__sqlCalls.some((c: any) => c.sql.includes('o.enabled = true'))).toBe(true);
    });

    it('POS surface ignores paymentOption.enabled', async () => {
      const { controller, findMany } = makeController();
      const rows = await controller.findAll('pos');
      const where = findMany.mock.calls[0][0].where;
      expect(where).toEqual(expect.objectContaining({ enabled: true, showOnPos: true }));
      expect(where).not.toHaveProperty('paymentOption');
      expect(rows).toHaveLength(1);
    });
  });
});

// 2026-10-27: GET /gateways/options returned raw credential VALUES nested
// inside each option's gateways (Prisma include without select returns every
// scalar field, including the credentials JSON) — F8 masked the gateway
// routes but missed this endpoint. The admin gateway settings page builds
// its edit form from THIS response, so a stored App Key rendered populated
// even on the masked backend. These tests pin the keys-only shape.
describe('GatewayConfigController — findAllOptions credential masking', () => {
  function controllerWithOptions(options: any[]) {
    const gateways = options.flatMap((o: any) => (o.gateways ?? []).map((g: any) => ({
      ...g,
      credentialKeys: Object.entries(g.credentials ?? {}).filter(([, v]) => typeof v === 'string' && v.trim() !== '').map(([k]) => k),
    })));
    const prisma: any = {
      paymentOption: {
        findMany: jest.fn().mockResolvedValue(options),
        upsert: jest.fn().mockResolvedValue({}),
      },
      paymentGateway: { findMany: jest.fn().mockResolvedValue(gateways) },
      account: { findMany: jest.fn().mockResolvedValue([]) },
    };
    return { controller: new GatewayConfigController(attachSqlFake(prisma), undefined, attachSqlFake(prisma) as never), prisma };
  }

  const bkashPgwRow = {
    id: 'gw-pgw',
    code: 'bkash_pgw',
    name: 'bKash PGW (API)',
    type: 'api',
    paymentOptionType: 'FULL_PAYMENT',
    enabled: true,
    mode: 'sandbox',
    phoneNumber: null,
    accountId: null,
    account: null,
    credentials: { appKey: 'SECRET-APP-KEY', appSecret: '', username: '', password: '' },
    sortOrder: 7,
  };

  it('never returns credential VALUES in nested gateways — keys-only, like findAllAdmin', async () => {
    const { controller } = controllerWithOptions([
      { id: 'opt-full', type: 'FULL_PAYMENT', name: 'Full Payment', sortOrder: 1, gateways: [bkashPgwRow] },
    ]);
    const rows = await controller.findAllOptions();
    expect(rows).toHaveLength(1);
    const g = (rows[0] as any).gateways[0];
    expect(g).not.toHaveProperty('credentials');
    // Only the non-empty key is listed — the stored value itself never leaves the server.
    expect(g.credentialKeys).toEqual(['appKey']);
    expect(JSON.stringify(rows)).not.toContain('SECRET-APP-KEY');
    // Non-credential fields pass through untouched.
    expect(g.code).toBe('bkash_pgw');
    expect(g.mode).toBe('sandbox');
  });

  it('reports empty credentialKeys when no credentials are stored', async () => {
    const { controller } = controllerWithOptions([
      {
        id: 'opt-cod',
        type: 'CASH_ON_DELIVERY',
        name: 'Cash on Delivery',
        sortOrder: 3,
        gateways: [{ ...bkashPgwRow, code: 'cash', paymentOptionType: 'CASH_ON_DELIVERY', credentials: {} }],
      },
    ]);
    const rows = await controller.findAllOptions();
    expect((rows[0] as any).gateways[0].credentialKeys).toEqual([]);
  });
});

describe('GatewayConfigController — packaging entitlement (manual/COD/piprapay)', () => {
  const flags = (allowed: string[]) => ({ canUse: (f: string) => allowed.includes(f) }) as any;
  const row = (code: string, type: string, paymentOptionType = 'FULL_PAYMENT', credentials: any = {}) => ({
    id: code, code, name: code, type, paymentOptionType, enabled: true, mode: 'personal',
    phoneNumber: null, logoUrl: null, accountId: null, account: null, credentials,
    pipraPayConfigured: Boolean(credentials?.apiKey && credentials?.baseUrl),
    credentialKeys: Object.keys(credentials ?? {}),
    sortOrder: 1, bankAccounts: [], paymentOption: { name: 'x', enabled: true },
  });

  it('public list hides manual without gateway_manual, COD without gateway_cod, unconfigured piprapay', async () => {
    const gateways = [
      row('cash', 'cash', 'CASH_ON_DELIVERY'),
      row('bkash', 'manual'),
      row('bkash_pgw', 'api'),
      row('piprapay', 'api', 'FULL_PAYMENT', { baseUrl: '', apiKey: '' }),
    ];
    const prisma: any = { paymentGateway: { findMany: jest.fn().mockResolvedValue(gateways) } };
    const c = new GatewayConfigController(attachSqlFake(prisma), flags(['gateway_bkash', 'gateway_piprapay']), attachSqlFake(prisma) as never);
    const codes = (await c.findAll(undefined)).map((g: any) => g.code);
    expect(codes).toEqual(['bkash_pgw']);
  });

  it('public list shows configured piprapay + manual/COD when entitled', async () => {
    const gateways = [
      row('cash', 'cash', 'CASH_ON_DELIVERY'),
      row('bkash', 'manual'),
      row('piprapay', 'api', 'FULL_PAYMENT', { baseUrl: 'https://pay.example.com', apiKey: 'k' }),
    ];
    const prisma: any = { paymentGateway: { findMany: jest.fn().mockResolvedValue(gateways) } };
    const c = new GatewayConfigController(attachSqlFake(prisma), flags(['gateway_manual', 'gateway_cod', 'gateway_piprapay']), attachSqlFake(prisma) as never);
    const codes = (await c.findAll(undefined)).map((g: any) => g.code);
    expect(codes).toEqual(['cash', 'bkash', 'piprapay']);
  });

  it('options list drops COD option and non-entitled gateways', async () => {
    const options = [
      { id: '1', type: 'FULL_PAYMENT', sortOrder: 1, gateways: [row('bkash', 'manual'), row('bkash_pgw', 'api')] },
      { id: '2', type: 'CASH_ON_DELIVERY', sortOrder: 3, gateways: [row('cash', 'cash', 'CASH_ON_DELIVERY')] },
    ];
    const prisma: any = {
      paymentOption: {
        findMany: jest.fn().mockResolvedValue(options),
        upsert: jest.fn().mockResolvedValue({}),
      },
      paymentGateway: { findMany: jest.fn().mockResolvedValue(options.flatMap((o: any) => o.gateways)) },
      account: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const c = new GatewayConfigController(attachSqlFake(prisma), flags(['gateway_bkash']), attachSqlFake(prisma) as never);
    const rows: any[] = await c.findAllOptions();
    expect(rows.map((r) => r.type)).toEqual(['FULL_PAYMENT']);
    expect(rows[0].gateways.map((g: any) => g.code)).toEqual(['bkash_pgw']);
  });

  it('upsertOption COD and gateway writes fail closed without entitlement', async () => {
    const prisma: any = { paymentOption: { upsert: jest.fn() }, paymentGateway: {} };
    const c = new GatewayConfigController(attachSqlFake(prisma), flags([]), attachSqlFake(prisma) as never);
    await expect(c.upsertOption('CASH_ON_DELIVERY' as any, { enabled: true })).rejects.toMatchObject({ status: 403 });
    await expect(c.createGateway({ code: 'bkash', type: 'manual' })).rejects.toMatchObject({ status: 403 });
    await expect(c.upsertGateway('piprapay', { type: 'api' })).rejects.toMatchObject({ status: 403 });
    expect(prisma.paymentOption.upsert).not.toHaveBeenCalled();
  });
});

describe('GatewayConfigController — PaymentOption tenant scope', () => {
  it('upsertOption targets the tenant compound key and allowlists fields', async () => {
    const prisma: any = {
      paymentOption: { upsert: jest.fn().mockResolvedValue({}) },
    };
    const c = new GatewayConfigController(attachSqlFake(prisma), undefined, attachSqlFake(prisma) as never);
    await c.upsertOption('CASH_ON_DELIVERY' as any, {
      enabled: false,
      // Mass-assignment attempts must never reach Prisma.
      id: 'victim-row',
      type: 'FULL_PAYMENT',
      tenantId: '22222222-2222-4222-8222-222222222222',
    });
    const arg = prisma.paymentOption.upsert.mock.calls[0][0];
    expect(arg.where).toEqual({
      tenantId_type: {
        tenantId: expect.any(String),
        type: 'CASH_ON_DELIVERY',
      },
    });
    expect(arg.where.tenantId_type.tenantId).not.toBe(
      '22222222-2222-4222-8222-222222222222',
    );
    expect(arg.create).toEqual(expect.objectContaining({
      type: 'CASH_ON_DELIVERY',
      name: 'Cash on Delivery',
      enabled: false,
    }));
    expect(arg.create.id).not.toBe('victim-row');
    expect(arg.create.tenantId).not.toBe('22222222-2222-4222-8222-222222222222');
    expect(arg.update).toEqual({ enabled: false });
  });

  it('findAllOptions self-heals this tenant\'s three option rows', async () => {
    const prisma: any = {
      paymentOption: {
        findMany: jest.fn().mockResolvedValue([]),
        upsert: jest.fn().mockResolvedValue({}),
      },
    };
    const c = new GatewayConfigController(attachSqlFake(prisma), undefined, attachSqlFake(prisma) as never);
    await c.findAllOptions();
    const types = prisma.paymentOption.upsert.mock.calls.map(
      (call: any[]) => call[0].where.tenantId_type.type,
    );
    expect(types.sort()).toEqual([
      'CASH_ON_DELIVERY',
      'FULL_PAYMENT',
      'PARTIAL_PAYMENT',
    ]);
    for (const call of prisma.paymentOption.upsert.mock.calls) {
      expect(call[0].where.tenantId_type.tenantId).toEqual(expect.any(String));
    }
    // Self-heal is create-only: ON CONFLICT DO NOTHING, never overwrite.
    const inserts = prisma.__sqlCalls.filter((c: any) => c.sql.startsWith('INSERT INTO "PaymentOption"'));
    expect(inserts.length).toBeGreaterThanOrEqual(3);
    expect(inserts.every((c: any) => c.sql.includes('DO NOTHING'))).toBe(true);
  });
});
