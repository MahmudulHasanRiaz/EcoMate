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
