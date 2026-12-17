import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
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
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PLATFORM_CLOSURE_REGISTRY,
  PlatformDatabaseService,
  mintOperatorContext,
  mintSystemContext,
  type PlatformClosureKey,
  type PlatformPurpose,
  type PlatformRole,
  type PlatformTx,
} from '../database';
import { DnsLookupService } from './dns-lookup.service';
import {
  domainGuardById,
  domainGuardRow,
  domainSiblings,
  mainHostForTenant,
  primaryHostsForTenants,
  redirectDomainCount,
  tenantExistsRow,
  tenantFeatureGateRow,
  markDomainChecked,
  redirectDomainByHost,
  removeDomainRow,
  setDomainRedirectRow,
  setMainDomainRow,
  tenantStatusBySlug,
  tlsDomainByHost,
  verifyDomainRow,
  type DomainWriteRow,
} from './domains.drizzle';
import {
  domainTokenGuardRow,
  domainTokenPage,
  domainTokenRowsForTenant,
  insertDomainRow,
} from './domains.secret.drizzle';
import { DomainsReads } from './domains-reads';
import { DomainsWrites, type DomainWriteActor } from './domains-writes';
import { DomainProbeService } from './domain-probe.service';
import { PlatformPrismaService } from '../prisma/prisma.service';
import { AddDomainDto } from '../tenants/dto/add-domain.dto';

const HOSTNAME_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export interface DnsRecordInstruction {
  type: 'CNAME' | 'A' | 'AAAA' | 'TXT';
  name: string;
  value: string;
}

export interface DomainDnsInstructions {
  /** 'apex' = A/AAAA traffic records; 'cname' = subdomain/www CNAME. */
  mode: 'apex' | 'cname';
  records: DnsRecordInstruction[];
  cname: { name: string; value: string } | null;
  a: Array<{ name: string; value: string }>;
  aaaa: Array<{ name: string; value: string }>;
  txt: { name: string; value: string };
  /** False when apex edge IPs are not configured in the console yet. */
  edgeConfigured: boolean;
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

export type TrafficProofVia = 'cname' | 'a' | 'aaaa' | 'http-probe' | null;

export interface TrafficCheck {
  ok: boolean;
  via: TrafficProofVia;
  expected: string[];
  found: string[];
  result: DomainCheckResultClass;
  source: string;
}

export interface DomainVerificationResult {
  verified: boolean;
  domain: any;
  checks: {
    txt: DomainCheck;
    traffic: TrafficCheck;
    /** Legacy alias of the traffic check for older admin bundles. */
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

const VERIFIED_STATUSES = ['VERIFIED', 'ACTIVE'];

@Injectable()
export class DomainsService {
  private readonly logger = new Logger(DomainsService.name);
  /** Edge redirect lookups are per page request; cache briefly. */
  private readonly redirectCache = new Map<
    string,
    { target: string | null; expiresAt: number }
  >();

  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly domainConfig: DomainConfigService,
    private readonly audit: AuditService,
    private readonly dnsLookup: DnsLookupService,
    @Optional()
    private readonly probe: DomainProbeService = {
      probe: async () => false,
    } as unknown as DomainProbeService,
    // Platform P2-D dual-path (domains.reads; flag OFF = Prisma
    // byte-identical). Optional for direct-construction specs; Nest
    // injects once the coordinator wires the database/flags modules
    // (leads stance). Token-bearing list/listAll stay Prisma-pinned
    // (see domains.drizzle.ts header).
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {
    this.reads = new DomainsReads(platformDb, closureFlags);
    this.writes = new DomainsWrites(platformDb, closureFlags);
  }

  private readonly reads: DomainsReads;
  // P4-D dual-path writes (domains.writes; flag OFF = Prisma
  // byte-identical). addDomain stays Prisma-pinned (writes a fresh
  // verificationToken); guard reads + DNS externals stay outside
  // the write tx on both paths. See domains.drizzle.ts write header.
  private readonly writes: DomainsWrites;

  private actorIdOf(actor: DomainWriteActor): string | undefined {
    return typeof actor === 'string' ? actor : actor?.id;
  }

  /**
   * SQL-path row -> exact Prisma shape: merge the token held from
   * the pinned guard read (never selected by SQL) in schema order,
   * plus redirectToHost resolved inside the write tx.
   */
  private withToken(
    row: DomainWriteRow,
    verificationToken: string | null,
    redirectToHost: string | null,
  ) {
    const {
      status, tlsStatus, verifiedAt, lastCheckedAt, createdAt, updatedAt,
      ...head
    } = row;
    return {
      ...head,
      verificationToken,
      status, tlsStatus, verifiedAt, lastCheckedAt, createdAt, updatedAt,
      redirectToHost,
    };
  }

  /**
   * P10-D shared guard pre-read sweep (domains.reads): SQL when
   * the reads flag is ON and identity is mintable (operator
   * object on console surfaces, SYSTEM job on internal/poll
   * surfaces); Prisma otherwise (flag OFF byte-identical, legacy
   * bare-string actor has no role to mint). verificationToken
   * is never selected on the SQL path — verify's guard read
   * stays Prisma-pinned because TXT comparison needs the token.
   */
  private guardRead<T>(
    actor: DomainWriteActor,
    job: string,
    sqlFn: (tx: never) => Promise<any>,
    prismaFn: () => Promise<T>,
  ): Promise<T> {
    if (!this.reads.enabled() || typeof actor === 'string') {
      return prismaFn();
    }
    return actor
      ? this.reads.read(actor, sqlFn as never)
      : this.reads.systemRead(job, sqlFn as never);
  }

  /**
   * P12-C domains.secret (Boss-approved secret design):
   * token-bearing rows / verify guard / addDomain create under
   * strict purposes domains.secret.read/.write (registered
   * P12-D; closure unregistered — registry guard keeps
   * Prisma). Token value never audited/logged. Legacy
   * bare-string actor stays Prisma (no role to mint).
   */
  private secretEnabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags &&
      'domains.secret' in PLATFORM_CLOSURE_REGISTRY &&
      this.closureFlags.isEnabled('domains.secret' as PlatformClosureKey)
    );
  }

