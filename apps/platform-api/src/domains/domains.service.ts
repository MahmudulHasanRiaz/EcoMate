import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import { isIP } from 'net';
import { AuditService } from '../common/audit.service';
import { DomainConfigService } from '../config/domain-config.service';
import {
  activeAddOnWhere,
  addOnFeaturesOf,
  effectiveTenantFeatures,
  unlockFeaturesOf,
} from '../features/effective-features';
import { DnsLookupService } from './dns-lookup.service';
import { PlatformPrismaService } from '../prisma/prisma.service';
import { AddDomainDto } from '../tenants/dto/add-domain.dto';

const HOSTNAME_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export interface DomainDnsInstructions {
  cname: { name: string; value: string };
  txt: { name: string; value: string };
}

/**
 * Result class of one DNS check (see DnsLookupService):
 * - 'found' — records exist (ok says whether the value matches);
 * - 'not-found' — confidently not published (fresh public resolver AND
 *   the authoritative nameserver agree);
 * - 'resolver-error' — the lookup itself failed (retryable; the UI must
 *   never present this as a hard mismatch).
 */
export type DomainCheckResultClass = 'found' | 'not-found' | 'resolver-error';

export interface DomainCheck {
  ok: boolean;
  expected: string;
  found: string[];
  result: DomainCheckResultClass;
  source: string;
}

export interface DomainVerificationResult {
  verified: boolean;
  domain: any;
  checks: {
    txt: DomainCheck;
    cname: DomainCheck;
  };
  dns: DomainDnsInstructions | null;
}

function normaliseHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .replace(/\.$/, '');
}

function isInternalHost(host: string): boolean {
  return (
    host === 'localhost' ||
    host === 'backend' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.invalid') ||
    host.endsWith('.test') ||
    isIP(host) !== 0
  );
}

