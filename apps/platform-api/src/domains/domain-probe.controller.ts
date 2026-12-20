import {
  Controller,
  Get,
  Headers,
  NotFoundException,
  Optional,
  Query,
} from '@nestjs/common';
import { InjectPlatformDatabase, PlatformDatabaseService } from '../database';

import { DomainProbeService } from './domain-probe.service';
import { probeDomainByHost } from './domains.drizzle';
import { DomainsReads } from './domains-reads';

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
    
    private readonly probe: DomainProbeService,
    // P2-D dual-path (domains.reads; flag OFF = Prisma). Optional:
    // coordinator wires database/flags modules (leads stance).
    
    @InjectPlatformDatabase()
    platformDb?: PlatformDatabaseService,
    
  ) {
    this.reads = new DomainsReads(platformDb);
  }

  private readonly reads: DomainsReads;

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
    const domain = (await this.reads.systemRead('domain-probe', (tx) =>
          probeDomainByHost(tx, host),
        ));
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
