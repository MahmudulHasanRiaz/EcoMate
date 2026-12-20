import { HealthController } from './health.controller';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

function makeController(primaryHealthy = true, fallbackDomain?: string) {
  const prisma = { $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }]) };
  const domainConfig = {
    getConfig: () => ({
      primaryDomain: 'ecomate.bd',
      baseDomains: ['ecomate.bd', 'alias.example'],
      fallbackDomain,
      customDomainCname: 'cname.ecomate.bd',
      allowExternalFallback: false,
      primaryHealthy,
      platformHosts: {
        landing: 'www.ecomate.bd',
        platformAdmin: 'console.em.commercians.com',
        platformApi: 'api.ecomate.bd',
        webhooks: 'api.ecomate.bd',
      },
    }),
    isPrimaryHealthy: () => primaryHealthy,
    getPrimaryProbeResult: () => null,
    effectiveBaseDomain: () =>
      !primaryHealthy && fallbackDomain ? fallbackDomain : 'ecomate.bd',
  };
  return {
    prisma,
    domainConfig,
    controller: new HealthController(domainConfig as any, attachSqlFake(prisma) as any),
  };
}

describe('Platform health — domain status', () => {
  it('reports the domain config and the healthy primary', async () => {
    const { controller } = makeController(true);

    const result = await controller.check();

    expect(result.status).toBe('ok');
    expect(result.domains).toMatchObject({
      primaryDomain: 'ecomate.bd',
      baseDomains: ['ecomate.bd', 'alias.example'],
      fallbackDomain: null,
      primaryHealthy: true,
      effectiveBaseDomain: 'ecomate.bd',
    });
  });

  it('degrades when the primary is unhealthy and no fallback exists', async () => {
    const { controller } = makeController(false);
    const result = await controller.check();
    expect(result.status).toBe('degraded');
    expect(result.domains.effectiveBaseDomain).toBe('ecomate.bd');
  });

  it('answers HTTP 503 when degraded and 200 when ok', async () => {
    const degraded = makeController(false);
    const reply: any = {
      code: jest.fn().mockReturnThis(),
      send: jest.fn().mockImplementation((body: any) => body),
    };
    const body: any = await degraded.controller.check(reply);
    expect(reply.code).toHaveBeenCalledWith(503);
    expect(body.status).toBe('degraded');

    const healthy = makeController(true);
    const okReply: any = {
      code: jest.fn().mockReturnThis(),
      send: jest.fn().mockImplementation((b: any) => b),
    };
    await healthy.controller.check(okReply);
    expect(okReply.code).toHaveBeenCalledWith(200);
  });

  it('stays ok during a primary outage when a fallback is configured', async () => {
    const { controller } = makeController(false, 'alias.example');
    const result = await controller.check();
    expect(result.status).toBe('ok');
    expect(result.domains).toMatchObject({
      primaryHealthy: false,
      fallbackDomain: 'alias.example',
      effectiveBaseDomain: 'alias.example',
    });
  });
});

describe('Platform health — database failure (Round 8)', () => {
  it('answers degraded/503 instead of throwing when the DB ping fails', async () => {
    const { controller, prisma } = makeController(true);
    (prisma.$queryRaw as jest.Mock).mockRejectedValue(new Error('db down'));
    const reply: any = {
      code: jest.fn().mockReturnThis(),
      send: jest.fn().mockImplementation((body: any) => body),
    };
    const body: any = await controller.check(reply);
    expect(reply.code).toHaveBeenCalledWith(503);
    expect(body.status).toBe('degraded');
    expect(body.database).toBe('failed');
    // Shape stays stable for monitors that read domains.
    expect(body.domains.primaryDomain).toBe('ecomate.bd');
  });

  it('coalesces concurrent probes into one DB ping', async () => {
    const { controller, prisma } = makeController(true);
    let release: (v: unknown) => void = () => {};
    (prisma.$queryRaw as jest.Mock).mockImplementation(
      () => new Promise((resolve) => { release = resolve; }),
    );
    const a = controller.check();
    const b = controller.check();
    release([{ '?column?': 1 }]);
    await Promise.all([a, b]);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
  });
});
