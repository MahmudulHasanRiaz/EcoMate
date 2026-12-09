import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { PrismaClient } from '../generated/prisma';

@Injectable()
export class PlatformPrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PlatformPrismaService.name);

  constructor() {
    const connectionString = process.env.PLATFORM_DATABASE_URL;
    if (!connectionString) {
      throw new Error('PLATFORM_DATABASE_URL environment variable is not set');
    }

    // Bounded pool: pg defaults connectionTimeoutMillis to 0 (wait
    // forever), so a saturated pool would hang requests instead of
    // failing fast. Max is env-tunable; a non-numeric value falls back
    // to 10 rather than NaN (which pg treats as unbounded-ish defaults).
    const parsedMax = Number(process.env.PLATFORM_DB_POOL_MAX ?? 10);
    const pool = new Pool({
      connectionString,
      max: Number.isFinite(parsedMax) ? Math.max(1, parsedMax) : 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
    super({ adapter: new PrismaPg(pool) });
  }

  async onModuleInit() {
    await this.$connect();
    this.logger.log('Platform database connected');
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
