import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { csvCell } from '../common/csv-cell';
import { AdDispatchService } from '../ad-dispatch/ad-dispatch.service';
import { AuditService } from '../common/audit.service';
import { PlatformMailService } from '../common/platform-mail.service';
import { RedisRateLimitService } from '../common/rate-limit/redis-rate-limit.service';
import { PlatformPrismaService } from '../prisma/prisma.service';
import { CaptchaService } from '../signup/captcha.service';
import { ConvertLeadDto } from './dto/convert-lead.dto';
import { CreateLeadDto } from './dto/create-lead.dto';
import { AssignLeadDto } from './dto/assign-lead.dto';
import { UpdateLeadFollowUpDto } from './dto/update-lead-followup.dto';
import { UpdateLeadNotesDto } from './dto/update-lead-notes.dto';
import { UpdateLeadStatusDto } from './dto/update-lead-status.dto';
import { classifyContact } from './lead-contact';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PlatformDatabaseService,
  mintOperatorContext,
  mintPublicCaptureContext,
  type PlatformClosureKey,
} from '../database';
import {
  assignLeadRow,
  claimLeadRow,
  convertLeadRow,
  forceOpenLeadRow,
  heartbeatLeadRow,
  releaseLeadRow,
  requestClaimRow,
  insertPublicLead,
  updateLeadFollowUpRow,
  updateLeadNotesRow,
  updateLeadStatusRow,
  type LeadWriteOutcome,
} from './leads.writes.drizzle';
import {
  claimStatusLead,
  detailLead,
  exportLeadRows,
  listAssignees,
  listLeads,
} from './leads.drizzle';

/** Authenticated operator identity for dual-path context minting. */
export interface LeadActor {
  id: string;
  role: string;
}

const IP_LIMIT = 5;
const IP_WINDOW_MS = 10 * 60_000;

/** CSV export cap (same as the reference panel's 10,000-row cap). */
export const LEAD_EXPORT_MAX_ROWS = 10_000;

export const LEAD_STATUSES = [
  'NEW',
  'CONTACTED',
  'QUALIFIED',
  'DEMO_SCHEDULED',
  'WON',
  'LOST',
  'CLOSED',
] as const;

/**
 * Terminal statuses: a lead in one of these is never overdue, however
 * old its follow-up date is (audit §4 item 12).
 */
export const LEAD_TERMINAL_STATUSES = ['WON', 'CLOSED', 'LOST'] as const;

/** Roles that can be assigned a lead — the same triage roles that can
 * act on leads (READONLY is login-and-own-profile only). */
export const LEAD_ASSIGNABLE_ROLES = [
  'SUPERADMIN',
  'BILLING',
  'SUPPORT',
] as const;

/**
 * The overdue rule, in one place (audit §4 item 12): a follow-up date
 * in the past on a lead that is NOT in a terminal status. The list
 * filter (buildWhere) and the console (lib/leads isLeadOverdue) must
 * both match this — the unit specs pin all three.
 */
export function isLeadOverdue(
  lead: { status: string; followUpAt?: Date | string | null },
  now: Date = new Date(),
): boolean {
  if (!lead.followUpAt) return false;
  if (
    (LEAD_TERMINAL_STATUSES as readonly string[]).includes(lead.status)
  ) {
    return false;
  }
  const due = lead.followUpAt instanceof Date
    ? lead.followUpAt
    : new Date(lead.followUpAt);
  return due.getTime() < now.getTime();
}

/** Lead detail shape the console renders: the converted tenant AND the
 * assigned operator. Shared by list/detail/assign/follow-up/notes so
 * the modal can refresh from any mutation response. The claim holder
 * is id + name ONLY (operator name, no email — D5). */
const LEAD_DETAIL_INCLUDE = {
  convertedTenant: { select: { id: true, name: true, slug: true } },
  assignedTo: { select: { id: true, name: true, email: true } },
  claimedBy: { select: { id: true, name: true } },
} as const;

/**
 * Claim lock window (D5): a claim lives 90s, the console heartbeats
 * every ~30s while the lead is open in work mode. Expiry is the truth
 * — release-on-close is only an optimisation, so a crashed tab or a
 * lost beacon frees the lead within this window, never wedges it.
 */
export const LEAD_CLAIM_TTL_SECONDS = 90;

export interface LeadClaimState {
  claimedById: string | null;
  holderName: string | null;
  claimedAt: Date | string | null;
  claimExpiresAt: Date | string | null;
  isHolder: boolean;
}

export interface LeadClaimRequestView {
  id: string;
  requestedById: string;
  requestedByName: string;
  createdAt: Date | string;
}

/** A claim is live only while unexpired; an expired claim is no claim. */
export function isLeadClaimActive(
  lead: { claimedById?: string | null; claimExpiresAt?: Date | string | null },
  now: Date = new Date(),
): boolean {
  if (!lead.claimedById || !lead.claimExpiresAt) return false;
  return new Date(lead.claimExpiresAt).getTime() > now.getTime();
}

export interface LeadRequestMeta {
  ip?: string;
  userAgent?: string;
}

export function leadNotificationEmail(): string {
  return process.env.PLATFORM_LEAD_EMAIL || 'sales@ecomate.bd';
}

