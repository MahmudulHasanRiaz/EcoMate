import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { OffersService } from "../billing/offers.service";
import { AuditService } from "../common/audit.service";
import { InjectPlatformDatabase, PlatformDatabaseService, mintOperatorContext, mintSystemContext, type PlatformClosureKey, type PlatformPurpose, type PlatformRole } from "../database";

import { TRIAL_PLAN_SLUG } from "../provisioning/provisioning.service";
import { TenantsService } from "../tenants/tenants.service";
import { randomUUID } from "node:crypto";
import { resolveChangePlanRow } from "../billing/change-plan-row";
import { applyPlanChangeRequestRow, approvePlanChangePaymentRow, consolePlanChangeRequest, createPlanChangeRequestRow, listConsolePlanChangeRequests, listPlanChangeRequestsForTenant, planChangeRequestForTenant, rejectPlanChangeRequest, trialReviewRows } from "./plan-change-requests.drizzle";

/**
 * Coordinator registration pending (shared files, P3 integration):
 * closure 'plan-change-requests.reads' in closure-flags.registry,
 * purpose 'plan-change-requests.read' in PLATFORM_PURPOSES +
 * PLATFORM_PURPOSE_ROLES (PLATFORM_READ_ROLES) +
 * PLATFORM_PURPOSE_DEFAULT_OPERATION_CLASS ('read') +
 * context.ts assertOperationClass (['read']), and env
 * PLATFORM_DRIZZLE_CLOSURE_PLAN_CHANGE_REQUESTS_READS pass-throughs
 * (compose/.env.example/platform .env.example/portainer), default
 * OFF. Registration must land in the same integration commit:
 * until then isEnabled throws on the unknown key in dev/test
 * (warn + Prisma in production) and mint throws on the unknown
 * purpose — both fail closed, never silently enable. The casts
 * below only keep this batch compilable in parallel; remove them
 * at registration.
 */
const READS_CLOSURE = "plan-change-requests.reads" as PlatformClosureKey;
const READ_PURPOSE = "plan-change-requests.read" as PlatformPurpose;

/**
 * Coordinator registration pending (shared files, P4 integration):
 * closure 'plan-change-requests.writes' in closure-flags.registry,
 * purpose 'plan-change-requests.write' in PLATFORM_PURPOSES +
 * PLATFORM_PURPOSE_ROLES (['SUPERADMIN','BILLING'] — the reject
 * controller roles; create mints a system context, which the roles
 * table does not gate) + PLATFORM_PURPOSE_DEFAULT_OPERATION_CLASS
 * ('write') + context.ts assertOperationClass (['write']), and env
 * PLATFORM_DRIZZLE_CLOSURE_PLAN_CHANGE_REQUESTS_WRITES pass-throughs
 * (compose/.env.example/platform .env.example/portainer), default
 * OFF. Until registration: isEnabled throws unknown-key in dev/test
 * (warn + Prisma in production), mint throws unknown purpose — both
 * fail closed. Casts keep this batch compilable in parallel.
 */
const WRITES_CLOSURE =
  "plan-change-requests.writes" as PlatformClosureKey;
const WRITE_PURPOSE = "plan-change-requests.write" as PlatformPurpose;

