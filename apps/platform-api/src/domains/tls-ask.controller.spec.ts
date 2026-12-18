import {
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { TlsAskController } from './tls-ask.controller';

function makeController(allowed = true) {
  const domains = { isTlsHostAllowed: jest.fn().mockResolvedValue(allowed) };
  return {
    domains,
    controller: new TlsAskController(domains as any),
  };
}

describe('TlsAskController', () => {
  const originalAsk = process.env.TLS_ASK_TOKEN;
  const originalSecret = process.env.INTERNAL_SERVICE_SECRET;
  const originalEnv = process.env.DEPLOYMENT_ENV;
  const originalDelegateUrl = process.env.EDGE_TLS_ASK_DELEGATE_URL;
  const originalDelegateSuffixes = process.env.EDGE_TLS_ASK_DELEGATE_SUFFIXES;
  const originalStagingToken = process.env.EDGE_STAGING_TLS_ASK_TOKEN;

  afterEach(() => {
    if (originalAsk === undefined) delete process.env.TLS_ASK_TOKEN;
    else process.env.TLS_ASK_TOKEN = originalAsk;
    if (originalSecret === undefined) delete process.env.INTERNAL_SERVICE_SECRET;
    else process.env.INTERNAL_SERVICE_SECRET = originalSecret;
    if (originalEnv === undefined) delete process.env.DEPLOYMENT_ENV;
    else process.env.DEPLOYMENT_ENV = originalEnv;
    if (originalDelegateUrl === undefined)
      delete process.env.EDGE_TLS_ASK_DELEGATE_URL;
    else process.env.EDGE_TLS_ASK_DELEGATE_URL = originalDelegateUrl;
    if (originalDelegateSuffixes === undefined)
      delete process.env.EDGE_TLS_ASK_DELEGATE_SUFFIXES;
    else
      process.env.EDGE_TLS_ASK_DELEGATE_SUFFIXES = originalDelegateSuffixes;
    if (originalStagingToken === undefined)
      delete process.env.EDGE_STAGING_TLS_ASK_TOKEN;
    else process.env.EDGE_STAGING_TLS_ASK_TOKEN = originalStagingToken;
    jest.restoreAllMocks();
  });

  it('allows a known tenant host with the ask token', async () => {
    process.env.TLS_ASK_TOKEN = 'ask-secret';
    const { controller, domains } = makeController(true);

    await expect(
      controller.allow('Shop.Example.com', 'ask-secret'),
    ).resolves.toEqual({ allow: true, domain: 'shop.example.com' });
    expect(domains.isTlsHostAllowed).toHaveBeenCalledWith('shop.example.com');
  });

  it('rejects a missing or wrong token', async () => {
    process.env.TLS_ASK_TOKEN = 'ask-secret';
    const { controller } = makeController(true);

    await expect(controller.allow('shop.example.com', '')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(
      controller.allow('shop.example.com', 'wrong'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('falls back to INTERNAL_SERVICE_SECRET', async () => {
    delete process.env.TLS_ASK_TOKEN;
    process.env.INTERNAL_SERVICE_SECRET = 'internal-secret';
    const { controller } = makeController(true);

    await expect(
      controller.allow('shop.example.com', 'internal-secret'),
    ).resolves.toMatchObject({ allow: true });
  });

  it('fails closed when no ask secret is configured', async () => {
    delete process.env.TLS_ASK_TOKEN;
    delete process.env.INTERNAL_SERVICE_SECRET;
    const { controller } = makeController(true);

    await expect(
      controller.allow('shop.example.com', 'anything'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('delegates staging tenant hosts to staging on production only', async () => {
    process.env.TLS_ASK_TOKEN = 'ask-secret';
    process.env.DEPLOYMENT_ENV = 'production';
    process.env.EDGE_TLS_ASK_DELEGATE_URL =
      'http://staging-saas-api:4100/api/internal/tls/allow';
    process.env.EDGE_TLS_ASK_DELEGATE_SUFFIXES = '.staging.faah.net';
    process.env.EDGE_STAGING_TLS_ASK_TOKEN = 'staging-token';
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue({ ok: true } as Response);
    const { controller } = makeController(false);

    await expect(
      controller.allow('Features-Test-Store.staging.faah.net', 'ask-secret'),
    ).resolves.toEqual({
      allow: true,
      domain: 'features-test-store.staging.faah.net',
    });
    const asked = new URL(String(fetchMock.mock.calls[0][0]));
    expect(asked.hostname).toBe('staging-saas-api');
    expect(asked.searchParams.get('domain')).toBe(
      'features-test-store.staging.faah.net',
    );
    expect(asked.searchParams.get('token')).toBe('staging-token');
  });

  it('never delegates on staging, for other suffixes, or on delegate error', async () => {
    process.env.TLS_ASK_TOKEN = 'ask-secret';
    process.env.EDGE_TLS_ASK_DELEGATE_URL =
      'http://staging-saas-api:4100/api/internal/tls/allow';
    process.env.EDGE_TLS_ASK_DELEGATE_SUFFIXES = '.staging.faah.net';
    process.env.EDGE_STAGING_TLS_ASK_TOKEN = 'staging-token';
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(new Error('down'));
    const { controller } = makeController(false);

    process.env.DEPLOYMENT_ENV = 'staging';
    await expect(
      controller.allow('shop.staging.faah.net', 'ask-secret'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(fetchMock).not.toHaveBeenCalled();

    process.env.DEPLOYMENT_ENV = 'production';
    await expect(
      controller.allow('shop.example.com', 'ask-secret'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(fetchMock).not.toHaveBeenCalled();

    await expect(
      controller.allow('shop.staging.faah.net', 'ask-secret'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('delegates with code defaults even if local lookup throws', async () => {
    process.env.TLS_ASK_TOKEN = 'ask-secret';
    process.env.DEPLOYMENT_ENV = 'production';
    delete process.env.EDGE_TLS_ASK_DELEGATE_URL;
    delete process.env.EDGE_TLS_ASK_DELEGATE_SUFFIXES;
    process.env.EDGE_STAGING_TLS_ASK_TOKEN = 'staging-token';
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue({ ok: true } as Response);
    const domains = {
      isTlsHostAllowed: jest.fn().mockRejectedValue(new Error('db down')),
    };
    const controller = new TlsAskController(domains as any);
    await expect(
      controller.allow('shop.staging.faah.net', 'ask-secret'),
    ).resolves.toMatchObject({ allow: true });
    expect(String(fetchMock.mock.calls[0][0])).toContain(
      'staging-saas-api:4100',
    );
  });

  it('denies unknown hosts with 404 (Caddy refuses the certificate)', async () => {
    process.env.TLS_ASK_TOKEN = 'ask-secret';
    const { controller } = makeController(false);

    await expect(
      controller.allow('unknown.example.com', 'ask-secret'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('allows exact EDGE_TLS_ASK_ALLOW_HOSTS platform hosts only', async () => {
    process.env.TLS_ASK_TOKEN = 'ask-secret';
    process.env.EDGE_TLS_ASK_ALLOW_HOSTS =
      'www.staging.ecomate.bd,staging.ecomate.bd';
    const { controller, domains } = makeController(false);

    await expect(
      controller.allow('WWW.Staging.Ecomate.BD', 'ask-secret'),
    ).resolves.toEqual({ allow: true, domain: 'www.staging.ecomate.bd' });
    await expect(
      controller.allow('staging.ecomate.bd', 'ask-secret'),
    ).resolves.toMatchObject({ allow: true });
    // Exact only: invented tenant slug under the same suffix and a
    // lookalike subdomain of an allowed host stay denied.
    await expect(
      controller.allow('invented.staging.ecomate.bd', 'ask-secret'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      controller.allow('x.www.staging.ecomate.bd', 'ask-secret'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(domains.isTlsHostAllowed).not.toHaveBeenCalledWith(
      'www.staging.ecomate.bd',
    );
    delete process.env.EDGE_TLS_ASK_ALLOW_HOSTS;
  });

  it('allows staging landing/apex from EDGE_STAGING_* env directly', async () => {
    process.env.TLS_ASK_TOKEN = 'ask-secret';
    delete process.env.EDGE_TLS_ASK_ALLOW_HOSTS;
    process.env.EDGE_STAGING_LANDING_HOST = 'www.staging.ecomate.bd';
    process.env.EDGE_STAGING_APEX_HOST = 'staging.ecomate.bd';
    const { controller } = makeController(false);
    await expect(
      controller.allow('www.staging.ecomate.bd:443', 'ask-secret'),
    ).resolves.toMatchObject({ allow: true });
    await expect(
      controller.allow('staging.ecomate.bd.', 'ask-secret'),
    ).resolves.toMatchObject({ allow: true });
    delete process.env.EDGE_STAGING_LANDING_HOST;
    delete process.env.EDGE_STAGING_APEX_HOST;
  });

  it('logs deny host+reason+allowlist, never the token', async () => {
    process.env.TLS_ASK_TOKEN = 'ask-secret';
    process.env.EDGE_TLS_ASK_ALLOW_HOSTS = 'www.staging.ecomate.bd';
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const { controller } = makeController(false);
    await expect(
      controller.allow('invented.staging.ecomate.bd', 'ask-secret'),
    ).rejects.toBeInstanceOf(NotFoundException);
    const line = String(warn.mock.calls.at(-1)?.[0] ?? '');
    expect(line).toContain('deny invented.staging.ecomate.bd');
    expect(line).toContain('allowlist=[www.staging.ecomate.bd]');
    expect(line).not.toContain('ask-secret');
    delete process.env.EDGE_TLS_ASK_ALLOW_HOSTS;
  });
});