  private secretWriteCtx(
    actor: DomainWriteActor,
    tenantId: string,
  ) {
    if (typeof actor === 'string') {
      throw new BadRequestException(
        'Operator identity with role is required for this operation',
      );
    }
    return actor
      ? mintOperatorContext({
          operatorId: actor.id,
          role: actor.role as PlatformRole,
          purpose: 'domains.secret.write' as PlatformPurpose,
          operationClass: 'write',
          tenantIds: [tenantId],
        })
      : mintSystemContext({
          job: 'internal-domains',
          purpose: 'domains.secret.write' as PlatformPurpose,
          operationClass: 'write',
          tenantIds: [tenantId],
        });
  }

  /**
   * Token read under domains.secret.read (registered P12-D:
   * system-only, read operationClass, jobs internal-domains /
   * domain-verification). Console surfaces reach here only
   * after the controller guard authorised the operator; the
   * read tx carries no audit descriptor (read class) — operator
   * attribution for token disclosure needs coordinator lines
   * (operator roles + audited-read class), see P12-C report.
   */
  private tokenRead<T>(
    job: 'internal-domains' | 'domain-verification',
    tenantId: string | undefined,
    fn: (tx: PlatformTx) => Promise<T>,
  ): Promise<T> {
    return this.platformDb!.withPlatform(
      mintSystemContext({
        job,
        purpose: 'domains.secret.read' as PlatformPurpose,
        operationClass: 'read',
        ...(tenantId ? { tenantIds: [tenantId] } : {}),
      }),
      fn,
    );
  }

  /**
   * setMain/setRedirect guard: token row when
   * domains.secret is on (response keeps verificationToken —
   * closes the P10-D token:null divergence), else the existing
   * domains.reads guard / Prisma path.
   */
  private guardRowMaybeToken(
    tenantId: string,
    domainId: string,
    actor?: DomainWriteActor,
  ): Promise<any> {
    if (this.secretEnabled() && typeof actor !== 'string') {
      return this.tokenRead('internal-domains', tenantId, (tx) => domainTokenGuardRow(tx, tenantId, domainId));
    }
    return this.guardRead(
      actor,
      'internal-domains',
      (tx) => domainGuardRow(tx, tenantId, domainId),
      () =>
        this.prisma.tenantDomain.findFirst({
          where: { id: domainId, tenantId },
        }),
    );
  }

  async list(tenantId: string, actor?: DomainWriteActor) {
    await this.requireTenant(tenantId, actor);
    if (this.secretEnabled() && typeof actor !== 'string') {
      const rows = await this.tokenRead('internal-domains', tenantId, (tx) => domainTokenRowsForTenant(tx, tenantId));
      return this.withRedirectTargets(rows);
    }
    const rows = await this.prisma.tenantDomain.findMany({
      where: { tenantId },
      orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
    });
    return this.withRedirectTargets(rows);
  }

