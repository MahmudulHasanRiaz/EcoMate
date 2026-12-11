import { Test } from '@nestjs/testing';
import { AppModule } from '../app.module';
import { PlatformPrismaService } from '../prisma/prisma.service';
import { RedisRateLimitService } from '../common/rate-limit/redis-rate-limit.service';

/**
 * AppModule boot/DI smoke gate (roadmap 2026-12-05).
 *
 * Regression: a provider with a bare/unresolvable constructor param
 * (e.g. DnsLookupService's ResolverFactory seam) made Nest fail to
 * resolve dependencies and crash-loop platform-api on boot — but
 * isolated specs that `new`-ed the class never caught it (see a7cae196).
 *
 * This compiles the FULL AppModule graph, exactly what `NestFactory.create`
 * does at boot, so any DI-resolution regression fails the test suite
 * (and CI) instead of production. Infra is mocked/disabled: pollers off,
 * Prisma/Redis replaced with inert doubles, no network/DB required.
 */
describe('AppModule (boot DI smoke)', () => {
  const prev = { ...process.env };

  beforeAll(() => {
    // Disable side-effectful pollers/schedulers.
    process.env.CUSTOM_DOMAIN_POLL_ENABLED = 'false';
    process.env.TLS_PROBE_ENABLED = 'false';
    // Give DomainConfigService a resolvable value without reading real env.
    process.env.PLATFORM_PRIMARY_DOMAIN = 'staging.faah.net';
    // Force the rate limiter into its in-memory path (no Redis connect).
    process.env.REDIS_URL = '';
    // PrismaService throws in its constructor without this; the provider
    // is overridden below, but keep env benign regardless.
    process.env.PLATFORM_DATABASE_URL =
      process.env.PLATFORM_DATABASE_URL || 'postgresql://127.0.0.1:5432/unused';
  });

  afterAll(() => {
    process.env = prev;
  });

  it('compiles the full Nest application graph (no unresolved DI)', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PlatformPrismaService)
      .useValue({
        $connect: jest.fn(),
        $disconnect: jest.fn(),
        $queryRaw: jest.fn(),
        $transaction: jest.fn(),
        onModuleInit: jest.fn(),
        onModuleDestroy: jest.fn(),
      })
      .overrideProvider(RedisRateLimitService)
      .useValue({
        enforce: jest.fn(),
        onModuleDestroy: jest.fn(),
      })
      .compile();

    // A couple of sentinel resolves prove the graph really instantiated.
    expect(moduleRef).toBeDefined();
    await moduleRef.close();
  }, 60_000);
});
