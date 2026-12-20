import {
  Injectable,
  Logger,
  HttpException,
  HttpStatus,
  Inject,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CacheService } from '../cache/cache.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  CourierDrizzleRepository,
  selectCourierSecret,
} from './courier-drizzle.repository';

@Injectable()
export class CourierService {
  private readonly logger = new Logger(CourierService.name);
  private readonly BASE_URL = 'https://dash.hoorin.com/api/courier';
  private readonly API_KEY_CACHE_TTL = 300_000;
  private readonly RESULT_CACHE_TTL = 30_000;

  private readonly drizzleRepo?: CourierDrizzleRepository;
  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheService,
    // Packet33-B dual-path (flag OFF): trailing optional so manual
    // constructions stay Prisma.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private readonly flags?: ClosureFlagsService,
  ) {
    this.drizzleRepo = database
      ? new CourierDrizzleRepository(database)
      : undefined;
  }

  private async getApiKey(): Promise<string> {
    const cacheKey = 'courier:hoorin:api_key';
    const cached = await this.cache.get<string>(cacheKey);
    if (cached) return cached;

    const drizzle = selectCourierSecret(this.flags, this.drizzleRepo);
    const value = drizzle
      ? await drizzle.repository.hoorinApiKey(drizzle.tenantId)
      : (
          await this.prisma.systemSetting.findFirst({
            where: { key: 'courier_hoorin_api_key' },
          })
        )?.value;
    if (!value) {
      throw new HttpException(
        'Hoorin API key not configured',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    await this.cache.set(cacheKey, value, this.API_KEY_CACHE_TTL);
    return value;
  }

  async search(phoneNumber: string) {
    const cacheKey = `courier:search:${phoneNumber}`;
    const cached = await this.cache.get<any>(cacheKey);
    if (cached) return cached;

    const apiKey = await this.getApiKey();
    try {
      const url = `${this.BASE_URL}/api?apiKey=${encodeURIComponent(apiKey)}&searchTerm=${encodeURIComponent(phoneNumber)}`;
      const res = await fetch(url);
      if (!res.ok) {
        throw new HttpException(
          `Hoorin API error: ${res.status}`,
          HttpStatus.BAD_GATEWAY,
        );
      }
      const data = await res.json();
      await this.cache.set(cacheKey, data, this.RESULT_CACHE_TTL);
      return data;
    } catch (e: any) {
      if (e instanceof HttpException) throw e;
      this.logger.error('Courier API failed', e.message);
      throw new HttpException(
        'Failed to fetch courier data',
        HttpStatus.BAD_GATEWAY,
      );
    }
  }

  async summary(phoneNumber: string) {
    const cacheKey = `courier:summary:${phoneNumber}`;
    const cached = await this.cache.get<any>(cacheKey);
    if (cached) return cached;

    const apiKey = await this.getApiKey();
    try {
      const url = `${this.BASE_URL}/sheet?apiKey=${encodeURIComponent(apiKey)}&searchTerm=${encodeURIComponent(phoneNumber)}`;
      const res = await fetch(url);
      if (!res.ok) {
        throw new HttpException(
          `Hoorin API error: ${res.status}`,
          HttpStatus.BAD_GATEWAY,
        );
      }
      const data = await res.json();
      await this.cache.set(cacheKey, data, this.RESULT_CACHE_TTL);
      return data;
    } catch (e: any) {
      if (e instanceof HttpException) throw e;
      this.logger.error('Courier summary API failed', e.message);
      throw new HttpException(
        'Failed to fetch courier summary',
        HttpStatus.BAD_GATEWAY,
      );
    }
  }
}
