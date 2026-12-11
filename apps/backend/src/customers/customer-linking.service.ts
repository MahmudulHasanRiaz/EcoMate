import { Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CentralAuthClient } from '../auth/central-auth.client';

@Injectable()
export class CustomerLinkingService {
  constructor(
    private prisma: PrismaService,
    // Central auth client (global module). @Optional so unit tests that
    // construct the service by hand keep working.
    @Optional()
    private readonly centralAuth?: CentralAuthClient,
  ) {}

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
