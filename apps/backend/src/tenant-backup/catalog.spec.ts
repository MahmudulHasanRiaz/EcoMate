import {
  classifyTable,
  exportCopySql,
  exportExpression,
  neutraliseStatements,
  secretColumnsFor,
  topoSort,
  validateCopyLine,
  type CatalogColumn,
  type CatalogTable,
} from './catalog';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

function col(
  name: string,
  opts: Partial<CatalogColumn> = {},
): CatalogColumn {
  return {
    name,
    type: 'text',
    notNull: false,
    generated: false,
    unique: false,
    ...opts,
  };
}

function table(
  name: string,
  columns: CatalogColumn[],
  opts: Partial<CatalogTable> = {},
): CatalogTable {
  return {
    name,
    columns: [
      col('tenant_id', { type: 'uuid', notNull: true }),
      col('id', { notNull: true, unique: true }),
      ...columns,
    ],
    primaryKey: ['tenant_id', 'id'],
    foreignKeys: [],
    classification: classifyTable(name),
    secretColumns: [],
    ...opts,
  };
}

describe('catalog classification', () => {
  it('preserves platform/audit/metering tables', () => {
    for (const name of [
      'BackupJob',
      'TenantEntitlementCache',
      'UsageCounter',
      'StorageDailyGauge',
      'SwuDailyCounter',
      'SecurityEvent',
      'SecurityEventHourly',
      'SecurityEventDaily',
      'InboxAuditLog',
      'MarketingAuditLog',
      'AdminActivityLog',
    ]) {
      expect(classifyTable(name)).toBe('preserve');
    }
  });

  it('clears ephemeral/derived tables', () => {
    for (const name of [
      'PackingLock',
      'OrderEditLock',
      'TrackingOutbox',
      'TrackingDispatch',
      'CourierReportCache',
      'AnalyticsDailyRollup',
      'CourierAuthToken',
      'VerificationToken',
    ]) {
      expect(classifyTable(name)).toBe('clear');
    }
  });

  it('exports ordinary tenant tables', () => {
    expect(classifyTable('Order')).toBe('export');
    expect(classifyTable('Product')).toBe('export');
  });
});

describe('secret redaction', () => {
  it('names the designed secret columns per table', () => {
    expect(
      secretColumnsFor('CourierCredentials', [
        col('apiKey'),
        col('secretKey'),
        col('password'),
        col('clientSecret'),
        col('webhookSecret'),
        col('pathaoIntegrationSecret'),
        col('credentials'),
        col('courier'),
      ]),
    ).toEqual([
      'apiKey',
      'secretKey',
      'password',
      'clientSecret',
      'webhookSecret',
      'pathaoIntegrationSecret',
      'credentials',
    ]);
    expect(secretColumnsFor('Order', [col('viewToken'), col('id')])).toEqual([
      'viewToken',
    ]);
  });

  it('redacts future *Enc columns on credential tables by suffix', () => {
    expect(
      secretColumnsFor('CourierCredentialSet', [
        col('credentialsEnc'),
        col('newProviderTokenEnc'),
        col('label'),
      ]),
    ).toEqual(['credentialsEnc', 'newProviderTokenEnc']);
  });

  it('exports nullable secrets as NULL and NOT NULL unique secrets as per-row sentinels', () => {
    const t = table(
      'ProductFeedConfig',
      [col('secureToken', { notNull: true, unique: true }), col('platform')],
      { secretColumns: ['secureToken'] },
    );
    const expr = exportExpression(
      t,
      t.columns.find((c) => c.name === 'secureToken')!,
    );
    expect(expr).toContain('ecobak-redacted:');
    expect(expr).toContain('md5(');

    const nullable = table('Order', [col('viewToken')], {
      secretColumns: ['viewToken'],
    });
    expect(
      exportExpression(nullable, nullable.columns.find((c) => c.name === 'viewToken')!),
    ).toBe('NULL::text AS "viewToken"');

    const notNull = table(
      'AuthSettings',
      [col('clientSecret', { notNull: true })],
      { secretColumns: ['clientSecret'] },
    );
    expect(
      exportExpression(notNull, notNull.columns.find((c) => c.name === 'clientSecret')!),
    ).toBe(`''::text AS "clientSecret"`);
  });

  it('export COPY is tenant-predicated', () => {
    const sql = exportCopySql(table('Order', []), TENANT);
    expect(sql).toContain(`WHERE tenant_id = '${TENANT}'::uuid`);
    expect(sql).toContain('TO STDOUT');
  });
});

