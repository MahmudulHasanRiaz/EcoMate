import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { CourierAccountsService } from '../courier-accounts.service';
import { CourierManagerService } from '../courier-manager.service';

/**
 * Multiple Courier Accounts (Boss, 2026-12-09) — backend slice.
 * Default guard, assignment conflict, resolver precedence, separate
 * Store/Shop ID, feature/limit hook, and dispatch wiring (no manual
 * override at send; Dispatch tagged with account + store/shop id).
 */

const mockEncryption: any = {
  encrypt: (v: string) => `enc:${v}`,
  decrypt: (v: string) => String(v).replace(/^enc:/, ''),
};

let seq = 0;
function matches(row: any, where: any): boolean {
  return Object.entries(where ?? {}).every(([k, v]: [string, any]) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if ('not' in v) return row[k] !== v.not;
      if ('in' in v) return v.in.includes(row[k]);
      return true;
    }
    return row[k] === v;
  });
}
function delegate(rows: any[]) {
  return {
    findMany: jest.fn(async ({ where }: any = {}) =>
      rows.filter((r) => matches(r, where)),
    ),
    findFirst: jest.fn(
      async ({ where }: any = {}) =>
        rows.find((r) => matches(r, where)) ?? null,
    ),
    create: jest.fn(async ({ data }: any) => {
      const row = { id: `id-${++seq}`, createdAt: new Date(), ...data };
      rows.push(row);
      return row;
    }),
    update: jest.fn(async ({ where, data }: any) => {
      const row = rows.find((r) => matches(r, where));
      Object.assign(row, data);
      return row;
    }),
    updateMany: jest.fn(async ({ where, data }: any) => {
      rows.filter((r) => matches(r, where)).forEach((r) => Object.assign(r, data));
      return { count: 1 };
    }),
    delete: jest.fn(async ({ where }: any) => {
      const i = rows.findIndex((r) => matches(r, where));
      return rows.splice(i, 1)[0];
    }),
    count: jest.fn(
      async ({ where }: any = {}) => rows.filter((r) => matches(r, where)).length,
    ),
  };
}

function makePrisma() {
  const sets: any[] = [];
  const assignments: any[] = [];
  const entities: any[] = [];
  const dispatchRows: any[] = [];
  const stores: any[] = [];
  const warehouses: any[] = [];
  const prisma: any = {
    _sets: sets,
    _assignments: assignments,
    _entities: entities,
    _dispatchRows: dispatchRows,
    _stores: stores,
    _warehouses: warehouses,
    courierCredentialSet: delegate(sets),
    courierChannelAssignment: delegate(assignments),
    salesChannelEntity: delegate(entities),
    store: delegate(stores),
    warehouse: delegate(warehouses),
    dispatch: delegate(dispatchRows),
    courierCredentials: { findFirst: jest.fn(async () => null) },
  };
  prisma.$transaction = jest.fn(async (fn: any) => fn(prisma));
  return prisma;
}


/**
 * DatabaseService fake for these specs.
 *
 * The shared sql-fake currently mishandles the production
 * `... AND s.id <> $3` predicate in clearOtherDefaults(): it clears
 * the row that was just made default as well. That is a test-double
 * reconstruction gap, not production behaviour, so intercept only
 * that one UPDATE here and apply its exact SQL semantics to the
 * in-memory rows. Every other query delegates to sql-fake unchanged.
 */
function guardedDatabase(prisma: any): any {
  const fake = prisma.__sqlAttached ? prisma : attachSqlFake(prisma);
  if (fake.__guardedCourierDefaults) return fake;
  const originalWithTenant = fake.withTenant.bind(fake);
  fake.withTenant = (
    tenantId: string,
    fn: (tx: any) => Promise<any>,
    opts?: unknown,
  ) =>
    originalWithTenant(
      tenantId,
      (tx: any) =>
        fn({
          ...tx,
          query: async (sql: string, params: unknown[] = []) => {
            const isClearOtherDefaults =
              sql.includes('UPDATE "CourierCredentialSet" AS s') &&
              sql.includes('SET "isDefault" = false') &&
              sql.includes('s.id <> $3');
            if (!isClearOtherDefaults) return tx.query(sql, params);

            const [, courier, keepId] = params;
            const storeRows =
              fake.__sqlStore?.get('CourierCredentialSet') ?? [];
            const fixtureRows = prisma._sets ?? [];
            for (const row of [...storeRows, ...fixtureRows]) {
              if (
                row?.courier === courier &&
                row?.isDefault === true &&
                row?.id !== keepId
              ) {
                row.isDefault = false;
              }
            }
            return [];
          },
        }),
      opts,
    );
  fake.__guardedCourierDefaults = true;
  return fake;
}

