import {
  ForbiddenException,
  Global,
  Module,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { CampaignsModule } from '../campaigns.module';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { EmailQueueModule } from '../../queue/email-queue/email-queue.module';
import { EmailQueueService } from '../../queue/email-queue/email-queue.service';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CampaignsService } from '../campaigns.service';
import {
  mapCampaignDetailRow,
  mapCampaignListRow,
  mapEmailTemplateRow,
} from '../campaigns-drizzle.repository';

/**
 * Dual-path read tests (packet5, coupons pattern). Selection goes
 * through the closure-flag system only ('campaigns.reads'); these
 * tests build a real ClosureFlagsService from env objects so the
 * matrix below is the production selection logic, not a stub of it.
 *
 * Scope under test: ONLY the pure admin reads (findAllTemplates/
 * findTemplate/findAll/findOne) flip. Template/campaign
 * create/update/remove and sendCampaign/sendTest stay on Prisma
 * even with the closure enabled — including their internal
 * existence/content reads — asserted below.
 *
 * 'campaigns.reads' is NOT in the shipped registry yet — its
 * registry entry and env pass-throughs land in the integration
 * packet, which this batch must not touch. Every test therefore
 * passes an injected registry containing the key (enabled and
 * default-off alike); there is deliberately no
 * real-shipped-registry test, because until registration the flag
 * service treats the key as unknown (fail-to-Prisma in production,
 * throw in dev/test) and such a test would have to be deleted at
 * integration. Fakes only for Prisma/DatabaseService/EmailQueue:
 * these prove flag selection, SQL/parameter shape, JSONB
 * passthrough and row shape logic — they are NOT
 * golden/equivalence proof against a real DB (DEC-22), which must
 * pass on staging before the flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

/** Raw tx.query EmailTemplate row: variables is parsed JSONB. */
const rawTemplateRow = {
  tenantId: TENANT_ID,
  id: 'template-1',
  name: 'Eid Offer',
  subject: 'Eid Mubarak {{name}}',
  body: '<p>Hello {{name}}</p>',
  variables: ['name', 'email'],
  isActive: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};

/** Exact Prisma shape: scalars in model order. */
const expectedTemplateRow = { ...rawTemplateRow };

/** Raw joined findAll row: template { id, name } include aliases. */
const rawCampaignListRow = {
  tenantId: TENANT_ID,
  id: 'campaign-1',
  name: 'Eid Blast',
  subject: 'Eid Mubarak',
  templateId: 'template-1',
  content: null,
  recipients: [{ email: 'a@example.com', name: 'A' }],
  segmentFilter: { tag: 'vip' },
  scheduledAt: new Date('2026-12-20T09:00:00.000Z'),
  sentAt: null,
  status: 'scheduled',
  totalSent: 0,
  totalFailed: 0,
  createdBy: 'user-1',
  createdAt: new Date('2026-12-03T10:00:00.000Z'),
  updatedAt: new Date('2026-12-04T11:30:00.000Z'),
  templateRowId: 'template-1',
  templateName: 'Eid Offer',
};

const expectedCampaignListRow = {
  tenantId: TENANT_ID,
  id: 'campaign-1',
  name: 'Eid Blast',
  subject: 'Eid Mubarak',
  templateId: 'template-1',
  content: null,
  recipients: [{ email: 'a@example.com', name: 'A' }],
  segmentFilter: { tag: 'vip' },
  scheduledAt: new Date('2026-12-20T09:00:00.000Z'),
  sentAt: null,
  status: 'scheduled',
  totalSent: 0,
  totalFailed: 0,
  createdBy: 'user-1',
  createdAt: new Date('2026-12-03T10:00:00.000Z'),
  updatedAt: new Date('2026-12-04T11:30:00.000Z'),
  template: { id: 'template-1', name: 'Eid Offer' },
};

/** Raw joined findOne row: full template under `template`-prefixed aliases. */
const rawCampaignDetailRow = {
  ...rawCampaignListRow,
  templateRowId: undefined,
  templateName: undefined,
  templatetenantId: TENANT_ID,
  templateid: 'template-1',
  templatename: 'Eid Offer',
  templatesubject: 'Eid Mubarak {{name}}',
  templatebody: '<p>Hello {{name}}</p>',
  templatevariables: ['name', 'email'],
  templateisActive: true,
  templatecreatedAt: new Date('2026-12-01T10:00:00.000Z'),
  templateupdatedAt: new Date('2026-12-02T11:30:00.000Z'),
};

