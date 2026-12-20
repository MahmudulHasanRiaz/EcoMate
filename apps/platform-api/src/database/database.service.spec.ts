import * as surface from './index';
import {
  mintOperatorContext,
  mintPublicCaptureContext,
  mintSystemContext,
} from './context';
import { parseDatabaseConfig, type DatabaseConfig } from './database.config';
import {
  CommitUnknownError,
  DatabaseDisabledError,
  InvalidPlatformContextError,
  NestedContextError,
  PlatformAuditError,
  PlatformPurposeMismatchError,
  StaleTxError,
} from './database.errors';
import {
  PlatformDatabaseService,
  type PgClientLike,
  type PgPoolLike,
} from './database.service';
import type { PlatformContext } from './database.types';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

const OPERATOR = '11111111-1111-4111-8111-111111111111';
const TENANT = '22222222-2222-4222-8222-222222222222';

interface RecordedQuery {
  text: string;
  params?: readonly unknown[];
}

class FakeClient implements PgClientLike {
  readonly queries: RecordedQuery[] = [];
  releasedWith: Error | undefined | 'not-released' = 'not-released';
  /** Throw on queries whose text starts with this prefix. */
  failOn: string | undefined;
  failError: Error | undefined;

  async query(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }> {
    this.queries.push({ text, params });
    if (this.failOn && text.startsWith(this.failOn)) {
      throw this.failError ?? new Error(`fake failure on ${this.failOn}`);
    }
    return { rows: [{ ok: 1 }] };
  }

  release(err?: Error): void {
    this.releasedWith = err;
  }
}

class FakePool implements PgPoolLike {
  readonly clients: FakeClient[] = [];
  ended = false;
  /** Applied to each new client (retry tests script per-attempt). */
  onClient: ((client: FakeClient, index: number) => void) | undefined;

  async connect(): Promise<PgClientLike> {
    const client = new FakeClient();
    this.onClient?.(client, this.clients.length);
    this.clients.push(client);
    return client;
  }

  async end(): Promise<void> {
    this.ended = true;
  }

  get client(): FakeClient {
    return this.clients[this.clients.length - 1];
  }
}

const enabledConfig: DatabaseConfig = {
  enabled: true,
  connectionString: 'postgresql://app:secret@localhost:5432/ecomate_platform',
  poolMax: 5,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  statementTimeoutMs: 30_000,
  lockTimeoutMs: 5_000,
  idleInTransactionTimeoutMs: 60_000,
  applicationName: 'test',
};

function makeService(
  overrides: Partial<
    ConstructorParameters<typeof PlatformDatabaseService>[0]
  > = {},
): { service: PlatformDatabaseService; pool: FakePool } {
  const pool = new FakePool();
  const service = new PlatformDatabaseService({
    config: enabledConfig,
    pool,
    retryBaseDelayMs: 0,
    drizzleFactory: () =>
      ({
        execute: () => Promise.resolve({ rows: [] }),
        select: () => ({}),
        insert: () => ({}),
        update: () => ({}),
        delete: () => ({}),
        with: () => ({}),
        $with: () => ({}),
      }) as never,
    ...overrides,
  });
  return { service, pool };
}

const readCtx = () =>
  mintOperatorContext({
    operatorId: OPERATOR,
    role: 'SUPPORT',
    purpose: 'leads.read',
  });

const writeCtx = () =>
  mintOperatorContext({
    operatorId: OPERATOR,
    role: 'SUPERADMIN',
    purpose: 'leads.write',
    ip: '203.0.113.7',
    userAgent: 'jest',
  });

const audit = {
  action: 'lead.status_change',
  entity: 'Lead',
  entityId: 'lead-1',
  before: { status: 'NEW' },
  after: { status: 'CONTACTED' },
};

