import {
  Inject,
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  ReferralsDrizzleRepository,
  selectReferralsReads,
  selectReferralsWrites,
} from './referrals-drizzle.repository';
import { FeatureFlagsService } from '@ecomate/feature-flags';
import type { Prisma } from '@prisma/client';
import { randomInt } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { normalizePhone, phoneVariants } from '../common/utils/phone-utils';
import { getTenantContext, tenantCompound } from '../tenancy/tenant-context';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { ClaimReferralDto } from './dto/claim-referral.dto';
import { ReferralSettingsDto } from './dto/referral-settings.dto';

export type ReferralRewardTrigger = 'delivered' | 'placed';

export interface ReferralSettings {
  enabled: boolean;
  rewardAmountPoisha: number;
  friendRewardAmountPoisha: number;
  minOrderPoisha: number;
  /**
   * Qualifying moment for automatic issuance. Default 'delivered': with COD
   * a placed order may never be paid (refused/returned), so paying the
   * reward at placement invites fraud. Tenants may opt into 'placed'.
   */
  rewardTrigger: ReferralRewardTrigger;
}

/**
 * Defaults are deliberately reward-free: the tenant admin sets the
 * economics in Referrals → Settings before any coupon can be minted.
 * Boss/tenant confirmation of amounts is required — code never invents
 * a reward value.
 */
export const DEFAULT_REFERRAL_SETTINGS: ReferralSettings = {
  enabled: true,
  rewardAmountPoisha: 0,
  friendRewardAmountPoisha: 0,
  minOrderPoisha: 0,
  rewardTrigger: 'delivered',
};

const SETTINGS_KEY = 'referral_settings';
/** Caps mirror ReferralSettingsDto — enforced again here so a stored or
 *  bypassed value can never mint above them. */
export const MAX_REWARD_POISHA = 10_000_000; // 100,000 BDT
export const MAX_MIN_ORDER_POISHA = 100_000_000; // 1,000,000 BDT
const MAX_LEADS_PER_DAY = 20;

/** Exact poisha -> BDT decimal string for Prisma Decimal columns. */
export function poishaToBdt(poisha: number): string {
  const sign = poisha < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(poisha));
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

@Injectable()
export class ReferralsService {
  constructor(
    private prisma: PrismaService,
    // Global tenant-entitlement bridge. @Optional so unit tests that build
    // the service with only Prisma keep working; production always wires
    // it (FeatureFlagsModule is @Global), so the auto-issuance hook below
    // is flag-conditional there. Unwired = allowed, mirroring
    // TrackingSettingsService's convention.
    @Optional() private readonly featureFlags?: FeatureFlagsService,
    // Drizzle read path (packet12-B, 'referrals.reads', flag-off).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new ReferralsDrizzleRepository(database)
      : undefined;
  }
  private readonly drizzleReads?: ReferralsDrizzleRepository;
  private drizzleRead() {
    return selectReferralsReads(this.flags, this.drizzleReads);
  }
  /**
   * Dual-path write selection (packet18-D): 'referrals.writes' via
   * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_REFERRALS_WRITES (+ optional
   * _TENANTS cohort), gated by DRIZZLE_DATABASE_ENABLED. Default
   * off = Prisma; rollback is flipping the flag off. Registry
   * entry + env companions land in the packet18 integration
   * packet. convertLead/convertForOrder stay Prisma-pinned
   * (exactly-once coupon minting + money arithmetic).
   */
  private drizzleWrite() {
    return selectReferralsWrites(this.flags, this.drizzleReads);
  }

  async getSettings(): Promise<ReferralSettings> {
    const d = this.drizzleRead();
    const row = d
      ? await d.repository.settingsValue(d.tenantId, SETTINGS_KEY)
      : await this.prisma.systemSetting.findFirst({
          where: { key: SETTINGS_KEY },
        });
    return parseSettingsValue(row?.value ?? null);
  }