const pathaoCreds = (n: string, storeId = '111') => ({
  clientId: `client-${n}`,
  clientSecret: `secret-${n}`,
  username: `user-${n}`,
  password: `pass-${n}`,
  storeId,
});

describe('CourierAccountsService — feature gate + package limit', () => {
  it('first account is the default; second needs the feature', async () => {
    const svc = new CourierAccountsService(attachSqlFake(makePrisma()), mockEncryption, undefined, guardedDatabase(makePrisma()) as never);
    const a = await svc.createAccount('pathao', {
      label: 'Main',
      credentials: pathaoCreds('a'),
    });
    expect(a.isDefault).toBe(true);
    expect(a.fieldsPresent).toContain('clientId');
    // List meta never carries secret values.
    expect(JSON.stringify(a)).not.toContain('secret-a');

    await expect(
      svc.createAccount('pathao', { label: 'Second', credentials: pathaoCreds('b') }),
    ).rejects.toThrow(/Multiple Courier Accounts add-on/);

    const b = await svc.createAccount(
      'pathao',
      { label: 'Second', credentials: pathaoCreds('b') },
      { featureEnabled: true },
    );
    expect(b.isDefault).toBe(false);
  });

  it('package limit caps accounts per courier (explicit + entitlements hook)', async () => {
    const prisma = makePrisma();
    const entitlements: any = {
      canUse: (k: string) => k === 'multiple_courier_accounts',
      getLimits: () => ({ courier_accounts_per_courier: 2 }),
    };
    const svc = new CourierAccountsService(attachSqlFake(prisma), mockEncryption, entitlements, guardedDatabase(prisma) as never);
    await svc.createAccount('redx', { label: 'A', credentials: { apiKey: 'k1', shopId: 's1' } });
    await svc.createAccount('redx', { label: 'B', credentials: { apiKey: 'k2' } });
    await expect(
      svc.createAccount('redx', { label: 'C', credentials: { apiKey: 'k3' } }),
    ).rejects.toThrow(/package allows 2 redx account/);
    // The cap is per courier — another courier still gets its first account.
    await expect(
      svc.createAccount('carrybee', { label: 'A', credentials: { clientId: 'x' } }),
    ).resolves.toMatchObject({ isDefault: true });
  });
});

describe('CourierAccountsService — default guard', () => {
  it('default delete/disable blocked until another default; sole account may disable', async () => {
    const svc = new CourierAccountsService(attachSqlFake(makePrisma()), mockEncryption, undefined, guardedDatabase(makePrisma()) as never);
    const a = await svc.createAccount('steadfast', {
      label: 'A',
      credentials: { apiKey: 'k1', secretKey: 's1' },
    });
    const b = await svc.createAccount(
      'steadfast',
      { label: 'B', credentials: { apiKey: 'k2', secretKey: 's2' } },
      { featureEnabled: true },
    );
    await expect(svc.deleteAccount(a.id)).rejects.toThrow(
      /make another account default first/,
    );
    await expect(svc.updateAccount(a.id, { enabled: false })).rejects.toThrow(
      /make another account default first/,
    );
    await svc.setDefault(b.id);
    await expect(svc.deleteAccount(a.id)).resolves.toEqual({ deleted: true });
    // Sole remaining account: disable is allowed (courier un-configures).
    await expect(
      svc.updateAccount(b.id, { enabled: false }),
    ).resolves.toMatchObject({ enabled: false });
    await expect(svc.resolveForOrder('steadfast', {})).rejects.toThrow(
      /disabled/,
    );
  });

  it('disabled account cannot become default or take assignments', async () => {
    const svc = new CourierAccountsService(attachSqlFake(makePrisma()), mockEncryption, undefined, guardedDatabase(makePrisma()) as never);
    await svc.createAccount('pathao', { label: 'A', credentials: pathaoCreds('a') });
    const b = await svc.createAccount(
      'pathao',
      { label: 'B', credentials: pathaoCreds('b'), enabled: false },
      { featureEnabled: true },
    );
    await expect(svc.setDefault(b.id)).rejects.toThrow(/Enable 'B' before/);
    await expect(
      svc.createAssignment({
        courier: 'pathao',
        accountId: b.id,
        channelKind: 'showroom',
        channelRefId: 'wh1',
      }),
    ).rejects.toThrow(/disabled/);
  });
});