@Injectable()
export class LeadsService {
  private readonly logger = new Logger(LeadsService.name);

  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly captcha: CaptchaService,
    private readonly rateLimit: RedisRateLimitService,
    private readonly mail: PlatformMailService,
    private readonly audit: AuditService,
    // Optional so existing specs constructing LeadsService without it
    // keep working; the hooks guard with `?.` (Nest always injects it
    // — LeadsModule imports AdDispatchModule).
    private readonly adDispatch?: AdDispatchService,
    // Platform P1 dual-path (flag OFF = Prisma byte-identical). Optional
    // for direct-construction specs; Nest injects via LeadsModule imports.
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  private leadsReadsEnabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags?.isEnabled('leads.reads')
    );
  }

  /**
   * Platform P5-E dual-path public capture (flag OFF = Prisma
   * byte-identical in create()). COORDINATOR INTEGRATION (shared
   * files, not edited here): register closure
   * 'leads.public-capture' + env pass-throughs OFF. Purpose
   * 'leads.public-capture' is ALREADY registered (public-capture
   * identity, write).
   *
   * Packet40-E leads.writes (flag OFF, claim-soak gate — no flip
   * before soak/D6): audited legs (force-open, status, assign,
   * follow-up, notes, convert) dual-path under 'leads.write' with
   * in-tx audit. Packet41-E: audit-null claim legs (claim/
   * heartbeat/release/request) dual-path too via the narrow
   * PLATFORM_AUDIT_NULL_PURPOSES facade form (explicit null,
   * operator+write only; holder change still audits in-tx).
   * Flag ON without a threaded {id, role} actor fails closed,
   * never SYSTEM attribution. Flip remains Boss/coordinator +
   * claim-soak gated; flag OFF = Prisma byte-identical.
   */
  private publicCaptureEnabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags?.isEnabled(
        'leads.public-capture' as PlatformClosureKey,
      )
    );
  }

  private leadsWritesEnabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags?.isEnabled('leads.writes' as PlatformClosureKey)
    );
  }

  /**
   * Run one leads.writes leaf; descriptor inserted in-tx (D1),
   * explicit null only from the Prisma-unaudited claim legs
   * (Packet41-E audit-null allowlist, 'leads.write').
   */
  private async runLeadWrite<T>(
    actor: LeadActor | undefined,
    leaf: (
      tx: Parameters<Parameters<PlatformDatabaseService['withPlatform']>[1]>[0],
    ) => Promise<LeadWriteOutcome<T>>,
  ): Promise<T> {
    const outcome = await this.platformDb!.withPlatform(
      this.operatorCtx(actor, 'leads.write', 'write'),
      (tx) => leaf(tx),
      { audit: (o: LeadWriteOutcome<T>) => o.audit },
    );
    return outcome.result;
  }

  private operatorCtx(
    actor: LeadActor | undefined,
    purpose: 'leads.read' | 'leads.export' | 'leads.write',
    operationClass: 'read' | 'write',
  ) {
    if (!actor?.id || !actor?.role) {
      throw new BadRequestException(
        purpose === 'leads.write'
        ? 'Operator identity is required for this write'
        : 'Operator identity is required for this read',
      );
    }
    return mintOperatorContext({
      operatorId: actor.id,
      role: actor.role as never,
      purpose,
      operationClass,
    });
  }

  /**
   * Expired claims are presented as no claim: the row keeps the stale
   * holder until the next claim overwrites it, but list/detail must
   * never show a holder whose window already ended.
   */
  private presentLead<T extends Record<string, any>>(lead: T): T {
    if (lead && lead.claimedById && !isLeadClaimActive(lead)) {
      return {
        ...lead,
        claimedById: null,
        claimedBy: null,
        claimedAt: null,
        claimExpiresAt: null,
      };
    }
    return lead;
  }

  /**
   * The server-side mutation guard (D5): a mutation's conditional
   * UPDATE only matches when the lead is unclaimed, the claim expired,
   * or the caller IS the holder. A second operator calling the API
   * directly gets 409 — the lock is never UI-only. No actor (should
   * not happen behind the roles guard) matches only unclaimed/expired.
   */
  private claimGuardWhere(actorId?: string) {
    const or: any[] = [
      { claimedById: null },
      { claimExpiresAt: null },
      { claimExpiresAt: { lt: new Date() } },
    ];
    if (actorId) or.push({ claimedById: actorId });
    return { OR: or };
  }

  private isRecordNotFound(err: unknown): boolean {
    return (
      typeof err === 'object' &&
      err !== null &&
      (err as { code?: string }).code === 'P2025'
    );
  }

  /** Current live holder (id + name only), or null when unclaimed/expired. */
  private async liveClaim(id: string) {
    const lead = await this.prisma.lead.findUnique({
      where: { id },
      select: {
        claimedById: true,
        claimedAt: true,
        claimExpiresAt: true,
        claimedBy: { select: { id: true, name: true } },
      },
    });
    if (!lead) return { exists: false as const, claim: null };
    if (!isLeadClaimActive(lead)) return { exists: true as const, claim: null };
    return {
      exists: true as const,
      claim: {
        claimedById: lead.claimedById,
        holderName: lead.claimedBy?.name ?? null,
        claimedAt: lead.claimedAt,
        claimExpiresAt: lead.claimExpiresAt,
      },
    };
  }

  /** 409 naming the holder (operator name only, no other PII). */
  private async throwClaimConflict(id: string): Promise<never> {
    const { exists, claim } = await this.liveClaim(id);
    if (!exists) throw new NotFoundException('Lead not found');
    const holderName = claim?.holderName ?? 'Another operator';
    throw new ConflictException({
      message: `${holderName} is working on this lead.`,
      code: 'LEAD_CLAIMED',
      claim,
    });
  }

  /**
   * Run a lead mutation under the claim guard: the conditional UPDATE
   * is the enforcement (never read-then-write). Zero matched rows
   * surfaces as P2025 from Prisma's extended-where update; that is
   * either a missing lead (404) or another operator's live claim (409).
   */
  private async guardedLeadUpdate(
    id: string,
    actorId: string | undefined,
    data: Record<string, any>,
  ) {
    try {
      const updated = await this.prisma.lead.update({
        where: { id, ...this.claimGuardWhere(actorId) } as any,
        data,
        include: LEAD_DETAIL_INCLUDE,
      });
      return this.presentLead(updated);
    } catch (err) {
      if (this.isRecordNotFound(err)) await this.throwClaimConflict(id);
      throw err;
    }
  }

  /** Pending Notify requests for the current holder of a lead. */
  private async pendingClaimRequests(
    leadId: string,
    holderId: string,
  ): Promise<LeadClaimRequestView[]> {
    const rows = await this.prisma.leadClaimRequest.findMany({
      where: { leadId, holderId, acknowledgedAt: null },
      include: { requestedBy: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((row: any) => ({
      id: row.id,
      requestedById: row.requestedById,
      requestedByName: row.requestedBy?.name ?? 'Another operator',
      createdAt: row.createdAt,
    }));
  }

  /** Claim ended: every pending Notify for the lead is acknowledged. */
  private async acknowledgeClaimRequests(
    client: any,
    leadId: string,
  ): Promise<void> {
    await client.leadClaimRequest.updateMany({
      where: { leadId, acknowledgedAt: null },
      data: { acknowledgedAt: new Date() },
    });
  }

  private requireActor(actorId?: string): string {
    if (!actorId) {
      throw new ForbiddenException('An operator session is required');
    }
    return actorId;
  }

  async create(dto: CreateLeadDto, meta: LeadRequestMeta = {}) {
    const ipKey = meta.ip || 'unknown';
    await this.rateLimit.assert(
      `lead:ip:${ipKey}`,
      IP_LIMIT,
      IP_WINDOW_MS,
      'Too many lead submissions from this address. Please try again later.',
    );

    // Turnstile is verify-IF-present for leads — deliberately different
    // from signup, which fails closed. A lead is a low-privilege record
    // (no account, no provisioning) and the form must work on staging
    // without Turnstile keys; the per-IP rate limit is the abuse control.
    // A token that IS provided is verified when a secret is configured,
    // and a failed verification rejects the submit (a forged token is
    // worse than no token).
    if (dto.turnstileToken && this.captcha.isConfigured()) {
      const result = await this.captcha.verify(dto.turnstileToken, meta.ip);
      if (!result.ok) {
        throw new BadRequestException(
          'Human verification failed. Please complete the challenge and try again.',
        );
      }
    }

    const name = dto.name.trim();
    if (name.length < 2 || name.length > 100) {
      throw new BadRequestException('Name must be 2–100 characters');
    }
    const contact = dto.contact.trim();
    const contactType = classifyContact(contact);
    if (!contactType) {
      throw new BadRequestException(
        'Contact must be a valid email address or phone number',
      );
    }
    const message = dto.message?.trim() ? dto.message.trim() : null;
    const monthlyOrders = dto.monthlyOrders?.trim()
      ? dto.monthlyOrders.trim()
      : null;
    const consentText = dto.consentText?.trim()
      ? dto.consentText.trim()
      : null;
    const utmSource = dto.utmSource?.trim() ? dto.utmSource.trim() : null;
    const utmCampaign = dto.utmCampaign?.trim()
      ? dto.utmCampaign.trim()
      : null;
    // Ad attribution capture (CMS batch 2, item 21): blank = absent.
    const fbp = dto.fbp?.trim() ? dto.fbp.trim() : null;
    const fbc = dto.fbc?.trim() ? dto.fbc.trim() : null;
    const eventId = dto.eventId?.trim() ? dto.eventId.trim() : null;
    const ttclid = dto.ttclid?.trim() ? dto.ttclid.trim() : null;
    const tiktokEventId = dto.tiktokEventId?.trim()
      ? dto.tiktokEventId.trim()
      : null;

    const capture = {
      name,
      contact,
      contactType,
      message,
      monthlyOrders,
      consentGiven: dto.consentGiven ?? false,
      consentText,
      utmSource,
      utmCampaign,
      fbp,
      fbc,
      eventId,
      ttclid,
      tiktokEventId,
      ip: meta.ip || null,
      userAgent: meta.userAgent || null,
    };
    // Dual-path insert (P5-E): rate-limit/Turnstile above and the
    // dispatch/mail hooks below are outside the tx on both paths.
    // SQL path adds one SYSTEM 'lead.created' audit row in-tx (D1;
    // Prisma path has none — audit-count gain flagged at flip).
    const lead = this.publicCaptureEnabled()
      ? await this.platformDb!.withPlatform(
          mintPublicCaptureContext({
            ip: meta.ip,
            userAgent: meta.userAgent,
          }),
          (tx) => insertPublicLead(tx, capture),
          {
            audit: (created) => ({
              action: 'lead.created',
              entity: 'Lead',
              entityId: created.id,
              // No name/contact PII in the audit row.
              after: {
                contactType: created.contactType,
                source: created.source,
                utmSource: created.utmSource,
                utmCampaign: created.utmCampaign,
              },
            }),
          },
        )
      : await this.prisma.lead.create({ data: capture });

    // Ad dispatch (CMS batch 2, item 21): instant-mode platforms
    // enqueue a dispatch for the new lead. Fire-and-forget — the
    // service never throws (a dispatch failure must not fail the
    // lead submit).
    void this.adDispatch?.onLeadCreated(lead);

    // Notify sales — best effort only. A lead submit must NEVER fail
    // because mail is down or unconfigured: the row is already persisted
    // and the console lists it regardless.
    if (this.mail.isConfigured()) {
      try {
        await this.mail.sendLeadNotification({
          to: leadNotificationEmail(),
          name,
          contact,
          contactType,
          message,
          monthlyOrders,
        });
      } catch (err) {
        this.logger.warn(
          `Lead notification failed for lead ${lead.id}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    return { id: lead.id };
  }

  private buildWhere(query: {
    status?: string;
    search?: string;
    overdue?: string;
  }) {
    const where: any = {};
    if (query.status && (LEAD_STATUSES as readonly string[]).includes(query.status)) {
      where.status = query.status;
    }
    // Substring search across the triage fields (name/contact/message),
    // case-insensitive. ILIKE scan, like the global search — pg_trgm is
    // the noted follow-up if lead volume ever makes this slow.
    const search = query.search?.trim();
    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { contact: { contains: search, mode: 'insensitive' } },
        { message: { contains: search, mode: 'insensitive' } },
      ];
    }
    // Overdue worklist (Batch 2, item 12): followUpAt in the past on a
    // non-terminal lead. An explicit status filter takes precedence over
    // the terminal-status exclusion (status=WON + overdue=true returns
    // WON leads with a past follow-up — the operator asked for WON).
    if (query.overdue === 'true') {
      where.followUpAt = { lt: new Date() };
      if (!where.status) {
        where.status = { notIn: [...LEAD_TERMINAL_STATUSES] };
      }
    }
    return where;
  }

  async list(
    query: {
      page?: string;
      limit?: string;
      status?: string;
      search?: string;
      overdue?: string;
    },
    actor?: LeadActor,
  ) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    if (this.leadsReadsEnabled()) {
      const { data, total } = await this.platformDb!.withPlatform(
        this.operatorCtx(actor, 'leads.read', 'read'),
        (tx) =>
          listLeads(tx, {
            page,
            limit,
            // Same allowlist buildWhere applies on the Prisma branch.
            status:
              query.status &&
              (LEAD_STATUSES as readonly string[]).includes(query.status)
                ? query.status
                : undefined,
            search: query.search,
            overdue: query.overdue,
          }),
      );
      return {
        // Packet39-F: expired-claim masking parity with the Prisma
        // branch below (presentLead) — the SQL rows now carry the
        // claim fields, so a stale holder must not render as live.
        data: data.map((lead: any) => this.presentLead(lead)),
        meta: {
          page,
          limit,
          total,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
      };
    }
    const where = this.buildWhere(query);

    const [data, total] = await this.prisma.$transaction([
      this.prisma.lead.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        // The console opens the detail modal from the list row, so the
        // list must carry the converted tenant too (else the modal's
        // "Converted to tenant" link never renders).
        include: LEAD_DETAIL_INCLUDE,
      }),
      this.prisma.lead.count({ where }),
    ]);

    return {
      data: data.map((lead: any) => this.presentLead(lead)),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  /**
   * CSV export rows (Batch 1, item 9): same filters as list(), newest
   * first, capped at LEAD_EXPORT_MAX_ROWS. `truncated` tells the caller
   * the cap bit. The controller audits the export.
   */
  async exportRows(
    query: {
      status?: string;
      search?: string;
      overdue?: string;
    },
    actor?: LeadActor,
  ) {
    if (this.leadsReadsEnabled()) {
      // D1: export audit in-tx fail-closed (design §4); controller must
      // not double-audit when `audited` is true.
      const result = await this.platformDb!.withPlatform(
        this.operatorCtx(actor, 'leads.export', 'write'),
        (tx) =>
          exportLeadRows(tx, { ...query, cap: LEAD_EXPORT_MAX_ROWS }),
        {
          audit: (r: { rows: unknown[]; truncated: boolean }) => ({
            action: 'lead.export',
            entity: 'Lead',
            entityId: 'export',
            after: {
              rows: r.rows.length,
              truncated: r.truncated,
              status: query.status ?? null,
              search: query.search ?? null,
              overdue: query.overdue ?? null,
            },
          }),
        },
      );
      return { ...result, audited: true };
    }
    const where = this.buildWhere(query);
    const rows = await this.prisma.lead.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: LEAD_EXPORT_MAX_ROWS + 1,
    });
    const truncated = rows.length > LEAD_EXPORT_MAX_ROWS;
    return { rows: rows.slice(0, LEAD_EXPORT_MAX_ROWS), truncated, audited: false };
  }

  toCsv(rows: any[]): string {
    const header = [
      'id',
      'createdAt',
      'name',
      'contact',
      'contactType',
      'monthlyOrders',
      'message',
      'status',
      'source',
      'utmSource',
      'utmCampaign',
      'consentGiven',
      'convertedTenantId',
    ];
    const lines = rows.map((row) =>
      [
        row.id,
        row.createdAt instanceof Date
          ? row.createdAt.toISOString()
          : row.createdAt,
        row.name,
        row.contact,
        row.contactType,
        row.monthlyOrders,
        row.message,
        row.status,
        row.source,
        row.utmSource,
        row.utmCampaign,
        row.consentGiven,
        row.convertedTenantId,
      ]
        .map(csvCell)
        .join(','),
    );
    return [header.join(','), ...lines].join('\n');
  }

  async detail(id: string, actor?: LeadActor) {
    if (this.leadsReadsEnabled()) {
      const lead = await this.platformDb!.withPlatform(
        this.operatorCtx(actor, 'leads.read', 'read'),
        (tx) => detailLead(tx, id),
      );
      if (!lead) throw new NotFoundException('Lead not found');
      return this.presentLead(lead);
    }
    const lead = await this.prisma.lead.findUnique({
      where: { id },
      include: LEAD_DETAIL_INCLUDE,
    });
    if (!lead) throw new NotFoundException('Lead not found');
    return this.presentLead(lead);
  }

  /**
   * Claim the lead for work (D5). ONE atomic conditional UPDATE —
   * never read-then-write: it matches only when unclaimed, expired,
   * or already held by the caller (re-claim = heartbeat, claimedAt
   * kept). Zero rows = another operator holds it → 409 with the
   * holder's name. The prev-holder CTE feeds the audit row only; the
   * WHERE clause is the authoritative guard. Claim is audited when
   * the holder actually changes; heartbeat/re-claim never audits.
   */
  async claim(id: string, actorId?: string, actor?: LeadActor) {
    const me = this.requireActor(actorId);
    if (this.leadsWritesEnabled()) {
      return this.runLeadWrite(actor, (tx) => claimLeadRow(tx, id, me));
    }
    const rows = await this.prisma.$queryRaw<
      Array<{
        claimedById: string;
        claimedAt: Date;
        claimExpiresAt: Date;
        prevClaimedById: string | null;
      }>
    >`
      WITH prev AS (
        SELECT "claimedById" AS "prevClaimedById" FROM "Lead" WHERE "id" = ${id}
      )
      UPDATE "Lead" SET
        "claimedById" = ${me},
        "claimedAt" = CASE
          WHEN "Lead"."claimedById" = ${me}
            AND "Lead"."claimExpiresAt" > now()
          THEN "Lead"."claimedAt" ELSE now() END,
        "claimExpiresAt" = now() + (${LEAD_CLAIM_TTL_SECONDS} * interval '1 second'),
        "updatedAt" = now()
      FROM prev
      WHERE "Lead"."id" = ${id}
        AND ("Lead"."claimedById" IS NULL
          OR "Lead"."claimExpiresAt" IS NULL
          OR "Lead"."claimExpiresAt" < now()
          OR "Lead"."claimedById" = ${me})
      RETURNING "Lead"."claimedById", "Lead"."claimedAt",
        "Lead"."claimExpiresAt", prev."prevClaimedById"`;
    if (rows.length === 0) await this.throwClaimConflict(id);
    const row = rows[0];
    if (row.prevClaimedById !== me) {
      await this.audit.record({
        actorId: me,
        action: 'lead.claimed',
        entity: 'Lead',
        entityId: id,
        before: { claimedById: row.prevClaimedById ?? null },
        after: { claimedById: me },
      });
    }
    const holder = await this.prisma.platformUser.findUnique({
      where: { id: me },
      select: { name: true },
    });
    return {
      claimedById: me,
      holderName: holder?.name ?? null,
      claimedAt: row.claimedAt,
      claimExpiresAt: row.claimExpiresAt,
      isHolder: true,
      pendingRequests: await this.pendingClaimRequests(id, me),
    };
  }

  /**
   * Heartbeat: extend the caller's live claim by the full window.
   * Holder-only conditional UPDATE — a non-holder (or a holder whose
   * claim was force-opened / expired and retaken) gets 409 naming the
   * current holder, which is how the console learns the claim is lost.
   * The response carries pending Notify requests so the holder sees
   * them while working. Never audited.
   */
  async claimHeartbeat(id: string, actorId?: string, actor?: LeadActor) {
    const me = this.requireActor(actorId);
    if (this.leadsWritesEnabled()) {
      return this.runLeadWrite(actor, (tx) => heartbeatLeadRow(tx, id, me));
    }
    const rows = await this.prisma.$queryRaw<
      Array<{ claimedAt: Date; claimExpiresAt: Date }>
    >`
      UPDATE "Lead" SET
        "claimExpiresAt" = now() + (${LEAD_CLAIM_TTL_SECONDS} * interval '1 second'),
        "updatedAt" = now()
      WHERE "id" = ${id}
        AND "claimedById" = ${me}
        AND "claimExpiresAt" > now()
      RETURNING "claimedAt", "claimExpiresAt"`;
    if (rows.length === 0) await this.throwClaimConflict(id);
    const holder = await this.prisma.platformUser.findUnique({
      where: { id: me },
      select: { name: true },
    });
    return {
      claimedById: me,
      holderName: holder?.name ?? null,
      claimedAt: rows[0].claimedAt,
      claimExpiresAt: rows[0].claimExpiresAt,
      isHolder: true,
      pendingRequests: await this.pendingClaimRequests(id, me),
    };
  }

  /**
   * Release the caller's claim (best effort on close/navigate-away;
   * expiry is the backstop). Idempotent: releasing a claim you do not
   * hold is a no-op, not an error — a stale tab must never 409 on its
   * way out. Pending Notify requests are acknowledged: the lead is
   * free for the requester to claim.
   */
  async releaseClaim(id: string, actorId?: string, actor?: LeadActor) {
    const me = this.requireActor(actorId);
    if (this.leadsWritesEnabled()) {
      return this.runLeadWrite(actor, (tx) => releaseLeadRow(tx, id, me));
    }
    const result = await this.prisma.lead.updateMany({
      where: { id, claimedById: me },
      data: { claimedById: null, claimedAt: null, claimExpiresAt: null },
    });
    if (result.count > 0) {
      await this.acknowledgeClaimRequests(this.prisma, id);
    }
    return { released: result.count > 0 };
  }

  /**
   * Force-open (SUPERADMIN only): take the claim from the current
   * holder. The previous holder learns on their next heartbeat (409 →
   * claim-lost banner). Audit is written IN the same transaction via
   * the tx client — fail-closed (D1): if the audit row cannot be
   * written, the force-open rolls back. AuditService.record swallows
   * errors by design and must NOT be used here.
   */
  async forceOpenClaim(
    id: string,
    actorId?: string,
    actorRole?: string,
    actor?: LeadActor,
  ) {
    const me = this.requireActor(actorId);
    if (this.leadsWritesEnabled()) {
      return this.runLeadWrite(actor, (tx) =>
        forceOpenLeadRow(tx, id, me, actorRole),
      );
    }
    if (actorRole !== 'SUPERADMIN') {
      throw new ForbiddenException(
        'Only a superadmin can force-open a claimed lead',
      );
    }
    return this.prisma.$transaction(async (tx: any) => {
      const locked = await tx.$queryRaw<
        Array<{ claimedById: string | null }>
      >`SELECT "claimedById" FROM "Lead" WHERE "id" = ${id} FOR UPDATE`;
      if (locked.length === 0) throw new NotFoundException('Lead not found');
      const prevClaimedById = locked[0].claimedById ?? null;
      const rows = await tx.$queryRaw<
        Array<{ claimedAt: Date; claimExpiresAt: Date }>
      >`
        UPDATE "Lead" SET
          "claimedById" = ${me},
          "claimedAt" = now(),
          "claimExpiresAt" = now() + (${LEAD_CLAIM_TTL_SECONDS} * interval '1 second'),
          "updatedAt" = now()
        WHERE "id" = ${id}
        RETURNING "claimedAt", "claimExpiresAt"`;
      await tx.auditLog.create({
        data: {
          actorType: 'PLATFORM',
          actorId: me,
          action: 'lead.claim.force_open',
          entity: 'Lead',
          entityId: id,
          before: { claimedById: prevClaimedById },
          after: { claimedById: me },
        },
      });
      await this.acknowledgeClaimRequests(tx, id);
      const holder = await tx.platformUser.findUnique({
        where: { id: me },
        select: { name: true },
      });
      return {
        claimedById: me,
        holderName: holder?.name ?? null,
        claimedAt: rows[0].claimedAt,
        claimExpiresAt: rows[0].claimExpiresAt,
        isHolder: true,
        pendingRequests: [] as LeadClaimRequestView[],
      };
    });
  }

  /**
   * Claim status for the detail view: who holds it (name only), until
   * when, whether the caller is the holder, and — for the holder —
   * pending Notify requests. This is the holder-visibility surface
   * for Notify (no general console notification system exists).
   */
  async claimStatus(id: string, actorId?: string, actor?: LeadActor) {
    if (this.leadsReadsEnabled()) {
      const status = await this.platformDb!.withPlatform(
        this.operatorCtx(actor, 'leads.read', 'read'),
        (tx) => claimStatusLead(tx, id, actorId),
      );
      if (!status) throw new NotFoundException('Lead not found');
      return status;
    }
    const { exists, claim } = await this.liveClaim(id);
    if (!exists) throw new NotFoundException('Lead not found');
    const isHolder = !!claim && !!actorId && claim.claimedById === actorId;
    return {
      claimedById: claim?.claimedById ?? null,
      holderName: claim?.holderName ?? null,
      claimedAt: claim?.claimedAt ?? null,
      claimExpiresAt: claim?.claimExpiresAt ?? null,
      isHolder,
      pendingRequests:
        isHolder && actorId
          ? await this.pendingClaimRequests(id, actorId)
          : [],
    };
  }

  /**
   * Notify (D5): ask the current holder for the lead. Persists a
   * LeadClaimRequest the holder sees via claim status / heartbeat;
   * in-console only, no email/SMS. Deduped per requester+holder while
   * pending, so repeated taps do not spam the holder.
   */
  async requestClaim(id: string, actorId?: string, actor?: LeadActor) {
    const me = this.requireActor(actorId);
    if (this.leadsWritesEnabled()) {
      return this.runLeadWrite(actor, (tx) => requestClaimRow(tx, id, me));
    }
    const { exists, claim } = await this.liveClaim(id);
    if (!exists) throw new NotFoundException('Lead not found');
    if (!claim) {
      throw new ConflictException({
        message: 'This lead is not claimed — you can claim it directly.',
        code: 'LEAD_NOT_CLAIMED',
        claim: null,
      });
    }
    if (claim.claimedById === me) {
      throw new BadRequestException('You already hold this lead');
    }
    const existing = await this.prisma.leadClaimRequest.findFirst({
      where: {
        leadId: id,
        requestedById: me,
        holderId: claim.claimedById,
        acknowledgedAt: null,
      },
    });
    const request =
      existing ??
      (await this.prisma.leadClaimRequest.create({
        data: { leadId: id, requestedById: me, holderId: claim.claimedById },
      }));
    return {
      requested: true,
      requestId: request.id,
      holderName: claim.holderName,
      claimExpiresAt: claim.claimExpiresAt,
    };
  }

  async updateStatus(
    id: string,
    dto: UpdateLeadStatusDto,
    actorId?: string,
    actor?: LeadActor,
  ) {
    if (this.leadsWritesEnabled()) {
      const updated = this.presentLead(
        await this.runLeadWrite(actor, (tx) =>
          updateLeadStatusRow(tx, id, dto.status, actorId),
        ),
      );
      void this.adDispatch?.onLeadStatusChanged(updated as never, dto.status);
      return updated;
    }
    const lead = await this.prisma.lead.findUnique({ where: { id } });
    if (!lead) throw new NotFoundException('Lead not found');
    // Terminal status ends the work: release the claim in the same
    // conditional UPDATE (D5), so a won/lost/closed lead never stays
    // locked behind a stale holder.
    const terminal = (LEAD_TERMINAL_STATUSES as readonly string[]).includes(
      dto.status,
    );
    const updated = await this.guardedLeadUpdate(id, actorId, {
      status: dto.status,
      ...(terminal
        ? { claimedById: null, claimedAt: null, claimExpiresAt: null }
        : {}),
    });
    if (terminal) await this.acknowledgeClaimRequests(this.prisma, id);
    await this.audit.record({
      actorId,
      action: 'lead.status.update',
      entity: 'Lead',
      entityId: id,
      before: { status: lead.status },
      after: { status: updated.status },
    });
    // Ad dispatch (CMS batch 2, item 21): validated-mode platforms
    // whose trigger status this is enqueue a dispatch. Fire-and-
    // forget (see create()).
    void this.adDispatch?.onLeadStatusChanged(updated, dto.status);
    return updated;
  }

  /**
   * Assignee roster (Batch 2, item 12). The users list endpoint is
   * SUPERADMIN-only, so BILLING/SUPPORT operators could never fill the
   * assignee select from it — this roster is the read-scoped
   * alternative: ACTIVE operators in a triage role, name + email only
   * (no password hashes, no MFA state, no status beyond ACTIVE).
   */
  async assignees(actor?: LeadActor) {
    if (this.leadsReadsEnabled()) {
      return this.platformDb!.withPlatform(
        this.operatorCtx(actor, 'leads.read', 'read'),
        (tx) => listAssignees(tx),
      );
    }
    return this.prisma.platformUser.findMany({
      where: {
        status: 'ACTIVE',
        role: { in: [...LEAD_ASSIGNABLE_ROLES] },
      },
      select: { id: true, name: true, email: true, role: true },
      orderBy: { name: 'asc' },
    });
  }

  /**
   * Assign (or unassign, with assignedToId null) a lead. Audited like
   * the status change. The assignee must be an ACTIVE operator in a
   * triage role — assigning to a DISABLED or READONLY user is a 400,
   * an unknown id is a 404.
   */
  async assign(
    id: string,
    dto: AssignLeadDto,
    actorId?: string,
    actor?: LeadActor,
  ) {
    const assignedToId = dto.assignedToId?.trim() ? dto.assignedToId : null;
    if (this.leadsWritesEnabled()) {
      return this.presentLead(
        await this.runLeadWrite(actor, (tx) =>
          assignLeadRow(tx, id, assignedToId, actorId),
        ),
      );
    }
    const lead = await this.prisma.lead.findUnique({ where: { id } });
    if (!lead) throw new NotFoundException('Lead not found');
    if (assignedToId) {
      const operator = await this.prisma.platformUser.findUnique({
        where: { id: assignedToId },
        select: { id: true, role: true, status: true },
      });
      if (!operator) throw new NotFoundException('Operator not found');
      if (
        operator.status !== 'ACTIVE' ||
        !(LEAD_ASSIGNABLE_ROLES as readonly string[]).includes(operator.role)
      ) {
        throw new BadRequestException(
          'Only an active operator can be assigned a lead',
        );
      }
    }
    const updated = await this.guardedLeadUpdate(id, actorId, {
      assignedToId,
    });
    await this.audit.record({
      actorId,
      action: 'lead.assigned',
      entity: 'Lead',
      entityId: id,
      before: { assignedToId: lead.assignedToId ?? null },
      after: { assignedToId },
    });
    return updated;
  }

  /**
   * Set or clear the follow-up date (null clears). Audited like the
   * status change. Past dates are accepted (see UpdateLeadFollowUpDto).
   */
  async updateFollowUp(
    id: string,
    dto: UpdateLeadFollowUpDto,
    actorId?: string,
    actor?: LeadActor,
  ) {
    const parseFollowUp = (): Date | null => {
      if (!dto.followUpAt?.trim()) return null;
      const parsed = new Date(dto.followUpAt);
      if (Number.isNaN(parsed.getTime())) {
        throw new BadRequestException('followUpAt must be a valid date');
      }
      return parsed;
    };
    if (this.leadsWritesEnabled()) {
      return this.presentLead(
        await this.runLeadWrite(actor, (tx) =>
          updateLeadFollowUpRow(tx, id, parseFollowUp(), actorId),
        ),
      );
    }
    const lead = await this.prisma.lead.findUnique({ where: { id } });
    if (!lead) throw new NotFoundException('Lead not found');
    const followUpAt = parseFollowUp();
    const updated = await this.guardedLeadUpdate(id, actorId, {
      followUpAt,
    });
    const stamp = (value: Date | string | null | undefined) =>
      value ? new Date(value).toISOString() : null;
    await this.audit.record({
      actorId,
      action: 'lead.followup.update',
      entity: 'Lead',
      entityId: id,
      before: { followUpAt: stamp(lead.followUpAt) },
      after: { followUpAt: stamp(followUpAt) },
    });
    return updated;
  }

  /**
   * Replace the internal notes (null / blank clears them). Audited
   * like the status change — the audit row carries the before/after
   * text, which doubles as the lead's notes history.
   */
  async updateNotes(
    id: string,
    dto: UpdateLeadNotesDto,
    actorId?: string,
    actor?: LeadActor,
  ) {
    const internalNotes = dto.internalNotes?.trim()
      ? dto.internalNotes.trim()
      : null;
    if (this.leadsWritesEnabled()) {
      return this.presentLead(
        await this.runLeadWrite(actor, (tx) =>
          updateLeadNotesRow(tx, id, internalNotes, actorId),
        ),
      );
    }
    const lead = await this.prisma.lead.findUnique({ where: { id } });
    if (!lead) throw new NotFoundException('Lead not found');
    const updated = await this.guardedLeadUpdate(id, actorId, {
      internalNotes,
    });
    await this.audit.record({
      actorId,
      action: 'lead.notes.update',
      entity: 'Lead',
      entityId: id,
      before: { internalNotes: lead.internalNotes ?? null },
      after: { internalNotes },
    });
    return updated;
  }

  /**
   * Convert-lead-to-tenant (C1). The console creates the tenant first
   * (prefilled tenant-create form — the lead has no slug, plan or owner
   * password, so the operator supplies them), then calls this to link
   * the lead to its tenant. The link + WON status are one audited step;
   * a lead converts at most once (409 on a second convert).
   */
  async convert(
    id: string,
    dto: ConvertLeadDto,
    actorId?: string,
    actor?: LeadActor,
  ) {
    if (this.leadsWritesEnabled()) {
      return this.presentLead(
        await this.runLeadWrite(actor, (tx) =>
          convertLeadRow(tx, id, dto.tenantId, actorId),
        ),
      );
    }
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: dto.tenantId },
      select: { id: true, name: true, slug: true },
    });
    if (!tenant) throw new NotFoundException('Tenant not found');
    // One transaction, row locked (D5): the lock holds the claim
    // through the conversion so expiry cannot hand the lead to
    // another operator mid-convert, and the conditional UPDATE
    // (convertedTenantId IS NULL + claim guard) is the final safety
    // even if claim logic is bypassed — a second convert matches
    // zero rows and 409s, never double-converts. WON is terminal:
    // the claim is released in the same UPDATE. Audit in-tx,
    // fail-closed like force-open.
    return this.prisma.$transaction(async (tx: any) => {
      const locked = await tx.$queryRaw<
        Array<{
          status: string;
          convertedTenantId: string | null;
          claimedById: string | null;
          claimExpiresAt: Date | null;
        }>
      >`SELECT "status", "convertedTenantId", "claimedById", "claimExpiresAt"
        FROM "Lead" WHERE "id" = ${id} FOR UPDATE`;
      if (locked.length === 0) throw new NotFoundException('Lead not found');
      const lead = locked[0];
      if (lead.convertedTenantId) {
        throw new ConflictException({
          message: 'This lead was already converted to a tenant',
          code: 'LEAD_ALREADY_CONVERTED',
        });
      }
      if (
        isLeadClaimActive(lead) &&
        lead.claimedById !== (actorId ?? null)
      ) {
        const holder = await tx.platformUser.findUnique({
          where: { id: lead.claimedById },
          select: { name: true },
        });
        throw new ConflictException({
          message: `${holder?.name ?? 'Another operator'} is working on this lead.`,
          code: 'LEAD_CLAIMED',
          claim: {
            claimedById: lead.claimedById,
            holderName: holder?.name ?? null,
            claimExpiresAt: lead.claimExpiresAt,
          },
        });
      }
      const updatedRows = await tx.$queryRaw<Array<{ id: string }>>`
        UPDATE "Lead" SET
          "convertedTenantId" = ${tenant.id},
          "status" = 'WON',
          "claimedById" = NULL,
          "claimedAt" = NULL,
          "claimExpiresAt" = NULL,
          "updatedAt" = now()
        WHERE "id" = ${id} AND "convertedTenantId" IS NULL
        RETURNING "id"`;
      if (updatedRows.length === 0) {
        throw new ConflictException({
          message: 'This lead was already converted to a tenant',
          code: 'LEAD_ALREADY_CONVERTED',
        });
      }
      await tx.auditLog.create({
        data: {
          actorType: 'PLATFORM',
          actorId: actorId ?? null,
          tenantId: tenant.id,
          action: 'lead.converted',
          entity: 'Lead',
          entityId: id,
          before: { status: lead.status, convertedTenantId: null },
          after: { status: 'WON', convertedTenantId: tenant.id },
        },
      });
      await this.acknowledgeClaimRequests(tx, id);
      const updated = await tx.lead.findUnique({
        where: { id },
        include: LEAD_DETAIL_INCLUDE,
      });
      return this.presentLead(updated);
    });
  }
}
