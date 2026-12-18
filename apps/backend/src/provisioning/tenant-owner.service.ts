import { Inject, Injectable, Optional } from '@nestjs/common';
import { CentralAuthClient } from '../auth/central-auth.client';
import { PrismaService } from '../prisma/prisma.service';
import { TenantRegistryService } from '../tenancy/tenant-registry.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  ProvisioningBootstrapDrizzleRepository,
  provisioningTenantBootstrap,
} from './provisioning-bootstrap-drizzle.repository';
import { OwnerPasswordResetDto } from './dto/owner-password-reset.dto';

@Injectable()
export class TenantOwnerService {
  constructor(
    private readonly prisma: PrismaService,
    // Identity collapse (2026-12-07): the tenant AuthService
    // forgot-password/OTP flow is deleted — password resets go through
    // central auth, which owns the password. @Optional so unit specs
    // that build the service by hand keep working.
    @Optional()
    private readonly centralAuth?: CentralAuthClient,
    @Optional()
    private readonly registry?: TenantRegistryService,
    // Packet28 ('provisioning.tenant-bootstrap', flag OFF):
    // owner read converts whole-op; the central reset email
    // stays external after the read. Trailing @Optional.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleBootstrap = database
      ? new ProvisioningBootstrapDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzleBootstrap?: ProvisioningBootstrapDrizzleRepository;

  /**
   * Triggers the central password-reset email for the owner email. The
   * platform never sees or sets the password. Anti-enumeration: an
   * unknown email still returns { sent: true }.
   */
  async sendPasswordReset(dto: OwnerPasswordResetDto) {
    const drizzle = provisioningTenantBootstrap(
      this.flags,
      this.drizzleBootstrap,
    );
    const user = drizzle
      ? await drizzle.repository.findOwnerByEmail(drizzle.tenantId, dto.email)
      : await this.prisma.userProfile.findFirst({
          where: { email: dto.email },
          select: { id: true, email: true },
        });
    if (user && this.centralAuth) {
      const record = this.registry?.resolveById(dto.tenantId);
      const host = record?.mainHost ?? record?.hosts?.[0] ?? undefined;
      await this.centralAuth.requestCentralPasswordReset(user.email, host);
    }
    return { sent: true };
  }
}