const expectedCampaignDetailRow = {
  ...expectedCampaignListRow,
  template: expectedTemplateRow,
};

function makePrisma() {
  return {
    emailTemplate: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-template' }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-template' }),
      create: jest.fn().mockResolvedValue({ id: 'prisma-template' }),
      update: jest.fn().mockResolvedValue({ id: 'prisma-template' }),
      delete: jest.fn().mockResolvedValue({ id: 'prisma-template' }),
    },
    emailCampaign: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-campaign' }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-campaign' }),
      count: jest.fn().mockResolvedValue(41),
      create: jest.fn().mockResolvedValue({ id: 'prisma-campaign' }),
      update: jest.fn().mockResolvedValue({ id: 'prisma-campaign' }),
      delete: jest.fn().mockResolvedValue({ id: 'prisma-campaign' }),
    },
  };
}

function makeEmailQueue() {
  return { send: jest.fn().mockResolvedValue(undefined) };
}

/**
 * Fake DatabaseService: records withTenant args, serves canned rows
 * per query call (shifted in order; last response repeats).
 */
function makeDatabase(
  responses: Record<string, unknown>[][] = [[rawTemplateRow]],
) {
  const queue = [...responses];
  const query = jest.fn(async (_text: string, _params?: unknown[]) =>
    queue.length > 1 ? queue.shift()! : queue[0],
  );
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

/** Injected registry containing the key (not yet in the shipped one). */
const REGISTERED = {
  'campaigns.reads': {
    owner: 'drizzle-migration',
    description:
      'Campaigns module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the campaigns Prisma read path at L3.',
  },
  'campaigns.writes': {
    owner: 'drizzle-migration',
    description:
      'campaigns module write closures (packet17-G) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the campaigns Prisma write path at L3.',
  },
  'campaigns.send-claim': {
    owner: 'drizzle-migration',
    description: 'campaigns send claim (packet29-E, off in these tests).',
    expiry: 'Remove with the campaigns Prisma send path at L3.',
  },
};

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}

