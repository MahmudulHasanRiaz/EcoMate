import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { OffersService } from "../billing/offers.service";
import { AuditService } from "../common/audit.service";
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PlatformDatabaseService,
  mintOperatorContext,
  mintSystemContext,
  type PlatformClosureKey,
  type PlatformPurpose,
  type PlatformRole,
} from "../database";
import { PlatformPrismaService } from "../prisma/prisma.service";
import { TRIAL_PLAN_SLUG } from "../provisioning/provisioning.service";
import { TenantsService } from "../tenants/tenants.service";
import { randomUUID } from "node:crypto";
import { resolveChangePlanRow } from "../billing/change-plan-row";
import {
  applyPlanChangeRequestRow,
  approvePlanChangePaymentRow,
  consolePlanChangeRequest,
  createPlanChangeRequestRow,
  insertPlanChangeRequest,
  listConsolePlanChangeRequests,
  listPlanChangeRequestsForTenant,
  planChangeRequestForTenant,
  rejectPlanChangeRequest,
  trialReviewRows,
} from "./plan-change-requests.drizzle";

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
    private readonly prisma: PlatformPrismaService,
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
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  private readsEnabled(): boolean {
    return !!(this.platformDb && this.closureFlags?.isEnabled(READS_CLOSURE));
  }

  private writesEnabled(): boolean {
    return !!(
      this.platformDb && this.closureFlags?.isEnabled(WRITES_CLOSURE)
    );
  }

  /** Money legs fail to Prisma while the closure is unregistered. */
  private moneyEnabled(): boolean {
    if (!this.platformDb || !this.closureFlags) return false;
    const known = this.closureFlags
      .snapshot()
      .some((state) => state.key === (MONEY_CLOSURE as string));
    return known && this.closureFlags.isEnabled(MONEY_CLOSURE);
  }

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

  /** Internal tenant-backend create: system identity, never a fake
   * operator (D2); the audit row lands SYSTEM/null-actor in-tx. */
  private internalWriteCtx(tenantId: string) {
    return mintSystemContext({
      job: "internal-plan-change-requests",
      purpose: WRITE_PURPOSE,
      operationClass: "write",
      tenantIds: [tenantId],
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
    if (this.moneyEnabled()) {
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

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        planVersionId: true,
        planVersion: { select: { price: true } },
      },
    });
    if (!tenant) throw new NotFoundException("Tenant not found");

    const plan = await this.prisma.plan.findUnique({
      where: { id: input.targetPlanId },
      select: { id: true, name: true, isActive: true, isPublic: true },
    });
    if (!plan) {
      throw new BadRequestException("Plan not found");
    }
    // Private plans are admin-assign only — a tenant must never be able
    // to request one (Q: private plans are ADMIN-ASSIGN ONLY).
    if (!plan.isActive || !plan.isPublic) {
      throw new BadRequestException(
        "This plan is not available for plan change requests",
      );
    }

    // Requests target a plan id (the public catalogue exposes no
    // version id); the server pins the latest non-archived version so
    // apply() changes the tenant to exactly the version the operator
    // sees in the console.
    const version = await this.prisma.planVersion.findFirst({
      where: { planId: plan.id, archivedAt: null },
      orderBy: { version: "desc" },
      select: { id: true, price: true },
    });
    if (!version) {
      throw new BadRequestException("This plan has no active version");
    }

    if (tenant.planVersionId && tenant.planVersionId === version.id) {
      throw new BadRequestException("This tenant is already on this plan");
    }

    // C3 payment split: the amount due is the price step-up (target
    // minus current; a downgrade or equal price needs no payment).
    // A verified (automatic-gateway) payment is FUTURE — rejected
    // here, never silently treated as paid.
    const amountDue =
      Math.round(
        (Number(version.price) - Number(tenant.planVersion?.price ?? 0)) * 100,
      ) / 100;
    let paymentStatus: PlanChangePaymentStatus = "NOT_REQUIRED";
    let paymentProofId: string | null = null;
    if (amountDue > 0) {
      if (input.payment?.method === "verified") {
        throw new BadRequestException(
          "Automatic payment verification is not available yet — submit a manual payment proof instead",
        );
      }
      paymentStatus = "PENDING_APPROVAL";
      if (input.payment?.proofId) {
        const proof = await this.prisma.paymentProof.findUnique({
          where: { id: input.payment.proofId },
          select: { id: true, tenantId: true, status: true },
        });
        if (!proof || proof.tenantId !== tenantId) {
          throw new BadRequestException(
            "Payment proof not found for this tenant",
          );
        }
        paymentProofId = proof.id;
        // A proof the operator already approved IS the payment
        // approval — the request can be applied without waiting.
        if (proof.status === "APPROVED") paymentStatus = "APPROVED";
      }
    }

    // Plan-checkout coupon: validate against the TARGET plan now
    // (fail fast at checkout, not at apply time), compute the
    // discount on the target price, and treat a fully covered
    // amount due as payment-approved — a 100% coupon needs no
    // payment proof (zero-total rule). Redemption itself happens
    // when the plan invoice is created (changePlan / trial-end
    // job), re-validated there.
    let couponCode: string | null = null;
    let couponDiscount: number | null = null;
    if (input.couponCode?.trim()) {
      if (!this.offers) {
        throw new BadRequestException("Coupons are not available right now");
      }
      const coupon = await this.offers.validateCoupon(
        input.couponCode,
        tenantId,
        plan.id,
      );
      couponCode = coupon.code;
      couponDiscount = this.offers.discountFor(coupon, Number(version.price));
      if (amountDue > 0 && couponDiscount >= amountDue) {
        paymentStatus = "APPROVED";
      }
    }

    const pending = await this.prisma.planChangeRequest.findFirst({
      where: { tenantId, status: "PENDING" },
      select: { id: true },
    });
    if (pending) {
      throw new ConflictException(
        "This tenant already has a pending plan change request",
      );
    }

    // Trial conversion: the tenant may only choose among their attached
    // trial add-ons. Anything else is rejected here (fail fast) rather
    // than silently ignored at apply time.
    let requestedAddOnIds: string[] | null = null;
    if (input.addOnIds !== undefined) {
      const subscription = await this.prisma.subscription.findUnique({
        where: { tenantId },
        select: {
          addOns: {
            where: { trialGranted: true, endedAt: null },
            select: { addOnId: true },
          },
        },
      });
      const attachable = new Set(
        (subscription?.addOns ?? []).map((row) => row.addOnId),
      );
      const unknown = input.addOnIds.filter((id) => !attachable.has(id));
      if (unknown.length > 0) {
        throw new BadRequestException(
          "One or more selected add-ons are not part of this trial",
        );
      }
      requestedAddOnIds = [...new Set(input.addOnIds)];
    }

    // plan-change-requests.writes (money OFF): ONLY the INSERT
    // converts; the decision reads above stay Prisma on this path
    // (the .money closure converts them in-tx). D1: audit row
    // in-tx fail-closed (the Prisma path records none today; the
    // SYSTEM audit row is the deliberate D1 divergence at flag-on).
    if (this.writesEnabled()) {
      const created = await this.platformDb!.withPlatform(
        this.internalWriteCtx(tenantId),
        (tx) =>
          insertPlanChangeRequest(tx, {
            id: randomUUID(),
            tenantId,
            targetPlanId: plan.id,
            targetPlanVersionId: version.id,
            note: input.note ?? null,
            paymentStatus,
            paymentProofId,
            couponCode,
            requestedAddOnIds: requestedAddOnIds ?? [],
            addOnChoiceMade: requestedAddOnIds !== null,
            requestedBy: input.requestedBy ?? null,
          }),
        {
          audit: (row) => ({
            action: "plan-change-request.created",
            entity: "PlanChangeRequest",
            entityId: row.id,
            tenantId,
            after: {
              status: "PENDING",
              targetPlanId: plan.id,
              targetPlanVersionId: version.id,
              paymentStatus,
              couponCode,
              requestedBy: input.requestedBy ?? null,
            },
          }),
        },
      );
      return {
        ...this.toView(created as unknown as RequestRow),
        couponDiscount,
      };
    }

    const created = await this.prisma.planChangeRequest.create({
      data: {
        tenantId,
        targetPlanId: plan.id,
        targetPlanVersionId: version.id,
        note: input.note ?? null,
        paymentStatus,
        paymentProofId,
        couponCode,
        // Prisma has no nullable list: the no-choice state is carried
        // by addOnChoiceMade, not by omitting the field. A choice
        // (possibly "keep none") stores the list + true; no choice
        // stores [] + false — and apply() then leaves trial add-ons
        // untouched. Omitting the list here would store [] with the
        // flag at its false default, which is the same no-choice
        // state, but both fields are written explicitly so the
        // intent is visible at the call site.
        requestedAddOnIds: requestedAddOnIds ?? [],
        addOnChoiceMade: requestedAddOnIds !== null,
        requestedBy: input.requestedBy ?? null,
      },
      include: VIEW_INCLUDE,
    });
    return {
      ...this.toView(created as unknown as RequestRow),
      couponDiscount,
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
    if (this.readsEnabled()) {
      const { tenant, hasPendingRequest } = await this.platformDb!.withPlatform(
        this.internalCtx(tenantId),
        (tx) => trialReviewRows(tx, tenantId),
      );
      if (!tenant) throw new NotFoundException("Tenant not found");
      return this.toTrialReviewView(tenant, hasPendingRequest);
    }
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        name: true,
        graceEndsAt: true,
        subscription: {
          select: {
            status: true,
            trialEndsAt: true,
            addOns: {
              where: { trialGranted: true, endedAt: null },
              include: {
                addOn: {
                  select: {
                    id: true,
                    slug: true,
                    name: true,
                    price: true,
                    currency: true,
                  },
                },
              },
              orderBy: { addOn: { sortOrder: "asc" } },
            },
          },
        },
        planVersion: {
          select: { plan: { select: { name: true, slug: true } } },
        },
      },
    });
    if (!tenant) throw new NotFoundException("Tenant not found");
    const pending = await this.prisma.planChangeRequest.findFirst({
      where: { tenantId, status: "PENDING" },
      select: { id: true },
    });
    return this.toTrialReviewView(tenant, !!pending);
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
    if (this.readsEnabled()) {
      const rows = await this.platformDb!.withPlatform(
        this.internalCtx(tenantId),
        (tx) => listPlanChangeRequestsForTenant(tx, tenantId),
      );
      return rows.map((row) => this.toView(row as unknown as RequestRow));
    }
    const rows = await this.prisma.planChangeRequest.findMany({
      where: { tenantId },
      orderBy: { createdAt: "desc" },
      take: 200,
      include: VIEW_INCLUDE,
    });
    return rows.map((row) => this.toView(row as RequestRow));
  }

  async getOne(tenantId: string, id: string): Promise<PlanChangeRequestView> {
    if (this.readsEnabled()) {
      const row = await this.platformDb!.withPlatform(
        this.internalCtx(tenantId),
        (tx) => planChangeRequestForTenant(tx, tenantId, id),
      );
      if (!row) {
        throw new NotFoundException("Plan change request not found");
      }
      return this.toView(row as unknown as RequestRow);
    }
    const row = await this.prisma.planChangeRequest.findFirst({
      where: { id, tenantId },
      include: VIEW_INCLUDE,
    });
    if (!row) {
      throw new NotFoundException("Plan change request not found");
    }
    return this.toView(row as RequestRow);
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
    if (this.readsEnabled()) {
      const { rows, addOnRows } = await this.platformDb!.withPlatform(
        this.operatorCtx(actor),
        (tx) => listConsolePlanChangeRequests(tx, query.status),
      );
      const addOnsById = this.addOnViewMap(addOnRows);
      return rows.map((row) =>
        this.toConsoleView(row as unknown as RequestRow, addOnsById),
      );
    }
    const rows = await this.prisma.planChangeRequest.findMany({
      where: query.status ? { status: query.status } : {},
      orderBy: { createdAt: "desc" },
      take: 200,
      include: CONSOLE_INCLUDE,
    });
    const addOnsById = await this.resolveRequestedAddOns(
      rows.flatMap((row) => (row.addOnChoiceMade ? row.requestedAddOnIds : [])),
    );
    return rows.map((row) => this.toConsoleView(row as RequestRow, addOnsById));
  }

  /** Resolve requested add-on ids to name/price rows (one query for a
   * whole list; ids of deleted add-ons resolve to nothing and are
   * dropped from the view). */
  private async resolveRequestedAddOns(
    ids: string[],
  ): Promise<Map<string, RequestedAddOnView>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    const rows = await this.prisma.addOn.findMany({
      where: { id: { in: unique } },
      select: { id: true, name: true, price: true, currency: true },
    });
    return this.addOnViewMap(rows);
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
    if (this.moneyEnabled()) {
      const provider = resolveChangePlanRow(this.tenants);
      const effectiveActorId = actorId ?? actor?.id;
      // External prepare leg (metered usage fetch) runs pre-tx;
      // it needs the request's tenant/target, so a read-only
      // pre-read feeds it and the tx re-guards FOR UPDATE (a row
      // changed in between 409s in-tx; changePlanRow's snapshot
      // lock catches a plan changed under the prepare).
      let prepared: unknown;
      if (provider.prepareChangePlanRow) {
        const pre = await this.prisma.planChangeRequest.findUnique({
          where: { id },
        });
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

    const existing = await this.prisma.planChangeRequest.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException("Plan change request not found");
    }
    if (existing.status !== "PENDING") {
      throw new ConflictException(
        "This plan change request has already been decided",
      );
    }
    // C3: an unverified (manual/proof) payment must be approved by an
    // operator first — apply() never moves a tenant to a pricier plan
    // on an unapproved payment.
    if (existing.paymentStatus === "PENDING_APPROVAL") {
      throw new ConflictException(
        "Payment not yet approved — the operator must approve the payment first",
      );
    }

    // Claim the row: only the first claimant stamps decidedAt, so a
    // concurrent apply/reject finds decidedAt set and loses with a 409.
    const claimedAt = new Date();
    const claimed = await this.prisma.planChangeRequest.updateMany({
      where: { id, status: "PENDING", decidedAt: null },
      data: { decidedBy: actorId ?? null, decidedAt: claimedAt },
    });
    if (claimed.count === 0) {
      throw new ConflictException(
        "This plan change request has already been decided",
      );
    }

    try {
      await this.tenants.changePlan(
        existing.tenantId,
        {
          planVersionId: existing.targetPlanVersionId,
          effectiveAt: dto.effectiveAt,
          // Trial conversion: addOnChoiceMade=false = no add-on
          // choice — changePlan leaves trial add-ons untouched. A
          // choice (possibly an empty list = keep none) = confirm
          // the kept, end the dropped. The flag — never the list's
          // emptiness — decides: an empty list WITHOUT the flag is
          // no choice at all.
          keepAddOnIds: existing.addOnChoiceMade
            ? existing.requestedAddOnIds
            : undefined,
          // Redeemed on the plan invoice inside changePlan's
          // transaction (discount at invoice creation). Trial
          // switches create no invoice — the code stays on this
          // APPLIED request and the trial-end job redeems it on
          // the conversion invoice.
          couponCode: existing.couponCode ?? undefined,
        },
        actorId,
      );
    } catch (err) {
      // The plan did NOT change — roll the claim back so the request is
      // a clean PENDING again and another operator can retry or reject.
      await this.prisma.planChangeRequest.updateMany({
        where: { id, status: "PENDING", decidedAt: claimedAt },
        data: { decidedBy: null, decidedAt: null },
      });
      throw err;
    }

    const decided = await this.prisma.planChangeRequest.update({
      where: { id },
      data: { status: "APPLIED" },
      include: CONSOLE_INCLUDE,
    });
    await this.audit.record({
      actorId,
      tenantId: existing.tenantId,
      action: "plan-change-request.applied",
      entity: "PlanChangeRequest",
      entityId: id,
      before: { status: "PENDING" },
      after: {
        status: "APPLIED",
        targetPlanVersionId: existing.targetPlanVersionId,
        effectiveAt: dto.effectiveAt ?? "immediate",
        requestedAddOnIds: existing.addOnChoiceMade
          ? existing.requestedAddOnIds
          : null,
        addOnChoiceMade: existing.addOnChoiceMade,
      },
    });
    const addOnsById = await this.resolveRequestedAddOns(
      (decided as RequestRow).addOnChoiceMade
        ? (decided as RequestRow).requestedAddOnIds
        : [],
    );
    return this.toConsoleView(decided as RequestRow, addOnsById);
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
    if (this.moneyEnabled()) {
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

    const existing = await this.prisma.planChangeRequest.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException("Plan change request not found");
    }
    if (existing.status !== "PENDING") {
      throw new ConflictException(
        "This plan change request has already been decided",
      );
    }
    if (existing.paymentStatus === "NOT_REQUIRED") {
      throw new BadRequestException(
        "No payment is required for this plan change",
      );
    }
    if (
      existing.paymentStatus === "APPROVED" ||
      existing.paymentStatus === "VERIFIED"
    ) {
      throw new ConflictException("This payment has already been approved");
    }

    const amountDue = await this.amountDueFor(
      existing.tenantId,
      existing.targetPlanVersionId,
    );
    let verified = false;
    if (existing.paymentProofId) {
      const proof = await this.prisma.paymentProof.findUnique({
        where: { id: existing.paymentProofId },
        select: { status: true, amount: true },
      });
      verified =
        !!proof &&
        proof.status === "APPROVED" &&
        Number(proof.amount) >= amountDue;
    }
    if (!verified && amountDue > 0) {
      const paid = await this.prisma.invoice.findFirst({
        where: {
          tenantId: existing.tenantId,
          status: "PAID",
          total: { gte: amountDue },
        },
        select: { id: true },
      });
      verified = !!paid;
    }
    if (!verified) {
      throw new ConflictException(
        "No approved payment found for this plan change — approve the payment proof or wait for the invoice to be paid",
      );
    }

    await this.prisma.planChangeRequest.update({
      where: { id },
      data: { paymentStatus: "APPROVED" },
    });
    await this.audit.record({
      actorId,
      tenantId: existing.tenantId,
      action: "plan-change-request.payment-approved",
      entity: "PlanChangeRequest",
      entityId: id,
      before: { paymentStatus: "PENDING_APPROVAL" },
      after: { paymentStatus: "APPROVED", amountDue },
    });
    // The change applies immediately upon payment approval.
    return this.apply(id, { effectiveAt: "immediate" }, actorId);
  }

  /** Price step-up for a change: target version price minus the
   * tenant's CURRENT version price (never below 0). */
  private async amountDueFor(
    tenantId: string,
    targetPlanVersionId: string,
  ): Promise<number> {
    const [tenant, target] = await Promise.all([
      this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { planVersion: { select: { price: true } } },
      }),
      this.prisma.planVersion.findUnique({
        where: { id: targetPlanVersionId },
        select: { price: true },
      }),
    ]);
    if (!target) throw new NotFoundException("Target plan version not found");
    const stepUp = Math.max(
      0,
      Math.round(
        (Number(target.price) - Number(tenant?.planVersion?.price ?? 0)) * 100,
      ) / 100,
    );
    // A coupon filed with the request reduces what must be proven
    // paid: discount is computed on the target price (the invoice
    // subtotal basis), capped at the step-up due.
    const request = await this.prisma.planChangeRequest.findFirst({
      where: { tenantId, targetPlanVersionId, status: "PENDING" },
      select: { couponCode: true },
      orderBy: { createdAt: "desc" },
    });
    if (request?.couponCode && this.offers) {
      const coupon = await this.prisma.coupon.findUnique({
        where: { code: request.couponCode },
        select: { type: true, value: true },
      });
      if (coupon) {
        const discount = this.offers.discountFor(coupon, Number(target.price));
        return Math.max(0, Math.round((stepUp - discount) * 100) / 100);
      }
    }
    return stepUp;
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
    if (this.writesEnabled()) {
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

    const existing = await this.prisma.planChangeRequest.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException("Plan change request not found");
    }
    if (existing.status !== "PENDING") {
      throw new ConflictException(
        "This plan change request has already been decided",
      );
    }

    // Claim + finalize in one step (no changePlan call to interleave):
    // a concurrent apply's claim sets decidedAt, so this loses with a
    // 409 instead of rejecting a request that is being applied.
    const claimed = await this.prisma.planChangeRequest.updateMany({
      where: { id, status: "PENDING", decidedAt: null },
      data: {
        status: "REJECTED",
        rejectionReason: reason,
        decidedBy: actorId ?? null,
        decidedAt: new Date(),
      },
    });
    if (claimed.count === 0) {
      throw new ConflictException(
        "This plan change request has already been decided",
      );
    }

    const decided = await this.prisma.planChangeRequest.findUnique({
      where: { id },
      include: CONSOLE_INCLUDE,
    });
    await this.audit.record({
      actorId,
      tenantId: existing.tenantId,
      action: "plan-change-request.rejected",
      entity: "PlanChangeRequest",
      entityId: id,
      before: { status: "PENDING" },
      after: { status: "REJECTED", rejectionReason: reason },
    });
    const decidedRow = decided as unknown as RequestRow;
    const addOnsById = await this.resolveRequestedAddOns(
      decidedRow.addOnChoiceMade ? decidedRow.requestedAddOnIds : [],
    );
    return this.toConsoleView(decidedRow, addOnsById);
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
