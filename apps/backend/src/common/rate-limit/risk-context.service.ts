import { Injectable, Logger } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { TrustTier } from './trust-tier.enum';
import { clientIpFromRequest } from '../client-ip';

export interface RiskContext {
  trustTier: TrustTier;
  identity: string;
  ip: string;
  isWhitelisted: boolean;
  policyName: string;
}

@Injectable()
export class RiskContextService {
  private readonly logger = new Logger(RiskContextService.name);

  async assemble(
    request: FastifyRequest,
    trustTier: TrustTier,
    identity: string,
    policyName: string,
    isWhitelisted: boolean,
  ): Promise<RiskContext> {
    return {
      trustTier,
      identity,
      ip: this.extractIp(request),
      isWhitelisted,
      policyName,
    };
  }

  private extractIp(request: FastifyRequest): string {
    // Fastify-resolved req.ip under trusted proxy ranges; never the
    // client-forgeable leftmost X-Forwarded-For entry.
    return clientIpFromRequest(request);
  }
}
