import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { MARKETING_PLATFORMS } from './marketing.constants';
import {
  MarketingSecretDrizzleRepository,
  marketingDrizzleOAuthSecret,
} from './marketing-secret-drizzle.repository';

@Injectable()
export class MarketingPlatformsService {
  private readonly logger = new Logger(MarketingPlatformsService.name);
  private readonly drizzleSecret?: MarketingSecretDrizzleRepository;

  constructor(
    private prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleSecret = database
      ? new MarketingSecretDrizzleRepository(database)
      : undefined;
  }

  async ensureDefaults() {
    // Packet38-C 'marketing.oauth-secret' (flag OFF): context-less
    // bootstrap seeding stays Prisma; tenant-context calls dual-path.
    const selected = marketingDrizzleOAuthSecret(this.flags, this.drizzleSecret);
    {
      await selected.repository.ensurePlatforms(
        selected.tenantId,
        MARKETING_PLATFORMS,
      );
      return;
    }
  }

  async list() {
    await this.ensureDefaults();
    const selected = marketingDrizzleOAuthSecret(this.flags, this.drizzleSecret);
    {
      return selected.repository.listPlatforms(selected.tenantId);
    }
  }
}
