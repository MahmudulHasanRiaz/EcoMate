import {
  Controller,
  Get,
  Headers,
  NotFoundException,
  Query,
} from '@nestjs/common';
import { PlatformPrismaService } from '../prisma/prisma.service';
import { DomainProbeService } from './domain-probe.service';

/**
 * Edge probe endpoint. Caddy routes
 * /.well-known/ecomate-domain-probe on tenant hosts here (before any
 * redirect/auth handling, on both :80 and :443 so Cloudflare
 * Flexible/Full both reach it). It signs host+nonce only while that
 * exact host is a pending/failed CUSTOM domain — never an open
 * signing oracle for arbitrary hosts.
 */
@Controller('internal/domain-probe')
export class DomainProbeController {
  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly probe: DomainProbeService,
  ) {}

  @Get()
  async check(
    @Headers('host') rawHost: string | undefined,
    @Query('nonce') nonce: string | undefined,
  ) {
    const host = (rawHost ?? '')
      .trim()
      .toLowerCase()
      .replace(/:\d+$/, '')
      .replace(/\.$/, '');
    if (!host || !nonce) throw new NotFoundException('Unknown host');
    const domain = await this.prisma.tenantDomain.findUnique({
      where: { host },
      select: { type: true, status: true },
    });
    if (
      !domain ||
      domain.type !== 'CUSTOM' ||
      !['PENDING', 'FAILED'].includes(domain.status)
    ) {
      throw new NotFoundException('Unknown host');
    }
    const signature = this.probe.sign(host, nonce);
    if (!signature) throw new NotFoundException('Unknown host');
    return { host, nonce, signature };
  }
}
