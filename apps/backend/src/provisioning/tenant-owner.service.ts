import { Injectable, Optional } from '@nestjs/common';
import { CentralAuthClient } from '../auth/central-auth.client';
import { PrismaService } from '../prisma/prisma.service';
import { TenantRegistryService } from '../tenancy/tenant-registry.service';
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
  ) {}

  /**
   * Triggers the central password-reset email for the owner email. The
   * platform never sees or sets the password. Anti-enumeration: an
   * unknown email still returns { sent: true }.
   */
  async sendPasswordReset(dto: OwnerPasswordResetDto) {
    const user = await this.prisma.userProfile.findFirst({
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
