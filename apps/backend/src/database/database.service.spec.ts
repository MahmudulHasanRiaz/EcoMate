import * as surface from './index';
import {
  DatabaseService,
  type PgClientLike,
  type PgPoolLike,
} from './database.service';
import type { DatabaseConfig } from './database.config';
import type { PlatformAuditEvent } from './database.types';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

interface RecordedQuery {
  text: string;
  params?: readonly unknown[];
  name?: string;
}

class FakeClient implements PgClientLike {
  readonly queries: RecordedQuery[] = [];
  releasedWith: Error | undefined | 'not-released' = 'not-released';
  failOn: string | undefined;

  async query(
    textOrConfig:
      | string
      | { name: string; text: string; values?: readonly unknown[] },
    params?: readonly unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }> {
    const text =
      typeof textOrConfig === 'string' ? textOrConfig : textOrConfig.text;
    this.queries.push(
      typeof textOrConfig === 'string'
        ? { text, params }
        : { text, params: textOrConfig.values, name: textOrConfig.name },
    );
    if (this.failOn && text.startsWith(this.failOn)) {
      throw new Error(`fake failure on ${this.failOn}`);
    }
    return { rows: [{ ok: 1 }] };
  }

  release(err?: Error): void {
    this.releasedWith = err;
  }
}

class FakePool implements PgPoolLike {
  readonly client = new FakeClient();
  connectCount = 0;
  ended = false;

  async connect(): Promise<PgClientLike> {
    this.connectCount += 1;
    return this.client;
  }

  async end(): Promise<void> {
    this.ended = true;
  }
}

const enabledConfig: DatabaseConfig = {
  enabled: true,
  connectionString: 'postgresql://app:secret@localhost:5432/ecomate',
  poolMax: 5,
  poolPrewarm: 4,
  idleTimeoutMillis: 600_000,
  keepAlive: true,
  connectionTimeoutMillis: 10_000,
  statementTimeoutMs: 30_000,
  lockTimeoutMs: 5_000,
  idleInTransactionTimeoutMs: 60_000,
  applicationName: 'test',
};

function makeService(
  overrides: Partial<ConstructorParameters<typeof DatabaseService>[0]> = {},
): { service: DatabaseService; pool: FakePool; drizzleCalls: string[] } {
  const pool = new FakePool();
  const drizzleCalls: string[] = [];
  const service = new DatabaseService({
    config: enabledConfig,
    pool,
    drizzleFactory: () =>
      ({
        execute: () => {
          drizzleCalls.push('execute');
          return Promise.resolve({ rows: [] });
        },
        select: () => {
          drizzleCalls.push('select');
          return {};
        },
        selectDistinct: () => ({}),
        insert: () => ({}),
        update: () => ({}),
        delete: () => ({}),
        with: () => ({}),
        $with: () => ({}),
      }) as never,
    ...overrides,
  });
  return { service, pool, drizzleCalls };
}

