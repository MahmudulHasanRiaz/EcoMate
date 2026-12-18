import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { DispatchService } from '../dispatch.service';

/** Packet18-E 'dispatch.writes' (resolveFlagged only; courier/stock pinned). */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'dispatch.reads': { owner: 't', description: 't', expiry: 't' },
  'dispatch.writes': { owner: 't', description: 't', expiry: 't' },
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
  makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'dispatch.writes' });
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never) =>
    (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
  );
  return { database: { withTenant }, withTenant, calls };
}
function makeService(prisma: unknown, database: unknown, flags: ClosureFlagsService) {
  return new DispatchService(
    prisma as never, {} as never, {} as never, {} as never, {} as never,
    undefined, undefined, undefined, undefined,
    database as never, flags,
  );
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
const dispatchRow = {
  tenantId: TENANT_ID, id: 'd1', orderId: 'o1', courier: 'STEADFAST',
  courierInvoiceRef: null, consignmentId: 'C1', trackingCode: null, trackingUrl: null,
  status: 'DISPATCHED', courierStatus: null, courierStatusAt: null, courierAmount: '100.00',
  courierCancelRef: null, courierCancelAt: null, courierCancelResponse: null,
  courierCancelMode: null, panelCancelConfirmedAt: null, panelCancelConfirmedBy: null,
  credentialSetId: null, courierStoreShopId: null, lastSyncedAt: null, handedOverAt: null,
  pickedUpAt: null, deliveredAt: null, productMapping: [], notes: 'n\n[Accepted]',
  flaggedAt: null, createdAt: new Date(), updatedAt: new Date(),
};
const happy: Handler = (text) =>
  text.startsWith('SELECT d.notes')
    ? [{ notes: 'n', flaggedAt: new Date() }]
    : [dispatchRow];

describe('DispatchService writes closure', () => {
  it('default off: resolveFlagged stays Prisma', async () => {
    const prisma = {
      dispatch: {
        findFirst: jest.fn().mockResolvedValue({ ...dispatchRow, flaggedAt: new Date(), order: null }),
        update: jest.fn().mockResolvedValue(dispatchRow),
        delete: jest.fn(),
      },
    };
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database, makeFlags({}));
    await inTenant(() => svc.resolveFlagged('d1', 'accept'));
    expect(prisma.dispatch.update).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled accept: flaggedAt null + notes tag, Decimal passthrough', async () => {
    const { database, calls } = makeDatabase(happy);
    const svc = makeService({}, database, enabled());
    const out = (await inTenant(() => svc.resolveFlagged('d1', 'accept'))) as never as {
      notes: string; courierAmount: { toString(): string };
    };
    expect(out.notes).toBe('n\n[Accepted]');
    expect(out.courierAmount.toString()).toBe('100');
    const upd = calls.find((c) => c.text.startsWith('UPDATE'));
    expect(upd?.params).toEqual([TENANT_ID, 'd1', 'n\n[Accepted]']);
  });

  it('enabled cancel deletes; unflagged/missing errors parity', async () => {
    const { database, calls } = makeDatabase(happy);
    const svc = makeService({}, database, enabled());
    await expect(inTenant(() => svc.resolveFlagged('d1', 'cancel'))).resolves.toEqual({
      message: 'Duplicate dispatch cancelled',
    });
    expect(calls.some((c) => c.text.startsWith('DELETE FROM "Dispatch"'))).toBe(true);
    const unflagged = makeDatabase(() => [{ notes: null, flaggedAt: null }]);
    await expect(
      inTenant(() => makeService({}, unflagged.database, enabled()).resolveFlagged('d1', 'accept')),
    ).rejects.toThrow('Dispatch is not flagged');
    const missing = makeDatabase(() => []);
    await expect(
      inTenant(() => makeService({}, missing.database, enabled()).resolveFlagged('d1', 'accept')),
    ).rejects.toThrow('Dispatch not found');
  });
});
