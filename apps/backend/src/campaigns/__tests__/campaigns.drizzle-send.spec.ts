import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CampaignsService } from '../campaigns.service';

/**
 * Packet30-D: enabled-path spec for packet29-E
 * 'campaigns.send-claim' (previously only flag-off pinning).
 * Fakes only — golden embedded PG proves the double-send
 * race (DEC-22). Queue enqueue stays outside any tx.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const D = new Date('2026-12-01T10:00:00.000Z');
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
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'campaigns.send-claim',
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const CAMPAIGN_ROW = {
  tenantId: TENANT_ID,
  id: 'cmp-1',
  name: 'Eid',
  subject: 'Sale',
  templateId: 'tpl-1',
  content: null,
  recipients: [{ email: 'a@b.c', name: 'A' }],
  segmentFilter: {},
  scheduledAt: null,
  sentAt: null,
  status: 'draft',
  totalSent: 0,
  totalFailed: 0,
  createdBy: null,
  createdAt: D,
  updatedAt: D,
};

type Handler = (t: string, p?: unknown[]) => Record<string, unknown>[];
function makeService(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: any, _opts?: unknown) =>
    fn({ query }),
  );
  const prisma: any = {
    emailCampaign: { findFirst: jest.fn(), update: jest.fn() },
    emailTemplate: { findFirst: jest.fn() },
  };
  const emailQueue: any = { send: jest.fn().mockResolvedValue(undefined) };
  const service = new CampaignsService(
    prisma,
    emailQueue,
    { withTenant } as never,
    enabled(),
  );
  return { service, prisma, emailQueue, calls, withTenant };
}
const happy: Handler = (text) => {
  if (text.includes('FROM "EmailCampaign"') && text.includes('FOR UPDATE'))
    return [CAMPAIGN_ROW];
  if (text.includes('FROM "EmailTemplate"'))
    return [{ id: 'tpl-1', subject: 'Template subject', body: '<p>{{name}}</p>' }];
  if (text.includes('"totalSent" = $4'))
    return [{ ...CAMPAIGN_ROW, status: 'sent', totalSent: 1 }];
  if (text.includes("status = 'sending'")) return [{ id: 'cmp-1' }];
  if (text.includes('FROM "EmailCampaign"')) return [CAMPAIGN_ROW];
  return [];
};

describe('campaigns.send-claim enabled', () => {
  it('sendCampaign claims conditionally, enqueues, finalizes', async () => {
    const { service, prisma, emailQueue, calls } = makeService(happy);
    const res = await inTenant(() => service.sendCampaign('cmp-1'));
    expect(res).toMatchObject({ status: 'sent', totalSent: 1 });
    expect(emailQueue.send).toHaveBeenCalledWith({
      to: 'a@b.c',
      subject: 'Sale',
      context: { html: '<p>A</p>' },
    });
    expect(
      calls.some((c) => c.text.includes("status IN ('draft'")),
    ).toBe(true);
    expect(prisma.emailCampaign.findFirst).not.toHaveBeenCalled();
    expect(prisma.emailCampaign.update).not.toHaveBeenCalled();
  });

  it('already-sending loser gets identical BadRequest, no enqueue', async () => {
    const { service, emailQueue } = makeService((text) =>
      text.includes('FOR UPDATE')
        ? [{ ...CAMPAIGN_ROW, status: 'sending' }]
        : happy(text),
    );
    await expect(
      inTenant(() => service.sendCampaign('cmp-1')),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(emailQueue.send).not.toHaveBeenCalled();
  });

  it('missing campaign is NotFound; sendTest reads content in one tx', async () => {
    const missing = makeService(() => []);
    await expect(
      inTenant(() => missing.service.sendCampaign('nope')),
    ).rejects.toBeInstanceOf(NotFoundException);

    const { service, emailQueue, prisma } = makeService(happy);
    const res = await inTenant(() => service.sendTest('cmp-1', 'boss@x.y'));
    expect(res).toEqual({ message: 'Test email sent to boss@x.y' });
    expect(emailQueue.send).toHaveBeenCalledWith({
      to: 'boss@x.y',
      subject: '[TEST] Sale',
      context: { html: '<p>Test User</p>' },
    });
    expect(prisma.emailCampaign.findFirst).not.toHaveBeenCalled();
  });

  it('enabled but unwired throws, no Prisma fallback', async () => {
    const prisma: any = {
      emailCampaign: { findFirst: jest.fn(), update: jest.fn() },
      emailTemplate: { findFirst: jest.fn() },
    };
    const service = new CampaignsService(
      prisma,
      { send: jest.fn() } as never,
      undefined,
      enabled(),
    );
    await expect(
      inTenant(() => service.sendCampaign('cmp-1')),
    ).rejects.toThrow('campaigns.send-claim');
    expect(prisma.emailCampaign.findFirst).not.toHaveBeenCalled();
  });
});
