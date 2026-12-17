import {
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CampaignsService } from '../campaigns.service';

/**
 * Dual-path write tests (packet17-G, 'campaigns.writes').
 * Fakes only: NOT golden proof (DEC-22; packet17g golden).
 * sendCampaign/sendTest stay pinned Prisma even with writes on.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const template = {
  tenantId: TENANT_ID,
  id: 'tpl-1',
  name: 'Welcome',
  subject: 'Hi',
  body: '<p>hi</p>',
  variables: [],
  isActive: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};
const campaign = {
  tenantId: TENANT_ID,
  id: 'cmp-1',
  name: 'Eid',
  subject: 'Sale',
  templateId: 'tpl-1',
  content: null,
  recipients: [{ email: 'a@b.c' }],
  segmentFilter: {},
  scheduledAt: null,
  sentAt: null,
  status: 'draft',
  totalSent: 0,
  totalFailed: 0,
  createdBy: null,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};
const REGISTRY = Object.fromEntries(
  ['campaigns.reads', 'campaigns.writes', 'campaigns.send-claim'].map((k) => [
    k,
    { owner: 'drizzle-migration', description: 'test', expiry: 'test' },
  ]),
);
const makeFlags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY,
    auditLog: () => {},
    warnLog: () => {},
  });
const writesOn = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'campaigns.writes',
  });
type Handler = (t: string, p?: unknown[]) => Record<string, unknown>[];
function makeDb(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: any, opts?: unknown) => {
    options.push(opts);
    return fn({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
function makePrisma() {
  return {
    emailTemplate: {
      create: jest.fn().mockResolvedValue(template),
      findFirst: jest.fn().mockResolvedValue(template),
      update: jest.fn().mockResolvedValue(template),
      delete: jest.fn().mockResolvedValue(template),
    },
    emailCampaign: {
      create: jest.fn().mockResolvedValue(campaign),
      findFirst: jest
        .fn()
        .mockResolvedValue({ ...campaign, template }),
      update: jest.fn().mockResolvedValue(campaign),
      delete: jest.fn().mockResolvedValue(campaign),
    },
  };
}
const emailQueue = { send: jest.fn().mockResolvedValue(undefined) };
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
const svc = (prisma: any, db: any, flags: any) =>
  new CampaignsService(prisma, emailQueue as never, db, flags);
const happy: Handler = (text) =>
  text.includes('SELECT t.id')
    ? [{ id: 'tpl-1' }]
    : text.includes('SELECT c.id')
      ? [{ id: 'cmp-1' }]
      : text.includes('SELECT c.status')
        ? [{ status: 'draft' }]
        : text.includes('"EmailTemplate"')
          ? [template]
          : [campaign];

describe('campaigns.writes selection', () => {
  it('default off: template/campaign CRUD stays Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDb(happy);
    const s = svc(prisma, database, makeFlags({}));
    await inTenant(() =>
      s.createTemplate({ name: 'Welcome', subject: 'Hi', body: 'x' }),
    );
    await inTenant(() => s.create({ name: 'Eid', subject: 'Sale' }));
    await inTenant(() => s.remove('cmp-1'));
    expect(prisma.emailTemplate.create).toHaveBeenCalledTimes(1);
    expect(prisma.emailCampaign.create).toHaveBeenCalledTimes(1);
    expect(prisma.emailCampaign.delete).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: template create/update/remove, name race -> P2002', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDb(happy);
    const s = svc(prisma, database, writesOn());
    await expect(
      inTenant(() =>
        s.createTemplate({ name: 'Welcome', subject: 'Hi', body: 'x' }),
      ),
    ).resolves.toEqual(template);
    expect(options[0]).toEqual({
      accessMode: 'read-write',
      operationClass: 'write',
    });
    expect(calls[0].params?.[0]).toBe(TENANT_ID);
    await inTenant(() => s.updateTemplate('tpl-1', { subject: 'Yo' }));
    const upd = calls.find((c) => c.text.startsWith('UPDATE "EmailTemplate"'));
    expect(upd?.text).toContain('subject = $3');
    expect(upd?.text).toContain('WHERE t.tenant_id = $1 AND t.id = $2');
    await inTenant(() => s.removeTemplate('tpl-1'));
    expect(prisma.emailTemplate.create).not.toHaveBeenCalled();

    const dup = makeDb(() => {
      throw Object.assign(new Error('dup'), { code: '23505' });
    });
    const s2 = svc(makePrisma(), dup.database, writesOn());
    await expect(
      inTenant(() =>
        s2.createTemplate({ name: 'Welcome', subject: 'Hi', body: 'x' }),
      ),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('enabled: campaign create folds template check, defaults draft/0', async () => {
    const { database, calls } = makeDb(happy);
    const s = svc(makePrisma(), database, writesOn());
    await expect(
      inTenant(() =>
        s.create({ name: 'Eid', subject: 'Sale', templateId: 'tpl-1' }),
      ),
    ).resolves.toEqual(campaign);
    expect(calls[0].text).toContain('FROM "EmailTemplate" t');
    expect(calls[0].params).toEqual([TENANT_ID, 'tpl-1']);
    expect(calls[1].text).toContain("'draft'");
    expect(calls[1].params?.[0]).toBe(TENANT_ID);

    const noTpl = makeDb(() => []);
    const s2 = svc(makePrisma(), noTpl.database, writesOn());
    await expect(
      inTenant(() => s2.create({ name: 'Eid', subject: 'S', templateId: 'x' })),
    ).rejects.toThrow(new NotFoundException('Template not found'));
  });

  it('enabled: campaign update/remove guards (404, draft-only)', async () => {
    const { database, calls } = makeDb(happy);
    const s = svc(makePrisma(), database, writesOn());
    await inTenant(() =>
      s.update('cmp-1', { recipients: [{ email: 'x@y.z' }] }),
    );
    const upd = calls.find((c) => c.text.startsWith('UPDATE "EmailCampaign"'));
    expect(upd?.text).toContain('recipients = $3::jsonb');
    await inTenant(() => s.remove('cmp-1'));

    const sent = makeDb(() => [{ status: 'sent' }]);
    const s2 = svc(makePrisma(), sent.database, writesOn());
    await expect(inTenant(() => s2.remove('cmp-1'))).rejects.toBeInstanceOf(
      BadRequestException,
    );
    const missing = makeDb(() => []);
    const s3 = svc(makePrisma(), missing.database, writesOn());
    await expect(inTenant(() => s3.update('nope', {}))).rejects.toThrow(
      'Campaign not found',
    );
  });

  it('sendCampaign/sendTest pinned Prisma even with writes on', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDb(happy);
    const s = svc(prisma, database, writesOn());
    await inTenant(() => s.sendTest('cmp-1', 'a@b.c'));
    expect(prisma.emailCampaign.findFirst).toHaveBeenCalled();
    expect(emailQueue.send).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but unwired: throws, no Prisma fallback', async () => {
    const prisma = makePrisma();
    const s = svc(prisma, undefined, writesOn());
    await expect(
      inTenant(() => s.create({ name: 'Eid', subject: 'Sale' })),
    ).rejects.toThrow('campaigns.writes');
    expect(prisma.emailCampaign.create).not.toHaveBeenCalled();
  });
});