/**
 * Coordinator registration pending (shared files, P8-D integration):
 * closure 'plan-change-requests.money' in closure-flags.registry,
 * purpose 'plan-change-requests.money' in PLATFORM_PURPOSES +
 * PLATFORM_PURPOSE_ROLES (['SUPERADMIN','BILLING'] — the
 * apply/approve-payment controller roles; create mints a system
 * context, which the roles table does not gate) +
 * PLATFORM_PURPOSE_DEFAULT_OPERATION_CLASS ('money') + context.ts
 * assertOperationClass (['money']), and env
 * PLATFORM_DRIZZLE_CLOSURE_PLAN_CHANGE_REQUESTS_MONEY pass-throughs
 * (compose/.env.example/platform .env.example/portainer), default
 * OFF. Separate from .writes so flipping the safe writes never
 * enables the money legs unsoaked. Until registration moneyEnabled
 * snapshot-guards to Prisma (billing.money pattern) — fail closed,
 * never throws. Casts keep this batch compilable in parallel.
 *
 * COORDINATOR WIRING (controller, outside this batch's files):
 * approve-payment must pass the full operator like reject does —
 * `approvePayment(id, user?.id, user)` with user {id, role} —
 * before the money flag flips; until then a flag-ON approve throws
 * operator-identity-required (fail-closed, no partial write).
 *
 * apply() converted P9-C against the locally-declared
 * changePlanRow(tx) interface (billing/change-plan-row.ts),
 * wired at P9 integration to the TenantsService adapter over
 * batch B. Whole-op one tx: guard FOR UPDATE + claim +
 * changePlanRow + APPLIED + console re-read, D1 audit in-tx.
 * Flag ON without changePlanRow on TenantsService would fail
 * closed pre-tx (resolveChangePlanRow) —
 * splitting claim/finalize around a Prisma changePlan would put
 * one money operation on two pools; refused. approvePayment's
 * approval leg keeps its own commit boundary before apply, as
 * on the Prisma path. Controller apply must pass the full
 * operator (apply(id, dto, user?.id, user)) — wired P9-C.
 */
const MONEY_CLOSURE = "plan-change-requests.money" as PlatformClosureKey;
const MONEY_PURPOSE = "plan-change-requests.money" as PlatformPurpose;

/** Authenticated operator identity for dual-path context minting. */
export interface PlanChangeRequestsActor {
  id: string;
  role: string;
}

export type PlanChangeRequestStatus = "PENDING" | "APPLIED" | "REJECTED";

/** Payment state for a plan-change request (C3). The operator
 * approves the PAYMENT, not the plan change: with a verified payment
 * (automatic gateway — FUTURE, not built) the change applies
 * instantly on submit; with the current manual/proof payment the
 * tenant submits and waits for operator payment approval, and the
 * change applies immediately upon that approval. */
export type PlanChangePaymentStatus =
  "NOT_REQUIRED" | "PENDING_APPROVAL" | "APPROVED" | "VERIFIED";

/**
 * A plan-change request as the tenant backend (and its admin UI) sees
 * it — the contract in the Subscription hub task. Dates serialize to
 * ISO strings over the wire.
 */
export interface PlanChangeRequestView {
  id: string;
  tenantId: string;
  targetPlanId: string;
  targetPlanVersionId: string;
  targetPlanName: string;
  status: PlanChangeRequestStatus;
  note: string | null;
  rejectionReason: string | null;
  /** C3 payment state + the proof the payment was made with (null
   * when no proof was attached — the tenant then submits one and the
   * operator approves it). */
  paymentStatus: PlanChangePaymentStatus;
  paymentProofId: string | null;
  /** Coupon code entered at plan checkout (null = none). Redeemed
   * when the plan invoice is created. */
  couponCode: string | null;
  /** Discount the coupon gives on the target plan price, computed
   * at filing time for display (null when no coupon). */
  couponDiscount: number | null;
  /** Add-on ids the tenant chose to KEEP (trial conversion review).
   * null = no add-on choice was made; [] = keep none. Stored as a
   * non-nullable list + the addOnChoiceMade flag (Prisma has no
   * nullable list) — the flag, not the list, is the source of truth
   * for the null case. */
  requestedAddOnIds: string[] | null;
  requestedBy: string | null;
  createdAt: Date;
  decidedAt: Date | null;
}

/** One add-on the tenant chose to keep, resolved for the operator. */
export interface RequestedAddOnView {
  id: string;
  name: string;
  price: number;
  currency: string;
}

/** Console view: the tenant view plus the operator's context — who
 * asked, which plan they are on now (current → target), and which
 * add-ons they chose to keep (resolved names/prices; empty when the
 * tenant made no add-on choice). */
export interface ConsolePlanChangeRequestView extends PlanChangeRequestView {
  tenant: {
    id: string;
    name: string;
    slug: string;
    currentPlanName: string | null;
  };
  requestedAddOns: RequestedAddOnView[];
}