describe('DatabaseService.withTenant', () => {
  it('BEGINs, sets app.tenant_id + timeouts in ONE statement, commits, releases', async () => {
    const { service, pool } = makeService();
    const result = await service.withTenant(TENANT_A, async (tx) => {
      expect(tx.tenantId).toBe(TENANT_A);
      const rows = await tx.query('SELECT $1::int AS ok', [1]);
      expect(rows).toEqual([{ ok: 1 }]);
      return 'done';
    });

    expect(result).toBe('done');
    const texts = pool.client.queries.map((q) => q.text);
    expect(texts[0]).toBe('BEGIN ISOLATION LEVEL READ COMMITTED');
    expect(texts[1]).toBe(
      `SELECT set_config('app.tenant_id', $1, true), ` +
        `set_config('statement_timeout', $2, true), ` +
        `set_config('lock_timeout', $3, true), ` +
        `set_config('idle_in_transaction_session_timeout', $4, true)`,
    );
    expect(pool.client.queries[1].params).toEqual([
      TENANT_A,
      '30000ms',
      '5000ms',
      '60000ms',
    ]);
    // Fixed-shape GUC statement is a named prepared statement.
    expect(pool.client.queries[1].name).toBe(
      'ecomate_tx_gucs_app_tenant_id_statement_timeout_lock_timeout_' +
        'idle_in_transaction_session_timeout',
    );
    expect(texts[2]).toBe('SELECT $1::int AS ok');
    expect(texts[3]).toBe('COMMIT');
    expect(pool.client.releasedWith).toBeUndefined();
    // No session-level set, no startup-option tenant anywhere.
    expect(texts.join('\n')).not.toMatch(/SET app\.tenant_id|-c app\.tenant_id/);
  });

  it('read-only mode puts READ ONLY in the BEGIN statement itself', async () => {
    const { service, pool } = makeService();
    await service.withTenant(TENANT_A, async () => undefined, {
      accessMode: 'read-only',
    });
    expect(pool.client.queries[0].text).toBe(
      'BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY',
    );
  });

  it('rolls back and rethrows when fn throws; client still released clean', async () => {
    const { service, pool } = makeService();
    await expect(
      service.withTenant(TENANT_A, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const texts = pool.client.queries.map((q) => q.text);
    expect(texts[texts.length - 1]).toBe('ROLLBACK');
    expect(texts).not.toContain('COMMIT');
    expect(pool.client.releasedWith).toBeUndefined();
  });

  it('destroys the client when ROLLBACK itself fails (unknown state)', async () => {
    const { service, pool } = makeService();
    pool.client.failOn = 'ROLLBACK';
    await expect(
      service.withTenant(TENANT_A, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(pool.client.releasedWith).toBeInstanceOf(Error);
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['non-UUID', 'tenant-1'],
    ['injection attempt', `${TENANT_A} -c app.tenant_id=x`],
    ['Prisma-era fallback', '00000000-0000-4000-8000-000000000000'],
    ['nil UUID', '00000000-0000-0000-0000-000000000000'],
  ])('rejects %s tenant id before any pool checkout', async (_label, id) => {
    const { service, pool } = makeService();
    await expect(
      service.withTenant(id as string, async () => undefined),
    ).rejects.toThrow(/valid tenant UUID/);
    expect(pool.connectCount).toBe(0);
  });

  it('poisons the facade after the transaction ends (stale handle throws)', async () => {
    const { service } = makeService();
    let captured: Parameters<Parameters<DatabaseService['withTenant']>[1]>[0];
    await service.withTenant(TENANT_A, async (tx) => {
      captured = tx;
    });
    await expect(captured!.query('SELECT 1')).rejects.toThrow(/after its transaction ended/);
    expect(() => captured!.select()).toThrow(/after its transaction ended/);
    // The raw client / pool are not reachable from the facade.
    expect(captured!).not.toHaveProperty('$client');
    expect(Object.keys(captured!)).not.toContain('client');
  });

  it('nested same-tenant call reuses the open tx (one BEGIN)', async () => {
    const { service, pool } = makeService();
    await service.withTenant(TENANT_A, async () => {
      await service.withTenant(TENANT_A, async () => undefined, {
        accessMode: 'read-only',
      });
    });
    expect(pool.connectCount).toBe(1);
    expect(
      pool.client.queries.filter((q) => q.text.startsWith('BEGIN')),
    ).toHaveLength(1);
  });

  it('nested different-tenant call hard-throws before checkout', async () => {
    const { service, pool } = makeService();
    await expect(
      service.withTenant(TENANT_A, async () => {
        await service.withTenant(TENANT_B, async () => undefined);
      }),
    ).rejects.toThrow(/nested inside tenant context/);
    expect(pool.connectCount).toBe(1);
  });

  it('read-write inside read-only hard-throws (no mode upgrade)', async () => {
    const { service } = makeService();
    await expect(
      service.withTenant(
        TENANT_A,
        async () => {
          await service.withTenant(TENANT_A, async () => undefined);
        },
        { accessMode: 'read-only' },
      ),
    ).rejects.toThrow(/read-only transaction/);
  });

  it('bans money actions while impersonating and enforces the 30-min ceiling', async () => {
    const { service, pool } = makeService();
    const impersonation = {
      operatorId: 'op-1',
      reason: 'support ticket',
      expiresAt: new Date(Date.now() + 10 * 60_000),
    };
    await expect(
      service.withTenant(TENANT_A, async () => undefined, {
        impersonation,
        operationClass: 'money',
      }),
    ).rejects.toThrow(/banned while impersonating/);
    await expect(
      service.withTenant(TENANT_A, async () => undefined, {
        impersonation: {
          ...impersonation,
          expiresAt: new Date(Date.now() + 31 * 60_000),
        },
      }),
    ).rejects.toThrow(/30-minute ceiling/);
    await expect(
      service.withTenant(TENANT_A, async () => undefined, {
        impersonation: {
          ...impersonation,
          expiresAt: new Date(Date.now() - 1_000),
        },
      }),
    ).rejects.toThrow(/expired/);
    expect(pool.connectCount).toBe(0);
  });

  it('throws DatabaseDisabledError when the flag is off, without checkout', async () => {
    const { service, pool } = makeService({
      config: { ...enabledConfig, enabled: false },
    });
    await expect(
      service.withTenant(TENANT_A, async () => undefined),
    ).rejects.toThrow(/disabled/);
    expect(pool.connectCount).toBe(0);
  });
});

describe('DatabaseService.withPlatform', () => {
  it('fails closed without an audit sink', async () => {
    const { service, pool } = makeService();
    await expect(
      service.withPlatform(
        { operatorId: 'op-1', purpose: 'tenant-list' },
        async () => undefined,
      ),
    ).rejects.toThrow(/audit sink/);
    expect(pool.connectCount).toBe(0);
  });

  it('records audit intent before running and completion after commit; read-only by default, no tenant GUC', async () => {
    const events: PlatformAuditEvent[] = [];
    const order: string[] = [];
    const { service, pool } = makeService({
      auditSink: async (event) => {
        events.push(event);
        order.push(`audit:${event.phase}`);
      },
    });
    await service.withPlatform(
      { operatorId: 'op-1', purpose: 'tenant-list', tenantIds: [TENANT_A] },
      async () => {
        order.push('work');
      },
    );
    expect(order).toEqual(['audit:intent', 'work', 'audit:completion']);
    expect(events[1].outcome).toBe('success');
    const texts = pool.client.queries.map((q) => q.text);
    expect(texts[0]).toContain('READ ONLY');
    expect(texts[1]).toContain(`set_config('app.context_mode', $1, true)`);
    expect(texts.join('\n')).not.toContain('app.tenant_id');
  });

  it('does not run the operation when the audit intent write fails', async () => {
    const { service, pool } = makeService({
      auditSink: async () => {
        throw new Error('audit down');
      },
    });
    let ran = false;
    await expect(
      service.withPlatform(
        { operatorId: 'op-1', purpose: 'tenant-list' },
        async () => {
          ran = true;
        },
      ),
    ).rejects.toThrow(/audit intent write failed/);
    expect(ran).toBe(false);
    expect(pool.connectCount).toBe(0);
  });

  it('requires operatorId and purpose', async () => {
    const { service } = makeService({ auditSink: async () => undefined });
    await expect(
      service.withPlatform({ operatorId: '', purpose: 'x' }, async () => undefined),
    ).rejects.toThrow(/operatorId and purpose/);
  });
});

describe('DatabaseService.withSystemLookup', () => {
  it('runs read-only with the purpose GUC and no tenant GUC', async () => {
    const { service, pool } = makeService();
    await service.withSystemLookup('domain-resolution', async (tx) => {
      expect(tx.accessMode).toBe('read-only');
      expect(tx.purpose).toBe('domain-resolution');
    });
    const texts = pool.client.queries.map((q) => q.text);
    expect(texts[0]).toContain('READ ONLY');
    expect(pool.client.queries[1].params).toEqual([
      'system-lookup',
      'domain-resolution',
      '30000ms',
      '5000ms',
      '60000ms',
    ]);
    expect(texts.join('\n')).not.toContain('app.tenant_id');
  });

  it('rejects a non-allowlisted purpose before checkout', async () => {
    const { service, pool } = makeService();
    await expect(
      service.withSystemLookup('orders' as never, async () => undefined),
    ).rejects.toThrow(/allowlisted purpose/);
    expect(pool.connectCount).toBe(0);
  });

  it('cannot nest inside a tenant context', async () => {
    const { service } = makeService();
    await expect(
      service.withTenant(TENANT_A, async () => {
        await service.withSystemLookup('domain-resolution', async () => undefined);
      }),
    ).rejects.toThrow(/nested inside tenant context/);
  });
});

describe('DatabaseService STEP2 probes (ping / poolStats / restore)', () => {
  /** Route fake-client rows by SQL fragment; BEGIN/GUC/COMMIT pass. */
  function routeRows(
    pool: FakePool,
    handler: (text: string) => Record<string, unknown>[],
  ): void {
    const original = pool.client.query.bind(pool.client);
    pool.client.query = async (...args: never[]) => {
      const text =
        typeof args[0] === 'string'
          ? (args[0] as string)
          : (args[0] as { text: string }).text;
      if (
        text.startsWith('BEGIN') ||
        text.startsWith('COMMIT') ||
        text.startsWith('ROLLBACK') ||
        text.includes('set_config')
      ) {
        return (
          original as (
            ...a: never[]
          ) => Promise<{ rows: Record<string, unknown>[] }>
        )(...args);
      }
      pool.client.queries.push({ text });
      return { rows: handler(text) };
    };
  }

  it('ping runs SELECT 1 in a read-only health-check lookup', async () => {
    const { service, pool } = makeService();
    await service.ping();
    const texts = pool.client.queries.map((q) => q.text);
    expect(texts[0]).toContain('READ ONLY');
    expect(pool.client.queries[1].params).toContain('health-check');
    expect(texts).toContain('SELECT 1');
  });

  it('ping throws when disabled (readiness must fail, no fallback)', async () => {
    const { service } = makeService({
      config: { ...enabledConfig, enabled: false },
    });
    await expect(service.ping()).rejects.toThrow();
  });

  it('poolStats reports counters + configured max, 0s when absent', () => {
    const { service, pool } = makeService();
    expect(service.poolStats()).toEqual({
      total: 0,
      idle: 0,
      waiting: 0,
      max: enabledConfig.poolMax,
    });
    Object.assign(pool, { totalCount: 9, idleCount: 4, waitingCount: 2 });
    expect(service.poolStats()).toEqual({
      total: 9,
      idle: 4,
      waiting: 2,
      max: enabledConfig.poolMax,
    });
  });

  it('restore probe: live restore session blocks', async () => {
    const { service, pool } = makeService();
    routeRows(pool, () => [{ active: true, exists: true }]);
    await expect(service.isRestoreWriteBlocked()).resolves.toBe(true);
    expect(pool.client.queries[1].params).toContain('restore-probe');
  });

  it('restore probe: blocking control-table phase blocks', async () => {
    const { service, pool } = makeService();
    routeRows(pool, (text) =>
      text.includes('backup_restore_operation') &&
      text.includes('"phase"')
        ? [{ active: true }]
        : [{ active: false, exists: true }],
    );
    await expect(service.isRestoreWriteBlocked()).resolves.toBe(true);
  });

  it('restore probe: no session + no control table = not blocked', async () => {
    const { service, pool } = makeService();
    routeRows(pool, () => [{ active: false, exists: false }]);
    await expect(service.isRestoreWriteBlocked()).resolves.toBe(false);
  });

  it('restore probe fails closed when the probe throws', async () => {
    const { service, pool } = makeService();
    routeRows(pool, () => {
      throw new Error('catalog unavailable');
    });
    await expect(service.isRestoreWriteBlocked()).resolves.toBe(true);
  });

  it('restore probe memoises 5s; fresh:true bypasses the memo read', async () => {
    const { service, pool } = makeService();
    let active = false;
    routeRows(pool, () => [{ active, exists: false }]);
    await expect(service.isRestoreWriteBlocked()).resolves.toBe(false);
    const probesAfterFirst = pool.connectCount;
    active = true;
    // Memoised: still false, no new checkout.
    await expect(service.isRestoreWriteBlocked()).resolves.toBe(false);
    expect(pool.connectCount).toBe(probesAfterFirst);
    // Fresh (main.ts write path): live state.
    await expect(
      service.isRestoreWriteBlocked({ fresh: true }),
    ).resolves.toBe(true);
    expect(pool.connectCount).toBe(probesAfterFirst + 1);
  });
});

describe('export surface (bare-db ban, PLAN-v3 §3.4)', () => {
  it('exports no bare db, pool, or drizzle factory', () => {
    const keys = Object.keys(surface);
    for (const banned of ['db', 'pool', 'drizzle', 'Pool', 'getPool', 'client']) {
      expect(keys).not.toContain(banned);
    }
    expect(keys).toContain('DatabaseService');
    expect(keys).toContain('DatabaseModule');
  });

  it('service instance exposes no reachable pool/db property', () => {
    const { service } = makeService();
    const own = Object.getOwnPropertyNames(service);
    expect(own).not.toContain('pool');
    expect(own).not.toContain('db');
  });
});

describe('DatabaseService.onModuleInit pool pre-warm (G1/G2)', () => {
  it('enabled: opens poolPrewarm clients, SELECT 1, releases all', async () => {
    const { service, pool } = makeService();
    await service.onModuleInit();
    expect(pool.connectCount).toBe(4);
    expect(
      pool.client.queries.filter((q) => q.text === 'SELECT 1'),
    ).toHaveLength(4);
    expect(pool.client.releasedWith).toBeUndefined();
  });

  it('disabled: opens nothing', async () => {
    const { service, pool } = makeService({
      config: { ...enabledConfig, enabled: false },
    });
    await service.onModuleInit();
    expect(pool.connectCount).toBe(0);
  });

  it('prewarm failure is non-fatal (boot continues lazy)', async () => {
    const failingPool: PgPoolLike = {
      connect: () => Promise.reject(new Error('connect refused')),
      end: () => Promise.resolve(),
    };
    const { service } = makeService({ pool: failingPool });
    await expect(service.onModuleInit()).resolves.toBeUndefined();
  });
});

describe('DatabaseService.readTenantPipelined', () => {
  it('queues BEGIN/GUC/SELECT/COMMIT in order, GUC before SELECT', async () => {
    const { service, pool } = makeService();
    const rows = await service.readTenantPipelined(TENANT_A, {
      text: 'SELECT $1::int AS ok',
      params: [1],
      preparedName: 'probe_v1',
    });
    expect(rows).toEqual([{ ok: 1 }]);
    const texts = pool.client.queries.map((q) => q.text);
    expect(texts[0]).toBe(
      'BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY',
    );
    expect(texts[1]).toContain(`set_config('app.tenant_id', $1, true)`);
    expect(pool.client.queries[1].params?.[0]).toBe(TENANT_A);
    expect(texts[2]).toBe('SELECT $1::int AS ok');
    expect(pool.client.queries[2].name).toBe('probe_v1');
    expect(texts[3]).toBe('COMMIT');
    expect(pool.client.releasedWith).toBeUndefined();
  });

  it('submits all four before any response (true pipelining)', async () => {
    const { service, pool } = makeService();
    let submitted = 0;
    const original = pool.client.query.bind(pool.client);
    pool.client.query = async (...args: never[]) => {
      submitted += 1;
      // Resolve only after a tick: sequential code would submit 1.
      await new Promise((r) => setTimeout(r, 1));
      return original(...args);
    };
    const pending = service.readTenantPipelined(TENANT_A, {
      text: 'SELECT 1',
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(submitted).toBe(4);
    await pending;
  });

  it('SELECT failure throws first error; COMMIT-of-aborted releases clean', async () => {
    const { service, pool } = makeService();
    pool.client.failOn = 'SELECT $1';
    await expect(
      service.readTenantPipelined(TENANT_A, {
        text: 'SELECT $1::int AS ok',
        params: [1],
      }),
    ).rejects.toThrow('fake failure');
    // All four were still submitted and settled before release.
    expect(pool.client.queries).toHaveLength(4);
    expect(pool.client.releasedWith).toBeUndefined();
  });

  it('COMMIT failure destroys the client (unknown tx state)', async () => {
    const { service, pool } = makeService();
    pool.client.failOn = 'COMMIT';
    await expect(
      service.readTenantPipelined(TENANT_A, { text: 'SELECT 1' }),
    ).rejects.toThrow('fake failure on COMMIT');
    expect(pool.client.releasedWith).toBeInstanceOf(Error);
  });

  it.each([
    'DELETE FROM "Designation"',
    'SELECT 1; SELECT 2',
    'UPDATE x SET y = 1',
    '',
  ])('rejects non-single-SELECT %j before checkout', async (text) => {
    const { service, pool } = makeService();
    await expect(
      service.readTenantPipelined(TENANT_A, { text }),
    ).rejects.toThrow(/one SELECT\/WITH/);
    expect(pool.connectCount).toBe(0);
  });

  it('nested same-tenant degrades to tx.query, no second BEGIN', async () => {
    const { service, pool } = makeService();
    await service.withTenant(TENANT_A, async () => {
      const rows = await service.readTenantPipelined(TENANT_A, {
        text: 'SELECT $1::int AS ok',
        params: [1],
      });
      expect(rows).toEqual([{ ok: 1 }]);
    });
    expect(pool.connectCount).toBe(1);
    expect(
      pool.client.queries.filter((q) => q.text.startsWith('BEGIN')),
    ).toHaveLength(1);
  });
});
