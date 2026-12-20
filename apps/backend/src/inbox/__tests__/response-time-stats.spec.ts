import { responseTimeStats } from '../inbox-events.service';
import { fetchResponseTimeStats } from '../response-time-stats';

/**
 * Round 2 Chunk 4 — response-time parity fixtures.
 *
 * The conversation list now computes the badge with the SQL aggregate
 * in response-time-stats.ts instead of fetching the newest 2000
 * messages and grouping them through the JS `responseTimeStats`.
 * These fixtures lock the JS semantics the SQL must reproduce
 * (segment = since previous OUTBOUND; latency = reply − FIRST
 * inbound; notes ignored; null with no completed segment — including
 * waiting-now) and lock the helper's query shape + row mapping.
 * The SQL itself was verified old-vs-new against a real Postgres on
 * these same fixture shapes before wiring (see the slice report);
 * a mocked unit test cannot execute window functions.
 */
const TENANT = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-12-07T12:00:00Z');
const at = (iso: string) => new Date(iso);
const msg = (direction: string, iso: string) => ({
  direction,
  createdAt: at(iso),
});

const FIXTURES: Array<{
  name: string;
  messages: Array<{ direction: string; createdAt: Date }>;
  expected: ReturnType<typeof responseTimeStats>;
}> = [
  {
    name: 'no messages -> null',
    messages: [],
    expected: null,
  },
  {
    name: 'no replies (waiting now, nothing completed) -> null',
    messages: [
      msg('INBOUND', '2026-12-07T11:00:00Z'),
      msg('INBOUND', '2026-12-07T11:05:00Z'),
    ],
    expected: null,
  },
  {
    name: 'outbound with no prior inbound counts nothing -> null',
    messages: [msg('OUTBOUND', '2026-12-07T11:00:00Z')],
    expected: null,
  },
  {
    name: 'notes never count as replies -> null',
    messages: [
      msg('INBOUND', '2026-12-07T11:00:00Z'),
      msg('INTERNAL_NOTE', '2026-12-07T11:01:00Z'),
    ],
    expected: null,
  },
  {
    name: 'fastest/average/slowest over completed segments, notes ignored',
    messages: [
      msg('INBOUND', '2026-12-07T10:00:00Z'),
      msg('INBOUND', '2026-12-07T10:02:00Z'),
      msg('INTERNAL_NOTE', '2026-12-07T10:03:00Z'),
      msg('OUTBOUND', '2026-12-07T10:05:00Z'),
      msg('INBOUND', '2026-12-07T11:00:00Z'),
      msg('OUTBOUND', '2026-12-07T11:01:00Z'),
    ],
    expected: {
      count: 2,
      averageMs: 180_000,
      fastestMs: 60_000,
      slowestMs: 300_000,
      pendingMs: null,
    },
  },
  {
    name: 'segment reset: second inbound does not restart, extra outbound ignored',
    messages: [
      msg('OUTBOUND', '2026-12-07T09:00:00Z'),
      msg('INBOUND', '2026-12-07T10:00:00Z'),
      msg('INBOUND', '2026-12-07T10:04:00Z'),
      msg('OUTBOUND', '2026-12-07T10:10:00Z'),
      msg('OUTBOUND', '2026-12-07T10:20:00Z'),
    ],
    expected: {
      count: 1,
      averageMs: 600_000,
      fastestMs: 600_000,
      slowestMs: 600_000,
      pendingMs: null,
    },
  },
  {
    name: 'waiting now after a completed segment -> pendingMs from first unanswered inbound',
    messages: [
      msg('INBOUND', '2026-12-07T10:00:00Z'),
      msg('OUTBOUND', '2026-12-07T10:01:00Z'),
      msg('INBOUND', '2026-12-07T11:50:00Z'),
      msg('INBOUND', '2026-12-07T11:55:00Z'),
      msg('INTERNAL_NOTE', '2026-12-07T11:56:00Z'),
    ],
    expected: {
      count: 1,
      averageMs: 60_000,
      fastestMs: 60_000,
      slowestMs: 60_000,
      pendingMs: 600_000,
    },
  },
];

describe('response-time parity fixtures (JS semantics the SQL reproduces)', () => {
  it.each(FIXTURES)('$name', ({ messages, expected }) => {
    expect(responseTimeStats(messages, NOW)).toEqual(expected);
  });
});

describe('fetchResponseTimeStats (SQL aggregate helper)', () => {
  function mockDatabase(rows: unknown[] = []) {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const database = {
      withTenant: jest.fn(
        async (
          _tenantId: string,
          fn: (tx: {
            query: (sql: string, params: unknown[]) => Promise<unknown[]>;
          }) => Promise<unknown>,
        ) =>
          fn({
            query: async (sql: string, params: unknown[]) => {
              calls.push({ sql, params });
              return rows;
            },
          }),
      ),
    };
    return { database, calls };
  }

  it('returns an empty map without querying for no conversations', async () => {
    const { database, calls } = mockDatabase();
    const result = await fetchResponseTimeStats(
      database as never,
      TENANT,
      [],
      NOW,
    );
    expect(result).toEqual(new Map());
    expect(calls).toHaveLength(0);
  });

  it('runs ONE tenant-scoped query with the 2000 window and segment logic', async () => {
    const { database, calls } = mockDatabase([]);
    await fetchResponseTimeStats(database as never, TENANT, ['c1', 'c2'], NOW);
    expect(calls).toHaveLength(1);
    const { sql, params } = calls[0];
    expect(params).toEqual([TENANT, ['c1', 'c2'], NOW.toISOString()]);
    expect(sql).toContain('tenant_id = $1::uuid');
    expect(sql).toContain('"conversationId" = ANY($2::text[])');
    expect(sql).toContain('LIMIT 2000');
    expect(sql).toContain('ORDER BY "createdAt" DESC, id DESC');
    expect(sql).toContain("COUNT(*) FILTER (WHERE direction = 'OUTBOUND')");
    expect(sql).toContain(
      "MIN(\"createdAt\") FILTER (WHERE direction = 'INBOUND')",
    );
    expect(sql).toContain(
      "MAX(\"createdAt\") FILTER (WHERE direction = 'OUTBOUND')",
    );
    // Completed segments only in the outer aggregate: a conversation
    // with no completed segment yields no row (-> null for the caller).
    expect(sql).toContain('FROM latencies l');
    expect(sql).toContain('LEFT JOIN pending p');
  });

  it('maps aggregate rows to the exact stats shape (numeric coercion, null pending)', async () => {
    const { database } = mockDatabase([
      {
        conversationId: 'c1',
        count: 2,
        averageMs: 180000,
        fastestMs: '60000',
        slowestMs: '300000',
        pendingMs: null,
      },
      {
        conversationId: 'c2',
        count: 1,
        averageMs: 60000,
        fastestMs: 60000,
        slowestMs: 60000,
        pendingMs: '600000',
      },
    ]);
    const result = await fetchResponseTimeStats(
      database as never,
      TENANT,
      ['c1', 'c2', 'c3'],
      NOW,
    );
    expect(result.get('c1')).toEqual(FIXTURES[4].expected);
    expect(result.get('c2')?.pendingMs).toBe(600_000);
    // No row -> no entry -> caller renders null (waiting-now included).
    expect(result.has('c3')).toBe(false);
  });
});