export interface CreatePlanChangeRequestInput {
  targetPlanId: string;
  note?: string;
  /** Tenant user id from the backend JWT — accepted from the internal
   * call body (the backend is the trusted caller). */
  requestedBy?: string;
  /** Add-on ids the tenant chose to KEEP in the conversion review.
   * Undefined = no add-on choice (plain plan change). */
  addOnIds?: string[];
  /**
   * C3 payment. Only relevant when the target costs more than the
   * current plan (amount due > 0). 'manual' = proof-based payment
   * (current): the tenant attaches a payment proof (proofId) or
   * submits one later; the change waits for operator payment
   * approval. 'verified' = automatic gateway verification — FUTURE,
   * not built: rejected with a clear error until a gateway lands.
   */
  payment?: { method: "manual" | "verified"; proofId?: string };
  /** Coupon code from plan checkout. Validated against the target
   * plan here; redeemed at invoice creation. A coupon covering the
   * full amount due approves the payment immediately (zero-total
   * rule — no proof needed). */
  couponCode?: string;
}

/** Trial conversion review (trial-end design 2026-11-22): what the
 * tenant hub shows so the tenant can pick a plan and review the trial
 * add-ons before the first paid invoice. */
export interface TrialReviewView {
  tenantId: string;
  tenantName: string;
  subscriptionStatus: string | null;
  planName: string | null;
  planSlug: string | null;
  /** True when the tenant is on the trial plan — the only plan whose
   * trials carry trial add-ons. */
  isTrialPlan: boolean;
  trialEndsAt: Date | null;
  graceEndsAt: Date | null;
  /** Attached trial add-ons (active rows only), with prices. */
  trialAddOns: Array<{
    id: string;
    slug: string;
    name: string;
    price: number;
    currency: string;
    confirmed: boolean;
  }>;
  hasPendingRequest: boolean;
}

type RequestRow = {
  id: string;
  tenantId: string;
  targetPlanId: string;
  targetPlanVersionId: string;
  status: PlanChangeRequestStatus;
  note: string | null;
  rejectionReason: string | null;
  paymentStatus: PlanChangePaymentStatus;
  paymentProofId: string | null;
  couponCode: string | null;
  // Non-nullable list + explicit flag (Prisma has no nullable list):
  // addOnChoiceMade=false means no choice was made, and the list is
  // then an empty list with no meaning. NEVER read the list's
  // emptiness as the choice — an empty list WITH the flag set means
  // the tenant chose to keep NONE.
  requestedAddOnIds: string[];
  addOnChoiceMade: boolean;
  requestedBy: string | null;
  decidedBy: string | null;
  decidedAt: Date | null;
  createdAt: Date;
  targetPlan: { name: string };
  tenant?: {
    id: string;
    name: string;
    slug: string;
    planVersion: { plan: { name: string } } | null;
  };
};

const VIEW_INCLUDE = {
  targetPlan: { select: { name: true } },
} as const;

const CONSOLE_INCLUDE = {
  targetPlan: { select: { name: true } },
  tenant: {
    select: {
      id: true,
      name: true,
      slug: true,
      planVersion: { include: { plan: { select: { name: true } } } },
    },
  },
} as const;

/**
 * Tenant plan-change requests (Subscription hub). A tenant asks to move
 * to a PUBLIC plan — private plans are admin-assign only and can never
 * be requested — and an operator applies the request (which delegates
 * to TenantsService.changePlan, so proration, metered close-out and
 * invoicing behave exactly like an operator-initiated change) or
 * rejects it with a reason.
 *
 * Apply is guarded by a claim: the row is stamped decidedBy/decidedAt
 * while still PENDING (updateMany where status=PENDING AND
 * decidedAt IS NULL), so a concurrent apply/reject loses the claim
 * with a 409 instead of double-changing the plan. If changePlan
 * throws, the claim is rolled back and the row is a clean PENDING
 * again — a request is never left APPLIED without the plan actually
 * changing. (A hard process crash between claim and finalize would
 * strand the row claimed-but-PENDING; no retry path exists for that
 * case today — the row would need an operator to reject it, which the
 * claim also blocks. Accepted: the window is one changePlan call, and
 * every thrown error restores the row.)
 */
