import { normalizeBdMobile } from './normalize';
import { SmsGatewayService } from './sms-gateway.service';
import { SmsFetch, SmsGatewaySettings } from './sms-gateway.types';
import { MimsmsProvider } from './providers/mimsms.provider';
import { BulksmsbdProvider } from './providers/bulksmsbd.provider';
import { AutomasProvider } from './providers/automas.provider';
import { UmmahhostbdProvider } from './providers/ummahhostbd.provider';

/** Captures requests; each test answers with canned responses. */
function mockFetch(
  handler: (url: string, body: string) => { status: number; text: string },
): { fetchFn: SmsFetch; calls: Array<{ url: string; body: string }> } {
  const calls: Array<{ url: string; body: string }> = [];
  const fetchFn: SmsFetch = async (url, init) => {
    const body = init.body ?? '';
    calls.push({ url, body });
    const res = handler(url, body);
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      text: async () => res.text,
    };
  };
  return { fetchFn, calls };
}

const MIMSMS_CONFIG = {
  apiKey: 'test-key',
  username: 'owner@example.com',
  senderId: '8809611111111',
};

describe('normalizeBdMobile', () => {
  it('normalizes +880 / 880 / 01 forms to 8801XXXXXXXXX', () => {
    expect(normalizeBdMobile('+8801712345678')).toBe('8801712345678');
    expect(normalizeBdMobile('8801712345678')).toBe('8801712345678');
    expect(normalizeBdMobile('01712345678')).toBe('8801712345678');
    expect(normalizeBdMobile('01712 345 678')).toBe('8801712345678');
  });

  it('rejects non-BD numbers', () => {
    expect(() => normalizeBdMobile('12345')).toThrow(/Bangladeshi mobile/);
    expect(() => normalizeBdMobile('8801212345678')).toThrow(/Bangladeshi mobile/);
    expect(() => normalizeBdMobile('+1 555 123 4567')).toThrow(/Bangladeshi mobile/);
  });
});

