import {
  Inject,
  Injectable,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CentralAuthClient } from '../auth/central-auth.client';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { CustomersDrizzleRepository } from './customers-drizzle.repository';

@Injectable()
export class CustomerLinkingService {
  private readonly drizzleReads?: CustomersDrizzleRepository;

  constructor(
    private prisma: PrismaService,
    // Central auth client (global module). @Optional so unit tests that
    // construct the service by hand keep working.
    @Optional()
    private readonly centralAuth?: CentralAuthClient,
    // Optional (appended last) so existing tests/boot without the
    // database modules keep working on Prisma (fail-to-Prisma);
    // construction never connects (lazy pool).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleReads = database
      ? new CustomersDrizzleRepository(database)
      : undefined;
  }

  /** Dual-path write selection (packet18c, 'customers.writes';
   *  see CustomersService.drizzleWrite). The central-auth lookup
   *  in linkByEmail stays outside the write tx, in Prisma order. */
  private drizzleWrite(): {
    repository: CustomersDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled('customers.writes' as ClosureKey, tenantId)
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "customers.writes" is enabled but DatabaseService ' +
          'is not wired into CustomersModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  async linkByEmail(customerProfileId: string, email: string) {
    if (!email) return;

    // The email lookup runs against the central service (never the
    // tenant BA rows — they are deleted). linkByPhone is unchanged —
    // it never touched BA.
    if (!this.centralAuth) {
      throw new ServiceUnavailableException(
        'Central auth client is not configured',
      );
    }
    const baUserId = (await this.centralAuth.getCentralUserByEmail(email))
      ?.id;
    if (!baUserId) return;

    const drizzle = this.drizzleWrite();
    if (drizzle) {
      await drizzle.repository.linkProfileByEmail(
        drizzle.tenantId,
        customerProfileId,
        baUserId,
      );
      return;
    }
    const profile = await this.prisma.customerProfile.findFirst({
      where: { id: customerProfileId },
    });
    if (profile?.betterAuthUserId) return;

    await this.prisma.customerProfile.update({
      where: { id: customerProfileId },
      data: { betterAuthUserId: baUserId },
    });
  }

  async linkByPhone(betterAuthUserId: string, phone: string) {
    if (!phone) return;

    const drizzle = this.drizzleWrite();
    if (drizzle) {
      await drizzle.repository.linkProfileByPhone(
        drizzle.tenantId,
        betterAuthUserId,
        phone,
      );
      return;
    }
    const profile = await this.prisma.customerProfile.findFirst({
      where: { phone, betterAuthUserId: null },
    });
    if (!profile) return;

    await this.prisma.customerProfile.update({
      where: { id: profile.id },
      data: { betterAuthUserId },
    });
  }
}
