import { EncryptionService } from '../common/encryption.service';
import { OwnTrackingService } from './own-tracking.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

const TEST_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const SECRET = 'ga4-secret-value-123';

function build(stored: Record<string, unknown> = {}, ad: unknown = {}) {
  const prisma = {
    platformSetting: {
      findUnique: jest.fn(async ({ where }: any) => {
        const value = stored[where.key];
        return value === undefined ? null : { key: where.key, value };
      }),
      upsert: jest.fn(async ({ where, update }: any) => {
        stored[where.key] = update.value;
        return { key: where.key, value: update.value };
      }),
    },
  } as any;
  const settings = {
    getAdTracking: () => ({
      meta: { pixelId: '', hasToken: false, enabled: true },
      tiktok: { pixelId: '', hasToken: false, enabled: true },
      ...(ad as object),
    }),
    getAdTrackingInternal: () => ad,
  } as any;
  return {
    stored,
    service: withActor(new OwnTrackingService(new EncryptionService(), settings as any, attachSqlFake(prisma) as any)),
  };
}

describe('OwnTrackingService', () => {
  const envBefore = process.env.APP_ENCRYPTION_KEY;
  beforeEach(() => {
    process.env.APP_ENCRYPTION_KEY = TEST_KEY;
  });
  afterEach(() => {
    if (envBefore === undefined) delete process.env.APP_ENCRYPTION_KEY;
    else process.env.APP_ENCRYPTION_KEY = envBefore;
    jest.restoreAllMocks();
  });

  it('defaults unconfigured: browser config is all null', async () => {
    const { service } = build();
    await service.onModuleInit();
    expect(service.getBrowserConfig()).toEqual({
      ga4MeasurementId: null,
      clarityProjectId: null,
      googleAdsConversionId: null,
      googleAdsSignupLabel: null,
      googleAdsLeadLabel: null,
      metaPixelId: null,
      tiktokPixelId: null,
      consentRequired: false,
    });
    expect(service.getPublic().ga4.configured).toBe(false);
  });

  it('encrypts the GA4 secret at rest and never returns it', async () => {
    const { service, stored } = build();
    await service.onModuleInit();
    const next = await service.update({
      ga4MeasurementId: 'g-abc123xyz',
      ga4ApiSecret: SECRET,
      clarityProjectId: 'AbC123xYz',
      googleAdsConversionId: 'aw-123456789',
      googleAdsSignupLabel: 'AbC-dEf_123',
    });
    expect(next.ga4).toMatchObject({
      measurementId: 'G-ABC123XYZ',
      hasApiSecret: true,
      configured: true,
      serverConfigured: true,
    });
    expect(JSON.stringify(next)).not.toContain(SECRET);
    expect(JSON.stringify(service.getBrowserConfig())).not.toContain(SECRET);
    const atRest = JSON.stringify(stored.own_tracking);
    expect(atRest).not.toContain(SECRET);
    expect(atRest).toContain('enc:v1:');
    // Reload from the stored row: secret decrypts, still never exposed.
    const second = build(stored);
    await second.service.onModuleInit();
    expect(second.service.getPublic().ga4.hasApiSecret).toBe(true);
    expect(JSON.stringify(second.service.getPublic())).not.toContain(SECRET);
  });

  it('omitted secret keeps it; empty string clears it', async () => {
    const { service } = build();
    await service.onModuleInit();
    await service.update({ ga4MeasurementId: 'G-ABC123XYZ', ga4ApiSecret: SECRET });
    const kept = await service.update({ clarityProjectId: 'abc123xyz' });
    expect(kept.ga4.hasApiSecret).toBe(true);
    const cleared = await service.update({ ga4ApiSecret: '' });
    expect(cleared.ga4.hasApiSecret).toBe(false);
    expect(cleared.ga4.serverConfigured).toBe(false);
    expect(cleared.ga4.configured).toBe(true);
  });

  it('rejects malformed ids', async () => {
    const { service } = build();
    await service.onModuleInit();
    await expect(service.update({ ga4MeasurementId: 'UA-123' })).rejects.toThrow();
    await expect(service.update({ googleAdsConversionId: '12345' })).rejects.toThrow();
    await expect(
      service.update({ clarityProjectId: 'has space!' }),
    ).rejects.toThrow();
  });

  it('consent banner defaults OFF and round-trips through update + reload', async () => {
    const { service, stored } = build();
    await service.onModuleInit();
    expect(service.getPublic().consentRequired).toBe(false);
    expect(service.getBrowserConfig().consentRequired).toBe(false);
    const next = await service.update({ consentRequired: true });
    expect(next.consentRequired).toBe(true);
    expect(service.getBrowserConfig().consentRequired).toBe(true);
    const second = build(stored);
    await second.service.onModuleInit();
    expect(second.service.getPublic().consentRequired).toBe(true);
    // Partial update without the field keeps the operator choice.
    const kept = await second.service.update({ clarityProjectId: 'abc123xyz' });
    expect(kept.consentRequired).toBe(true);
  });

  it('disabled platform drops out of the browser config', async () => {
    const { service } = build();
    await service.onModuleInit();
    await service.update({
      ga4MeasurementId: 'G-ABC123XYZ',
      ga4Enabled: false,
    });
    expect(service.getBrowserConfig().ga4MeasurementId).toBeNull();
  });

  it('dispatch is a no-op when nothing is configured', async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock as never;
    const { service } = build();
    await service.onModuleInit();
    const result = await service.dispatch({
      event: 'CompleteRegistration',
      eventId: 'evt-1',
      email: 'a@b.com',
    });
    expect(result.dispatched).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('dispatch sends Meta + TikTok with the shared event_id, hashed email', async () => {
    const calls: { url: string; init: any }[] = [];
    global.fetch = jest.fn(async (url: string, init: any) => {
      calls.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ code: 0 }) };
    }) as never;
    const ad = {
      meta: { pixelId: '111', accessToken: 'meta-token', enabled: true },
      tiktok: { pixelId: 'C123', accessToken: 'tt-token', enabled: true },
    };
    const { service } = build({}, ad);
    await service.onModuleInit();
    const result = await service.dispatch({
      event: 'CompleteRegistration',
      eventId: 'evt-shared-1',
      email: 'Owner@Example.com',
      fbp: 'fb.1.1.1',
      ttclid: 'click-1',
    });
    expect(result.dispatched.sort()).toEqual(['meta', 'tiktok']);
    const metaBody = JSON.parse(calls[0]!.init.body);
    expect(metaBody.data[0].event_id).toBe('evt-shared-1');
    expect(metaBody.data[0].event_name).toBe('CompleteRegistration');
    expect(JSON.stringify(metaBody)).not.toContain('Owner@Example.com');
    const ttBody = JSON.parse(calls[1]!.init.body);
    expect(ttBody.data[0].event_id).toBe('evt-shared-1');
    expect(ttBody.event_source_id).toBe('C123');
    expect(JSON.stringify(ttBody)).not.toContain('Owner@Example.com');
  });

  it('GA4 server copy only when browser gtag did not fire', async () => {
    const fetchMock = jest.fn(async () => ({
      ok: true,
      status: 204,
      json: async () => ({}),
    }));
    global.fetch = fetchMock as never;
    const { service } = build();
    await service.onModuleInit();
    await service.update({ ga4MeasurementId: 'G-ABC123XYZ', ga4ApiSecret: SECRET });
    const fired = await service.dispatch({
      event: 'CompleteRegistration',
      eventId: 'e1',
      ga4ClientId: '123.456',
      ga4BrowserFired: true,
    });
    expect(fired.dispatched).toEqual([]);
    const missed = await service.dispatch({
      event: 'CompleteRegistration',
      eventId: 'e2',
      ga4ClientId: '123.456',
      ga4BrowserFired: false,
    });
    expect(missed.dispatched).toEqual(['ga4']);
    const url = (fetchMock.mock.calls[0] as unknown as string[])[0]!;
    expect(url).toContain('measurement_id=G-ABC123XYZ');
  });

  it('rejects non-allowlisted events', async () => {
    const { service } = build();
    await service.onModuleInit();
    await expect(
      service.dispatch({ event: 'Purchase', eventId: 'e1' }),
    ).rejects.toThrow();
  });
});