  async updateSettings(dto: ReferralSettingsDto): Promise<ReferralSettings> {
    // Service-level validation (DTO is the first line; this keeps the
    // invariant if the DTO is ever bypassed). 0 = no reward, always valid.
    for (const [field, value, max] of [
      ['rewardAmountPoisha', dto.rewardAmountPoisha, MAX_REWARD_POISHA],
      [
        'friendRewardAmountPoisha',
        dto.friendRewardAmountPoisha,
        MAX_REWARD_POISHA,
      ],
      ['minOrderPoisha', dto.minOrderPoisha, MAX_MIN_ORDER_POISHA],
    ] as const) {
      if (
        value !== undefined &&
        (!Number.isInteger(value) || value < 0 || value > max)
      ) {
        throw new BadRequestException(
          `${field} must be an integer between 0 and ${max} poisha`,
        );
      }
    }
    if (
      dto.rewardTrigger !== undefined &&
      dto.rewardTrigger !== 'delivered' &&
      dto.rewardTrigger !== 'placed'
    ) {
      throw new BadRequestException(
        "rewardTrigger must be 'delivered' or 'placed'",
      );
    }
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      let next: ReferralSettings | undefined;
      await drizzle.repository.upsertSettings(
        drizzle.tenantId,
        SETTINGS_KEY,
        (currentValue) => {
          next = { ...parseSettingsValue(currentValue), ...definedOnly(dto) };
          return JSON.stringify(next);
        },
      );
      return next!;
    }
    const next = { ...(await this.getSettings()), ...definedOnly(dto) };
    await this.prisma.systemSetting.upsert({
      where: { tenantId_key: tenantCompound({ key: SETTINGS_KEY }) },
      create: { key: SETTINGS_KEY, value: JSON.stringify(next) },
      update: { value: JSON.stringify(next) },
    });
    return next;
  }

  async getOrCreateReferral(userId: string) {
    const settings = await this.getSettings();
    const d = this.drizzleRead();
    const w = this.drizzleWrite();
    // Writes path folds existence + code loop + create into one
    // tx (candidate codes generated here, 5 attempts as Prisma).
    let referral: any = w
      ? await w.repository.getOrCreateReferral(
          w.tenantId,
          userId,
          Array.from({ length: 5 }, () => randomReferralCode()),
        )
      : d
        ? await d.repository.referralWithRewards(d.tenantId, userId)
        : await this.prisma.referral.findFirst({
            where: { referrerId: userId },
            include: { rewards: { orderBy: { givenAt: 'desc' }, take: 20 } },
          });
    if (!referral) {
      const code = await this.generateUniqueCode();
      referral = await this.prisma.referral.create({
        data: { code, referrerId: userId },
        include: { rewards: true },
      });
    }
    const { pending, converted } = d
      ? await d.repository.leadCounts(d.tenantId, referral.id)
      : await (async () => {
          const [p, c] = await Promise.all([
            this.prisma.referralLead.count({
              where: { referralId: referral.id, status: 'pending' },
            }),
            this.prisma.referralLead.count({
              where: { referralId: referral.id, status: 'converted' },
            }),
          ]);
          return { pending: p, converted: c };
        })();
    return {
      ...referral,
      totalReward: String(referral.totalReward),
      rewards: referral.rewards.map((r) => ({
        ...r,
        amount: String(r.amount),
        couponCode: couponCodeFromDescription(r.description),
      })),
      pendingReferrals: pending,
      convertedReferrals: converted,
      settings: {
        enabled: settings.enabled,
        rewardAmountPoisha: settings.rewardAmountPoisha,
        friendRewardAmountPoisha: settings.friendRewardAmountPoisha,
        minOrderPoisha: settings.minOrderPoisha,
        rewardTrigger: settings.rewardTrigger,
      },
    };
  }

  /** Public, PII-free check for the referred-friend landing page. */
  async validateCode(code: string) {
    const settings = await this.getSettings();
    if (!settings.enabled) return { valid: false as const };
    const d = this.drizzleRead();
    const referral = d
      ? await d.repository.referralActiveByCode(
          d.tenantId,
          code.trim().toUpperCase(),
        )
      : await this.prisma.referral.findFirst({
          where: { code: code.trim().toUpperCase() },
          select: { isActive: true },
        });
    if (!referral?.isActive) return { valid: false as const };
    return {
      valid: true as const,
      rewardAmountPoisha: settings.rewardAmountPoisha,
      friendRewardAmountPoisha: settings.friendRewardAmountPoisha,
      minOrderPoisha: settings.minOrderPoisha,
    };
  }

  async claimReferral(dto: ClaimReferralDto) {
    const settings = await this.getSettings();
    if (!settings.enabled) {
      throw new BadRequestException('Referral program is not available');
    }
    const phone = normalizePhone(dto.phone);
    if (!phone) throw new BadRequestException('Enter a valid mobile number');
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.claimReferral(drizzle.tenantId, {
        code: dto.code.trim().toUpperCase(),
        phone,
        variants: phoneVariants(phone),
        name: dto.name?.trim() || null,
        since: new Date(Date.now() - 24 * 60 * 60 * 1000),
        maxLeadsPerDay: MAX_LEADS_PER_DAY,
        isSelfPhone: (referrerPhoneNumber) =>
          phoneVariants(referrerPhoneNumber).includes(phone),
      });
    }
    const referral = await this.prisma.referral.findFirst({
      where: { code: dto.code.trim().toUpperCase() },
      include: { referrer: { select: { phoneNumber: true } } },
    });
    if (!referral) throw new NotFoundException('Invalid referral code');
    if (!referral.isActive) {
      throw new BadRequestException('Referral code is inactive');
    }
    // Anti-self-referral: the referrer's own number can never claim.
    if (phoneVariants(referral.referrer.phoneNumber).includes(phone)) {
      throw new BadRequestException('You cannot use your own referral code');
    }
    // One attribution per phone per tenant, across all referrers.
    const existing = await this.prisma.referralLead.findFirst({
      where: { phone: { in: phoneVariants(phone) } },
    });
    if (existing) {
      throw new ConflictException(
        'This number has already used a referral code',
      );
    }
    // Referred friends must be new customers: a phone that already ordered
    // cannot be attributed (prevents retroactive/fraudulent attribution).
    const priorCustomer = await this.prisma.customerProfile.findFirst({
      where: { phone: { in: phoneVariants(phone) } },
      select: { id: true, _count: { select: { orders: true } } },
    });
    if (priorCustomer && priorCustomer._count.orders > 0) {
      throw new ConflictException('This number is already a customer');
    }
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const recent = await this.prisma.referralLead.count({
      where: { referralId: referral.id, createdAt: { gte: since } },
    });
    if (recent >= MAX_LEADS_PER_DAY) {
      throw new BadRequestException('Referral limit reached for today');
    }
    const lead = await this.prisma.referralLead.create({
      data: { referralId: referral.id, phone, name: dto.name?.trim() || null },
    });
    return { id: lead.id, status: lead.status };
  }

  /**
   * PINNED Prisma (packet18-D): atomic claim + coupon/reward
   * minting + totalReward arithmetic — exactly-once money closure.
   *
   * Convert a pending lead on a qualifying order and issue coupon rewards.
   * Idempotent: a converted/rewarded lead is returned unchanged, so order
   * hooks may retry safely. Money in/out is integer poisha.
   */
  async convertLead(
    leadId: string,
    orderId?: string,
    orderTotalPoisha?: number,
  ) {
    const settings = await this.getSettings();
    if (
      orderTotalPoisha !== undefined &&
      settings.minOrderPoisha > 0 &&
      orderTotalPoisha < settings.minOrderPoisha
    ) {
      return { converted: false as const, reason: 'below_min_order' as const };
    }
    return this.prisma.$transaction(async (tx) => {
      const lead = await tx.referralLead.findFirst({ where: { id: leadId } });
      if (!lead) throw new NotFoundException('Referral lead not found');
      if (lead.status === 'converted') {
        return { converted: true as const, alreadyConverted: true, lead };
      }
      if (lead.status !== 'pending') {
        return {
          converted: false as const,
          reason: 'not_pending' as const,
          lead,
        };
      }
      // Atomic claim: flip pending -> converted BEFORE minting, guarded on
      // the old status. Two concurrent hooks (status re-entry, webhook +
      // manual, bulk + dispatch sync) can both pass the read above, but
      // only one wins this update; the loser mints nothing. A mint failure
      // rolls the whole transaction back, claim included.
      const claimed = await tx.referralLead.updateMany({
        where: { id: lead.id, status: 'pending' },
        data: { status: 'converted', orderId: orderId ?? lead.orderId },
      });
      if (claimed.count === 0) {
        const current = await tx.referralLead.findFirst({
          where: { id: lead.id },
        });
        return current?.status === 'converted'
          ? { converted: true as const, alreadyConverted: true, lead: current }
          : {
              converted: false as const,
              reason: 'not_pending' as const,
              lead: current ?? lead,
            };
      }
      const rewards: {
        couponCode: string;
        amountPoisha: number;
        for: string;
      }[] = [];
      let referrerTotalPoisha = 0;
      for (const [kind, amountPoisha] of [
        ['referrer', settings.rewardAmountPoisha],
        ['friend', settings.friendRewardAmountPoisha],
      ] as const) {
        if (amountPoisha <= 0) continue;
        const couponCode = await uniqueCouponCode(tx, lead.id, kind);
        await tx.coupon.create({
          data: {
            code: couponCode,
            type: 'flat',
            value: poishaToBdt(amountPoisha),
            maxUses: 1,
            maxUsesPerCustomer: 1,
            isActive: true,
          },
        });
        await tx.referralReward.create({
          data: {
            referralId: lead.referralId,
            type: 'coupon',
            amount: poishaToBdt(amountPoisha),
            description: `coupon:${couponCode}:${kind}`,
          },
        });
        rewards.push({ couponCode, amountPoisha, for: kind });
        if (kind === 'referrer') referrerTotalPoisha += amountPoisha;
      }
      const updatedLead = await tx.referralLead.update({
        where: { id: lead.id },
        data: {
          rewardGiven: rewards.length > 0,
          rewardAmount:
            referrerTotalPoisha > 0 ? poishaToBdt(referrerTotalPoisha) : null,
        },
      });
      const referral = await tx.referral.findFirst({
        where: { id: lead.referralId },
        select: { totalReward: true },
      });
      const priorPoisha = Math.round(Number(referral?.totalReward ?? 0) * 100);
      await tx.referral.update({
        where: { id: lead.referralId },
        data: {
          totalReferrals: { increment: 1 },
          totalReward: poishaToBdt(priorPoisha + referrerTotalPoisha),
        },
      });
      return {
        converted: true as const,
        alreadyConverted: false,
        lead: updatedLead,
        rewards,
      };
    });
  }

  /**
   * Automatic order-hook entry point, called post-commit from order
   * creation ('placed') and from every Delivered transition path
   * ('delivered': updateStatus, bulk status change, dispatch sync).
   * Quiet no-op unless ALL of: the tenant holds `storefront_referral`,
   * the program is enabled, the event matches the tenant's configured
   * rewardTrigger, and a pending lead matches the ordering phone under
   * an active code. Tenant isolation rides the Prisma tenant context
   * (RLS + tenant-scoped queries), same as every other referral query.
   * Manual admin issuance (convertLead) deliberately bypasses the
   * trigger/enabled checks — it is an explicit staff decision.
   */
  async convertForOrder(
    phone: string,
    orderId: string,
    orderTotalPoisha: number,
    event: ReferralRewardTrigger = 'delivered',
  ) {
    if (this.featureFlags && !this.featureFlags.canUse('storefront_referral')) {
      return { converted: false as const, reason: 'feature_disabled' as const };
    }
    const settings = await this.getSettings();
    if (!settings.enabled) {
      return { converted: false as const, reason: 'program_disabled' as const };
    }
    if (settings.rewardTrigger !== event) {
      return { converted: false as const, reason: 'trigger_mismatch' as const };
    }
    const normalized = normalizePhone(phone);
    if (!normalized)
      return { converted: false as const, reason: 'invalid_phone' as const };
    const lead = await this.prisma.referralLead.findFirst({
      where: { phone: { in: phoneVariants(normalized) }, status: 'pending' },
      orderBy: { createdAt: 'asc' },
      include: { referral: { select: { isActive: true } } },
    });
    if (!lead) return { converted: false as const, reason: 'no_lead' as const };
    if (!lead.referral?.isActive) {
      return { converted: false as const, reason: 'code_inactive' as const };
    }
    return this.convertLead(lead.id, orderId, orderTotalPoisha);
  }

  async setActive(id: string, isActive: boolean) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.setActive(drizzle.tenantId, id, isActive);
    }
    const referral = await this.prisma.referral.findFirst({ where: { id } });
    if (!referral) throw new NotFoundException('Referral not found');
    return this.prisma.referral.update({ where: { id }, data: { isActive } });
  }

  async findAll(page = 1, perPage = 20) {
    const take = Math.min(Math.max(perPage, 1), 100);
    const skip = (Math.max(page, 1) - 1) * take;
    const d = this.drizzleRead();
    if (d) {
      const r = await d.repository.listReferrals(d.tenantId, skip, take);
      return {
        data: r.data.map((x: any) => ({
          ...x,
          totalReward: String(x.totalReward),
        })),
        meta: {
          total: r.total,
          page,
          perPage: take,
          totalPages: Math.ceil(r.total / take),
        },
      };
    }
    // Packet49-G shadow dual-read (referrals.reads), OFF default;
    // claim/convert/settings writes never shadowed. Assembled
    // shape compared (totalReward stringified both sides).
    const assemble = ([data, total]: [any[], number]) => ({
      data: data.map((r) => ({ ...r, totalReward: String(r.totalReward) })),
      meta: { total, page, perPage: take, totalPages: Math.ceil(total / take) },
    });
    const prismaRead = async () =>
      assemble(
        (await Promise.all([
          this.prisma.referral.findMany({
            skip,
            take,
            orderBy: { createdAt: 'desc' },
            include: {
              referrer: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  email: true,
                  phoneNumber: true,
                },
              },
              _count: { select: { leads: true } },
            },
          }),
          this.prisma.referral.count(),
        ])) as [any[], number],
      );
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'referrals.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? async () =>
              assemble(
                await repo
                  .listReferrals(tenantId, skip, take)
                  .then((r) => [r.data, r.total] as [any[], number]),
              )
          : null,
      ) ?? prismaRead()
    );
  }

  async findOne(id: string) {
    const d = this.drizzleRead();
    if (d) {
      const referral: any = await d.repository.referralDetail(d.tenantId, id);
      if (!referral) throw new NotFoundException('Referral not found');
      return { ...referral, totalReward: String(referral.totalReward) };
    }
    // Packet49-G: compare assembled row/null; NotFound after.
    const assemble = (referral: any) =>
      referral
        ? { ...referral, totalReward: String(referral.totalReward) }
        : null;
    const prismaRead = async () =>
      assemble(
        await this.prisma.referral.findFirst({
          where: { id },
          include: {
            referrer: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
                phoneNumber: true,
              },
            },
            leads: { orderBy: { createdAt: 'desc' }, take: 50 },
          },
        }),
      );
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const referral = await (shadowReadOrNull(
      this.shadow,
      'referrals.reads',
      tenantId,
      prismaRead,
      repo && tenantId
        ? async () => assemble(await repo.referralDetail(tenantId, id))
        : null,
    ) ?? prismaRead());
    if (!referral) throw new NotFoundException('Referral not found');
    return referral;
  }

  async findLeads(referralId: string, page = 1, perPage = 20) {
    const take = Math.min(Math.max(perPage, 1), 100);
    const skip = (Math.max(page, 1) - 1) * take;
    const d = this.drizzleRead();
    const assemble = ([data, total]: [any[], number]) => ({
      data: data.map((l) => ({
        ...l,
        rewardAmount: l.rewardAmount == null ? null : String(l.rewardAmount),
      })),
      meta: { total, page, perPage: take, totalPages: Math.ceil(total / take) },
    });
    if (d) {
      const r = await d.repository.listLeads(
        d.tenantId,
        referralId,
        skip,
        take,
      );
      return assemble([r.data, r.total] as [any[], number]);
    }
    const prismaRead = async () =>
      assemble(
        (await Promise.all([
          this.prisma.referralLead.findMany({
            where: { referralId },
            skip,
            take,
            orderBy: { createdAt: 'desc' },
            include: {
              order: {
                select: {
                  id: true,
                  displayId: true,
                  total: true,
                  statusId: true,
                  createdAt: true,
                },
              },
            },
          }),
          this.prisma.referralLead.count({ where: { referralId } }),
        ])) as [any[], number],
      );
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'referrals.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? async () =>
              assemble(
                await repo
                  .listLeads(tenantId, referralId, skip, take)
                  .then((r) => [r.data, r.total] as [any[], number]),
              )
          : null,
      ) ?? prismaRead()
    );
  }

  private async generateUniqueCode(): Promise<string> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = randomReferralCode();
      const exists = await this.prisma.referral.findFirst({ where: { code } });
      if (!exists) return code;
    }
    throw new Error('Unable to generate unique referral code after 5 attempts');
  }
}

