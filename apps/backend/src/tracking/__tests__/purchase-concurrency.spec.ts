import { installTenantContext } from '../../testing/sql-fake';
installTenantContext();
/**
 * Purchase exactly-once concurrency verification (spec §4A-C).
 *
 * SQL-boundary fake implements the DB uniqueness ledger:
 * INSERT INTO "TrackingSnapshot" ... ON CONFLICT DO NOTHING
 * RETURNING id — first writer per eventId wins, losers get no row.
 */
import { TrackingCaptureService, TrackingCaptureInput } from '../tracking-capture.service';

function makePurchaseInput(orderId: string): TrackingCaptureInput {
  return {
    eventId: `purchase_${orderId}`,
    eventType: 'Purchase',
    orderId: `ORD-${orderId}`,
    eventTime: Math.floor(Date.now() / 1000),
    actionSource: 'website',
    payload: {
      value: 100,
      currency: 'BDT',
      content_ids: ['sku-1'],
      contents: [{ id: 'sku-1', quantity: 1 }],
      customerId: 'cust-1',
      orderId: `ORD-${orderId}`,
      customer: { email: 'test@example.com' },
      triggerMode: 'instant',
    },
    configSnapshot: { enabledProviders: ['meta'] },
  };
}

describe('Purchase exactly-once concurrency', () => {
  let service: TrackingCaptureService;
  let snapshotInserts: number;
  let outboxInserts: number;

  beforeEach(() => {
    const insertedEventIds = new Set<string>();
    snapshotInserts = 0;
    outboxInserts = 0;
    const query = async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith('INSERT INTO "TrackingSnapshot"')) {
        snapshotInserts += 1;
        const eventId = params[2] as string;
        if (insertedEventIds.has(eventId)) return [];
        insertedEventIds.add(eventId);
        return [{ id: params[1] }];
      }
      if (sql.startsWith('INSERT INTO "TrackingOutbox"')) {
        outboxInserts += 1;
        return [];
      }
      if (sql.startsWith('SELECT') && sql.includes('"TrackingSnapshot"')) {
        return insertedEventIds.has(params[1] as string)
          ? [{ id: `snap-${params[1]}` }]
          : [];
      }
      return [];
    };
    const database = { withTenant: async (_t: string, fn: any) => fn({ query }) };
    service = new TrackingCaptureService({} as any, database as never);
  });

  it('4A: 50 concurrent instant Purchase calls for one order → exactly 1 canonical record', async () => {
    const input = makePurchaseInput('order-4a');
    const results = await Promise.all(
      Array.from({ length: 50 }, () => service.capture(input)),
    );

    expect(results.filter((r) => r.status === 'CAPTURED')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'DEDUPED')).toHaveLength(49);
    expect(snapshotInserts).toBe(50); // all attempted; DB dedup handles uniqueness
    expect(outboxInserts).toBe(1); // exactly one outbox row
  });

  it('4B: instant + validated Purchase triggered concurrently for same order → exactly 1', async () => {
    const instantInput = makePurchaseInput('order-4b');
    const validatedInput = {
      ...makePurchaseInput('order-4b'),
      payload: { ...makePurchaseInput('order-4b').payload, triggerMode: 'validated' as const },
    };

    const results = await Promise.all([
      service.capture(instantInput),
      service.capture(validatedInput),
    ]);

    expect(results.filter((r) => r.status === 'CAPTURED')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'DEDUPED')).toHaveLength(1);
  });

  it('4C: browser mirror + server Purchase for same order → exactly 1 event ID', async () => {
    const serverInput = makePurchaseInput('order-4c');
    const browserInput = {
      ...makePurchaseInput('order-4c'),
      payload: { ...makePurchaseInput('order-4c').payload, triggerMode: 'browser' as const },
    };

    const results = await Promise.all([
      service.capture(serverInput),
      service.capture(browserInput),
    ]);

    expect(results.filter((r) => r.status === 'CAPTURED')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'DEDUPED')).toHaveLength(1);
    expect(serverInput.eventId).toBe(browserInput.eventId);
    expect(serverInput.eventId).toBe('purchase_order-4c');
  });

  it('different orders produce independent canonical records', async () => {
    const [resultA, resultB] = await Promise.all([
      service.capture(makePurchaseInput('order-A')),
      service.capture(makePurchaseInput('order-B')),
    ]);

    expect(resultA.status).toBe('CAPTURED');
    expect(resultB.status).toBe('CAPTURED');
    expect(outboxInserts).toBe(2);
  });
});
