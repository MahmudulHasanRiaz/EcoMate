import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { REQUIRES_FEATURE_KEY } from '@ecomate/feature-flags';
import { PipraPayController } from '../piprapay.controller';
import { PipraPayService } from '../piprapay.service';

describe('PipraPay', () => {
  it('create requires gateway_piprapay', () => {
    expect(Reflect.getMetadata(REQUIRES_FEATURE_KEY, PipraPayController.prototype.create)).toBe('gateway_piprapay');
  });
  it('service fails closed when disabled/unconfigured', async () => {
    const disabled = new PipraPayService(attachSqlFake({ paymentGateway: { findFirst: jest.fn().mockResolvedValue({ enabled: false, credentials: {} }) } } as any), attachSqlFake({ paymentGateway: { findFirst: jest.fn().mockResolvedValue({ enabled: false, credentials: {} }) } } as any) as never);
    await expect(disabled.verifyPayment('x')).rejects.toThrow(/not enabled/i);
    const unconfigured = new PipraPayService(attachSqlFake({ paymentGateway: { findFirst: jest.fn().mockResolvedValue({ enabled: true, credentials: { baseUrl: '', apiKey: '' } }) } } as any), attachSqlFake({ paymentGateway: { findFirst: jest.fn().mockResolvedValue({ enabled: true, credentials: { baseUrl: '', apiKey: '' } }) } } as any) as never);
    await expect(unconfigured.verifyPayment('x')).rejects.toThrow(/not configured/i);
  });
  it('createPayment posts V3 redirect shape with API-key header', async () => {
    const svc = new PipraPayService(attachSqlFake({ paymentGateway: { findFirst: jest.fn().mockResolvedValue({ enabled: true, credentials: { baseUrl: 'https://pay.example.com/', apiKey: 'secret' } }) } } as any), attachSqlFake({ paymentGateway: { findFirst: jest.fn().mockResolvedValue({ enabled: true, credentials: { baseUrl: 'https://pay.example.com/', apiKey: 'secret' } }) } } as any) as never);
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ pp_id: 'pp1', pp_url: 'https://pay.example.com/payment/pp1' }) });
    (global as any).fetch = fetchMock;
    const out = await svc.createPayment({ amount: 100, fullName: 'A', emailAddress: 'a@b.c', mobileNumber: '01', returnUrl: 'https://s/return', webhookUrl: 'https://s/webhook', metadata: { payment_id: 'p1' } });
    expect(out).toEqual({ ppId: 'pp1', ppUrl: 'https://pay.example.com/payment/pp1' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://pay.example.com/api/checkout/redirect');
    expect(init.headers['MHS-PIPRAPAY-API-KEY']).toBe('secret');
    expect(JSON.parse(init.body)).toMatchObject({ amount: '100.00', currency: 'BDT', metadata: { payment_id: 'p1' } });
  });
});