@Injectable()
export class PlanChangeRequestsService {
  constructor(
    
    private readonly tenants: TenantsService,
    private readonly audit: AuditService,
    // @Optional: older specs construct without offers; a couponCode
    // in the request then fails closed instead of being ignored.
    @Optional() private readonly offers?: OffersService,
    // Platform P3-C dual-path (flag OFF = Prisma byte-identical).
    // Optional for direct-construction specs; Nest injects once the
    // coordinator imports PlatformDatabaseModule + ClosureFlagsModule
    // and registers the 'plan-change-requests.reads' closure /
    // 'plan-change-requests.read' purpose (registry + purpose tables
    // + env pass-throughs).
    
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    
  ) {}

  

  

  

  private operatorMoneyCtx(actor: PlanChangeRequestsActor | undefined) {
    if (!actor?.id || !actor?.role) {
      throw new BadRequestException(
        "Operator identity is required for this write",
      );
    }
    return mintOperatorContext({
      operatorId: actor.id,
      role: actor.role as PlatformRole,
      purpose: MONEY_PURPOSE,
      operationClass: "money",
    });
  }

  private internalMoneyCtx(tenantId: string) {
    return mintSystemContext({
      job: "internal-plan-change-requests",
      purpose: MONEY_PURPOSE,
      operationClass: "money",
      tenantIds: [tenantId],
    });
  }

  private operatorWriteCtx(actor: PlanChangeRequestsActor | undefined) {
    if (!actor?.id || !actor?.role) {
      throw new BadRequestException(
        "Operator identity is required for this write",
      );
    }
    return mintOperatorContext({
      operatorId: actor.id,
      role: actor.role as PlatformRole,
      purpose: WRITE_PURPOSE,
      operationClass: "write",
    });
  }

  

  private operatorCtx(actor: PlanChangeRequestsActor | undefined) {
    if (!actor?.id || !actor?.role) {
      throw new BadRequestException(
        "Operator identity is required for this read",
      );
    }
    return mintOperatorContext({
      operatorId: actor.id,
      role: actor.role as PlatformRole,
      purpose: READ_PURPOSE,
      operationClass: "read",
    });
  }

  /**
   * Internal tenant-backend reads: service-token caller, no
   * operator — system identity, never a fake operator (D2).
   */
  private internalCtx(tenantId: string) {
    return mintSystemContext({
      job: "internal-plan-change-requests",
      purpose: READ_PURPOSE,
      operationClass: "read",
      tenantIds: [tenantId],
    });
  }

  async create(
    tenantId: string,
    input: CreatePlanChangeRequestInput,
  ): Promise<PlanChangeRequestView> {
    // plan-change-requests.money: WHOLE create on one tx — the six
    // shared pre-reads, coupon validation (billing's
    // couponValidationRows on this tx), exact amount-due/discount,
    // pending + trial add-on checks and the INSERT; D1 audit in-tx
    // (SYSTEM actor, as the writes insert). Flag OFF falls through
    // to the writes/Prisma paths below byte-identical.
    const result = await this.platformDb!.withPlatform(
      this.internalMoneyCtx(tenantId),
      (tx) =>
        createPlanChangeRequestRow(tx, {
          id: randomUUID(),
          tenantId,
          targetPlanId: input.targetPlanId,
          note: input.note ?? null,
          requestedBy: input.requestedBy ?? null,
          addOnIds: input.addOnIds,
          payment: input.payment,
          couponCode: input.couponCode,
          couponsAvailable: !!this.offers,
        }),
      {
        audit: (created) => ({
          action: "plan-change-request.created",
          entity: "PlanChangeRequest",
          entityId: created.row.id,
          tenantId,
          after: {
            status: "PENDING",
            targetPlanId: created.row.targetPlanId,
            targetPlanVersionId: created.row.targetPlanVersionId,
            paymentStatus: created.paymentStatus,
            couponCode: created.couponCode,
            requestedBy: input.requestedBy ?? null,
          },
        }),
      },
    );
    return {
      ...this.toView(result.row as unknown as RequestRow),
      couponDiscount:
        result.couponDiscountText === null
          ? null
          : Number(result.couponDiscountText),
    };
  }