describe('restore row validation (cross-tenant / secret injection)', () => {
  const t = table('CourierCredentials', [col('apiKey'), col('courier')], {
    secretColumns: ['apiKey'],
  });

  it('accepts own-tenant rows with redacted secrets', () => {
    expect(() =>
      validateCopyLine(`${TENANT}\tid1\t\\N\tsteadfast`, {
        table: t,
        tenantId: TENANT,
      }),
    ).not.toThrow();
  });

  it('rejects a row from another tenant', () => {
    expect(() =>
      validateCopyLine(`${OTHER}\tid1\t\\N\tsteadfast`, {
        table: t,
        tenantId: TENANT,
      }),
    ).toThrow(/different tenant/);
  });

  it('rejects non-redacted secret values', () => {
    expect(() =>
      validateCopyLine(`${TENANT}\tid1\treal-api-key\tsteadfast`, {
        table: t,
        tenantId: TENANT,
      }),
    ).toThrow(/non-redacted secret/);
  });

  it('rejects wrong field counts', () => {
    expect(() =>
      validateCopyLine(`${TENANT}\tid1`, { table: t, tenantId: TENANT }),
    ).toThrow(/fields/);
  });
});

describe('topoSort', () => {
  it('orders parents before children', () => {
    const parent = table('Customer', []);
    const child = table('Order', [col('customerId')], {
      foreignKeys: [
        {
          name: 'fk1',
          columns: ['customerId'],
          refTable: 'Customer',
          refColumns: ['id'],
          nullable: true,
        },
      ],
    });
    const { ordered } = topoSort([child, parent]);
    expect(ordered.map((t) => t.name)).toEqual(['Customer', 'Order']);
  });

  it('defers nullable self-references and cycles', () => {
    const category = table('Category', [col('parentId')], {
      foreignKeys: [
        {
          name: 'fk_self',
          columns: ['parentId'],
          refTable: 'Category',
          refColumns: ['id'],
          nullable: true,
        },
      ],
    });
    const a = table('A', [col('bId')], {
      foreignKeys: [
        { name: 'fk_a', columns: ['bId'], refTable: 'B', refColumns: ['id'], nullable: true },
      ],
    });
    const b = table('B', [col('aId', { notNull: true })], {
      foreignKeys: [
        { name: 'fk_b', columns: ['aId'], refTable: 'A', refColumns: ['id'], nullable: false },
      ],
    });
    const { ordered, deferredEdges } = topoSort([category, a, b]);
    expect(ordered).toHaveLength(3);
    expect(deferredEdges.map((e) => e.fk.name).sort()).toEqual([
      'fk_a',
      'fk_self',
    ]);
  });

  it('fails closed on a non-nullable cycle', () => {
    const a = table('A', [col('bId', { notNull: true })], {
      foreignKeys: [
        { name: 'fk_a', columns: ['bId'], refTable: 'B', refColumns: ['id'], nullable: false },
      ],
    });
    const b = table('B', [col('aId', { notNull: true })], {
      foreignKeys: [
        { name: 'fk_b', columns: ['aId'], refTable: 'A', refColumns: ['id'], nullable: false },
      ],
    });
    expect(() => topoSort([a, b])).toThrow(/non-nullable FK cycle/);
  });
});

describe('neutraliseStatements', () => {
  it('only emits statements for present tables/columns', () => {
    const catalog: any = {
      exportTables: [
        table('CourierWebhookEvent', [col('status')]),
        table('Order', []),
      ],
      preserveTables: [],
      clearTables: [],
      deferredEdges: [],
      fingerprint: 'x',
    };
    const statements = neutraliseStatements(catalog);
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain('CourierWebhookEvent');
    expect(statements[0]).toContain("'DEAD'");
  });
});
