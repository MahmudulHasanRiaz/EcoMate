// Mirror node_modules may lack nodemailer (platform-mail import via
// LeadsService); mail is untouched by every path under test here.
jest.mock('nodemailer', () => ({ __esModule: true, default: {} }), {
  virtual: true,
});
import type { PlatformTx } from '../database';
import { LeadsService } from './leads.service';
import {
  insertPublicLead,
  type PublicLeadInsertInput,
} from './leads.writes.drizzle';

/**
 * Fake-tx + wiring spec for leads.public-capture (P5-E): public
 * create insert only; claim surface pinned. Real-DB shape, public
 * INSERT-only grant and audit rollback proof is the golden
 * harness's job (test/golden/platform-p5e-misc-writes.golden.spec.ts).
 */

const INPUT: PublicLeadInsertInput = {
  name: 'Ayesha Khan',
  contact: 'ayesha@example.com',
  contactType: 'email',
  message: 'We sell 500 orders a month.',
  monthlyOrders: '500',
  consentGiven: true,
  consentText: 'I agree',
  utmSource: 'facebook',
  utmCampaign: null,
  fbp: 'fbp-1',
  fbc: null,
  eventId: 'evt-1',
  ttclid: null,
  tiktokEventId: null,
  ip: '1.2.3.4',
  userAgent: 'test-agent',
};