  /**
   * Trial conversion review for the tenant hub (trial-end design
   * 2026-11-22): the subscription/trial state plus the attached trial
   * add-ons with prices, so the tenant can pick a plan and choose which
   * add-ons to keep before the first paid invoice. Also served for
   * expired-trial (PAST_DUE/SUSPENDED) tenants — conversion stays open
   * until they choose or the subscription is cancelled.
   */
  async getTrialReview(tenantId: string): Promise<TrialReviewView> {
    const { tenant, hasPendingRequest } = await this.platformDb!.withPlatform(
      this.internalCtx(tenantId),
      (tx) => trialReviewRows(tx, tenantId),
    );
    if (!tenant) throw new NotFoundException("Tenant not found");
    return this.toTrialReviewView(tenant, hasPendingRequest);
  }

  /** Shared trial-review mapping for both read paths (exact shape). */
  private toTrialReviewView(
    tenant: any,
    hasPendingRequest: boolean,
  ): TrialReviewView {
    const planSlug = tenant.planVersion?.plan?.slug ?? null;
    return {
      tenantId: tenant.id,
      tenantName: tenant.name,
      subscriptionStatus: tenant.subscription?.status ?? null,
      planName: tenant.planVersion?.plan?.name ?? null,
      planSlug,
      isTrialPlan: planSlug === TRIAL_PLAN_SLUG,
      trialEndsAt: tenant.subscription?.trialEndsAt ?? null,
      graceEndsAt: tenant.graceEndsAt,
      trialAddOns: (tenant.subscription?.addOns ?? []).map((row: any) => ({
        id: row.addOn.id,
        slug: row.addOn.slug,
        name: row.addOn.name,
        price: Number(row.addOn.price),
        currency: row.addOn.currency,
        confirmed: row.confirmedAt !== null,
      })),
      hasPendingRequest,
    };
  }

  async listMine(tenantId: string): Promise<PlanChangeRequestView[]> {
    const rows = await this.platformDb!.withPlatform(
      this.internalCtx(tenantId),
      (tx) => listPlanChangeRequestsForTenant(tx, tenantId),
    );
    return rows.map((row) => this.toView(row as unknown as RequestRow));
  }

  async getOne(tenantId: string, id: string): Promise<PlanChangeRequestView> {
    const row = await this.platformDb!.withPlatform(
      this.internalCtx(tenantId),
      (tx) => planChangeRequestForTenant(tx, tenantId, id),
    );
    if (!row) {
      throw new NotFoundException("Plan change request not found");
    }
    return this.toView(row as unknown as RequestRow);
  }

  async listForConsole(
    query: {
      status?: PlanChangeRequestStatus;
    },
    actor?: PlanChangeRequestsActor,
  ): Promise<ConsolePlanChangeRequestView[]> {
    // Raw enum query param: validate before either path.
    if (
      query.status &&
      !["PENDING", "APPLIED", "REJECTED"].includes(query.status)
    ) {
      throw new BadRequestException("Unknown plan change request status");
    }
    const { rows, addOnRows } = await this.platformDb!.withPlatform(
      this.operatorCtx(actor),
      (tx) => listConsolePlanChangeRequests(tx, query.status),
    );
    const addOnsById = this.addOnViewMap(addOnRows);
    return rows.map((row) =>
      this.toConsoleView(row as unknown as RequestRow, addOnsById),
    );
  }

  