describe('CourierAccountsService — channel assignments', () => {
  it('one channel -> one account: conflict unless explicit replace', async () => {
    const svc = new CourierAccountsService(attachSqlFake(makePrisma()), mockEncryption, undefined, guardedDatabase(makePrisma()) as never);
    const a = await svc.createAccount('pathao', { label: 'A', credentials: pathaoCreds('a') });
    const b = await svc.createAccount(
      'pathao',
      { label: 'B', credentials: pathaoCreds('b') },
      { featureEnabled: true },
    );
    const first = await svc.createAssignment({
      courier: 'pathao',
      accountId: a.id,
      channelKind: 'website',
      channelRefId: 'store-1',
      channelName: 'Shop One',
    });
    await expect(
      svc.createAssignment({
        courier: 'pathao',
        accountId: b.id,
        channelKind: 'website',
        channelRefId: 'store-1',
      }),
    ).rejects.toThrow(/already assigned/);
    const replaced = await svc.createAssignment(
      {
        courier: 'pathao',
        accountId: b.id,
        channelKind: 'website',
        channelRefId: 'store-1',
        separateStoreShopId: '777',
      },
      { replace: true },
    );
    expect(replaced.id).toBe(first.id);
    expect(replaced.accountId).toBe(b.id);
    expect(replaced.separateStoreShopId).toBe('777');
    // Same channel for a DIFFERENT courier is a different assignment.
    const sf = await svc.createAccount('steadfast', {
      label: 'SF',
      credentials: { apiKey: 'k', secretKey: 's' },
    });
    await expect(
      svc.createAssignment({
        courier: 'steadfast',
        accountId: sf.id,
        channelKind: 'website',
        channelRefId: 'store-1',
      }),
    ).resolves.toBeTruthy();
    // Steadfast has no Store/Shop ID.
    await expect(
      svc.createAssignment({
        courier: 'steadfast',
        accountId: sf.id,
        channelKind: 'showroom',
        channelRefId: 'wh1',
        separateStoreShopId: '9',
      }),
    ).rejects.toThrow(/no Store\/Shop ID/);
  });
});

