import { installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { TrackingCaptureService, TrackingCaptureInput } from '../tracking-capture.service';
import { SCHEMA_VERSION } from '../tracking.constants';

/**
 * SQL-boundary fake DatabaseService: implements the exactly-once
 * eventId ledger (INSERT ... ON CONFLICT DO NOTHING RETURNING id)
 * and staged rows for ensureValidatedDispatch's pinned reads.
 */
describe('TrackingCaptureService', () => {
  const seenEventIds = new Set<string>();
  const sqlCalls: Array<{ sql: string; params: unknown[] }> = [];
  let snapshotRow: any = null;
  let outboxRow: any = null;
  let dispatchRow: any = null;

  const query = async (sql: string, params: unknown[] = []) => {
    sqlCalls.push({ sql, params });
    if (sql.startsWith('INSERT INTO "TrackingSnapshot"')) {
      const eventId = params[2] as string;
      if (seenEventIds.has(eventId)) return [];
      seenEventIds.add(eventId);
      return [{ id: params[1] }];
    }
    if (sql.startsWith('SELECT') && sql.includes('"TrackingSnapshot"')) {
      if (snapshotRow) return [snapshotRow];
      return seenEventIds.has(params[1] as string) ? [{ id: 'snap-1' }] : [];
    }
    if (sql.startsWith('SELECT') && sql.includes('"TrackingOutbox"')) {
      return outboxRow ? [outboxRow] : [];
    }
    if (sql.startsWith('SELECT') && sql.includes('"TrackingDispatch"')) {
      return dispatchRow ? [dispatchRow] : [];
    }
    if (sql.startsWith('UPDATE') || sql.startsWith('INSERT')) {
      return [{ id: params[1] ?? 'row-1' }];
    }
    return [];
  };
  const database = {
    withTenant: async (_t: string, fn: any) => fn({ query }),
  };
  const service = new TrackingCaptureService({} as any, database as never);
  const inserts = (table: string) =>
    sqlCalls.filter((c) => c.sql.startsWith(`INSERT INTO "${table}"`));
  const updates = (table: string) =>
    sqlCalls.filter((c) => c.sql.startsWith('UPDATE') && c.sql.includes(`"${table}"`));

  const baseInput: TrackingCaptureInput = {
    eventId: 'evt-1',
    eventType: 'AddToCart',
    orderId: 'ord-1',
    ctxId: 'ctx-1',
    eventTime: 1722585600,
    actionSource: 'web',
    payload: {
      value: 12.5,
      currency: 'USD',
      content_ids: ['sku-1'],
      contents: [{ id: 'sku-1', quantity: 1 }],
      customer: { email: 'buyer@example.com' },
    },
    configSnapshot: { providers: { meta: { pixelId: 'PIXEL' } } },
  };

  beforeEach(() => {
    seenEventIds.clear();
    sqlCalls.length = 0;
    snapshotRow = null;
    outboxRow = null;
    dispatchRow = null;
  });

  it('captures a snapshot + outbox and returns CAPTURED', async () => {
    const result = await service.capture(baseInput);

    expect(result.status).toBe('CAPTURED');
    const snapshotId = (result as { snapshotId: string }).snapshotId;
    expect(snapshotId).toMatch(/^[0-9a-f-]{36}$/i);

    const [snap] = inserts('TrackingSnapshot');
    expect(snap.sql).toContain('ON CONFLICT DO NOTHING');
    expect(snap.params[1]).toBe(snapshotId);
    expect(snap.params[2]).toBe('evt-1');
    expect(snap.params[3]).toBe('AddToCart');
    expect(snap.params[4]).toBe('ord-1');
    expect(snap.params[5]).toBe('ctx-1');
    expect(snap.params[6]).toBe('1722585600');
    expect(snap.params[7]).toBe('web');
    expect(snap.params[8]).toBe(SCHEMA_VERSION);
    expect(JSON.parse(snap.params[9] as string)).toEqual(baseInput.payload);

    const [outbox] = inserts('TrackingOutbox');
    expect(outbox.sql).toContain("'PENDING'");
    expect(outbox.params[2]).toBe(snapshotId);
    expect(JSON.parse(outbox.params[3] as string)).toEqual(baseInput.configSnapshot);
    expect(outbox.params[4]).toBe(0);
  });

  it('returns DEDUPED for a repeat eventId without touching the outbox', async () => {
    seenEventIds.add('evt-1');
    const result = await service.capture(baseInput);

    expect(result).toEqual({ status: 'DEDUPED' });
    expect(inserts('TrackingOutbox')).toHaveLength(0);
    const [marker] = inserts('TrackingDispatchEvent');
    expect(marker.sql).toContain("'capture dedup'");
    expect(marker.params[2]).toBe('snap-1');
    expect(marker.params[3]).toBe('evt-1');
  });

  it('sets priority 10 for Purchase and Refund events, 0 otherwise', async () => {
    await service.capture({ ...baseInput, eventId: 'evt-purchase', eventType: 'Purchase' });
    await service.capture({ ...baseInput, eventId: 'evt-refund', eventType: 'Refund' });
    await service.capture({ ...baseInput, eventId: 'evt-ctc', eventType: 'InitiateCheckout' });

    const priorities = inserts('TrackingOutbox').map((c) => c.params[4]);
    expect(priorities).toEqual([10, 10, 0]);
  });

  it('uses a caller-supplied transaction instead of opening a new one', async () => {
    const createMany = jest.fn().mockResolvedValue({ count: 1 });
    const findFirst = jest.fn().mockResolvedValue({ id: 'snap-tx' });
    const outboxCreateMany = jest.fn().mockResolvedValue({ count: 1 });
    const tx = {
      trackingSnapshot: { createMany, findFirst },
      trackingOutbox: { createMany: outboxCreateMany },
      trackingDispatchEvent: { create: jest.fn() },
    };
    const result = await service.capture(baseInput, tx as any);
    expect(result).toEqual({ status: 'CAPTURED', snapshotId: 'snap-tx' });
    expect(sqlCalls).toHaveLength(0);
  });

  describe('ensureValidatedDispatch', () => {
    it('revives a SKIPPED dispatch row for a validated-mode provider', async () => {
      snapshotRow = { id: 'snap-1' };
      outboxRow = { id: 'ob-1', status: 'SENT', configSnapshot: {} };
      dispatchRow = { id: 'd-1', status: 'SKIPPED', orderId: 'ord-1', ctxId: 'ctx-1', attemptCount: 0 };

      const result = await service.ensureValidatedDispatch('purchase_ord-uuid', ['meta']);

      expect(result.requeued).toBe(true);
      expect(result.providers).toEqual(['meta']);
      const dispatchUpdates = updates('TrackingDispatch');
      expect(dispatchUpdates).toHaveLength(1);
      expect(dispatchUpdates[0].params).toContain('d-1');
      expect(dispatchUpdates[0].params).toContain('PENDING');
      const outboxUpdates = updates('TrackingOutbox');
      expect(outboxUpdates).toHaveLength(1);
      expect(outboxUpdates[0].params).toContain('ob-1');
      expect(outboxUpdates[0].params).toContain('PENDING');
    });

    it('creates a new PENDING row when provider never dispatched', async () => {
      snapshotRow = { id: 'snap-2' };
      outboxRow = { id: 'ob-2', status: 'SENT', configSnapshot: {} };
      dispatchRow = null;

      const result = await service.ensureValidatedDispatch('purchase_ord-uuid', ['tiktok']);

      expect(result.requeued).toBe(true);
      expect(result.providers).toEqual(['tiktok']);
      const created = inserts('TrackingDispatch');
      expect(created).toHaveLength(1);
      expect(created[0].params).toContain('tiktok');
      expect(created[0].params).toContain('PENDING');
    });

    it('skips already-SENT rows to prevent duplicate delivery', async () => {
      snapshotRow = { id: 'snap-3' };
      outboxRow = { id: 'ob-3', status: 'SENT', configSnapshot: {} };
      dispatchRow = { id: 'd-3', status: 'SENT', orderId: null, ctxId: null, attemptCount: 1 };

      const result = await service.ensureValidatedDispatch('purchase_ord-uuid', ['meta']);

      expect(result.requeued).toBe(false);
      expect(result.providers).toEqual([]);
      expect(updates('TrackingDispatch')).toHaveLength(0);
      expect(updates('TrackingOutbox')).toHaveLength(0);
    });

    it('returns no requeue when snapshot does not exist', async () => {
      snapshotRow = null;
      const result = await service.ensureValidatedDispatch('purchase_nonexistent', ['meta']);
      expect(result.requeued).toBe(false);
      expect(result.providers).toEqual([]);
    });

    it('returns no requeue when providers list is empty', async () => {
      const result = await service.ensureValidatedDispatch('purchase_ord-uuid', []);
      expect(result.requeued).toBe(false);
      expect(result.providers).toEqual([]);
    });

    it('revives EVERY capture-time destination of the provider (destination scope)', async () => {
      snapshotRow = { id: 'snap-multi' };
      outboxRow = {
        id: 'ob-multi',
        status: 'SENT',
        configSnapshot: {
          destinations: [
            { provider: 'meta', destinationId: 'primary', pixelId: '111' },
            { provider: 'meta', destinationId: 'secondary', pixelId: '222' },
          ],
        },
      };
      dispatchRow = { id: 'd-x', status: 'SKIPPED', orderId: 'ord-1', ctxId: 'ctx-1', attemptCount: 0 };

      const result = await service.ensureValidatedDispatch('purchase_ord-uuid', ['meta']);

      expect(result.requeued).toBe(true);
      expect(result.providers).toEqual(['meta']);
      expect(result.destinations.sort()).toEqual(['meta:primary', 'meta:secondary']);
      const dispatchSelects = sqlCalls.filter(
        (c) => c.sql.startsWith('SELECT') && c.sql.includes('"TrackingDispatch"'),
      );
      const lookedUp = dispatchSelects.map((c) => c.params.find((p) => p === 'primary' || p === 'secondary'));
      expect(lookedUp).toEqual(expect.arrayContaining(['primary', 'secondary']));
    });

    it('does not revive another provider’s destinations', async () => {
      snapshotRow = { id: 'snap-mixed' };
      outboxRow = {
        id: 'ob-mixed',
        status: 'SENT',
        configSnapshot: {
          destinations: [
            { provider: 'meta', destinationId: 'primary', pixelId: '111' },
            { provider: 'tiktok', destinationId: 'default', pixelId: 'tt-1' },
          ],
        },
      };
      dispatchRow = { id: 'd-y', status: 'SKIPPED', orderId: null, ctxId: null, attemptCount: 0 };

      const result = await service.ensureValidatedDispatch('purchase_ord-uuid', ['meta']);

      expect(result.destinations).toEqual(['meta:primary']);
      const dispatchSelects = sqlCalls.filter(
        (c) => c.sql.startsWith('SELECT') && c.sql.includes('"TrackingDispatch"'),
      );
      const lookedUp = dispatchSelects.map((c) => c.params.find((p) => p === 'primary' || p === 'default'));
      expect(lookedUp).toEqual(['primary']);
    });

    it('falls back to the legacy single destination for a pre-Step-3 snapshot', async () => {
      snapshotRow = { id: 'snap-legacy' };
      outboxRow = { id: 'ob-legacy', status: 'SENT', configSnapshot: {} };
      dispatchRow = { id: 'd-z', status: 'SKIPPED', orderId: null, ctxId: null, attemptCount: 0 };

      const result = await service.ensureValidatedDispatch('purchase_ord-uuid', ['meta']);

      expect(result.destinations).toEqual(['meta:default']);
    });
  });

  describe('order-lifecycle idempotency (§30: concurrent same-stage captures)', () => {
    const lifecycleInput: TrackingCaptureInput = {
      eventId: 'order_confirmed_ord-9',
      eventType: 'OrderConfirmed',
      orderId: 'ORD-9',
      eventTime: 1722585600,
      actionSource: 'website',
      payload: { value: 100, currency: 'BDT' },
      configSnapshot: {},
    };

    it('two simultaneous same-stage captures yield one CAPTURED + one DEDUPED (unique-index serialization)', async () => {
      const [first, second] = await Promise.all([
        service.capture({ ...lifecycleInput }),
        service.capture({ ...lifecycleInput }),
      ]);

      const statuses = [first.status, second.status].sort();
      expect(statuses).toEqual(['CAPTURED', 'DEDUPED']);
      expect(inserts('TrackingOutbox')).toHaveLength(1);
    });
  });
});
