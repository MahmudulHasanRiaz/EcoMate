import { NotFoundException } from '@nestjs/common';
import { DomainProbeController } from './domain-probe.controller';
import {
  DomainProbeService,
  domainProbeSignature,
} from './domain-probe.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

describe('DomainProbeService', () => {
  const original = { ...process.env };
  beforeEach(() => {
    process.env.INTERNAL_SERVICE_SECRET = 'probe-secret';
    delete process.env.TLS_ASK_TOKEN;
  });
  afterAll(() => { process.env = original; });

  it('probes only public IPs and accepts the signed response', async () => {
    const dns = {
      lookupA: jest.fn().mockResolvedValue({ values: ['127.0.0.1', '104.21.1.1'] }),
      lookupAaaa: jest.fn().mockResolvedValue({ values: ['::1'] }),
    };
    const requestFn = jest.fn(async (_ip: string, host: string, path: string) => {
      const nonce = new URLSearchParams(path.split('?')[1]).get('nonce')!;
      return {
        status: 200,
        body: JSON.stringify({
          host,
          nonce,
          signature: domainProbeSignature('probe-secret', host, nonce),
        }),
      };
    });
    const service = new DomainProbeService(dns as any, requestFn as any);
    await expect(service.probe('www.example.com')).resolves.toBe(true);
    expect(requestFn).toHaveBeenCalledWith(
      '104.21.1.1',
      'www.example.com',
      expect.stringContaining('/.well-known/ecomate-domain-probe?nonce='),
      false,
    );
    expect(requestFn.mock.calls.flat()).not.toContain('127.0.0.1');
  });

  it('rejects unsigned/wrong-host responses', async () => {
    const dns = {
      lookupA: jest.fn().mockResolvedValue({ values: ['104.21.1.1'] }),
      lookupAaaa: jest.fn().mockResolvedValue({ values: [] }),
    };
    const requestFn = jest.fn().mockResolvedValue({
      status: 200,
      body: JSON.stringify({ host: 'evil.example', nonce: 'x', signature: 'bad' }),
    });
    const service = new DomainProbeService(dns as any, requestFn as any);
    await expect(service.probe('www.example.com')).resolves.toBe(false);
  });
});

describe('DomainProbeController', () => {
  it('signs only pending/failed custom hosts', async () => {
    const prisma = {
      tenantDomain: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce({ type: 'CUSTOM', status: 'PENDING' })
          .mockResolvedValueOnce({ type: 'CUSTOM', status: 'VERIFIED' }),
      },
    };
    const probe = { sign: jest.fn().mockReturnValue('sig') };
    const controller = new DomainProbeController(probe as any, attachSqlFake(prisma) as any);
    const nonce = 'a'.repeat(32);
    await expect(controller.check('www.example.com', nonce)).resolves.toEqual({
      host: 'www.example.com', nonce, signature: 'sig',
    });
    await expect(controller.check('www.example.com', nonce)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