describe('CourierAccountsService — resolveForOrder', () => {
  async function setup() {
    const prisma = makePrisma();
    const svc = new CourierAccountsService(attachSqlFake(prisma), mockEncryption, undefined, guardedDatabase(prisma) as never);
    const a = await svc.createAccount('pathao', {
      label: 'Default A',
      credentials: pathaoCreds('a', '111'),
    });
    const b = await svc.createAccount(
      'pathao',
      { label: 'Channel B', credentials: pathaoCreds('b', '222') },
      { featureEnabled: true },
    );
    return { prisma, svc, a, b };
  }

  it('legacy fallback while no accounts; default when unassigned', async () => {
    const prisma = makePrisma();
    prisma.courierCredentials.findFirst.mockResolvedValue({
      courier: 'pathao',
      enabled: true,
      mode: 'sandbox',
      clientId: 'legacy-client',
      storeId: '55',
      credentials: {},
    });
    const svc = new CourierAccountsService(attachSqlFake(prisma), mockEncryption, undefined, guardedDatabase(prisma) as never);
    const legacy = await svc.resolveForOrder('pathao', { channel: 'WEBSITE' });
    expect(legacy).toMatchObject({
      accountId: null,
      isLegacy: true,
      via: 'legacy',
      storeShopId: '55',
    });
    expect(legacy.credentials['clientId']).toBe('legacy-client');

    const { svc: svc2, a } = await setup();
    const def = await svc2.resolveForOrder('pathao', { channel: 'WEBSITE' });
    expect(def).toMatchObject({ accountId: a.id, via: 'default', storeShopId: '111' });
  });

  it('showroom assignment wins over messaging name; separate store id overrides', async () => {
    const { svc, b } = await setup();
    await svc.createAssignment({
      courier: 'pathao',
      accountId: b.id,
      channelKind: 'showroom',
      channelRefId: 'wh1',
      channelName: 'Dhanmondi',
      separateStoreShopId: '777',
    });
    const resolved = await svc.resolveForOrder('pathao', {
      showroomId: 'wh1',
      channel: 'MESSAGING',
      channelEntity: 'Some Page',
    });
    expect(resolved).toMatchObject({
      accountId: b.id,
      via: 'channel',
      channelKind: 'showroom',
      storeShopId: '777', // separate ID, not account default 222
    });
    expect(resolved.credentials['clientId']).toBe('client-b');
  });

  it('website store, native storefront, messaging entity id, call center', async () => {
    const { prisma, svc, a, b } = await setup();
    await svc.createAssignment({
      courier: 'pathao',
      accountId: b.id,
      channelKind: 'website',
      channelRefId: 'store-9',
    });
    expect(
      (await svc.resolveForOrder('pathao', { storeId: 'store-9', channel: 'WEBSITE' }))
        .accountId,
    ).toBe(b.id);
    // No separate ID -> account default store id.
    expect(
      (await svc.resolveForOrder('pathao', { storeId: 'store-9' })).storeShopId,
    ).toBe('222');

    await svc.createAssignment({
      courier: 'pathao',
      accountId: b.id,
      channelKind: 'website',
      channelRefId: 'native',
    });
    expect(
      (await svc.resolveForOrder('pathao', { channel: 'WEBSITE', channelEntity: 'shop.example.com' }))
        .accountId,
    ).toBe(b.id);

    // Messaging: assignment ref is the SalesChannelEntity id, order carries name.
    prisma._entities.push({ id: 'ent-1', channel: 'MESSAGING', name: 'FB Page One' });
    await svc.createAssignment({
      courier: 'pathao',
      accountId: b.id,
      channelKind: 'messaging',
      channelRefId: 'ent-1',
      channelName: 'FB Page One',
    });
    expect(
      (await svc.resolveForOrder('pathao', { channel: 'MESSAGING', channelEntity: 'FB Page One' }))
        .accountId,
    ).toBe(b.id);

    await svc.createAssignment({
      courier: 'pathao',
      accountId: a.id,
      channelKind: 'call_center',
      channelRefId: 'ent-2',
      channelName: 'Hotline',
    });
    const call = await svc.resolveForOrder('pathao', {
      channel: 'PHONE_CALL',
      channelEntity: 'Hotline',
    });
    expect(call).toMatchObject({ accountId: a.id, via: 'channel', channelKind: 'call_center' });
  });

  it('assigned-but-disabled account fails fast instead of booking default', async () => {
    const { prisma, svc, b } = await setup();
    await svc.createAssignment({
      courier: 'pathao',
      accountId: b.id,
      channelKind: 'showroom',
      channelRefId: 'wh1',
    });
    prisma._sets.find((r: any) => r.id === b.id).enabled = false;
    await expect(
      svc.resolveForOrder('pathao', { showroomId: 'wh1' }),
    ).rejects.toThrow(/assigned to this order's channel is disabled/);
  });
});

describe('dispatch wiring — channel-resolved account, override ignored, Dispatch tagged', () => {
  it('pathao showroom order books with assigned account + separate store id', async () => {
    const prisma = makePrisma();
    const accounts = new CourierAccountsService(attachSqlFake(prisma), mockEncryption, undefined, guardedDatabase(prisma) as never);
    const a = await accounts.createAccount('pathao', {
      label: 'Default A',
      credentials: pathaoCreds('a', '111'),
    });
    const b = await accounts.createAccount(
      'pathao',
      { label: 'Showroom B', credentials: pathaoCreds('b', '222') },
      { featureEnabled: true },
    );
    await accounts.createAssignment({
      courier: 'pathao',
      accountId: b.id,
      channelKind: 'showroom',
      channelRefId: 'wh1',
      separateStoreShopId: '777',
    });

    const order: any = {
      id: 'o1',
      displayId: 'INV-1',
      total: 500,
      showroomId: 'wh1',
      channel: 'POS',
      customerFirstName: 'Ab',
      customerLastName: 'Cd',
      shippingAddress: { address: 'House 1 Road 2 Dhanmondi Dhaka', district: 'Dhaka' },
      items: [{ product: { name: 'P' } }],
      payments: [],
    };
    prisma.order = {
      findMany: jest.fn(async () => [order]),
      update: jest.fn(async () => ({})),
      findFirst: jest.fn(async () => ({ timeline: [] })),
    };
    prisma.courierDispatchLog = { create: jest.fn(async () => ({})) };
    prisma.dispatch.findMany = jest.fn(async () => []);
    const upsert = jest.fn(async () => ({}));
    prisma.dispatch.upsert = upsert;

    const tokenStore: any = {
      getAccessToken: jest.fn(async () => 'tok'),
    };
    const mgr = new CourierManagerService(attachSqlFake(prisma), tokenStore, undefined, accounts as any, guardedDatabase(prisma) as never);
    const fetchMock = jest.fn(
      async () =>
        new Response(
          JSON.stringify({ data: { consignment_id: 'C1' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    global.fetch = fetchMock as any;
    try {
      // Manual override naming the DEFAULT account must be ignored.
      const results = await mgr.dispatch('pathao', ['o1'], {
        credentialSetId: a.id,
      });
      expect(results[0].ok).toBe(true);
    } finally {
      delete (global as any).fetch;
    }
    const payload = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(payload.store_id).toBe(777);
    expect(tokenStore.getAccessToken).toHaveBeenCalledWith(
      expect.objectContaining({ clientId: 'client-b', accountId: b.id }),
    );
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          credentialSetId: b.id,
          courierStoreShopId: '777',
        }),
      }),
    );
  });
});

describe('CourierAccountsService — channel options', () => {
  function seedChannels(prisma: any) {
    prisma._stores.push(
      { id: 'store-native', kind: 'NATIVE', name: 'Native Website' },
      { id: 'store-woo', kind: 'WOOCOMMERCE', name: 'Woo Shop' },
    );
    prisma._warehouses.push(
      { id: 'wh-1', type: 'showroom', name: 'Mirpur Showroom', isActive: true },
      { id: 'wh-2', type: 'showroom', name: 'Closed Showroom', isActive: false },
      { id: 'wh-3', type: 'main', name: 'Main Warehouse', isActive: true },
    );
    prisma._entities.push(
      { id: 'ent-fb', channel: 'MESSAGING', name: 'FB Page', isActive: true, sortOrder: 0 },
      { id: 'ent-off', channel: 'MESSAGING', name: 'Old Page', isActive: false, sortOrder: 1 },
      { id: 'ent-cc', channel: 'PHONE_CALL', name: 'Hotline', isActive: true, sortOrder: 0 },
    );
  }

  it('lists websites (native sentinel first), active showrooms, messaging and call-center entities', async () => {
    const prisma = makePrisma();
    seedChannels(prisma);
    const svc = new CourierAccountsService(attachSqlFake(prisma), mockEncryption, undefined, guardedDatabase(prisma) as never);
    const options = await svc.listChannelOptions();
    expect(options).toEqual([
      // NATIVE Store row maps to the 'native' ref dispatch resolution uses.
      { id: 'native', kind: 'website', name: 'Native Website', assignedAccountId: null, assignedAccountName: null, assignmentId: null },
      { id: 'store-woo', kind: 'website', name: 'Woo Shop', assignedAccountId: null, assignedAccountName: null, assignmentId: null },
      { id: 'wh-1', kind: 'showroom', name: 'Mirpur Showroom', assignedAccountId: null, assignedAccountName: null, assignmentId: null },
      { id: 'ent-fb', kind: 'messaging', name: 'FB Page', assignedAccountId: null, assignedAccountName: null, assignmentId: null },
      { id: 'ent-cc', kind: 'call_center', name: 'Hotline', assignedAccountId: null, assignedAccountName: null, assignmentId: null },
    ]);
  });

  it('emits the native website option even without a NATIVE Store row', async () => {
    const svc = new CourierAccountsService(attachSqlFake(makePrisma()), mockEncryption, undefined, guardedDatabase(makePrisma()) as never);
    const options = await svc.listChannelOptions('pathao');
    expect(options).toEqual([
      { id: 'native', kind: 'website', name: 'Native Website', assignedAccountId: null, assignedAccountName: null, assignmentId: null },
    ]);
  });

  it('with a courier, annotates that courier’s assignment (id + account name) only', async () => {
    const prisma = makePrisma();
    seedChannels(prisma);
    const svc = new CourierAccountsService(attachSqlFake(prisma), mockEncryption, undefined, guardedDatabase(prisma) as never);
    const a = await svc.createAccount('pathao', { label: 'Main', credentials: pathaoCreds('a') });
    const b = await svc.createAccount(
      'pathao',
      { label: 'Outlet', credentials: pathaoCreds('b') },
      { featureEnabled: true },
    );
    const assignment = await svc.createAssignment({
      courier: 'pathao',
      accountId: b.id,
      channelKind: 'messaging',
      channelRefId: 'ent-fb',
      channelName: 'FB Page',
      separateStoreShopId: '777',
    });
    // Another courier's assignment must not leak into pathao's options.
    const sf = await svc.createAccount('steadfast', {
      label: 'SF',
      credentials: { apiKey: 'k', secretKey: 's' },
    });
    await svc.createAssignment({
      courier: 'steadfast',
      accountId: sf.id,
      channelKind: 'website',
      channelRefId: 'native',
      channelName: 'Native Website',
    });
    expect(a.id).not.toBe(b.id);

    const options = await svc.listChannelOptions('pathao');
    const fb = options.find((o) => o.id === 'ent-fb');
    expect(fb).toMatchObject({
      assignedAccountId: b.id,
      assignedAccountName: 'Outlet',
      assignmentId: assignment.id,
    });
    expect(options.find((o) => o.id === 'native')).toMatchObject({
      assignedAccountId: null,
      assignedAccountName: null,
    });

    await expect(svc.listChannelOptions('nope')).rejects.toThrow(/Unknown courier/);
  });
});
