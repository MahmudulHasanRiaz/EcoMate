import { normalizeBdMobile } from './normalize';
import { SmsGatewayService } from './sms-gateway.service';
import {
  isPublicHttpsUrl,
  type SmsFetch,
  type SmsGatewaySettings,
} from './sms-gateway.types';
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
      campaignName: 'EcoMate',
      senderName: '8809611111111',
      transactionType: 'T',
      mobileNumber: '8801712345678',
      message: 'Your code is 123456',
    });
    expect(result.segments).toBe(1);
  });

  it('accepts statusCode 200 with trackingId (live V2 body shape)', async () => {
    const { fetchFn } = mockFetch(() => ({
      status: 200,
      text: JSON.stringify({ statusCode: '200', trackingId: 'TRX123' }),
    }));
    const result = await new MimsmsProvider(fetchFn).send(
      { to: '8801712345678', message: 'hi' },
      MIMSMS_CONFIG,
    );
    expect(result.messageId).toBe('TRX123');
  });

  it('reads docs success shape: success_Data trackingId', async () => {
    const { fetchFn } = mockFetch(() => ({
      status: 200,
      text: JSON.stringify({
        statusCode: '200',
        status: 'Success',
        responseResult: 'SMS Send Successfuly',
        trxnId: 'BS8GLB0SEII1P2Z',
        numberQty: '1',
        success_Data: [
          { mobNumber: '8801712345678', trackingId: 'TRK1', sms_Count: 1, lang_Type: 'Text' },
        ],
        error_Data: [],
      }),
    }));
    const result = await new MimsmsProvider(fetchFn).send(
      { to: '8801712345678', message: 'hi' },
      MIMSMS_CONFIG,
    );
    expect(result.messageId).toBe('TRK1');
  });

  it('surfaces docs rejection detail from responseResult/error_Data', async () => {
    const { fetchFn } = mockFetch(() => ({
      status: 200,
      text: JSON.stringify({
        statusCode: '206',
        status: 'Failed',
        trxnId: 'A8XCTVMJPEGDI30',
        responseResult: 'Invalid Mobile Number',
        numberQty: '',
        success_Data: null,
        error_Data: [
          { res_Code: '206', error: 'Invalid Mobile Number', failedNumbers: '', errorParm: '8801712345678' },
        ],
      }),
    }));
    await expect(
      new MimsmsProvider(fetchFn).send(
        { to: '8801712345678', message: 'hi' },
        MIMSMS_CONFIG,
      ),
    ).rejects.toMatchObject({
      message: expect.stringContaining('Invalid Mobile Number'),
    });
  });

  it('reads balance from docs responseResult on statusCode 200', async () => {
    const { fetchFn, calls } = mockFetch(() => ({
      status: 200,
      text: JSON.stringify({
        statusCode: '200',
        status: 'Ok',
        trxnId: 'P6BKLTRMA8ZB75T',
        responseResult: '51',
      }),
    }));
    await expect(
      new MimsmsProvider(fetchFn).getBalance(MIMSMS_CONFIG),
    ).resolves.toEqual({ balance: 51, unit: 'sms' });
    expect(calls[0].url).toBe('https://api.mimsms.com/api/V2/BalanceCheck');
    expect(JSON.parse(calls[0].body)).toEqual({
      apiKey: 'test-key',
      userName: 'owner@example.com',
    });
  });

  it('surfaces provider message on rejection (e.g. IP not whitelisted)', async () => {
    const { fetchFn } = mockFetch(() => ({
      status: 200,
      text: JSON.stringify({ statusCode: 401, message: 'IP not whitelisted' }),
    }));
    await expect(
      new MimsmsProvider(fetchFn).send(
        { to: '8801712345678', message: 'hi' },
        MIMSMS_CONFIG,
      ),
    ).rejects.toMatchObject({
      code: 'auth_failed',
      message: expect.stringContaining('IP not whitelisted'),
    });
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

  it('maps code 208 to Invalid Sender ID and names the sender sent', async () => {
    const { fetchFn } = mockFetch(() => ({
      status: 200,
      text: JSON.stringify({ statusCode: 208, message: 'Failed' }),
    }));
    await expect(
      new MimsmsProvider(fetchFn).send(
        { to: '8801712345678', message: 'hi' },
        { ...MIMSMS_CONFIG, senderId: ' 8809611111111 ' },
      ),
    ).rejects.toMatchObject({
      code: 'provider_error',
      message: expect.stringContaining(
        'code 208: Invalid Sender ID',
      ),
    });
  });

  it('never claims success on HTTP 200 with no success code', async () => {
    const { fetchFn } = mockFetch(() => ({ status: 200, text: '{}' }));
    await expect(
      new MimsmsProvider(fetchFn).send(
        { to: '8801712345678', message: 'hi' },
        MIMSMS_CONFIG,
      ),
    ).rejects.toMatchObject({ code: 'provider_error' });
  });

  it('never claims success on a non-JSON 200 body or code 200 over HTTP 500', async () => {
    const text = mockFetch(() => ({ status: 200, text: 'OK' }));
    await expect(
      new MimsmsProvider(text.fetchFn).send(
        { to: '8801712345678', message: 'hi' },
        MIMSMS_CONFIG,
      ),
    ).rejects.toMatchObject({ code: 'provider_error' });
    const http500 = mockFetch(() => ({
      status: 500,
      text: JSON.stringify({ code: 200 }),
    }));
    await expect(
      new MimsmsProvider(http500.fetchFn).send(
        { to: '8801712345678', message: 'hi' },
        MIMSMS_CONFIG,
      ),
    ).rejects.toMatchObject({ code: 'provider_error' });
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

  it('never claims success without an explicit response_code 202', async () => {
    const { fetchFn } = mockFetch(() => ({ status: 200, text: '{}' }));
    await expect(
      new BulksmsbdProvider(fetchFn).send(
        { to: '8801712345678', message: 'hi' },
        { apiKey: 'k', senderId: 's' },
      ),
    ).rejects.toMatchObject({ code: 'provider_error' });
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

  it('never claims success without an explicit per-recipient status 0', async () => {
    const { fetchFn } = mockFetch(() => ({
      status: 200,
      text: JSON.stringify({ response: [] }),
    }));
    await expect(
      new AutomasProvider(fetchFn).send(
        { to: '8801712345678', message: 'hi' },
        config,
      ),
    ).rejects.toMatchObject({ code: 'provider_error' });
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

describe('isPublicHttpsUrl (Automas endpoint validation)', () => {
  it('accepts https on a public host', () => {
    expect(isPublicHttpsUrl('https://sms.automas.com.bd/api/send')).toBe(true);
  });

  it('rejects http, localhost, private/metadata IPs, and credentials', () => {
    for (const bad of [
      'http://sms.automas.com.bd/api/send',
      'https://localhost/api',
      'https://127.0.0.1/api',
      'https://10.0.0.5/api',
      'https://172.16.0.5/api',
      'https://192.168.1.5/api',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/api',
      'https://user:pass@sms.example.com/api',
      'not-a-url',
    ]) {
      expect(isPublicHttpsUrl(bad)).toBe(false);
    }
  });
});

describe('SmsGatewayService env overrides', () => {
  const KEYS = [
    'SMS_PROVIDER',
    'SMS_API_KEY',
    'SMS_USERNAME',
    'SMS_SENDER_ID',
    'SMS_ENDPOINT',
  ];
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('empty-string env vars do not shadow the stored console setting', () => {
    for (const k of KEYS) process.env[k] = '';
    const settings = {
      getSmsGateway: () => ({
        provider: 'bulksmsbd',
        apiKey: 'stored-key',
        username: null,
        senderId: 'EcoMate',
        endpoint: null,
      }),
    } as never;
    const service = new SmsGatewayService(settings, async () => {
      throw new Error('must not fetch');
    });
    expect(service.getEffectiveConfig()).toMatchObject({
      provider: 'bulksmsbd',
      hasApiKey: true,
      configured: true,
      envOverrides: [],
    });
  });

  it('reports overridden fields by name only', () => {
    process.env['SMS_API_KEY'] = 'env-key';
    process.env['SMS_ENDPOINT'] = 'https://sms.example.com/send';
    const settings = {
      getSmsGateway: () => ({
        provider: 'automas',
        apiKey: 'stored-key',
        username: null,
        senderId: 'EcoMate',
        endpoint: null,
      }),
    } as never;
    const service = new SmsGatewayService(settings, async () => {
      throw new Error('must not fetch');
    });
    const effective = service.getEffectiveConfig();
    expect(effective.envOverrides).toEqual(['apiKey', 'endpoint']);
    expect(JSON.stringify(effective)).not.toContain('env-key');
  });

  it('does not configure Automas with an http/private endpoint', () => {
    const settings = {
      getSmsGateway: () => ({
        provider: 'automas',
        apiKey: 'k',
        username: null,
        senderId: 'EcoMate',
        endpoint: 'http://127.0.0.1/send',
      }),
    } as never;
    const service = new SmsGatewayService(settings, async () => {
      throw new Error('must not fetch');
    });
    expect(service.getEffectiveConfig().configured).toBe(false);
  });
});