describe('insertPublicLead (leads.public-capture)', () => {
  it('inserts with client id, no RETURNING, exact Prisma create shape', async () => {
    const calls: Array<{ text: string; params: unknown[] }> = [];
    const tx = {
      query: async (text: string, params: readonly unknown[] = []) => {
        calls.push({ text, params: [...params] });
        return [];
      },
    } as unknown as PlatformTx;
    const lead = await insertPublicLead(tx, INPUT);
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toContain('INSERT INTO "Lead"');
    expect(calls[0].text).not.toContain('RETURNING');
    expect(calls[0].text).not.toContain('claimedById');
    expect(calls[0].params).toHaveLength(18);
    expect(calls[0].params[0]).toBe(lead.id);
    expect(lead.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(lead).toMatchObject({
      ...INPUT,
      source: 'landing_page_lead_form',
      status: 'NEW',
      assignedToId: null,
      claimedById: null,
      claimedAt: null,
      claimExpiresAt: null,
      followUpAt: null,
      internalNotes: null,
      convertedTenantId: null,
    });
    expect(lead.createdAt).toBe(lead.updatedAt);
    // Wall-time text bind for both timestamps.
    expect(calls[0].params[17]).toBe(
      lead.createdAt.toISOString().replace('Z', ''),
    );
  });

  it('generates a fresh id per call (whole-tx retry safe)', async () => {
    const tx = {
      query: async () => [],
    } as unknown as PlatformTx;
    const a = await insertPublicLead(tx, INPUT);
    const b = await insertPublicLead(tx, INPUT);
    expect(a.id).not.toBe(b.id);
  });
});

describe('LeadsService.create dual-path wiring', () => {
  function build(enabled: boolean) {
    const prisma = {
      lead: {
        create: jest.fn(async ({ data }: any) => ({
          id: 'lead-prisma',
          status: 'NEW',
          source: 'landing_page_lead_form',
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        })),
      },
    } as any;
    const captcha = {
      isConfigured: jest.fn().mockReturnValue(false),
      verify: jest.fn(),
    } as any;
    const rateLimit = { assert: jest.fn().mockResolvedValue(undefined) };
    const mail = {
      isConfigured: jest.fn().mockReturnValue(false),
      sendLeadNotification: jest.fn(),
    } as any;
    const audit = { record: jest.fn().mockResolvedValue(undefined) };
    const adDispatch = { onLeadCreated: jest.fn() };
    const withPlatform = jest.fn(async (_ctx: any, fn: any, opts: any) => {
      const tx = { query: async () => [] } as unknown as PlatformTx;
      const result = await fn(tx);
      const descriptor = opts.audit(result);
      expect(descriptor).toMatchObject({
        action: 'lead.created',
        entity: 'Lead',
        entityId: result.id,
      });
      // No PII in the audit descriptor.
      expect(JSON.stringify(descriptor)).not.toContain('ayesha@example.com');
      expect(JSON.stringify(descriptor)).not.toContain('Ayesha Khan');
      return result;
    });
    const platformDb = { withPlatform } as any;
    const flags = {
      isEnabled: jest.fn((key: string) =>
        enabled ? key === 'leads.public-capture' : false,
      ),
    } as any;
    const service = new LeadsService(
      prisma,
      captcha,
      rateLimit as any,
      mail,
      audit as any,
      adDispatch as any,
      platformDb,
      flags,
    );
    return { service, prisma, audit, adDispatch, withPlatform, rateLimit };
  }

  const dto = {
    name: '  Ayesha Khan  ',
    contact: 'ayesha@example.com',
    message: 'We sell 500 orders a month.',
    monthlyOrders: '500',
  } as any;

  it('flag ON: SQL insert, dispatch hook still fires, no Prisma, no audit.record', async () => {
    const h = build(true);
    const result = await h.service.create(dto, { ip: '1.2.3.4' });
    expect(result.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(h.withPlatform).toHaveBeenCalledTimes(1);
    expect(h.prisma.lead.create).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
    expect(h.rateLimit.assert).toHaveBeenCalledTimes(1);
    expect(h.adDispatch.onLeadCreated).toHaveBeenCalledWith(
      expect.objectContaining({
        id: result.id,
        name: 'Ayesha Khan',
        contactType: 'email',
        status: 'NEW',
      }),
    );
  });

  it('flag OFF: Prisma create byte-identical data, no withPlatform', async () => {
    const h = build(false);
    const result = await h.service.create(dto, {
      ip: '1.2.3.4',
      userAgent: 'test-agent',
    });
    expect(result).toEqual({ id: 'lead-prisma' });
    expect(h.withPlatform).not.toHaveBeenCalled();
    expect(h.prisma.lead.create).toHaveBeenCalledWith({
      data: {
        name: 'Ayesha Khan',
        contact: 'ayesha@example.com',
        contactType: 'email',
        message: 'We sell 500 orders a month.',
        monthlyOrders: '500',
        consentGiven: false,
        consentText: null,
        utmSource: null,
        utmCampaign: null,
        fbp: null,
        fbc: null,
        eventId: null,
        ttclid: null,
        tiktokEventId: null,
        ip: '1.2.3.4',
        userAgent: 'test-agent',
      },
    });
  });
});

describe('leads.writes dual-path wiring (Packet40-E/41-E, flag OFF in prod)', () => {
  const ACTOR = { id: '22222222-2222-4222-8222-222222222222', role: 'SUPPORT' };
  function build(enabled: boolean) {
    const prisma = {
      lead: {
        findUnique: jest.fn().mockResolvedValue({ id: 'lead-1', status: 'NEW' }),
        update: jest
          .fn()
          .mockResolvedValue({ id: 'lead-1', status: 'CONTACTED', claimedById: null }),
      },
      $queryRaw: jest.fn().mockResolvedValue([
        {
          claimedById: 'op-a',
          claimedAt: new Date(),
          claimExpiresAt: new Date(Date.now() + 90_000),
          prevClaimedById: null,
        },
      ]),
      platformUser: { findUnique: jest.fn().mockResolvedValue({ name: 'A' }) },
      leadClaimRequest: { findMany: jest.fn().mockResolvedValue([]) },
    } as any;
    const detailRow = {
      id: 'lead-1', name: 'L', contact: 'l@example.com', contactType: 'email',
      message: null, monthlyOrders: null, source: 'landing_page_lead_form',
      status: 'CONTACTED', consentGiven: false, consentText: null,
      utmSource: null, utmCampaign: null, assignedToId: null,
      claimedById: null, claimedAt: null, claimExpiresAt: null,
      followUpAt: null, internalNotes: null, convertedTenantId: null,
      ip: null, userAgent: null, fbp: null, fbc: null, eventId: null,
      ttclid: null, tiktokEventId: null,
      createdAt: new Date(), updatedAt: new Date(),
      convertedTenant_id: null, assignedTo_id: null, claimedBy_id: null,
    };
    const queries: string[] = [];
    const withPlatform = jest.fn(async (ctx: any, fn: any, opts: any) => {
      expect(ctx.purpose).toBe('leads.write');
      const tx = {
        query: async (text: string) => {
          queries.push(text);
          if (text.startsWith('SELECT status')) return [{ status: 'NEW' }];
          if (text.includes('WITH prev')) {
            return [{
              claimedAt: new Date(),
              claimExpiresAt: new Date(Date.now() + 90_000),
              prevClaimedById: ACTOR.id,
            }];
          }
          if (text.includes('FROM "PlatformUser"')) return [{ name: 'A' }];
          if (text.includes('LeadClaimRequest')) return [];
          if (text.startsWith('UPDATE "Lead"')) return [{ id: 'lead-1' }];
          return [detailRow];
        },
      };
      const outcome = await fn(tx);
      const descriptor = opts.audit(outcome);
      if (descriptor !== null) {
        expect(descriptor).toMatchObject({
          action: 'lead.status.update',
          before: { status: 'NEW' },
          after: { status: 'CONTACTED' },
        });
      }
      return outcome;
    });
    const service = new LeadsService(
      prisma,
      { isConfigured: () => false, verify: jest.fn() } as any,
      { assert: jest.fn() } as any,
      { isConfigured: () => false } as any,
      { record: jest.fn().mockResolvedValue(undefined) } as any,
      { onLeadStatusChanged: jest.fn() } as any,
      { withPlatform } as any,
      { isEnabled: (key: string) => enabled && key === 'leads.writes' } as any,
    );
    return { service, prisma, withPlatform, queries };
  }

  it('flag ON: audited status leg runs SQL leaf, no Prisma, no audit.record', async () => {
    const h = build(true);
    const updated: any = await h.service.updateStatus(
      'lead-1',
      { status: 'CONTACTED' } as never,
      ACTOR.id,
      ACTOR,
    );
    expect(updated.status).toBe('CONTACTED');
    expect(h.withPlatform).toHaveBeenCalledTimes(1);
    expect(h.prisma.lead.update).not.toHaveBeenCalled();
    expect(h.queries.some((q) => q.includes('"claimExpiresAt" <'))).toBe(true);
  });

  it('flag ON: re-claim leg runs SQL leaf audit-null, no Prisma (Packet41-E)', async () => {
    const h = build(true);
    const claimed = await h.service.claim('lead-1', ACTOR.id, ACTOR);
    expect(claimed.isHolder).toBe(true);
    expect(h.withPlatform).toHaveBeenCalledTimes(1);
    expect(h.prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('flag ON: claim leg without actor fails closed before any tx', async () => {
    const h = build(true);
    await expect(h.service.claim('lead-1', ACTOR.id)).rejects.toThrow(
      'Operator identity is required for this write',
    );
    expect(h.withPlatform).not.toHaveBeenCalled();
    expect(h.prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('flag OFF: status leg stays Prisma, no withPlatform', async () => {
    const h = build(false);
    await h.service.updateStatus(
      'lead-1',
      { status: 'CONTACTED' } as never,
      ACTOR.id,
      ACTOR,
    );
    expect(h.prisma.lead.update).toHaveBeenCalledTimes(1);
    expect(h.withPlatform).not.toHaveBeenCalled();
  });

  it('flag ON without actor fails closed before any tx', async () => {
    const h = build(true);
    await expect(
      h.service.updateStatus('lead-1', { status: 'CONTACTED' } as never, ACTOR.id),
    ).rejects.toThrow('Operator identity is required for this write');
    expect(h.withPlatform).not.toHaveBeenCalled();
  });
});