function parseSettingsValue(value: string | null): ReferralSettings {
  if (!value) return { ...DEFAULT_REFERRAL_SETTINGS };
  try {
    const parsed = JSON.parse(value) as Partial<ReferralSettings>;
    return {
      enabled: parsed.enabled !== false,
      rewardAmountPoisha: Math.min(
        intOr(parsed.rewardAmountPoisha, 0),
        MAX_REWARD_POISHA,
      ),
      friendRewardAmountPoisha: Math.min(
        intOr(parsed.friendRewardAmountPoisha, 0),
        MAX_REWARD_POISHA,
      ),
      minOrderPoisha: Math.min(
        intOr(parsed.minOrderPoisha, 0),
        MAX_MIN_ORDER_POISHA,
      ),
      rewardTrigger: parsed.rewardTrigger === 'placed' ? 'placed' : 'delivered',
    };
  } catch {
    return { ...DEFAULT_REFERRAL_SETTINGS };
  }
}

function randomReferralCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 8; i++) code += chars[randomInt(chars.length)];
  return code;
}

function intOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value
    : fallback;
}

function definedOnly(dto: ReferralSettingsDto): Partial<ReferralSettings> {
  const out: Partial<ReferralSettings> = {};
  if (dto.enabled !== undefined) out.enabled = dto.enabled;
  if (dto.rewardAmountPoisha !== undefined)
    out.rewardAmountPoisha = dto.rewardAmountPoisha;
  if (dto.friendRewardAmountPoisha !== undefined)
    out.friendRewardAmountPoisha = dto.friendRewardAmountPoisha;
  if (dto.minOrderPoisha !== undefined) out.minOrderPoisha = dto.minOrderPoisha;
  if (dto.rewardTrigger !== undefined) out.rewardTrigger = dto.rewardTrigger;
  return out;
}

function couponCodeFromDescription(description: string | null): string | null {
  const match = description?.match(/^coupon:([^:]+):/);
  return match ? match[1] : null;
}

async function uniqueCouponCode(
  tx: Prisma.TransactionClient,
  leadId: string,
  kind: string,
): Promise<string> {
  const suffix = leadId.replace(/-/g, '').slice(0, 8).toUpperCase();
  const base = `REF-${suffix}-${kind === 'referrer' ? 'R' : 'F'}`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = attempt === 0 ? base : `${base}${attempt}`;
    const exists = await tx.coupon.findFirst({ where: { code } });
    if (!exists) return code;
  }
  throw new Error('Unable to generate unique referral coupon code');
}