@Injectable()
export class DomainsService {
  private readonly logger = new Logger(DomainsService.name);

  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly domainConfig: DomainConfigService,
    private readonly audit: AuditService,
    private readonly dnsLookup: DnsLookupService,
  ) {}

  async list(tenantId: string) {
    await this.requireTenant(tenantId);
    return this.prisma.tenantDomain.findMany({
      where: { tenantId },
      orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
    });
  }

  async listAll(query: {
    status?: string;
    search?: string;
    page?: string;
    limit?: string;
  }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 50));
    const where: any = {};
    if (query.status) {
      const status = query.status.toUpperCase();
      if (!['PENDING', 'VERIFIED', 'FAILED'].includes(status)) {
        throw new BadRequestException('Unknown domain status');
      }
      where.status = status;
    }
    if (query.search?.trim()) {
      const search = query.search.trim();
      where.OR = [
        { host: { contains: search, mode: 'insensitive' } },
        { tenant: { name: { contains: search, mode: 'insensitive' } } },
        { tenant: { slug: { contains: search, mode: 'insensitive' } } },
      ];
    }

    const [data, total] = await this.prisma.$transaction([
      this.prisma.tenantDomain.findMany({
        where,
        orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
        include: {
          tenant: { select: { id: true, name: true, slug: true } },
        },
      }),
      this.prisma.tenantDomain.count({ where }),
    ]);

    return {
      data,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async recheck(domainId: string, actorId?: string) {
    const domain = await this.prisma.tenantDomain.findUnique({
      where: { id: domainId },
      select: { id: true, tenantId: true },
    });
    if (!domain) throw new NotFoundException('Domain not found');

    const result = await this.verify(domain.tenantId, domain.id, actorId);
    await this.audit.record({
      actorId,
      tenantId: domain.tenantId,
      action: 'tenant.domain.recheck',
      entity: 'TenantDomain',
      entityId: domain.id,
      after: { verified: result.verified, status: result.domain.status },
    });
    return result;
  }

  async addDomain(tenantId: string, dto: AddDomainDto, actorId?: string) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        slug: true,
        planVersion: { select: { features: true } },
        subscription: {
          select: {
            planVersion: { select: { features: true } },
            // The gate reads the SAME effective union the registry
            // enforces from (features/effective-features.ts): plan +
            // active add-ons + applied feature-unlock purchases. Reading
            // plan features alone made an "attached" custom-domain add-on
            // 403 the very domain it grants (live bug 2026-12-04).
            addOns: {
              where: activeAddOnWhere(new Date()),
              select: { addOn: { select: { features: true } } },
            },
          },
        },
        purchases: {
          where: { status: 'APPLIED', type: 'FEATURE_UNLOCK' },
          select: { type: true, effect: true },
        },
      },
    });
    if (!tenant) throw new NotFoundException('Tenant not found');

    const host = normaliseHost(dto.host);
    if (!HOSTNAME_RE.test(host) || isInternalHost(host)) {
      throw new BadRequestException('host must be a valid public hostname');
    }

    const config = this.domainConfig.getConfig();
    const resolution = this.domainConfig.resolveHost(host);
    // Existing callers may omit type (the old endpoint defaulted everything to
    // CUSTOM). Infer SUBDOMAIN when the host is this tenant's base-domain host
    // so adding a platform subdomain keeps working.
    const type =
      dto.type ?? (resolution.kind === 'tenant' ? 'SUBDOMAIN' : 'CUSTOM');
    if (type === 'CUSTOM') {
      if (resolution.kind !== 'custom') {
        throw new BadRequestException(
          'Custom domains must be outside the platform base domains',
        );
      }
      if (host === config.customDomainCname) {
        throw new BadRequestException('This host is reserved for the platform');
      }
      this.assertCustomDomainFeature(tenant);
    } else if (
      resolution.kind !== 'tenant' ||
      resolution.slug !== tenant.slug
    ) {
      throw new BadRequestException(
        'Subdomain must be {tenant-slug}.<base domain>',
      );
    }

    const verificationToken =
      type === 'CUSTOM' ? randomBytes(24).toString('hex') : null;

    try {
      const domain = await this.prisma.tenantDomain.create({
        data: {
          tenantId,
          host,
          type: type as any,
          status: 'PENDING',
          verificationToken,
          isPrimary: false,
        },
      });

      await this.audit.record({
        actorId,
        tenantId,
        action: 'tenant.domain.add',
        entity: 'TenantDomain',
        entityId: domain.id,
        after: { host, type },
      });

      return {
        domain,
        dns: verificationToken
          ? this.dnsInstructions(host, verificationToken)
          : null,
      };
    } catch (err: any) {
      if (err?.code === 'P2002') {
        throw new ConflictException('Domain is already assigned');
      }
      throw err;
    }
  }

  async verify(
    tenantId: string,
    domainId: string,
    actorId?: string,
  ): Promise<DomainVerificationResult> {
    const domain = await this.prisma.tenantDomain.findFirst({
      where: { id: domainId, tenantId },
    });
    if (!domain) throw new NotFoundException('Domain not found');

    if (domain.type !== 'CUSTOM') {
      return {
        verified: true,
        domain,
        checks: {
          txt: { ok: true, expected: '', found: [], result: 'found', source: 'not-applicable' },
          cname: { ok: true, expected: '', found: [], result: 'found', source: 'not-applicable' },
        },
        dns: null,
      };
    }

    const config = this.domainConfig.getConfig();
    const instructions = this.dnsInstructions(
      domain.host,
      domain.verificationToken,
    );
    if (!instructions || !domain.verificationToken) {
      throw new BadRequestException('This domain has no verification token');
    }

    // Cache-busting lookups (public resolver + authoritative cascade).
    // Never log TXT values — they carry the verification token; the
    // result class + answering source are safe and are what operations
    // needs to tell "not published yet" from "our lookup failed".
    const [txtLookup, cnameLookup] = await Promise.all([
      this.dnsLookup.lookupTxt(instructions.txt.name),
      this.dnsLookup.lookupCname(domain.host),
    ]);
    this.logger.log(
      `custom-domain DNS check host=${domain.host} txt=${txtLookup.result} via ${txtLookup.source} cname=${cnameLookup.result} via ${cnameLookup.source}`,
    );

    const txtOk = txtLookup.values.some(
      (value) => value.trim() === domain.verificationToken,
    );
    const cnameOk = cnameLookup.values.some(
      (value) => normaliseHost(value) === config.customDomainCname,
    );
    const checks = {
      txt: {
        ok: txtOk,
        expected: domain.verificationToken,
        found: txtLookup.values,
        result: txtLookup.result,
        source: txtLookup.source,
      },
      cname: {
        ok: cnameOk,
        expected: config.customDomainCname,
        found: cnameLookup.values,
        result: cnameLookup.result,
        source: cnameLookup.source,
      },
    };
    const verified = txtOk && cnameOk;

    if (!verified) {
      const pending = await this.prisma.tenantDomain.update({
        where: { id: domain.id },
        data: { lastCheckedAt: new Date() },
      });
      return { verified: false, domain: pending, checks, dns: instructions };
    }

    const now = new Date();
    const [, updated] = await this.prisma.$transaction([
      this.prisma.tenantDomain.updateMany({
        where: { tenantId, id: { not: domain.id } },
        data: { isPrimary: false },
      }),
      this.prisma.tenantDomain.update({
        where: { id: domain.id },
        data: {
          status: 'VERIFIED',
          verifiedAt: now,
          lastCheckedAt: now,
          tlsStatus: 'PENDING',
          isPrimary: true,
        },
      }),
    ]);

    await this.audit.record({
      actorId,
      tenantId,
      action: 'tenant.domain.verify',
      entity: 'TenantDomain',
      entityId: domain.id,
      before: { status: domain.status },
      after: { status: 'VERIFIED', host: domain.host },
    });

    return { verified: true, domain: updated, checks, dns: instructions };
  }

  async remove(tenantId: string, domainId: string, actorId?: string) {
    const domain = await this.prisma.tenantDomain.findFirst({
      where: { id: domainId, tenantId },
    });
    if (!domain) throw new NotFoundException('Domain not found');
    if (domain.type !== 'CUSTOM') {
      throw new BadRequestException('The primary tenant subdomain cannot be removed');
    }

    await this.prisma.tenantDomain.delete({ where: { id: domain.id } });

    if (domain.isPrimary) {
      const subdomain = await this.prisma.tenantDomain.findFirst({
        where: { tenantId, type: 'SUBDOMAIN' },
      });
      if (subdomain) {
        await this.prisma.tenantDomain.update({
          where: { id: subdomain.id },
          data: { isPrimary: true },
        });
      }
    }

    await this.audit.record({
      actorId,
      tenantId,
      action: 'tenant.domain.remove',
      entity: 'TenantDomain',
      entityId: domain.id,
      before: { host: domain.host, type: domain.type },
    });

    return { deleted: true, domainId: domain.id };
  }

  async isTlsHostAllowed(rawHost: string): Promise<boolean> {
    const host = normaliseHost(rawHost);
    if (!host) return false;
    const domain = await this.prisma.tenantDomain.findUnique({
      where: { host },
      select: {
        type: true,
        status: true,
        tenant: { select: { status: true } },
      },
    });
    if (domain) {
      if (domain.tenant.status === 'DELETED') return false;
      if (domain.type === 'SUBDOMAIN') return true;
      return domain.status === 'VERIFIED' || domain.status === 'ACTIVE';
    }
    // No stored row: a primary-domain move leaves stored SUBDOMAIN rows
    // on the OLD base, so {slug}.{new base} has no row yet — but the
    // backend resolver is dynamic and serves it, so Caddy must still be
    // allowed to issue its certificate. resolveHost() applies the same
    // slug rules as the backend resolver (dotted and reserved slugs are
    // 'unknown', never 'tenant'), and the tenant lookup hits the unique
    // index on Tenant.slug.
    const resolution = this.domainConfig.resolveHost(host);
    if (resolution.kind !== 'tenant') return false;
    const tenant = await this.prisma.tenant.findUnique({
      where: { slug: resolution.slug },
      select: { status: true },
    });
    return !!tenant && tenant.status !== 'DELETED';
  }

  private async requireTenant(tenantId: string) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true },
    });
    if (!tenant) throw new NotFoundException('Tenant not found');
  }

  private assertCustomDomainFeature(tenant: {
    planVersion?: { features: string[] } | null;
    subscription?: {
      planVersion?: { features: string[] } | null;
      addOns?: Array<{ addOn: { features: unknown } | null }> | null;
    } | null;
    purchases?: Array<{ type: string; effect: unknown }> | null;
  }) {
    // Effective features = plan + ACTIVE add-ons + applied FEATURE_UNLOCK
    // purchases — the same union the registry hands the tenant backend
    // (features/effective-features.ts). A plan-only read let an attached
    // custom-domain add-on flip the console to "Attached" while this gate
    // still 403'd (live bug 2026-12-04).
    const planFeatures =
      tenant.subscription?.planVersion?.features ??
      tenant.planVersion?.features ??
      null;
    // No plan assigned yet: the platform operator may configure domains
    // before a plan is chosen. With a plan, the feature is explicit.
    if (!planFeatures) return;
    const features = effectiveTenantFeatures({
      planFeatures,
      addOnFeatures: addOnFeaturesOf(tenant.subscription?.addOns),
      unlockFeatures: unlockFeaturesOf(tenant.purchases),
    });
    if (!features.includes('*') && !features.includes('custom_domain')) {
      throw new ForbiddenException(
        'The current plan does not include custom domains',
      );
    }
  }

  private dnsInstructions(
    host: string,
    token: string | null,
  ): DomainDnsInstructions {
    return {
      cname: { name: host, value: this.domainConfig.getConfig().customDomainCname },
      txt: {
        name: `_ecomate-verify.${host}`,
        value: token ?? '',
      },
    };
  }
}