describe('parseDatabaseConfig', () => {
  it('defaults: enabled (SQL-only), pool max 10, 30s/10s/30s/5s/60s timeouts', () => {
    const config = parseDatabaseConfig({});
    expect(config.enabled).toBe(true);
    expect(config.connectionString).toBeUndefined();
    expect(config.poolMax).toBe(10);
    expect(config.idleTimeoutMillis).toBe(30_000);
    expect(config.connectionTimeoutMillis).toBe(10_000);
    expect(config.statementTimeoutMs).toBe(30_000);
    expect(config.lockTimeoutMs).toBe(5_000);
    expect(config.idleInTransactionTimeoutMs).toBe(60_000);
  });

  it('PLATFORM_APP_DATABASE_URL wins over PLATFORM_DATABASE_URL', () => {
    expect(
      parseDatabaseConfig({
        PLATFORM_APP_DATABASE_URL: 'postgresql://platform_app@h/db',
        PLATFORM_DATABASE_URL: 'postgresql://postgres@h/db',
      }).connectionString,
    ).toBe('postgresql://platform_app@h/db');
    expect(
      parseDatabaseConfig({
        PLATFORM_DATABASE_URL: 'postgresql://postgres@h/db',
      }).connectionString,
    ).toBe('postgresql://postgres@h/db');
  });

  it('only exact "false" disables (kill-switch); garbled pool max falls back to 5', () => {
    expect(
      parseDatabaseConfig({ PLATFORM_DRIZZLE_DATABASE_ENABLED: 'false' })
        .enabled,
    ).toBe(false);
    expect(
      parseDatabaseConfig({ PLATFORM_DRIZZLE_DATABASE_ENABLED: 'TRUE' })
        .enabled,
    ).toBe(true);
    expect(
      parseDatabaseConfig({ PLATFORM_DRIZZLE_POOL_MAX: 'banana' }).poolMax,
    ).toBe(10);
  });
});

describe('context minters', () => {
  it('operator: UUID + role + purpose mismatch throws', () => {
    expect(() =>
      mintOperatorContext({
        operatorId: 'not-a-uuid',
        role: 'SUPERADMIN',
        purpose: 'leads.read',
      }),
    ).toThrow(InvalidPlatformContextError);
    expect(() =>
      mintOperatorContext({
        operatorId: OPERATOR,
        role: 'READONLY',
        purpose: 'leads.read',
      }),
    ).toThrow(PlatformPurposeMismatchError);
    // Export is SUPERADMIN/BILLING only.
    expect(() =>
      mintOperatorContext({
        operatorId: OPERATOR,
        role: 'SUPPORT',
        purpose: 'leads.export',
      }),
    ).toThrow(PlatformPurposeMismatchError);
    // No operator may mint public-capture.
    expect(() =>
      mintOperatorContext({
        operatorId: OPERATOR,
        role: 'SUPERADMIN',
        purpose: 'leads.public-capture',
      }),
    ).toThrow(PlatformPurposeMismatchError);
    // Read purpose cannot be upgraded to write.
    expect(() =>
      mintOperatorContext({
        operatorId: OPERATOR,
        role: 'SUPERADMIN',
        purpose: 'leads.read',
        operationClass: 'write',
      }),
    ).toThrow(PlatformPurposeMismatchError);
  });

  it('public-capture: fixed purpose, write class, no operator', () => {
    const ctx = mintPublicCaptureContext({ ip: '203.0.113.9' });
    expect(ctx.purpose).toBe('leads.public-capture');
    expect(ctx.operationClass).toBe('write');
    expect(ctx.identity).toEqual({
      kind: 'public-capture',
      source: 'public-leads',
    });
  });

  it('public-capture signup: own source/purpose, read allowed, mismatch fails', () => {
    const ctx = mintPublicCaptureContext({
      source: 'public-signup',
      purpose: 'signup.public-capture',
      operationClass: 'read',
      ip: '203.0.113.9',
    });
    expect(ctx.purpose).toBe('signup.public-capture');
    expect(ctx.operationClass).toBe('read');
    expect(ctx.identity).toEqual({
      kind: 'public-capture',
      source: 'public-signup',
    });
    // Default class for the signup capture purpose is 'write'.
    expect(
      mintPublicCaptureContext({ source: 'public-signup' }).operationClass,
    ).toBe('write');
    // Source/purpose mismatch: each surface mints only its own.
    expect(() =>
      mintPublicCaptureContext({
        source: 'public-signup',
        purpose: 'leads.public-capture',
      }),
    ).toThrow(PlatformPurposeMismatchError);
    expect(() =>
      mintPublicCaptureContext({
        source: 'public-leads',
        purpose: 'signup.public-capture',
      }),
    ).toThrow(PlatformPurposeMismatchError);
    // No operator may mint the signup capture purpose either.
    expect(() =>
      mintOperatorContext({
        operatorId: OPERATOR,
        role: 'SUPERADMIN',
        purpose: 'signup.public-capture',
      }),
    ).toThrow(PlatformPurposeMismatchError);
  });

  it('system: job required, cannot mint either public-capture purpose', () => {
    expect(() =>
      mintSystemContext({ job: ' ', purpose: 'leads.write' }),
    ).toThrow(InvalidPlatformContextError);
    expect(() =>
      mintSystemContext({ job: 'sweep', purpose: 'leads.public-capture' }),
    ).toThrow(PlatformPurposeMismatchError);
    expect(() =>
      mintSystemContext({ job: 'sweep', purpose: 'signup.public-capture' }),
    ).toThrow(PlatformPurposeMismatchError);
  });

  it('minted contexts are frozen', () => {
    const ctx = readCtx();
    expect(Object.isFrozen(ctx)).toBe(true);
    expect(Object.isFrozen(ctx.identity)).toBe(true);
  });
});

