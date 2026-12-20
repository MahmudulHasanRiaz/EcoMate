import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import { DATABASE_SERVICE } from '../../database/database.module';
installTenantContext();
import { Test, TestingModule } from '@nestjs/testing';
import { EventAggregatorService } from './event-aggregator.service';
import { PrismaService } from '../../prisma/prisma.service';

describe('EventAggregatorService', () => {
  let service: EventAggregatorService;
  let prisma: PrismaService;
  let executedRaw: string[];

  beforeEach(async () => {
    executedRaw = [];
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EventAggregatorService,
        ...(() => { const __p = attachSqlFake({
            isRestoreWriteBlocked: jest.fn().mockResolvedValue(false),
            $executeRawUnsafe: jest.fn((sql: string) => {
              executedRaw.push(sql);
              return Promise.resolve(3);
            }),
            $executeRaw: jest.fn().mockResolvedValue(0),
            securityEventHourly: {
              deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
            },
            securityEventDaily: {
              deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
            },
            securityBlockDaily: {
              deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
            },
            securityEvent: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
            securityRetentionPolicy: {
              findMany: jest.fn().mockResolvedValue([]),
            },
          }); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
      ],
    }).compile();

    service = module.get<EventAggregatorService>(EventAggregatorService);
    prisma = module.get<PrismaService>(PrismaService);
  });

  it('groups hourly recalc by the same Dhaka-truncated bucket expression as the SELECT', async () => {
    const from = new Date('2026-08-18T18:30:00Z');
    const to = new Date('2026-08-19T18:30:00Z');
    await service.recalculateHourly(from, to);
    const calls = (prisma as any).__sqlCalls;
    const sql = calls.find((c: any) => c.sql.includes('INSERT INTO "SecurityEventHourly"'))?.sql ?? '';
    const expr = `date_trunc('hour', "timestamp" AT TIME ZONE 'Asia/Dhaka') AT TIME ZONE 'Asia/Dhaka'`;
    expect(sql.split(expr).length - 1).toBeGreaterThanOrEqual(2);
    expect(sql).toContain(`GROUP BY tenant_id, tenant, ${expr}, "eventType", severity, category`);
    expect(sql).toContain('ON CONFLICT (tenant_id, tenant, bucket');
  });

  it('groups daily recalc by the same Dhaka-truncated date expression as the SELECT', async () => {
    const from = new Date('2026-08-18T18:00:00Z');
    const to = new Date('2026-08-19T18:00:00Z');
    await service.recalculateDaily(from, to);
    const calls = (prisma as any).__sqlCalls;
    const sql = calls.find((c: any) => c.sql.includes('INSERT INTO "SecurityEventDaily"'))?.sql ?? '';
    const expr = `date_trunc('day', "timestamp" AT TIME ZONE 'Asia/Dhaka')::date`;
    expect(sql.split(expr).length - 1).toBeGreaterThanOrEqual(2);
    expect(sql).toContain(`GROUP BY tenant_id, tenant, ${expr}, "eventType", severity, category`);
    expect(sql).toContain('ON CONFLICT (tenant_id, tenant, date');
  });

  it('cleanExpiredEvents removes stale aggregates past the cutoff', async () => {
    const res = await service.cleanExpiredEvents();
    expect(res.deleted).toBeGreaterThanOrEqual(0);
    const calls = (prisma as any).__sqlCalls;
    for (const tbl of ['SecurityEventHourly', 'SecurityEventDaily', 'SecurityBlockDaily']) {
      expect(calls.some((c: any) => c.sql.includes(`DELETE FROM "${tbl}"`))).toBe(true);
    }
  });
});