/** Master on + closure enabled via the DRIZZLE_CLOSURES list. */
function listEnabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'campaigns.reads',
  });
}

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  emailQueue: ReturnType<typeof makeEmailQueue> = makeEmailQueue(),
  database?: unknown,
  flags?: ClosureFlagsService,
): CampaignsService {
  return new CampaignsService(
    prisma as never,
    emailQueue as never,
    database as never,
    flags,
  );
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('Row mapping (exact Prisma shape)', () => {
  it('mapEmailTemplateRow: key order, JSONB passthrough, dates', () => {
    const mapped = mapEmailTemplateRow({ ...rawTemplateRow });
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'name',
      'subject',
      'body',
      'variables',
      'isActive',
      'createdAt',
      'updatedAt',
    ]);
    expect(mapped).toEqual(expectedTemplateRow);
    // JSONB passed through untouched — same parsed value pg gave us.
    expect(mapped.variables).toBe(rawTemplateRow.variables);
    expect(mapped.createdAt).toBeInstanceOf(Date);
  });

  it('mapEmailTemplateRow: stored NULL variables stays null, never defaulted', () => {
    const mapped = mapEmailTemplateRow({ ...rawTemplateRow, variables: null });
    expect(mapped.variables).toBeNull();
  });

  it('mapCampaignListRow: scalars in model order, template { id, name } last', () => {
    const mapped = mapCampaignListRow({ ...rawCampaignListRow });
    expect(mapped).toEqual(expectedCampaignListRow);
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'name',
      'subject',
      'templateId',
      'content',
      'recipients',
      'segmentFilter',
      'scheduledAt',
      'sentAt',
      'status',
      'totalSent',
      'totalFailed',
      'createdBy',
      'createdAt',
      'updatedAt',
      'template',
    ]);
    expect(Object.keys(mapped.template!)).toEqual(['id', 'name']);
    // JSONB passthrough, enum label as-is, nullable dates stay null.
    expect(mapped.recipients).toBe(rawCampaignListRow.recipients);
    expect(mapped.segmentFilter).toBe(rawCampaignListRow.segmentFilter);
    expect(mapped.status).toBe('scheduled');
    expect(mapped.sentAt).toBeNull();
    expect(mapped.scheduledAt).toBeInstanceOf(Date);
  });

  it('mapCampaignListRow: no/RLS-invisible template maps to null, never leaks', () => {
    const mapped = mapCampaignListRow({
      ...rawCampaignListRow,
      templateId: null,
      recipients: null,
      segmentFilter: null,
      templateRowId: null,
      templateName: null,
    });
    expect(mapped.template).toBeNull();
    expect(mapped.templateId).toBeNull();
    expect(mapped.recipients).toBeNull();
    expect(mapped.segmentFilter).toBeNull();
  });

  it('mapCampaignDetailRow: full nested template in model order', () => {
    const mapped = mapCampaignDetailRow({ ...rawCampaignDetailRow });
    expect(mapped).toEqual(expectedCampaignDetailRow);
    expect(Object.keys(mapped.template!)).toEqual([
      'tenantId',
      'id',
      'name',
      'subject',
      'body',
      'variables',
      'isActive',
      'createdAt',
      'updatedAt',
    ]);
  });

  it('mapCampaignDetailRow: no/RLS-invisible template maps to null', () => {
    const mapped = mapCampaignDetailRow({
      ...rawCampaignDetailRow,
      templateId: null,
      templatetenantId: null,
      templateid: null,
      templatename: null,
      templatesubject: null,
      templatebody: null,
      templatevariables: null,
      templateisActive: null,
      templatecreatedAt: null,
      templateupdatedAt: null,
    });
    expect(mapped.template).toBeNull();
  });
});

