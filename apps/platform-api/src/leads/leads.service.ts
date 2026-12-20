import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { csvCell } from '../common/csv-cell';
import { AdDispatchService } from '../ad-dispatch/ad-dispatch.service';
import { AuditService } from '../common/audit.service';
import { PlatformMailService } from '../common/platform-mail.service';
import { RedisRateLimitService } from '../common/rate-limit/redis-rate-limit.service';

import { CaptchaService } from '../signup/captcha.service';
import { ConvertLeadDto } from './dto/convert-lead.dto';
import { CreateLeadDto } from './dto/create-lead.dto';
import { AssignLeadDto } from './dto/assign-lead.dto';
import { UpdateLeadFollowUpDto } from './dto/update-lead-followup.dto';
import { UpdateLeadNotesDto } from './dto/update-lead-notes.dto';
import { UpdateLeadStatusDto } from './dto/update-lead-status.dto';
import { classifyContact } from './lead-contact';
import { InjectPlatformDatabase, PlatformDatabaseService, mintOperatorContext, mintPublicCaptureContext } from '../database';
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
    
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    
  ) {}

  

  

  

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
    const lead = (await this.platformDb!.withPlatform(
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
        ));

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
    const lead = await this.platformDb!.withPlatform(
      this.operatorCtx(actor, 'leads.read', 'read'),
      (tx) => detailLead(tx, id),
    );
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
    return this.runLeadWrite(actor, (tx) => claimLeadRow(tx, id, me));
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
    return this.runLeadWrite(actor, (tx) => heartbeatLeadRow(tx, id, me));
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
    return this.runLeadWrite(actor, (tx) => releaseLeadRow(tx, id, me));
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
    return this.runLeadWrite(actor, (tx) =>
      forceOpenLeadRow(tx, id, me, actorRole),
    );
  }

  /**
   * Claim status for the detail view: who holds it (name only), until
   * when, whether the caller is the holder, and — for the holder —
   * pending Notify requests. This is the holder-visibility surface
   * for Notify (no general console notification system exists).
   */
  async claimStatus(id: string, actorId?: string, actor?: LeadActor) {
    const status = await this.platformDb!.withPlatform(
      this.operatorCtx(actor, 'leads.read', 'read'),
      (tx) => claimStatusLead(tx, id, actorId),
    );
    if (!status) throw new NotFoundException('Lead not found');
    return status;
  }

  /**
   * Notify (D5): ask the current holder for the lead. Persists a
   * LeadClaimRequest the holder sees via claim status / heartbeat;
   * in-console only, no email/SMS. Deduped per requester+holder while
   * pending, so repeated taps do not spam the holder.
   */
  async requestClaim(id: string, actorId?: string, actor?: LeadActor) {
    const me = this.requireActor(actorId);
    return this.runLeadWrite(actor, (tx) => requestClaimRow(tx, id, me));
  }

  async updateStatus(
    id: string,
    dto: UpdateLeadStatusDto,
    actorId?: string,
    actor?: LeadActor,
  ) {
    const updated = this.presentLead(
      await this.runLeadWrite(actor, (tx) =>
        updateLeadStatusRow(tx, id, dto.status, actorId),
      ),
    );
    void this.adDispatch?.onLeadStatusChanged(updated as never, dto.status);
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
    return this.platformDb!.withPlatform(
      this.operatorCtx(actor, 'leads.read', 'read'),
      (tx) => listAssignees(tx),
    );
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
    return this.presentLead(
      await this.runLeadWrite(actor, (tx) =>
        assignLeadRow(tx, id, assignedToId, actorId),
      ),
    );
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
    return this.presentLead(
      await this.runLeadWrite(actor, (tx) =>
        updateLeadFollowUpRow(tx, id, parseFollowUp(), actorId),
      ),
    );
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
    return this.presentLead(
      await this.runLeadWrite(actor, (tx) =>
        updateLeadNotesRow(tx, id, internalNotes, actorId),
      ),
    );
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
    return this.presentLead(
      await this.runLeadWrite(actor, (tx) =>
        convertLeadRow(tx, id, dto.tenantId, actorId),
      ),
    );
  }
}