describe('MimsmsProvider', () => {
  it('POSTs the V2 transactional body to /api/V2/SMS', async () => {
    const { fetchFn, calls } = mockFetch(() => ({
      status: 200,
      text: JSON.stringify({ code: 200 }),
    }));
    const result = await new MimsmsProvider(fetchFn).send(
      { to: '8801712345678', message: 'Your code is 123456' },
      MIMSMS_CONFIG,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.mimsms.com/api/V2/SMS');
    expect(JSON.parse(calls[0].body)).toEqual({
      apiKey: 'test-key',
      userName: 'owner@example.com',
      senderName: '8809611111111',
      transactionType: 'T',
      mobileNumber: '8801712345678',
      message: 'Your code is 123456',
    });
    expect(result.segments).toBe(1);
  });

  it('maps code 216 to insufficient_balance', async () => {
    const { fetchFn } = mockFetch(() => ({
      status: 200,
      text: JSON.stringify({ code: 216 }),
    }));
    await expect(
      new MimsmsProvider(fetchFn).send(
        { to: '8801712345678', message: 'hi' },
        MIMSMS_CONFIG,
      ),
    ).rejects.toMatchObject({ code: 'insufficient_balance' });
  });

  it('treats HTTP 200 with no code field as success', async () => {
    const { fetchFn } = mockFetch(() => ({ status: 200, text: '{}' }));
    const result = await new MimsmsProvider(fetchFn).send(
      { to: '8801712345678', message: 'hi' },
      MIMSMS_CONFIG,
    );
    expect(result.segments).toBe(1);
  });
});

describe('BulksmsbdProvider', () => {
  it('sends type=text for ASCII and type=unicode for Bengali', async () => {
    const { fetchFn, calls } = mockFetch(() => ({
      status: 200,
      text: JSON.stringify({ response_code: 202 }),
    }));
    const provider = new BulksmsbdProvider(fetchFn);
    const config = { apiKey: 'k', senderId: '8809611111111' };
    await provider.send({ to: '8801712345678', message: 'code 123456' }, config);
    expect(new URLSearchParams(calls[0].body).get('type')).toBe('text');
    await provider.send(
      { to: '8801712345678', message: 'আপনার কোড 123456' },
      config,
    );
    const second = new URLSearchParams(calls[1].body);
    expect(second.get('type')).toBe('unicode');
    expect(second.get('number')).toBe('8801712345678');
    expect(second.get('message')).toBe('আপনার কোড 123456');
  });

  it('maps response_code 1007 to insufficient_balance', async () => {
    const { fetchFn } = mockFetch(() => ({
      status: 200,
      text: JSON.stringify({ response_code: 1007 }),
    }));
    await expect(
      new BulksmsbdProvider(fetchFn).send(
        { to: '8801712345678', message: 'hi' },
        { apiKey: 'k', senderId: 's' },
      ),
    ).rejects.toMatchObject({ code: 'insufficient_balance' });
  });
});

describe('AutomasProvider', () => {
  const config = {
    apiKey: 'k',
    senderId: '8809611111111',
    endpoint: 'https://sms.automas.com.bd/api/send',
  };

  it('POSTs the documented JSON body and reads status 0', async () => {
    const { fetchFn, calls } = mockFetch(() => ({
      status: 200,
      text: JSON.stringify({ response: [{ status: 0, id: 296334, msisdn: '01712345678' }] }),
    }));
    const result = await new AutomasProvider(fetchFn).send(
      { to: '8801712345678', message: 'code 123456' },
      config,
    );
    expect(calls[0].url).toBe('https://sms.automas.com.bd/api/send');
    expect(JSON.parse(calls[0].body)).toEqual({
      api_key: 'k',
      senderid: '8809611111111',
      type: 'text',
      scheduledDateTime: '',
      msg: 'code 123456',
      contacts: '01712345678',
    });
    expect(result.messageId).toBe('296334');
  });

  it('adds smsformat=8 for Bengali Unicode and not for ASCII', async () => {
    const { fetchFn, calls } = mockFetch(() => ({
      status: 200,
      text: JSON.stringify({ response: [{ status: 0, id: 1, msisdn: 'x' }] }),
    }));
    const provider = new AutomasProvider(fetchFn);
    await provider.send({ to: '8801712345678', message: 'আপনার কোড' }, config);
    expect(JSON.parse(calls[0].body).smsformat).toBe(8);
    await provider.send({ to: '8801712345678', message: 'code' }, config);
    expect(JSON.parse(calls[1].body).smsformat).toBeUndefined();
  });

  it('maps status 1000 to insufficient_balance', async () => {
    const { fetchFn } = mockFetch(() => ({
      status: 200,
      text: JSON.stringify({ response: [{ status: 1000, id: 0, msisdn: 'x' }] }),
    }));
    await expect(
      new AutomasProvider(fetchFn).send(
        { to: '8801712345678', message: 'hi' },
        config,
      ),
    ).rejects.toMatchObject({ code: 'insufficient_balance' });
  });

  it('refuses to send without an endpoint (docs publish no URL)', async () => {
    const { fetchFn } = mockFetch(() => ({ status: 200, text: '{}' }));
    await expect(
      new AutomasProvider(fetchFn).send(
        { to: '8801712345678', message: 'hi' },
        { apiKey: 'k', senderId: 's' },
      ),
    ).rejects.toMatchObject({ code: 'not_configured' });
  });

  it('reports balance unavailable (balance URL also unpublished)', async () => {
    const { fetchFn } = mockFetch(() => ({ status: 200, text: '{}' }));
    await expect(
      new AutomasProvider(fetchFn).getBalance(config),
    ).resolves.toEqual({ balance: null, unit: null });
  });
});

describe('UmmahhostbdProvider', () => {
  it('refuses with docs_pending instead of guessing an endpoint', async () => {
    await expect(
      new UmmahhostbdProvider().send(
        { to: '8801712345678', message: 'hi' },
        { apiKey: 'k', senderId: 's' },
      ),
    ).rejects.toMatchObject({ code: 'docs_pending' });
  });
});

describe('SmsGatewayService', () => {
  const stored = (over: Partial<SmsGatewaySettings>): SmsGatewaySettings => ({
    provider: null,
    apiKey: null,
    username: null,
    senderId: null,
    endpoint: null,
    ...over,
  });

  it('is not configured with no provider (fail-closed)', () => {
    const settings = { getSmsGateway: () => stored({}) } as never;
    const service = new SmsGatewayService(settings, async () => {
      throw new Error('must not fetch');
    });
    expect(service.getEffectiveConfig().configured).toBe(false);
  });

  it('is configured for MiMSMS only with apiKey + username + senderId', () => {
    const settings = {
      getSmsGateway: () =>
        stored({
          provider: 'mimsms',
          apiKey: 'k',
          username: 'u@example.com',
          senderId: 's',
        }),
    } as never;
    const service = new SmsGatewayService(settings, async () => {
      throw new Error('must not fetch');
    });
    expect(service.getEffectiveConfig()).toMatchObject({
      provider: 'mimsms',
      hasApiKey: true,
      hasUsername: true,
      configured: true,
    });
  });

  it('never configures UmmahHostBD (docs pending)', () => {
    const settings = {
      getSmsGateway: () =>
        stored({ provider: 'ummahhostbd', apiKey: 'k', senderId: 's' }),
    } as never;
    const service = new SmsGatewayService(settings, async () => {
      throw new Error('must not fetch');
    });
    expect(service.getEffectiveConfig().configured).toBe(false);
  });

  it('throws not_configured on send without a gateway', async () => {
    const settings = { getSmsGateway: () => stored({}) } as never;
    const service = new SmsGatewayService(settings, async () => {
      throw new Error('must not fetch');
    });
    await expect(
      service.send({ to: '01712345678', message: 'hi' }),
    ).rejects.toMatchObject({ code: 'not_configured' });
  });

  it('sends via the configured provider and normalizes the number', async () => {
    const { fetchFn, calls } = mockFetch(() => ({
      status: 200,
      text: JSON.stringify({ code: 200 }),
    }));
    const settings = {
      getSmsGateway: () =>
        stored({
          provider: 'mimsms',
          apiKey: 'k',
          username: 'u@example.com',
          senderId: 's',
        }),
    } as never;
    const service = new SmsGatewayService(settings, fetchFn);
    const result = await service.send({
      to: '01712345678',
      message: 'Your code is 123456',
    });
    expect(result.segments).toBe(1);
    expect(JSON.parse(calls[0].body).mobileNumber).toBe('8801712345678');
  });

  it('getBalance never throws when the provider call fails', async () => {
    const settings = {
      getSmsGateway: () =>
        stored({ provider: 'mimsms', apiKey: 'k', username: 'u', senderId: 's' }),
    } as never;
    const service = new SmsGatewayService(settings, async () => {
      throw new Error('network down');
    });
    await expect(service.getBalance()).resolves.toEqual({
      balance: null,
      unit: null,
      provider: 'mimsms',
    });
  });
});
