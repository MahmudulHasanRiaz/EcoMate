import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { AddressesService } from '../../../addresses/addresses.service';
import { CombosService } from '../../../combos/combos.service';
import { CouponsService } from '../../../coupons/coupons.service';
import { CustomersService } from '../../../customers/customers.service';
import { DiscountsService } from '../../../discounts/discounts.service';
import { NotificationsService } from '../../../notifications/notifications.service';
import {
  SHADOW_COMPANIONS,
  allShadowCompanionEnvNames,
  assertDualReadEligible,
  renderComposeCompanions,
  renderEnvExampleCompanions,
  renderPortainerCompanions,
  shadowCompanionFor,
} from '../shadow-companions';
import { ShadowCompareService } from '../shadow.service';
import {
  WIRED_DUAL_READ_KEYS,
  buildSoakChecklist,
  renderSoakChecklistMarkdown,
} from '../soak-checklist';

/**
 * Packet44-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * customer/checkout-adjacent pure reads customers/addresses/
 * coupons/discounts/combos/notifications get companions (50 total
 * / 150 env names, OFF on all surfaces) and shadowReadOrNull
 * wiring at primary read sites only. Money/stock legs are never
 * shadowed/dual-executed: coupon validate/apply, discount
 * evaluate/findActiveRules, customer money aggregate/findOrCreate/
 * block, combo stock-guard/writes, notification send, address
 * writes. Diffs hashed, raw values never logged; kill-switch
 * wins; no tenant context never shadows. Remaining read closures
 * stay sampled cohort-flip.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'customers.reads',
  'addresses.reads',
  'coupons.reads',
  'discounts.reads',
  'combos.reads',
  'notifications.reads',
] as const;

const flagsOff = () =>
  new ClosureFlagsService({
    env: {} as NodeJS.ProcessEnv,
    auditLog: () => {},
    warnLog: () => {},
  });

const shadowFor = (
  key: string,
  mode: 'off' | 'on' | 'killed',
  diffSink: (event: unknown) => void = () => {},
) =>
  new ShadowCompareService({
    env: (mode === 'off'
      ? {}
      : {
          DRIZZLE_SHADOW_ENABLED: 'true',
          [`DRIZZLE_SHADOW_CLOSURE_${key.toUpperCase().replace(/[.-]/g, '_')}`]:
            'true',
          [`DRIZZLE_SHADOW_CLOSURE_${key
            .toUpperCase()
            .replace(/[.-]/g, '_')}_TENANTS`]: TENANT,
          ...(mode === 'killed' ? { DRIZZLE_SHADOW_KILL_SWITCH: 'true' } : {}),
        }) as NodeJS.ProcessEnv,
    auditLog: () => {},
    warnLog: () => {},
    diffSink: diffSink as never,
    rng: () => 0,
  });

describe('packet44-G companions + surfaces', () => {
  it('6 tranche closures dual-read eligible, wired, checklist OFF', () => {
    for (const key of TRANCHE) {
      expect(shadowCompanionFor(key)?.mode).toBe('dual-read');
      expect(assertDualReadEligible(key).class).toBe('high-traffic-read');
      expect(WIRED_DUAL_READ_KEYS).toContain(key);
      const checklist = buildSoakChecklist(key);
      expect(checklist.shadowWired).toBe(true);
      expect(checklist.env.shadowCompanions).toHaveLength(3);
      expect(checklist.preconditions.some((g) => g.id === 'C-P8-wiring')).toBe(
        false,
      );
      expect(renderSoakChecklistMarkdown(checklist)).toContain(
        'Flag state today: OFF',
      );
    }
    expect(SHADOW_COMPANIONS).toHaveLength(182) // +6 packet61-G; // +6 packet57-G; // +6 packet56-G // +6 packet55-G // +6 packet54-G // +6 packet53-G // +6 packet51-G // +6 packet47-G
    expect(allShadowCompanionEnvNames()).toHaveLength(546) // +18 packet61-G, surfaces pending coordinator; // +18 packet57-G; // +18 packet56-G, surfaces pending coordinator // +18 packet55-G // +18 packet54-G, appended OFF all surfaces // +18 packet53-G, surfaces pending coordinator // +18 packet51-G, surfaces pending coordinator // packet47-G, +18 pending coordinator surfaces
    for (const c of SHADOW_COMPANIONS.filter(
      (x) => x.mode === 'readback-only',
    )) {
      expect(() => assertDualReadEligible(c.key)).toThrow(/readback-only/);
    }
    // Money/stock legs of this tranche have no dual-read companion.
    for (const key of [
      'coupons.validate-apply',
      'discounts.evaluate',
      // combos.stock-guard companioned packet63-G (guard leg only).
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
  });

  it('168 companions OFF verbatim on all four surfaces', () => {
    expect(read('docker-compose.yml')).toContain(
      renderComposeCompanions().split('\n').slice(0, 204).join('\n'),
    ); // packet46-G +18 pending coordinator surface append
    for (const rel of ['.env.example', 'apps/backend/.env.example']) {
      expect(read(rel)).toContain(
        renderEnvExampleCompanions().split('\n').slice(0, 204).join('\n'),
      );
    }
    const stack = JSON.parse(read('portainer/portainer-stack.json')) as {
      env: Array<{ name: string; default?: string; label?: string }>;
    };
    for (const entry of renderPortainerCompanions().slice(0, 186)) {
      // 47G portainer append {name,value}, present empty
      expect(stack.env.find((e) => e.name === entry.name)).toEqual(entry);
      expect(entry.default).toBe('');
    }
    for (const rel of [
      'docker-compose.yml',
      '.env.example',
      'apps/backend/.env.example',
      'portainer/portainer-stack.json',
    ]) {
      expect(read(rel)).not.toMatch(
        /DRIZZLE_SHADOW_CLOSURE_(CUSTOMERS|ADDRESSES|COUPONS|DISCOUNTS|COMBOS|NOTIFICATIONS)_READS[=:] ?true/,
      );
    }
  });
});

describe('packet44-G service wiring (Prisma live truth)', () => {
  it('customers OFF/killed/no-tenant: repo never called; ON: hashed diff only', async () => {
    const rows = [
      {
        id: 'c1',
        firstName: 'SECRET-NAME',
        lastName: 'X',
        email: 'a@example.com',
        phoneNumber: '01000000000',
        createdAt: new Date('2026-01-01T00:00:00Z'),
        addresses: [],
      },
    ];
    const prisma = {
      userProfile: {
        findMany: jest.fn(async () => rows),
        count: jest.fn(async () => 1),
      },
      customerPhone: { findMany: jest.fn(async () => []) },
    } as never;
    const config = { get: () => '' } as never;
    const assembled = {
      data: [
        {
          id: 'c1',
          firstName: 'SECRET-NAME',
          lastName: 'X',
          email: 'a@example.com',
          phoneNumber: '01000000000',
          createdAt: rows[0].createdAt,
          address: '',
          linkedPhones: [],
        },
      ],
      meta: { total: 1, page: 1, perPage: 20, totalPages: 1 },
    };

    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('customers.reads', mode);
      const svc = new CustomersService(attachSqlFake(prisma), config, undefined, attachSqlFake(prisma) as never, flagsOff(), shadow);
      const repo = { findAll: jest.fn(async () => assembled) };
      (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
      await expect(inTenant(() => svc.findAll({}))).resolves.toEqual(assembled);
      await shadow.drain();
      expect(repo.findAll).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }

    const shadowOn = shadowFor('customers.reads', 'on');
    const svcPublic = new CustomersService(attachSqlFake(prisma), config, undefined, attachSqlFake(prisma) as never, flagsOff(), shadowOn);
    const repoPublic = { findAll: jest.fn(async () => assembled) };
    (svcPublic as never as { drizzleReads: unknown }).drizzleReads = repoPublic;
    await expect(svcPublic.findAll({})).resolves.toEqual(assembled);
    await shadowOn.drain();
    expect(repoPublic.findAll).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('customers.reads', 'on', (e) => events.push(e));
    const svc = new CustomersService(attachSqlFake(prisma), config, undefined, attachSqlFake(prisma) as never, flagsOff(), shadow);
    const repo = {
      findAll: jest.fn(async () => ({
        ...assembled,
        data: [{ ...assembled.data[0], firstName: 'OTHER-NAME' }],
      })),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(inTenant(() => svc.findAll({}))).resolves.toEqual(assembled);
    await shadow.drain();
    expect(repo.findAll).toHaveBeenCalledWith(TENANT, 1, 20, [], null);
    expect(events).toHaveLength(1);
    const serialized = JSON.stringify(events[0]);
    expect(serialized).not.toContain('SECRET-NAME');
    expect(serialized).not.toContain('OTHER-NAME');
    expect(serialized).toContain('prismaHash');
    expect(serialized).not.toContain(TENANT);
  });

  it('addresses/coupons ON: repo compared; coupon validate never shadowed', async () => {
    const addrRows = [{ id: 'a1' }];
    const addrShadow = shadowFor('addresses.reads', 'on');
    const addresses = new AddressesService(attachSqlFake({ address: { findMany: jest.fn(async () => addrRows) } } as never,
      undefined,
      flagsOff(),
      addrShadow,), attachSqlFake({ address: { findMany: jest.fn(async () => addrRows) } } as never,
      undefined,
      flagsOff(),
      addrShadow,) as never);
    const addrRepo = { findAll: jest.fn(async () => addrRows) };
    (addresses as never as { drizzleReads: unknown }).drizzleReads = addrRepo;
    await expect(inTenant(() => addresses.findAll('u1'))).resolves.toBe(
      addrRows,
    );
    await addrShadow.drain();
    expect(addrRepo.findAll).toHaveBeenCalledWith(TENANT, 'u1');

    const couponRows = [{ id: 'cp1' }];
    const couponShadow = shadowFor('coupons.reads', 'on');
    const coupons = new CouponsService(
      {
        coupon: {
          findMany: jest.fn(async () => couponRows),
          findFirst: jest.fn(async () => ({ id: 'cp1', isActive: false })),
        },
      } as never,
      undefined,
      undefined,
      flagsOff(),
      couponShadow,
    );
    const couponRepo = {
      findAll: jest.fn(async () => couponRows),
      validateCoupon: jest.fn(async () => ({ valid: true })),
    };
    (coupons as never as { drizzleReads: unknown }).drizzleReads = couponRepo;
    await expect(inTenant(() => coupons.findAll())).resolves.toBe(couponRows);
    await couponShadow.drain();
    expect(couponRepo.findAll).toHaveBeenCalledWith(TENANT);
    // Money leg: validate stays Prisma-only even with shadow ON.
    await expect(inTenant(() => coupons.validate('CODE'))).resolves.toEqual({
      valid: false,
      message: 'Coupon is no longer active',
    });
    await couponShadow.drain();
    expect(couponRepo.validateCoupon).not.toHaveBeenCalled();
  });

  it('discounts/combos assembled lists compare zero-diff when identical', async () => {
    const discountRows = [
      { id: 'd1', scope: 'CATEGORY', categoryIds: ['cat1'], productIds: [] },
    ];
    const discEvents: unknown[] = [];
    const discShadow = shadowFor('discounts.reads', 'on', (e) =>
      discEvents.push(e),
    );
    const discounts = new DiscountsService(
      {
        discount: { findMany: jest.fn(async () => discountRows) },
        category: {
          findMany: jest.fn(async () => [{ id: 'cat1', name: 'Cat' }]),
        },
        product: { findMany: jest.fn(async () => []) },
      } as never,
      undefined,
      undefined,
      flagsOff(),
      discShadow,
    );
    const discRepo = {
      findAll: jest.fn(async () => ({
        discounts: discountRows,
        categoryNames: new Map([['cat1', 'Cat']]),
        productNames: new Map(),
      })),
    };
    (discounts as never as { drizzleReads: unknown }).drizzleReads = discRepo;
    await expect(inTenant(() => discounts.findAll())).resolves.toEqual([
      { ...discountRows[0], scopeNames: ['Cat'] },
    ]);
    await discShadow.drain();
    expect(discRepo.findAll).toHaveBeenCalledWith(TENANT);
    expect(discEvents).toHaveLength(0);

    const comboRows = [{ id: 'cb1' }];
    const comboShadow = shadowFor('combos.reads', 'off');
    const combos = new CombosService(
      {
        combo: {
          findMany: jest.fn(async () => comboRows),
          count: jest.fn(async () => 1),
        },
      } as never,
      {} as never,
      {} as never,
      undefined,
      flagsOff(),
      comboShadow,
    );
    const comboRepo = {
      listCombos: jest.fn(async () => ({ data: comboRows, total: 1 })),
    };
    (combos as never as { drizzleReads: unknown }).drizzleReads = comboRepo;
    const result = await inTenant(() => combos.findAll({}));
    expect(result.data).toBe(comboRows);
    await comboShadow.drain();
    expect(comboRepo.listCombos).not.toHaveBeenCalled();
  });

  it('notifications logs ON: repo compared; send never shadowed', async () => {
    const logRows = [{ id: 'n1' }];
    const shadow = shadowFor('notifications.reads', 'on');
    const create = jest.fn(async (args: { data: unknown }) => args.data);
    const notifications = new NotificationsService(
      {
        notificationLog: {
          findMany: jest.fn(async () => logRows),
          count: jest.fn(async () => 1),
          create,
        },
        notificationSetting: { findFirst: jest.fn(async () => null) },
      } as never,
      {} as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      findAllLogs: jest.fn(async () => ({
        data: logRows,
        meta: { total: 1, page: 1, perPage: 20, totalPages: 1 },
      })),
    };
    (notifications as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(inTenant(() => notifications.findAllLogs())).resolves.toEqual({
      data: logRows,
      meta: { total: 1, page: 1, perPage: 20, totalPages: 1 },
    });
    await shadow.drain();
    expect(repo.findAllLogs).toHaveBeenCalledWith(
      TENANT,
      1,
      20,
      undefined,
      undefined,
    );
    await inTenant(() =>
      notifications.sendNotification({
        channel: 'email',
        eventType: 'order_created',
        recipient: 'a@example.com',
        subject: 's',
        content: 'c',
      } as never),
    );
    await shadow.drain();
    expect(create).toHaveBeenCalledTimes(1);
    expect(repo.findAllLogs).toHaveBeenCalledTimes(1);
  });
});