  /** Shared add-on view mapping (Prisma Decimal and SQL ::text
   * Decimal both go through the same Number(...) display rule). */
  private addOnViewMap(
    rows: Array<{
      id: string;
      name: string;
      price: unknown;
      currency: string;
    }>,
  ): Map<string, RequestedAddOnView> {
    const out = new Map<string, RequestedAddOnView>();
    for (const row of rows) {
      out.set(row.id, {
        id: row.id,
        name: row.name,
        price: Number(row.price),
        currency: row.currency,
      });
    }
    return out;
  }

  async apply(
    id: string,
    dto: { effectiveAt?: "immediate" | "next_period" },
    actorId?: string,
    actor?: PlanChangeRequestsActor,
  ): Promise<ConsolePlanChangeRequestView> {
    // plan-change-requests.money: WHOLE apply on one tx (guard
    // FOR UPDATE + claim + changePlanRow(tx) + APPLIED + console
    // re-read; D1 audit in-tx, same shape as the Prisma
    // audit.record below). A changePlanRow throw rolls the claim
    // back with the tx — no claim-rollback write, no stranded
    // claimed-but-PENDING row. Flag OFF = Prisma path unchanged.
    const provider = resolveChangePlanRow(this.tenants);
    const effectiveActorId = actorId ?? actor?.id;
    let prepared: unknown;
    if (provider.prepareChangePlanRow) {
      const preFound = await this.platformDb!.withPlatform(
        this.operatorCtx(actor),
        (tx) => consolePlanChangeRequest(tx, id),
      );
      const pre: any = preFound?.row;
      if (!pre) {
        throw new NotFoundException("Plan change request not found");
      }
      if (pre.status !== "PENDING") {
        throw new ConflictException(
          "This plan change request has already been decided",
        );
      }
      if (pre.paymentStatus === "PENDING_APPROVAL") {
        throw new ConflictException(
          "Payment not yet approved — the operator must approve the payment first",
        );
      }
      prepared = await provider.prepareChangePlanRow(
        pre.tenantId,
        {
          planVersionId: pre.targetPlanVersionId,
          effectiveAt: dto.effectiveAt,
          keepAddOnIds: pre.addOnChoiceMade
            ? pre.requestedAddOnIds
            : undefined,
          couponCode: pre.couponCode ?? undefined,
        },
        effectiveActorId,
      );
    }
    const result = await this.platformDb!.withPlatform(
      this.operatorMoneyCtx(actor),
      (tx) =>
        applyPlanChangeRequestRow(
          tx,
          id,
          dto,
          effectiveActorId,
          provider.changePlanRow,
          prepared,
        ),
      {
        audit: (applied) => ({
          action: "plan-change-request.applied",
          entity: "PlanChangeRequest",
          entityId: id,
          tenantId: applied.tenantId,
          before: { status: "PENDING" },
          after: {
            status: "APPLIED",
            targetPlanVersionId: applied.targetPlanVersionId,
            effectiveAt: applied.effectiveAt,
            requestedAddOnIds: applied.requestedAddOnIds,
            addOnChoiceMade: applied.addOnChoiceMade,
          },
        }),
      },
    );
    await result.afterCommit?.();
    return this.toConsoleView(
      result.row as unknown as RequestRow,
      this.addOnViewMap(result.addOnRows),
    );
  }

  /**
   * C3 operator payment approval: verify the payment for a PENDING
   * request, then apply the plan change IMMEDIATELY — the operator
   * approves the PAYMENT, not the plan change. Verification is either
   * an APPROVED payment proof (by the stored proof id) or a PAID
   * invoice covering the amount due. Without either, the approval is
   * refused — the operator cannot wave a payment through on trust.
   */
  async approvePayment(
    id: string,
    actorId?: string,
    actor?: PlanChangeRequestsActor,
  ): Promise<ConsolePlanChangeRequestView> {
    // plan-change-requests.money: approval leg whole-op on one tx
    // (guard FOR UPDATE + amountDueFor + proof/PAID verification +
    // conditional claim, D1 audit in-tx with the operator actor).
    // It commits at the same boundary as Prisma (approval first),
    // then apply() runs its own whole-op tx (P9-C).
    await this.platformDb!.withPlatform(
      this.operatorMoneyCtx(actor),
      (tx) => approvePlanChangePaymentRow(tx, id, !!this.offers),
      {
        audit: (approved) => ({
          action: "plan-change-request.payment-approved",
          entity: "PlanChangeRequest",
          entityId: id,
          tenantId: approved.tenantId,
          before: { paymentStatus: "PENDING_APPROVAL" },
          after: {
            paymentStatus: "APPROVED",
            amountDue: Number(approved.amountDueText),
          },
        }),
      },
    );
    return this.apply(id, { effectiveAt: "immediate" }, actorId, actor);
  }

  