  async listAll(
    query: {
      status?: string;
      search?: string;
      page?: string;
      limit?: string;
    },
    actor?: DomainWriteActor,
  ) {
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

    if (this.secretEnabled() && typeof actor !== 'string' && actor) {
      // P12-C token page (console surface: operator identity
      // required — no actor stays Prisma).
      const pageResult = await this.tokenRead(
        'internal-domains',
        undefined,
        (tx) =>
          domainTokenPage(tx, {
            status: where.status,
            search: query.search?.trim() || undefined,
            skip: (page - 1) * limit,
            take: limit,
          }),
      );
      const mainByTenant = new Map(
        pageResult.primaries.map((row) => [row.tenantId, row.host]),
      );
      return {
        data: pageResult.data.map((row) => ({
          ...row,
          redirectToHost:
            row.role === 'REDIRECT'
              ? (mainByTenant.get(row.tenantId) ?? null)
              : null,
        })),
        meta: {
          page,
          limit,
          total: pageResult.total,
          totalPages: Math.ceil(pageResult.total / limit),
        },
      };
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

    const tenantIds = Array.from(new Set(data.map((row: any) => row.tenantId)));
    // P11-C: the primaries census is the non-secret leg of
    // listAll and dual-paths under domains.reads; the
    // token-bearing page rows above stay Prisma-pinned.
    const primaries = tenantIds.length
      ? await this.guardRead(
          // Console surface: no actor = Prisma, never SYSTEM.
          actor ?? 'domains-admin-no-actor',
          'domains-admin',
          (tx) => primaryHostsForTenants(tx, tenantIds),
          () =>
            this.prisma.tenantDomain.findMany({
              where: { tenantId: { in: tenantIds }, isPrimary: true },
              select: { tenantId: true, host: true },
            }),
        )
      : [];
    const mainByTenant = new Map(primaries.map((row: any) => [row.tenantId, row.host]));

    return {
      data: data.map((row: any) => ({
        ...row,
        redirectToHost:
          row.role === 'REDIRECT' ? (mainByTenant.get(row.tenantId) ?? null) : null,
      })),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async recheck(domainId: string, actor?: DomainWriteActor) {
    const domain = await this.guardRead(
      actor,
      'domain-recheck',
      (tx) => domainGuardById(tx, domainId),
      () =>
        this.prisma.tenantDomain.findUnique({
          where: { id: domainId },
          select: { id: true, tenantId: true },
        }),
    );
    if (!domain) throw new NotFoundException('Domain not found');

    const result = await this.verify(domain.tenantId, domain.id, actor);
    await this.audit.record({
      actorId: this.actorIdOf(actor),
      tenantId: domain.tenantId,
      action: 'tenant.domain.recheck',
      entity: 'TenantDomain',
      entityId: domain.id,
      after: { verified: result.verified, status: result.domain.status },
    });
    return result;
  }

  async addDomain(tenantId: string, dto: AddDomainDto, actor?: DomainWriteActor) {
    const tenant = await this.tenantForFeatureGate(tenantId, actor);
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

    const purpose = type === 'CUSTOM' ? (dto.purpose ?? 'STANDARD') : 'STANDARD';
    const verificationToken =
      type === 'CUSTOM' ? randomBytes(24).toString('hex') : null;
    const isApex = type === 'CUSTOM' ? await this.detectApex(host) : false;

    try {
      if (this.secretEnabled() && typeof actor !== 'string') {
        // P12-C token-writing create, D1 audit in-tx (token
        // never in the audit payload); enrichOne's redirect
        // main-host lookup rides the same tx.
        const domain = await this.platformDb!.withPlatform(
          this.secretWriteCtx(actor, tenantId),
          (tx) =>
            insertDomainRow(tx, {
              tenantId,
              host,
              type,
              verificationToken,
              role: purpose === 'REDIRECT' ? 'REDIRECT' : 'STANDARD',
              isApex,
              makePrimaryOnVerify: purpose === 'MAIN',
              now: new Date(),
            }),
          {
            audit: (row) => ({
              action: 'tenant.domain.add',
              entity: 'TenantDomain',
              entityId: row.id,
              tenantId,
              after: { host, type, purpose, isApex },
            }),
          },
        );
        return {
          domain,
          dns: verificationToken
            ? this.dnsInstructions(host, verificationToken, isApex)
            : null,
        };
      }
      const domain = await this.prisma.tenantDomain.create({
        data: {
          tenantId,
          host,
          type: type as any,
          status: 'PENDING',
          verificationToken,
          isPrimary: false,
          role: purpose === 'REDIRECT' ? 'REDIRECT' : 'STANDARD',
          isApex,
          makePrimaryOnVerify: purpose === 'MAIN',
        },
      });

      await this.audit.record({
        actorId: this.actorIdOf(actor),
        tenantId,
        action: 'tenant.domain.add',
        entity: 'TenantDomain',
        entityId: domain.id,
        after: { host, type, purpose, isApex },
      });

      return {
        domain: await this.enrichOne(domain, actor),
        dns: verificationToken
          ? this.dnsInstructions(host, verificationToken, isApex)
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
    actor?: DomainWriteActor,
  ): Promise<DomainVerificationResult> {
    const domain: any =
      this.secretEnabled() && typeof actor !== 'string'
        ? await this.tokenRead('domain-verification', tenantId, (tx) => domainTokenGuardRow(tx, tenantId, domainId))
        : await this.prisma.tenantDomain.findFirst({
            where: { id: domainId, tenantId },
          });
    if (!domain) throw new NotFoundException('Domain not found');

    if (domain.type !== 'CUSTOM') {
      const na: DomainCheck = {
        ok: true,
        expected: '',
        found: [],
        result: 'found',
        source: 'not-applicable',
      };
      return {
        verified: true,
        domain: await this.enrichOne(domain, actor),
        checks: {
          txt: na,
          traffic: {
            ok: true,
            via: null,
            expected: [],
            found: [],
            result: 'found',
            source: 'not-applicable',
          },
          cname: na,
        },
        dns: null,
      };
    }

    const config = this.domainConfig.getConfig();
    const isApex = await this.detectApex(domain.host, domain.isApex);
    const instructions = this.dnsInstructions(
      domain.host,
      domain.verificationToken,
      isApex,
    );
    if (!domain.verificationToken) {
      throw new BadRequestException('This domain has no verification token');
    }

    // Cache-busting lookups (public resolver + authoritative cascade).
    // Never log TXT values — they carry the verification token; the
    // result class + answering source are safe and are what operations
    // needs to tell "not published yet" from "our lookup failed".
    const [txtLookup, cnameLookup, aLookup, aaaaLookup] = await Promise.all([
      this.dnsLookup.lookupTxt(instructions.txt.name),
      this.dnsLookup.lookupCname(domain.host),
      this.dnsLookup.lookupA(domain.host),
      this.dnsLookup.lookupAaaa(domain.host),
    ]);

    const txtOk = txtLookup.values.some(
      (value) => value.trim() === domain.verificationToken,
    );
    const edgeIpv4 = config.customDomainEdgeIpv4 ?? [];
    const edgeIpv6 = config.customDomainEdgeIpv6 ?? [];
    const cnameOk = cnameLookup.values.some(
      (value) => normaliseHost(value) === config.customDomainCname,
    );
    const aOk = aLookup.values.some((value) => edgeIpv4.includes(value));
    const aaaaOk = aaaaLookup.values.some((value) =>
      edgeIpv6.includes(value.toLowerCase()),
    );
    let via: TrafficProofVia = cnameOk
      ? 'cname'
      : aOk
        ? 'a'
        : aaaaOk
          ? 'aaaa'
          : null;

    // Proxied (Cloudflare orange-cloud) hosts hide the origin record:
    // public DNS returns proxy IPs. After TXT ownership passes, a
    // signed HTTP probe through the proxy is the traffic proof. Never
    // probe before TXT — ownership first, always.
    if (txtOk && !via) {
      if (await this.probe.probe(domain.host)) via = 'http-probe';
    }
    const trafficOk = via !== null;

    this.logger.log(
      `custom-domain DNS check host=${domain.host} txt=${txtLookup.result} via ${txtLookup.source} traffic=${via ?? 'none'} cname=${cnameLookup.result} a=${aLookup.result} aaaa=${aaaaLookup.result}`,
    );

    const trafficFound = [
      ...cnameLookup.values,
      ...aLookup.values,
      ...aaaaLookup.values,
    ];
    const trafficExpected = isApex
      ? [...edgeIpv4, ...edgeIpv6]
      : [config.customDomainCname, ...edgeIpv4, ...edgeIpv6];
    const trafficResult: DomainCheckResultClass = trafficOk
      ? 'found'
      : [cnameLookup, aLookup, aaaaLookup].some(
            (lookup) => lookup.result === 'resolver-error',
          )
        ? 'resolver-error'
        : trafficFound.length > 0
          ? 'found'
          : 'not-found';
    const trafficSource =
      via === 'http-probe'
        ? 'http-probe'
        : via === 'cname'
          ? cnameLookup.source
          : via === 'a'
            ? aLookup.source
            : via === 'aaaa'
              ? aaaaLookup.source
              : cnameLookup.source;

    const checks = {
      txt: {
        ok: txtOk,
        expected: domain.verificationToken,
        found: txtLookup.values,
        result: txtLookup.result,
        source: txtLookup.source,
      },
      traffic: {
        ok: trafficOk,
        via,
        expected: trafficExpected,
        found: trafficFound,
        result: trafficResult,
        source: trafficSource,
      },
      cname: {
        ok: trafficOk,
        expected: isApex
          ? trafficExpected.join(', ')
          : config.customDomainCname,
        found: trafficFound,
        result: trafficResult,
        source: trafficSource,
      },
    };
    const verified = txtOk && trafficOk;

    if (!verified) {
      if (this.writes.enabled()) {
        // D1: facade requires an audit descriptor; the Prisma path
        // wrote none for a failed check, so this adds one
        // tenant.domain.verify.failed row on the SQL path only.
        const pending = await this.writes.write(
          actor, tenantId, 'domain-verification',
          async (tx) => {
            const row = await markDomainChecked(tx, domain.id, new Date(), isApex);
            const main = row.role === 'REDIRECT'
              ? await mainHostForTenant(tx, tenantId) : null;
            return this.withToken(row, domain.verificationToken, main?.host ?? null);
          },
          {
            action: 'tenant.domain.verify.failed',
            entity: 'TenantDomain',
            entityId: domain.id,
            tenantId,
            before: { status: domain.status },
            after: { verified: false, host: domain.host },
          },
        );
        return { verified: false, domain: pending, checks, dns: instructions };
      }
      const pending = await this.prisma.tenantDomain.update({
        where: { id: domain.id },
        data: { lastCheckedAt: new Date(), isApex },
      });
      return {
        verified: false,
        domain: await this.enrichOne(pending, actor),
        checks,
        dns: instructions,
      };
    }

    const siblings = await this.guardRead(
      actor,
      'domain-verification',
      (tx) => domainSiblings(tx, tenantId),
      () =>
        this.prisma.tenantDomain.findMany({
          where: { tenantId },
          select: { id: true, type: true, status: true, isPrimary: true, role: true },
        }),
    );
    const hasVerifiedCustomMain = siblings.some(
      (row: any) =>
        row.id !== domain.id &&
        row.isPrimary &&
        row.type === 'CUSTOM' &&
        VERIFIED_STATUSES.includes(row.status),
    );
    // Promotion rules: a REDIRECT alias never becomes main; an explicit
    // MAIN choice promotes on verify; otherwise only the first verified
    // custom host promotes (legacy behaviour) — adding shop.example.com
    // beside a www main must not steal the main host.
    const promote =
      domain.role !== 'REDIRECT' &&
      (domain.isPrimary ||
        domain.makePrimaryOnVerify ||
        !hasVerifiedCustomMain);

    const now = new Date();
    if (this.writes.enabled()) {
      const updated = await this.writes.write(
        actor, tenantId, 'domain-verification',
        async (tx) => {
          const row = await verifyDomainRow(tx, {
            tenantId, id: domain.id, now, isApex, promote,
          });
          const main = row.role === 'REDIRECT'
            ? await mainHostForTenant(tx, tenantId) : null;
          return this.withToken(row, domain.verificationToken, main?.host ?? null);
        },
        {
          action: 'tenant.domain.verify',
          entity: 'TenantDomain',
          entityId: domain.id,
          tenantId,
          before: { status: domain.status },
          after: {
            status: 'VERIFIED', host: domain.host, role: domain.role,
            isPrimary: promote, via,
          },
        },
      );
      this.redirectCache.clear();
      return { verified: true, domain: updated, checks, dns: instructions };
    }
    const ops: any[] = [];
    if (promote) {
      ops.push(
        this.prisma.tenantDomain.updateMany({
          where: { tenantId, id: { not: domain.id } },
          data: { isPrimary: false },
        }),
      );
    }
    ops.push(
      this.prisma.tenantDomain.update({
        where: { id: domain.id },
        data: {
          status: 'VERIFIED',
          verifiedAt: now,
          lastCheckedAt: now,
          tlsStatus: 'PENDING',
          isPrimary: promote,
          isApex,
          makePrimaryOnVerify: false,
        },
      }),
    );
    const results = await this.prisma.$transaction(ops);
    const updated = results[results.length - 1];
    this.redirectCache.clear();

    await this.audit.record({
      actorId: this.actorIdOf(actor),
      tenantId,
      action: 'tenant.domain.verify',
      entity: 'TenantDomain',
      entityId: domain.id,
      before: { status: domain.status },
      after: {
        status: 'VERIFIED',
        host: domain.host,
        role: domain.role,
        isPrimary: promote,
        via,
      },
    });

    return {
      verified: true,
      domain: await this.enrichOne(updated, actor),
      checks,
      dns: instructions,
    };
  }

  /** Make a verified custom host (or the platform subdomain) the main host. */
  async setMain(tenantId: string, domainId: string, actor?: DomainWriteActor) {
    const domain: any = await this.guardRowMaybeToken(tenantId, domainId, actor);
    if (!domain) throw new NotFoundException('Domain not found');
    if (domain.type === 'CUSTOM') {
      if (!VERIFIED_STATUSES.includes(domain.status)) {
        throw new BadRequestException(
          'Only a verified domain can become the main domain',
        );
      }
      const tenant = await this.tenantForFeatureGate(tenantId, actor);
      if (!tenant) throw new NotFoundException('Tenant not found');
      this.assertCustomDomainFeature(tenant);
    }
    if (this.writes.enabled()) {
      const updated = await this.writes.write(
        actor, tenantId, 'internal-domains',
        async (tx) => this.withToken(
          await setMainDomainRow(tx, tenantId, domain.id, new Date()),
          domain.verificationToken, null,
        ),
        {
          action: 'tenant.domain.set-main',
          entity: 'TenantDomain',
          entityId: domain.id,
          tenantId,
          after: { host: domain.host },
        },
      );
      this.redirectCache.clear();
      return updated;
    }
    const [, updated] = await this.prisma.$transaction([
      this.prisma.tenantDomain.updateMany({
        where: { tenantId, id: { not: domain.id } },
        data: { isPrimary: false },
      }),
      this.prisma.tenantDomain.update({
        where: { id: domain.id },
        data: { isPrimary: true, role: 'STANDARD', makePrimaryOnVerify: false },
      }),
    ]);
    this.redirectCache.clear();
    await this.audit.record({
      actorId: this.actorIdOf(actor),
      tenantId,
      action: 'tenant.domain.set-main',
      entity: 'TenantDomain',
      entityId: domain.id,
      after: { host: domain.host },
    });
    return this.enrichOne(updated, actor);
  }

  /** Explicitly turn a verified custom host into / out of a redirect alias. */
  async setRedirect(
    tenantId: string,
    domainId: string,
    enabled: boolean,
    actor?: DomainWriteActor,
  ) {
    const domain: any = await this.guardRowMaybeToken(tenantId, domainId, actor);
    if (!domain) throw new NotFoundException('Domain not found');
    if (domain.type !== 'CUSTOM') {
      throw new BadRequestException(
        'Only a custom domain can redirect to the main domain',
      );
    }
    if (enabled) {
      if (!VERIFIED_STATUSES.includes(domain.status)) {
        throw new BadRequestException(
          'Only a verified domain can redirect to the main domain',
        );
      }
      if (domain.isPrimary) {
        throw new BadRequestException(
          'The main domain cannot redirect to itself — make another domain main first',
        );
      }
      const tenant = await this.tenantForFeatureGate(tenantId, actor);
      if (!tenant) throw new NotFoundException('Tenant not found');
      this.assertCustomDomainFeature(tenant);
    }
    if (this.writes.enabled()) {
      const updated = await this.writes.write(
        actor, tenantId, 'internal-domains',
        async (tx) => {
          const row = await setDomainRedirectRow(tx, domain.id, enabled, new Date());
          const main = row.role === 'REDIRECT'
            ? await mainHostForTenant(tx, tenantId) : null;
          return this.withToken(row, domain.verificationToken, main?.host ?? null);
        },
        {
          action: enabled
            ? 'tenant.domain.redirect.enable'
            : 'tenant.domain.redirect.disable',
          entity: 'TenantDomain',
          entityId: domain.id,
          tenantId,
          after: { host: domain.host, enabled },
        },
      );
      this.redirectCache.clear();
      return updated;
    }
    const updated = await this.prisma.tenantDomain.update({
      where: { id: domain.id },
      data: { role: enabled ? 'REDIRECT' : 'STANDARD' },
    });
    this.redirectCache.clear();
    await this.audit.record({
      actorId: this.actorIdOf(actor),
      tenantId,
      action: enabled
        ? 'tenant.domain.redirect.enable'
        : 'tenant.domain.redirect.disable',
      entity: 'TenantDomain',
      entityId: domain.id,
      after: { host: domain.host, enabled },
    });
    return this.enrichOne(updated, actor);
  }

  async remove(tenantId: string, domainId: string, actor?: DomainWriteActor) {
    const domain: any = await this.guardRead(
      actor,
      'internal-domains',
      (tx) => domainGuardRow(tx, tenantId, domainId),
      () =>
        this.prisma.tenantDomain.findFirst({
          where: { id: domainId, tenantId },
        }),
    );
    if (!domain) throw new NotFoundException('Domain not found');
    if (domain.type !== 'CUSTOM') {
      throw new BadRequestException('The primary tenant subdomain cannot be removed');
    }
    if (domain.isPrimary) {
      const redirects = await this.guardRead(
        actor,
        'internal-domains',
        (tx) => redirectDomainCount(tx, tenantId, domain.id),
        () =>
          this.prisma.tenantDomain.count({
            where: { tenantId, role: 'REDIRECT', id: { not: domain.id } },
          }),
      );
      if (redirects > 0) {
        throw new ConflictException(
          'Redirect domains point to this main domain — make another domain main or remove the redirects first',
        );
      }
    }

    if (this.writes.enabled()) {
      const result = await this.writes.write(
        actor, tenantId, 'internal-domains',
        (tx) => removeDomainRow(tx, {
          tenantId, id: domain.id,
          wasPrimary: domain.isPrimary, now: new Date(),
        }),
        {
          action: 'tenant.domain.remove',
          entity: 'TenantDomain',
          entityId: domain.id,
          tenantId,
          before: { host: domain.host, type: domain.type },
        },
      );
      this.redirectCache.clear();
      return result;
    }
    await this.prisma.tenantDomain.delete({ where: { id: domain.id } });
    this.redirectCache.clear();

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
      actorId: this.actorIdOf(actor),
      tenantId,
      action: 'tenant.domain.remove',
      entity: 'TenantDomain',
      entityId: domain.id,
      before: { host: domain.host, type: domain.type },
    });

    return { deleted: true, domainId: domain.id };
  }

  /**
   * Edge redirect resolution: the main host a verified REDIRECT alias
   * points to, or null (serve normally). Target always comes from the
   * tenant's stored main row — never from request input.
   */
  async resolveRedirectTarget(rawHost: string): Promise<string | null> {
    const host = normaliseHost(rawHost);
    if (!host) return null;
    // Platform apex (bare primary domain): the Caddyfile's explicit
    // {$SAAS_PRIMARY_DOMAIN} redirect block is the fast path, but it
    // only matches when the stack env sets the var for the current
    // environment — staging drifted and the apex was never routed
    // (2026-12-07: https://staging.ecomate.bd served nothing while
    // https://www.staging.ecomate.bd worked). Fallback here, using the
    // same model as tenant REDIRECT aliases: 308 page paths to the
    // canonical www host, path+query preserved (the edge-redirect
    // controller builds the Location). /api/* is answered on the alias
    // host by the :443 @api handle before forward_auth runs.
    const primaryDomain = normaliseHost(
      this.domainConfig.getConfig().primaryDomain,
    );
    if (primaryDomain && host === primaryDomain) {
      return `www.${primaryDomain}`;
    }
    const cached = this.redirectCache.get(host);
    if (cached && cached.expiresAt > Date.now()) return cached.target;

    const domain = this.reads.enabled()
      ? await this.reads.systemRead('edge-redirect', (tx) =>
          redirectDomainByHost(tx, host),
        )
      : await this.prisma.tenantDomain.findUnique({
          where: { host },
          select: {
            tenantId: true,
            type: true,
            role: true,
            status: true,
            isPrimary: true,
            tenant: { select: { status: true } },
          },
        });
    let target: string | null = null;
    if (
      domain &&
      domain.type === 'CUSTOM' &&
      domain.role === 'REDIRECT' &&
      !domain.isPrimary &&
      VERIFIED_STATUSES.includes(domain.status) &&
      domain.tenant.status !== 'DELETED'
    ) {
      const main = this.reads.enabled()
        ? await this.reads.systemRead('edge-redirect', (tx) =>
            mainHostForTenant(tx, domain.tenantId),
          )
        : await this.prisma.tenantDomain.findFirst({
            where: { tenantId: domain.tenantId, isPrimary: true },
            select: { host: true },
          });
      if (main && main.host !== host) target = main.host;
    }
    if (!this.redirectCache.has(host) && this.redirectCache.size >= 1000) {
      const now = Date.now();
      for (const [key, entry] of this.redirectCache) {
        if (entry.expiresAt <= now) this.redirectCache.delete(key);
      }
      if (this.redirectCache.size >= 1000) {
        const oldest = this.redirectCache.keys().next().value;
        if (oldest) this.redirectCache.delete(oldest);
      }
    }
    this.redirectCache.set(host, { target, expiresAt: Date.now() + 15_000 });
    return target;
  }

  async isTlsHostAllowed(rawHost: string): Promise<boolean> {
    const host = normaliseHost(rawHost);
    if (!host) return false;
    // Platform apex: the bare primary domain has no TenantDomain row
    // and resolveHost() reports it as platform/landing, not tenant —
    // without this the on-demand TLS ask 404s and Caddy never issues
    // a certificate for the apex, so nothing answers there at all
    // (staging.ecomate.bd, 2026-12-07). The :443 forward_auth then
    // 308s page paths to the www host (resolveRedirectTarget above).
    const primaryDomain = normaliseHost(
      this.domainConfig.getConfig().primaryDomain,
    );
    if (primaryDomain && host === primaryDomain) return true;
    const domain = this.reads.enabled()
      ? await this.reads.systemRead('tls-ask', (tx) =>
          tlsDomainByHost(tx, host),
        )
      : await this.prisma.tenantDomain.findUnique({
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
    const tenant = this.reads.enabled()
      ? await this.reads.systemRead('tls-ask', (tx) =>
          tenantStatusBySlug(tx, resolution.slug),
        )
      : await this.prisma.tenant.findUnique({
          where: { slug: resolution.slug },
          select: { status: true },
        });
    return !!tenant && tenant.status !== 'DELETED';
  }

  /** DNS instructions for a host; shared by tenant + console views. */
  dnsInstructions(
    host: string,
    token: string | null,
    isApex = false,
  ): DomainDnsInstructions {
    const config = this.domainConfig.getConfig();
    const txt = { name: `_ecomate-verify.${host}`, value: token ?? '' };
    if (isApex) {
      const a = (config.customDomainEdgeIpv4 ?? []).map((value) => ({
        name: host,
        value,
      }));
      const aaaa = (config.customDomainEdgeIpv6 ?? []).map((value) => ({
        name: host,
        value,
      }));
      return {
        mode: 'apex',
        records: [
          ...a.map((record) => ({ type: 'A' as const, ...record })),
          ...aaaa.map((record) => ({ type: 'AAAA' as const, ...record })),
          { type: 'TXT' as const, ...txt },
        ],
        cname: null,
        a,
        aaaa,
        txt,
        edgeConfigured: a.length + aaaa.length > 0,
      };
    }
    const cname = { name: host, value: config.customDomainCname };
    return {
      mode: 'cname',
      records: [
        { type: 'CNAME' as const, ...cname },
        { type: 'TXT' as const, ...txt },
      ],
      cname,
      a: [],
      aaaa: [],
      txt,
      edgeConfigured: true,
    };
  }

  private async detectApex(host: string, fallback = false): Promise<boolean> {
    try {
      const apex = await this.dnsLookup.isZoneApex(host);
      if (apex !== null) return apex;
    } catch {
      // Fall through to the stored/heuristic value.
    }
    return fallback || host.split('.').length <= 2;
  }

  private withRedirectTargets(rows: any[]) {
    const main = rows.find((row) => row.isPrimary);
    return rows.map((row) => ({
      ...row,
      redirectToHost: row.role === 'REDIRECT' ? (main?.host ?? null) : null,
    }));
  }

  private async enrichOne(domain: any, actor?: DomainWriteActor) {
    if (!domain || domain.role !== 'REDIRECT') {
      return { ...domain, redirectToHost: null };
    }
    const main = await this.guardRead(
      actor,
      'internal-domains',
      (tx) => mainHostForTenant(tx, domain.tenantId),
      () =>
        this.prisma.tenantDomain.findFirst({
          where: { tenantId: domain.tenantId, isPrimary: true },
          select: { host: true },
        }),
    );
    return { ...domain, redirectToHost: main?.host ?? null };
  }

  private async tenantForFeatureGate(
    tenantId: string,
    actor?: DomainWriteActor,
  ) {
    return this.guardRead(
      actor,
      'internal-domains',
      (tx) => tenantFeatureGateRow(tx, tenantId, new Date()),
      () => this.prismaTenantForFeatureGate(tenantId),
    );
  }

  private async prismaTenantForFeatureGate(tenantId: string) {
    return this.prisma.tenant.findUnique({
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
              select: { addOn: { select: { slug: true, features: true } } },
            },
          },
        },
        purchases: {
          where: { status: 'APPLIED', type: 'FEATURE_UNLOCK' },
          select: { type: true, effect: true },
        },
      },
    });
  }

  private async requireTenant(
    tenantId: string,
    actor?: DomainWriteActor,
  ) {
    const tenant = await this.guardRead(
      actor,
      'internal-domains',
      (tx) => tenantExistsRow(tx, tenantId),
      () =>
        this.prisma.tenant.findUnique({
          where: { id: tenantId },
          select: { id: true },
        }),
    );
    if (!tenant) throw new NotFoundException('Tenant not found');
  }

  private assertCustomDomainFeature(tenant: {
    planVersion?: { features: string[] } | null;
    subscription?: {
      planVersion?: { features: string[] } | null;
      addOns?: Array<{ addOn: { features: unknown; slug?: unknown } | null }> | null;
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
}
