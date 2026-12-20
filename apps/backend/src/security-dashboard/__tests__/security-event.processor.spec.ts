import { installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { SecurityEventProcessor } from '../processors/security-event.processor';

describe('SecurityEventProcessor', () => {
  // SQL boundary: dedupe read + raw insert + aggregate upserts in
  // ONE withTenant transaction. The fake records (sql, params) and
  // can inject the dedup collision / a mid-transaction failure.
  let query: jest.Mock;
  let withTenant: jest.Mock;
  let processor: SecurityEventProcessor;
  let existing: boolean;
  let failInsertUnique: boolean;
  let failDaily: boolean;

  const insertsFor = (table: string) =>
    query.mock.calls.filter(([sql]: any[]) =>
      String(sql).includes(`INSERT INTO "${table}"`),
    );
  // Insert params: [tenantId, id, tenant, ...] for every table.
  const tenantOf = (table: string) => insertsFor(table)[0][1][2];

  beforeEach(() => {
    existing = false;
    failInsertUnique = false;
    failDaily = false;
    query = jest.fn(async (sql: string) => {
      if (sql.startsWith('SELECT id FROM "SecurityEvent"'))
        return existing ? [{ id: 'evt-1' }] : [];
      if (sql.includes('INSERT INTO "SecurityEvent" (') && failInsertUnique)
        throw Object.assign(new Error('duplicate key'), { code: '23505' });
      if (sql.includes('INSERT INTO "SecurityEventDaily"') && failDaily)
        throw new Error('db down');
      return [];
    });
    withTenant = jest.fn(async (_tenantId: string, cb: any) =>
      cb({ query }),
    );
    processor = new SecurityEventProcessor(
      {} as never,
      undefined,
      { withTenant } as never,
    );
  });

  const baseJob = {
    data: {
      id: 'evt-1',
      dedupKey: 'evt-1',
      tenant: 'default',
      eventType: 'rate_limit_exceeded',
      severity: 'HIGH',
      category: 'RATE_LIMIT',
      source: 'adaptive_rate_limiter',
      actorType: 'IP',
      ipAddress: '1.2.3.4',
      metadataVersion: 1,
      metadata: {},
      retentionOverride: false,
    },
  } as any;

  const blockEvent = {
    data: {
      ...baseJob.data,
      id: 'evt-block',
      dedupKey: 'evt-block',
      eventType: 'auto_block_created',
      category: 'BLOCK',
      severity: 'HIGH',
      ipAddress: '9.9.9.9',
      // NO tenant key — as emitted by every current producer
    },
  } as any;

  it('persists the event with a valid timestamp when the job omits timestamp', async () => {
    await processor.process(baseJob);

    const timestamp = insertsFor('SecurityEvent')[0][1][7];
    expect(Number.isNaN(new Date(timestamp).getTime())).toBe(false);
  });

  it('uses the job timestamp when provided', async () => {
    const job = {
      data: { ...baseJob.data, timestamp: '2026-08-02T10:00:00.000Z' },
    } as any;
    await processor.process(job);

    const timestamp = insertsFor('SecurityEvent')[0][1][7];
    expect(new Date(timestamp).toISOString()).toBe('2026-08-02T10:00:00.000Z');
  });

  describe('tenant normalization — single-deployment canonical "default"', () => {
    it('defaults to "default" everywhere when the job omits tenant', async () => {
      const { tenant: _omitted, ...data } = blockEvent.data;
      await processor.process({ data } as any);

      expect(tenantOf('SecurityEvent')).toBe('default');
      expect(tenantOf('SecurityEventHourly')).toBe('default');
      expect(tenantOf('SecurityEventDaily')).toBe('default');
      expect(tenantOf('SecurityBlockDaily')).toBe('default');
    });

    it('a key present but undefined never reaches the database (all args concrete)', async () => {
      await processor.process({ data: { ...blockEvent.data, tenant: undefined } } as any);

      for (const table of [
        'SecurityEvent',
        'SecurityEventHourly',
        'SecurityEventDaily',
        'SecurityBlockDaily',
      ]) {
        expect(tenantOf(table)).toBeDefined();
        expect(tenantOf(table)).toBe('default');
      }
    });

    it('uses the SAME tenant value across raw insert and all aggregates', async () => {
      const jobs = [
        { ...blockEvent.data, tenant: undefined },
        { ...blockEvent.data, tenant: 'default' },
        { ...blockEvent.data, tenant: 'acme-prod' },
      ] as any[];

      for (const job of jobs) {
        query.mockClear();
        await processor.process({ data: job } as any);

        const expected = job.tenant || 'default';
        const values = [
          tenantOf('SecurityEvent'),
          tenantOf('SecurityEventHourly'),
          tenantOf('SecurityEventDaily'),
          tenantOf('SecurityBlockDaily'),
        ];
        expect(values.every((v) => v === expected)).toBe(true);
      }
    });

    it('non-block events never touch the block aggregate', async () => {
      await processor.process(baseJob);

      expect(insertsFor('SecurityEventDaily')).toHaveLength(1);
      expect(insertsFor('SecurityBlockDaily')).toHaveLength(0);
    });

    it('dedupKey collision on a concurrent retry is swallowed and nothing is applied', async () => {
      // The insert aborts on the dedupKey unique key (23505 -> P2002)
      // — a concurrent worker already counted this event, so the
      // aggregates must NOT be incremented again.
      failInsertUnique = true;

      await processor.process({ data: { ...baseJob.data, tenant: undefined } } as any);

      expect(insertsFor('SecurityEventHourly')).toHaveLength(0);
      expect(insertsFor('SecurityEventDaily')).toHaveLength(0);
      expect(insertsFor('SecurityBlockDaily')).toHaveLength(0);
    });

    it('a retry of an already-processed event never touches the aggregates', async () => {
      existing = true;

      await processor.process(baseJob);

      expect(insertsFor('SecurityEvent')).toHaveLength(0);
      expect(insertsFor('SecurityEventHourly')).toHaveLength(0);
      expect(insertsFor('SecurityEventDaily')).toHaveLength(0);
    });

    it('writes the raw event and every aggregate inside ONE transaction', async () => {
      await processor.process(baseJob);

      expect(withTenant).toHaveBeenCalledTimes(1);
      expect(insertsFor('SecurityEvent')).toHaveLength(1);
      expect(insertsFor('SecurityEventHourly')).toHaveLength(1);
      expect(insertsFor('SecurityEventDaily')).toHaveLength(1);
    });

    it('a mid-transaction failure propagates so BullMQ retries the whole unit', async () => {
      failDaily = true;

      await expect(processor.process(baseJob)).rejects.toThrow('db down');
    });
  });
});