describe('PlatformDatabaseService.withPlatform', () => {
  it('read: BEGIN READ ONLY, GUCs first param-bound, timeouts, commit, release', async () => {
    const { service, pool } = makeService();
    const result = await service.withPlatform(readCtx(), async (tx) => {
      expect(tx.__brand).toBe('PlatformTx');
      expect(tx.accessMode).toBe('read-only');
      expect(tx.purpose).toBe('leads.read');
      const rows = await tx.query('SELECT $1::int AS ok', [1]);
      expect(rows).toEqual([{ ok: 1 }]);
      return 'done';
    });

    expect(result).toBe('done');
    const texts = pool.client.queries.map((q) => q.text);
    expect(texts[0]).toBe(
      'BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY',
    );
    expect(texts[1]).toBe(
      `SELECT set_config('app.context_mode', $1, true), ` +
        `set_config('app.platform_purpose', $2, true), ` +
        `set_config('app.operator_id', $3, true)`,
    );
    expect(pool.client.queries[1].params).toEqual([
      'platform',
      'leads.read',
      OPERATOR,
    ]);
    expect(texts[2]).toContain(`set_config('statement_timeout', $1, true)`);
    expect(pool.client.queries[2].params).toEqual([
      '30000ms',
      '5000ms',
      '60000ms',
    ]);
    expect(texts[3]).toBe('SELECT $1::int AS ok');
    expect(texts[4]).toBe('COMMIT');
    expect(pool.client.releasedWith).toBeUndefined();
    // No session-level set / startup-option GUC anywhere.
    expect(texts.join('\n')).not.toMatch(/SET app\.|-c app\./);
  });

  it('write: read-write BEGIN, in-tx AuditLog insert before COMMIT (D1)', async () => {
    const { service, pool } = makeService();
    await service.withPlatform(
      writeCtx(),
      async (tx) => {
        await tx.query('UPDATE "Lead" SET "status" = $1 WHERE "id" = $2', [
          'CONTACTED',
          'lead-1',
        ]);
      },
      { audit: { ...audit, tenantId: TENANT } },
    );

    const texts = pool.client.queries.map((q) => q.text);
    expect(texts[0]).toBe('BEGIN ISOLATION LEVEL READ COMMITTED');
    const auditIdx = texts.findIndex((t) =>
      t.startsWith('INSERT INTO "AuditLog"'),
    );
    expect(auditIdx).toBeGreaterThan(0);
    expect(texts[auditIdx + 1]).toBe('COMMIT');
    const params = pool.client.queries[auditIdx].params ?? [];
    expect(params[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(params.slice(1)).toEqual([
      'PLATFORM',
      OPERATOR,
      TENANT,
      'lead.status_change',
      'Lead',
      'lead-1',
      JSON.stringify({ status: 'NEW' }),
      JSON.stringify({ status: 'CONTACTED' }),
      '203.0.113.7',
      'jest',
    ]);
  });

  it('audit resolver form: entityId from closure result (insert closures)', async () => {
    const { service, pool } = makeService();
    await service.withPlatform(
      mintPublicCaptureContext({ ip: '203.0.113.9' }),
      async () => 'lead-new',
      {
        audit: (entityId) => ({
          action: 'lead.public-capture',
          entity: 'Lead',
          entityId,
        }),
      },
    );
    const auditQuery = pool.client.queries.find((q) =>
      q.text.startsWith('INSERT INTO "AuditLog"'),
    );
    // SYSTEM actor, NULL actorId, ip recorded (design §3).
    expect(auditQuery?.params?.slice(1, 3)).toEqual(['SYSTEM', null]);
    expect(auditQuery?.params?.[6]).toBe('lead-new');
    expect(auditQuery?.params?.[9]).toBe('203.0.113.9');
    // operator_id GUC is empty for public-capture.
    expect(pool.client.queries[1].params).toEqual([
      'platform',
      'leads.public-capture',
      '',
    ]);
  });

  it('export audit: operationClass write + audit + read closure, one rw tx', async () => {
    const { service, pool } = makeService();
    const ctx = mintOperatorContext({
      operatorId: OPERATOR,
      role: 'BILLING',
      purpose: 'leads.export',
      operationClass: 'write',
    });
    const rows = await service.withPlatform(
      ctx,
      async (tx) => tx.query('SELECT "id" FROM "Lead"'),
      {
        audit: { action: 'lead.export', entity: 'Lead', entityId: null },
      },
    );
    expect(rows).toEqual([{ ok: 1 }]);
    const texts = pool.client.queries.map((q) => q.text);
    expect(texts[0]).toBe('BEGIN ISOLATION LEVEL READ COMMITTED');
    expect(texts.some((t) => t.startsWith('INSERT INTO "AuditLog"'))).toBe(
      true,
    );
    expect(texts[texts.length - 1]).toBe('COMMIT');
  });

  it('audit insert failure rolls back the mutation (fail-closed shape)', async () => {
    const { service, pool } = makeService();
    pool.onClient = (client) => {
      client.failOn = 'INSERT INTO "AuditLog"';
    };
    await expect(
      service.withPlatform(
        writeCtx(),
        async (tx) => {
          await tx.query('UPDATE "Lead" SET "status" = $1', ['CONTACTED']);
        },
        { audit },
      ),
    ).rejects.toBeInstanceOf(PlatformAuditError);
    const texts = pool.client.queries.map((q) => q.text);
    expect(texts).not.toContain('COMMIT');
    expect(texts[texts.length - 1]).toBe('ROLLBACK');
    expect(pool.client.releasedWith).toBeUndefined();
  });

  it('write/money without audit, and read with audit, throw pre-checkout', async () => {
    const { service, pool } = makeService();
    await expect(
      service.withPlatform(writeCtx(), async () => undefined),
    ).rejects.toThrow(InvalidPlatformContextError);
    await expect(
      service.withPlatform(readCtx(), async () => undefined, { audit }),
    ).rejects.toThrow(InvalidPlatformContextError);
    expect(pool.clients).toHaveLength(0);
  });

  it('Packet41-E audit-null: leads.write operator write commits, no AuditLog insert', async () => {
    const { service, pool } = makeService();
    await service.withPlatform(
      writeCtx(),
      async (tx) => {
        await tx.query('UPDATE "Lead" SET "claimExpiresAt" = now()');
      },
      { audit: null },
    );
    await service.withPlatform(writeCtx(), async () => 'reclaim', {
      audit: () => null,
    });
    const texts = pool.clients.flatMap((c) => c.queries.map((q) => q.text));
    expect(texts.some((t) => t.startsWith('INSERT INTO "AuditLog"'))).toBe(false);
    expect(texts.filter((t) => t === 'COMMIT')).toHaveLength(2);
  });

  it('Packet41-E audit-null rejected outside allowlist pre-checkout', async () => {
    const { service, pool } = makeService();
    const otherWrite = mintOperatorContext({
      operatorId: OPERATOR, role: 'SUPERADMIN', purpose: 'tenants.write',
    });
    const money = mintOperatorContext({
      operatorId: OPERATOR, role: 'SUPERADMIN', purpose: 'billing.money',
      operationClass: 'money',
    });
    await expect(
      service.withPlatform(otherWrite, async () => undefined, { audit: null }),
    ).rejects.toThrow(InvalidPlatformContextError);
    await expect(
      service.withPlatform(money, async () => undefined, { audit: null }),
    ).rejects.toThrow(InvalidPlatformContextError);
    await expect(
      service.withPlatform(readCtx(), async () => undefined, { audit: null }),
    ).rejects.toThrow(InvalidPlatformContextError);
    await expect(
      service.withPlatform(
        mintPublicCaptureContext({ ip: '203.0.113.9' }),
        async () => undefined,
        { audit: null },
      ),
    ).rejects.toThrow(InvalidPlatformContextError);
    expect(pool.clients).toHaveLength(0);
  });

  it('Packet41-E resolver-null outside allowlist rolls mutation back', async () => {
    const { service, pool } = makeService();
    const otherWrite = mintOperatorContext({
      operatorId: OPERATOR, role: 'SUPERADMIN', purpose: 'tenants.write',
    });
    await expect(
      service.withPlatform(
        otherWrite,
        async (tx) => { await tx.query('UPDATE "Tenant" SET "name" = $1', ['x']); },
        { audit: () => null },
      ),
    ).rejects.toThrow(InvalidPlatformContextError);
    const texts = pool.client.queries.map((q) => q.text);
    expect(texts).not.toContain('COMMIT');
    expect(texts[texts.length - 1]).toBe('ROLLBACK');
  });

  it('disabled flag throws DatabaseDisabledError before pool creation', async () => {
    const pool = new FakePool();
    const service = new PlatformDatabaseService({
      config: { ...enabledConfig, enabled: false },
      pool,
    });
    await expect(
      service.withPlatform(readCtx(), async () => undefined),
    ).rejects.toBeInstanceOf(DatabaseDisabledError);
    expect(pool.clients).toHaveLength(0);
  });

  it('fabricated context is rejected pre-checkout', async () => {
    const { service, pool } = makeService();
    const fabricated = {
      __brand: 'PlatformContext',
      identity: { kind: 'operator', operatorId: OPERATOR, role: 'SUPERADMIN' },
      purpose: 'leads.read',
      operationClass: 'read',
    } as unknown as PlatformContext;
    await expect(
      service.withPlatform(fabricated, async () => undefined),
    ).rejects.toThrow(InvalidPlatformContextError);
    expect(pool.clients).toHaveLength(0);
  });

  it('nested withPlatform hard-throws; outer tx still commits', async () => {
    const { service, pool } = makeService();
    await service.withPlatform(readCtx(), async () => {
      await expect(
        service.withPlatform(readCtx(), async () => undefined),
      ).rejects.toBeInstanceOf(NestedContextError);
    });
    expect(pool.clients).toHaveLength(1);
    expect(pool.client.queries.map((q) => q.text)).toContain('COMMIT');
  });

  it('stale tx handle throws StaleTxError after the tx ends', async () => {
    const { service } = makeService();
    let captured: Parameters<Parameters<typeof service.withPlatform>[1]>[0];
    await service.withPlatform(readCtx(), async (tx) => {
      captured = tx;
    });
    await expect(captured!.query('SELECT 1')).rejects.toBeInstanceOf(
      StaleTxError,
    );
    expect(() => captured!.select()).toThrow(StaleTxError);
  });

  it('fn failure rolls back and rethrows; client released clean', async () => {
    const { service, pool } = makeService();
    await expect(
      service.withPlatform(readCtx(), async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const texts = pool.client.queries.map((q) => q.text);
    expect(texts[texts.length - 1]).toBe('ROLLBACK');
    expect(texts).not.toContain('COMMIT');
    expect(pool.client.releasedWith).toBeUndefined();
  });

  it('destroys the client when ROLLBACK itself fails', async () => {
    const { service, pool } = makeService();
    pool.onClient = (client) => {
      client.failOn = 'ROLLBACK';
    };
    await expect(
      service.withPlatform(readCtx(), async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(pool.client.releasedWith).toBeInstanceOf(Error);
  });

  it('COMMIT failure surfaces CommitUnknownError, destroys client, no retry', async () => {
    const { service, pool } = makeService();
    pool.onClient = (client) => {
      client.failOn = 'COMMIT';
      client.failError = Object.assign(new Error('conn lost'), {
        code: '40001',
      });
    };
    await expect(
      service.withPlatform(readCtx(), async () => undefined),
    ).rejects.toBeInstanceOf(CommitUnknownError);
    expect(pool.clients).toHaveLength(1);
    expect(pool.client.releasedWith).toBeInstanceOf(Error);
  });

  it('retries whole tx on 40001/40P01 with a fresh checkout, bounded', async () => {
    const { service, pool } = makeService();
    pool.onClient = (client, index) => {
      if (index < 2) {
        client.failOn = 'SELECT $1::int';
        client.failError = Object.assign(new Error('serialization'), {
          code: index === 0 ? '40001' : '40P01',
        });
      }
    };
    const result = await service.withPlatform(readCtx(), async (tx) => {
      await tx.query('SELECT $1::int AS ok', [1]);
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(pool.clients).toHaveLength(3);
    // Every attempt re-runs the full BEGIN + GUC sequence.
    for (const client of pool.clients) {
      expect(client.queries[0].text).toContain('BEGIN');
      expect(client.queries[1].text).toContain('app.platform_purpose');
    }
  });

  it('retry bound: persistent 40001 stops after maxAttempts', async () => {
    const { service, pool } = makeService();
    pool.onClient = (client) => {
      client.failOn = 'SELECT $1::int';
      client.failError = Object.assign(new Error('serialization'), {
        code: '40001',
      });
    };
    await expect(
      service.withPlatform(
        readCtx(),
        async (tx) => {
          await tx.query('SELECT $1::int AS ok', [1]);
        },
        { maxAttempts: 2 },
      ),
    ).rejects.toThrow('serialization');
    expect(pool.clients).toHaveLength(2);
  });

  it('non-retryable errors are not retried', async () => {
    const { service, pool } = makeService();
    pool.onClient = (client) => {
      client.failOn = 'SELECT $1::int';
      client.failError = Object.assign(new Error('unique'), {
        code: '23505',
      });
    };
    await expect(
      service.withPlatform(readCtx(), async (tx) => {
        await tx.query('SELECT $1::int AS ok', [1]);
      }),
    ).rejects.toThrow('unique');
    expect(pool.clients).toHaveLength(1);
  });

  it('money never auto-retries without an idempotency key', async () => {
    const { service, pool } = makeService();
    pool.onClient = (client) => {
      client.failOn = 'UPDATE';
      client.failError = Object.assign(new Error('serialization'), {
        code: '40001',
      });
    };
    const moneyCtx = mintOperatorContext({
      operatorId: OPERATOR,
      role: 'SUPERADMIN',
      purpose: 'leads.write',
      operationClass: 'money',
    });
    await expect(
      service.withPlatform(
        moneyCtx,
        async (tx) => {
          await tx.query('UPDATE "Lead" SET "status" = $1', ['X']);
        },
        { audit },
      ),
    ).rejects.toThrow('serialization');
    expect(pool.clients).toHaveLength(1);
  });

  it('tx facade hides $client/pool and exposes only the builder surface', async () => {
    const { service } = makeService();
    await service.withPlatform(readCtx(), async (tx) => {
      expect(tx).not.toHaveProperty('$client');
      expect(tx).not.toHaveProperty('pool');
      expect(tx).not.toHaveProperty('db');
      for (const method of [
        'query',
        'execute',
        'select',
        'insert',
        'update',
        'delete',
        'with',
        '$with',
      ] as const) {
        expect(typeof tx[method]).toBe('function');
      }
    });
  });
});

describe('export surface', () => {
  it('exports no bare pool/db/client constructor', () => {
    const keys = Object.keys(surface);
    for (const banned of ['Pool', 'pool', 'db', 'drizzle', 'getPool']) {
      expect(keys).not.toContain(banned);
    }
    expect(keys).toContain('PlatformDatabaseService');
    expect(keys).toContain('PLATFORM_DATABASE_SERVICE');
    expect(keys).toContain('InjectPlatformDatabase');
    expect(keys).toContain('mintOperatorContext');
    expect(keys).toContain('mintPublicCaptureContext');
    expect(keys).toContain('mintSystemContext');
  });
});