  async reject(
    id: string,
    dto: { reason: string },
    actorId?: string,
    actor?: PlanChangeRequestsActor,
  ): Promise<ConsolePlanChangeRequestView> {
    const reason = dto.reason?.trim();
    if (!reason) {
      throw new BadRequestException("A rejection reason is required");
    }

    // plan-change-requests.writes: guard read + conditional claim +
    // console re-read + audit in ONE tx (D1 fail-closed). Same
    // 404/409 errors and console shape as the Prisma path below;
    // a lost claim throws inside the tx so no audit row lands.
    const { row, addOnRows } = await this.platformDb!.withPlatform(
      this.operatorWriteCtx(actor),
      async (tx) => {
        const existing = await consolePlanChangeRequest(tx, id);
        if (!existing) {
          throw new NotFoundException("Plan change request not found");
        }
        if (existing.row.status !== "PENDING") {
          throw new ConflictException(
            "This plan change request has already been decided",
          );
        }
        const claimed = await rejectPlanChangeRequest(tx, {
          id,
          reason,
          decidedBy: actorId ?? null,
          decidedAt: new Date(),
        });
        if (!claimed) {
          throw new ConflictException(
            "This plan change request has already been decided",
          );
        }
        const decided = await consolePlanChangeRequest(tx, id);
        if (!decided) {
          throw new NotFoundException("Plan change request not found");
        }
        return { ...decided, tenantId: existing.row.tenantId };
      },
      {
        audit: (result) => ({
          action: "plan-change-request.rejected",
          entity: "PlanChangeRequest",
          entityId: id,
          tenantId: result.tenantId,
          before: { status: "PENDING" },
          after: { status: "REJECTED", rejectionReason: reason },
        }),
      },
    );
    return this.toConsoleView(
      row as unknown as RequestRow,
      this.addOnViewMap(addOnRows),
    );
  }

  private toView(row: RequestRow): PlanChangeRequestView {
    return {
      id: row.id,
      tenantId: row.tenantId,
      targetPlanId: row.targetPlanId,
      targetPlanVersionId: row.targetPlanVersionId,
      targetPlanName: row.targetPlan.name,
      status: row.status,
      note: row.note,
      rejectionReason: row.rejectionReason,
      paymentStatus: row.paymentStatus,
      paymentProofId: row.paymentProofId,
      couponCode: row.couponCode ?? null,
      couponDiscount: null,
      // The API contract keeps null = no choice: the flag decides,
      // never the list's emptiness (an empty list WITH the flag set
      // is the tenant's explicit "keep none").
      requestedAddOnIds: row.addOnChoiceMade ? row.requestedAddOnIds : null,
      requestedBy: row.requestedBy,
      createdAt: row.createdAt,
      decidedAt: row.decidedAt,
    };
  }

  private toConsoleView(
    row: RequestRow,
    addOnsById?: Map<string, RequestedAddOnView>,
  ): ConsolePlanChangeRequestView {
    return {
      ...this.toView(row),
      tenant: {
        id: row.tenant?.id ?? row.tenantId,
        name: row.tenant?.name ?? "",
        slug: row.tenant?.slug ?? "",
        currentPlanName: row.tenant?.planVersion?.plan?.name ?? null,
      },
      requestedAddOns: row.addOnChoiceMade
        ? row.requestedAddOnIds
            .map((id) => addOnsById?.get(id))
            .filter((addOn): addOn is RequestedAddOnView => addOn !== undefined)
        : [],
    };
  }
}