describe('CampaignsService closure-flag read selection', () => {
  it('default off: all four reads stay on Prisma with exact args, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      makeEmailQueue(),
      database,
      makeFlags({}),
    );

    await expect(service.findAllTemplates()).resolves.toEqual([
      { id: 'prisma-template' },
    ]);
    expect(prisma.emailTemplate.findMany).toHaveBeenCalledWith({
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    await expect(service.findTemplate('template-1')).resolves.toEqual({
      id: 'prisma-template',
    });
    expect(prisma.emailTemplate.findFirst).toHaveBeenCalledWith({
      where: { id: 'template-1' },
    });
    await expect(service.findAll(2, 20, 'sent')).resolves.toEqual({
      data: [{ id: 'prisma-campaign' }],
      meta: { total: 41, page: 2, perPage: 20, totalPages: 3 },
    });
    expect(prisma.emailCampaign.findMany).toHaveBeenCalledWith({
      where: { status: 'sent' },
      skip: 20,
      take: 20,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: { template: { select: { id: true, name: true } } },
    });
    expect(prisma.emailCampaign.count).toHaveBeenCalledWith({
      where: { status: 'sent' },
    });
    await expect(service.findOne('campaign-1')).resolves.toEqual({
      id: 'prisma-campaign',
    });
    expect(prisma.emailCampaign.findFirst).toHaveBeenCalledWith({
      where: { id: 'campaign-1' },
      include: { template: true },
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags unwired: Prisma path (fail-to-Prisma), database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, makeEmailQueue(), database);
    await expect(service.findOne('campaign-1')).resolves.toEqual({
      id: 'prisma-campaign',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags and DatabaseService unwired: Prisma path still works', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma);
    await expect(service.findTemplate('template-1')).resolves.toEqual({
      id: 'prisma-template',
    });
  });

  it('master off: list entry and override alone never enable Drizzle', async () => {
    for (const env of [
      { DRIZZLE_CLOSURES: 'campaigns.reads' },
      { DRIZZLE_CLOSURE_CAMPAIGNS_READS: 'true' },
    ]) {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase();
      const service = makeService(
        prisma,
        makeEmailQueue(),
        database,
        makeFlags(env),
      );
      await expect(
        inTenant(() => service.findOne('campaign-1')),
      ).resolves.toEqual({ id: 'prisma-campaign' });
      expect(withTenant).not.toHaveBeenCalled();
    }
  });

  it('list enable: findAllTemplates runs tenant-scoped pure SQL, bare array shape unchanged', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([[rawTemplateRow]]);
    const service = makeService(
      prisma,
      makeEmailQueue(),
      database,
      listEnabledFlags(),
    );

    const result = await inTenant(() => service.findAllTemplates());

    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "EmailTemplate" t');
    expect(sql).toContain('t.tenant_id AS "tenantId"');
    expect(sql).toContain(`(t."createdAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain(`(t."updatedAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('WHERE t.tenant_id = $1');
    expect(sql).toContain('ORDER BY t."createdAt" DESC, t.id DESC');
    expect(sql).not.toContain('LIMIT');
    expect(params).toEqual([TENANT_ID]);

    expect(result).toEqual([expectedTemplateRow]);
    expect(prisma.emailTemplate.findMany).not.toHaveBeenCalled();
  });

  it('override true (no list entry): findTemplate returns the mapped row, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[rawTemplateRow]]);
    const service = makeService(
      prisma,
      makeEmailQueue(),
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURE_CAMPAIGNS_READS: 'true',
      }),
    );

    const result = await inTenant(() => service.findTemplate('template-1'));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "EmailTemplate" t');
    expect(sql).toContain('WHERE t.tenant_id = $1 AND t.id = $2 LIMIT 1');
    expect(params).toEqual([TENANT_ID, 'template-1']);
    expect(result).toEqual(expectedTemplateRow);
    expect(prisma.emailTemplate.findFirst).not.toHaveBeenCalled();
  });

  it('override false beats list entry: Prisma path (rollback lever)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      makeEmailQueue(),
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'campaigns.reads',
        DRIZZLE_CLOSURE_CAMPAIGNS_READS: 'false',
      }),
    );
    await expect(
      inTenant(() => service.findOne('campaign-1')),
    ).resolves.toEqual({ id: 'prisma-campaign' });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort match: listed tenant reads via Drizzle; mismatch/no-context stays Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([[rawCampaignDetailRow]]);
    const matched = makeService(
      prisma,
      makeEmailQueue(),
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'campaigns.reads',
        DRIZZLE_CLOSURE_CAMPAIGNS_READS_TENANTS: `${OTHER_TENANT_ID},${TENANT_ID}`,
      }),
    );
    await expect(
      inTenant(() => matched.findOne('campaign-1')),
    ).resolves.toEqual(expectedCampaignDetailRow);
    expect(withTenant).toHaveBeenCalledTimes(1);

    const mismatched = makeService(
      prisma,
      makeEmailQueue(),
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'campaigns.reads',
        DRIZZLE_CLOSURE_CAMPAIGNS_READS_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await expect(
      inTenant(() => mismatched.findOne('campaign-1')),
    ).resolves.toEqual({ id: 'prisma-campaign' });

    const noContext = makeService(
      prisma,
      makeEmailQueue(),
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'campaigns.reads',
        DRIZZLE_CLOSURE_CAMPAIGNS_READS_TENANTS: TENANT_ID,
      }),
    );
    await expect(noContext.findOne('campaign-1')).resolves.toEqual({
      id: 'prisma-campaign',
    });
    expect(withTenant).toHaveBeenCalledTimes(1);
  });

  it('list enable: findAll paginates + status filter in one tx, exact data/meta', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [rawCampaignListRow],
      [{ total: '41' }],
    ]);
    const service = makeService(
      prisma,
      makeEmailQueue(),
      database,
      listEnabledFlags(),
    );

    const result = await inTenant(() => service.findAll(2, 20, 'scheduled'));

    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(2);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "EmailCampaign" c');
    expect(sql).toContain('c.tenant_id AS "tenantId"');
    expect(sql).toContain(`(c."scheduledAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain(`(c."sentAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain(`(c."createdAt" AT TIME ZONE 'UTC')`);
    // Template { id, name } include: tenant predicate inside the join.
    expect(sql).toContain('LEFT JOIN "EmailTemplate" t');
    expect(sql).toContain('ON t.tenant_id = $1 AND t.id = c."templateId"');
    expect(sql).toContain('t.id AS "templateRowId"');
    expect(sql).toContain('t.name AS "templateName"');
    expect(sql).toContain(
      'WHERE c.tenant_id = $1 AND c.status = $2::"CampaignStatus"',
    );
    expect(sql).toContain('ORDER BY c."createdAt" DESC, c.id DESC');
    expect(sql).toContain('LIMIT $3 OFFSET $4');
    expect(params).toEqual([TENANT_ID, 'scheduled', 20, 20]);

    const [countSql, countParams] = query.mock.calls[1];
    expect(countSql).toContain(
      'SELECT count(*)::text AS total FROM "EmailCampaign" c',
    );
    expect(countSql).toContain(
      'WHERE c.tenant_id = $1 AND c.status = $2::"CampaignStatus"',
    );
    expect(countParams).toEqual([TENANT_ID, 'scheduled']);

    expect(result).toEqual({
      data: [expectedCampaignListRow],
      meta: { total: 41, page: 2, perPage: 20, totalPages: 3 },
    });
    expect(prisma.emailCampaign.findMany).not.toHaveBeenCalled();
    expect(prisma.emailCampaign.count).not.toHaveBeenCalled();
  });

  it('list enable: findAll without status binds tenant/limit/offset only, perPage clamp identical', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[], [{ total: '0' }]]);
    const service = makeService(
      prisma,
      makeEmailQueue(),
      database,
      listEnabledFlags(),
    );

    const result = await inTenant(() => service.findAll(1, 500));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE c.tenant_id = $1 ORDER BY');
    expect(sql).toContain('LIMIT $2 OFFSET $3');
    expect(sql).not.toContain('CampaignStatus');
    expect(params).toEqual([TENANT_ID, 100, 0]);
    const [countSql, countParams] = query.mock.calls[1];
    expect(countSql).toContain('WHERE c.tenant_id = $1');
    expect(countSql).not.toContain('CampaignStatus');
    expect(countParams).toEqual([TENANT_ID]);
    expect(result).toEqual({
      data: [],
      meta: { total: 0, page: 1, perPage: 100, totalPages: 0 },
    });
  });

  it('list enable: findOne returns campaign + full template, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[rawCampaignDetailRow]]);
    const service = makeService(
      prisma,
      makeEmailQueue(),
      database,
      listEnabledFlags(),
    );

    const result = await inTenant(() => service.findOne('campaign-1'));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "EmailCampaign" c');
    expect(sql).toContain('LEFT JOIN "EmailTemplate" t');
    expect(sql).toContain('ON t.tenant_id = $1 AND t.id = c."templateId"');
    expect(sql).toContain('t.tenant_id AS "templatetenantId"');
    expect(sql).toContain(`(t."createdAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1');
    expect(params).toEqual([TENANT_ID, 'campaign-1']);
    expect(result).toEqual(expectedCampaignDetailRow);
    expect(prisma.emailCampaign.findFirst).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = makeService(
      prisma,
      makeEmailQueue(),
      undefined,
      listEnabledFlags(),
    );
    await expect(inTenant(() => service.findAllTemplates())).rejects.toThrow(
      /not wired into CampaignsModule/,
    );
    await expect(
      inTenant(() => service.findTemplate('template-1')),
    ).rejects.toThrow(/not wired into CampaignsModule/);
    await expect(inTenant(() => service.findAll())).rejects.toThrow(
      /not wired into CampaignsModule/,
    );
    await expect(inTenant(() => service.findOne('campaign-1'))).rejects.toThrow(
      /not wired into CampaignsModule/,
    );
    expect(prisma.emailTemplate.findMany).not.toHaveBeenCalled();
    expect(prisma.emailTemplate.findFirst).not.toHaveBeenCalled();
    expect(prisma.emailCampaign.findMany).not.toHaveBeenCalled();
    expect(prisma.emailCampaign.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: findTemplate/findOne missing row throw the identical 404s', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([[]]);
    const service = makeService(
      prisma,
      makeEmailQueue(),
      database,
      listEnabledFlags(),
    );

    await expect(
      inTenant(() => service.findTemplate('nope')),
    ).rejects.toThrow(NotFoundException);
    await expect(
      inTenant(() => service.findTemplate('nope')),
    ).rejects.toThrow('Template not found');
    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      NotFoundException,
    );
    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      'Campaign not found',
    );
    expect(prisma.emailTemplate.findFirst).not.toHaveBeenCalled();
    expect(prisma.emailCampaign.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom) };
    const service = makeService(
      prisma,
      makeEmailQueue(),
      database,
      listEnabledFlags(),
    );

    await expect(inTenant(() => service.findAllTemplates())).rejects.toBe(boom);
    await expect(
      inTenant(() => service.findTemplate('template-1')),
    ).rejects.toBe(boom);
    await expect(inTenant(() => service.findAll())).rejects.toBe(boom);
    await expect(inTenant(() => service.findOne('campaign-1'))).rejects.toBe(
      boom,
    );
    expect(prisma.emailTemplate.findMany).not.toHaveBeenCalled();
    expect(prisma.emailCampaign.findMany).not.toHaveBeenCalled();
  });

  it('enabled without tenant context: fails before any query', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      makeEmailQueue(),
      database,
      listEnabledFlags(),
    );

    const err = await service.findAllTemplates().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'TENANT_CONTEXT_REQUIRED',
      message: 'Tenant context is required',
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.emailTemplate.findMany).not.toHaveBeenCalled();
  });

  it('enabled: template/campaign create/update/remove stay on Prisma (writes never flip)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([[rawTemplateRow]]);
    const service = makeService(
      prisma,
      makeEmailQueue(),
      database,
      listEnabledFlags(),
    );

    await inTenant(() =>
      service.createTemplate({
        name: 'New',
        subject: 'Hi',
        body: '<p>Hi</p>',
      } as never),
    );
    expect(prisma.emailTemplate.create).toHaveBeenCalledTimes(1);

    // update/remove existence reads are Prisma too, not the closure.
    await inTenant(() =>
      service.updateTemplate('template-1', { name: 'Renamed' } as never),
    );
    expect(prisma.emailTemplate.findFirst).toHaveBeenCalledWith({
      where: { id: 'template-1' },
    });
    expect(prisma.emailTemplate.update).toHaveBeenCalledTimes(1);

    await inTenant(() => service.removeTemplate('template-1'));
    expect(prisma.emailTemplate.delete).toHaveBeenCalledWith({
      where: { id: 'template-1' },
    });

    await inTenant(() =>
      service.create({
        name: 'Blast',
        subject: 'Hi',
        templateId: 'template-1',
      } as never),
    );
    expect(prisma.emailCampaign.create).toHaveBeenCalledTimes(1);

    prisma.emailCampaign.findFirst.mockResolvedValue({
      id: 'campaign-1',
      status: 'draft',
    });
    await inTenant(() =>
      service.update('campaign-1', { name: 'Renamed' } as never),
    );
    expect(prisma.emailCampaign.findFirst).toHaveBeenCalledWith({
      where: { id: 'campaign-1' },
      include: { template: true },
    });
    expect(prisma.emailCampaign.update).toHaveBeenCalledTimes(1);

    await inTenant(() => service.remove('campaign-1'));
    expect(prisma.emailCampaign.delete).toHaveBeenCalledWith({
      where: { id: 'campaign-1' },
    });

    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: sendCampaign/sendTest stay on Prisma + queue (send never flips)', async () => {
    const prisma = makePrisma();
    const emailQueue = makeEmailQueue();
    const campaign = {
      id: 'campaign-1',
      status: 'draft',
      subject: 'Eid Mubarak',
      content: null,
      templateId: 'template-1',
      recipients: [{ email: 'a@example.com', name: 'A' }],
    };
    prisma.emailCampaign.findFirst.mockResolvedValue(campaign);
    prisma.emailTemplate.findFirst.mockResolvedValue({
      id: 'template-1',
      subject: 'Template subject',
      body: '<p>Hello {{name}} {{email}}</p>',
    });
    prisma.emailCampaign.update.mockResolvedValue({
      ...campaign,
      status: 'sent',
      totalSent: 1,
      totalFailed: 0,
    });
    const { database, withTenant } = makeDatabase([[rawCampaignDetailRow]]);
    const service = makeService(
      prisma,
      emailQueue,
      database,
      listEnabledFlags(),
    );

    const sent = await inTenant(() => service.sendCampaign('campaign-1'));
    expect(sent).toMatchObject({ status: 'sent', totalSent: 1 });
    // Campaign + template content reads went through Prisma.
    expect(prisma.emailCampaign.findFirst).toHaveBeenCalledWith({
      where: { id: 'campaign-1' },
      include: { template: true },
    });
    expect(prisma.emailTemplate.findFirst).toHaveBeenCalledWith({
      where: { id: 'template-1' },
    });
    expect(emailQueue.send).toHaveBeenCalledWith({
      to: 'a@example.com',
      subject: 'Eid Mubarak',
      context: { html: '<p>Hello A a@example.com</p>' },
    });
    // Status flip + final totals are Prisma writes.
    expect(prisma.emailCampaign.update).toHaveBeenCalledWith({
      where: { id: 'campaign-1' },
      data: { status: 'sending' },
    });
    expect(prisma.emailCampaign.update).toHaveBeenLastCalledWith({
      where: { id: 'campaign-1' },
      data: expect.objectContaining({
        status: 'sent',
        totalSent: 1,
        totalFailed: 0,
      }),
    });

    await expect(
      inTenant(() => service.sendTest('campaign-1', 'boss@example.com')),
    ).resolves.toEqual({ message: 'Test email sent to boss@example.com' });
    expect(emailQueue.send).toHaveBeenLastCalledWith({
      to: 'boss@example.com',
      subject: '[TEST] Eid Mubarak',
      context: { html: '<p>Hello Test User boss@example.com</p>' },
    });

    expect(withTenant).not.toHaveBeenCalled();
  });

  describe('module wiring', () => {
    const savedEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...savedEnv };
    });

    function prismaStubModule(prisma: ReturnType<typeof makePrisma>) {
      // PrismaModule is @Global in the real app; mirror that here.
      @Global()
      @Module({
        providers: [{ provide: PrismaService, useValue: prisma }],
        exports: [PrismaService],
      })
      class PrismaStubModule {}
      return PrismaStubModule;
    }

    function emailQueueStubModule() {
      // The real EmailQueueModule registers a BullMQ queue (Redis);
      // swap the whole module for a stub exporting the same token.
      @Module({
        providers: [{ provide: EmailQueueService, useValue: makeEmailQueue() }],
        exports: [EmailQueueService],
      })
      class EmailQueueStubModule {}
      return EmailQueueStubModule;
    }

    it('flag-off boot needs no DB URL and reads via Prisma', async () => {
      delete process.env.DATABASE_URL;
      delete process.env.TENANT_DATABASE_URL;
      delete process.env.DRIZZLE_DATABASE_ENABLED;
      delete process.env.DRIZZLE_CLOSURES;
      delete process.env.DRIZZLE_CLOSURE_CAMPAIGNS_READS;
      const prisma = makePrisma();
      // Flags overridden with the injected registry: 'campaigns.reads'
      // is not in the shipped registry until the integration packet,
      // so the real provider would (correctly) throw on the unknown
      // key in test env. Everything else is the real module wiring.
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), CampaignsModule],
      })
        .overrideModule(EmailQueueModule)
        .useModule(emailQueueStubModule())
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(makeFlags({}))
        .compile();
      try {
        const service = moduleRef.get(CampaignsService);
        await expect(service.findOne('campaign-1')).resolves.toEqual({
          id: 'prisma-campaign',
        });
        expect(prisma.emailCampaign.findFirst).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });

    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase([[rawCampaignDetailRow]]);
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), CampaignsModule],
      })
        .overrideModule(EmailQueueModule)
        .useModule(emailQueueStubModule())
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(CampaignsService);
        await expect(
          inTenant(() => service.findOne('campaign-1')),
        ).resolves.toEqual(expectedCampaignDetailRow);
        expect(withTenant).toHaveBeenCalledTimes(1);
        expect(prisma.emailCampaign.findFirst).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
