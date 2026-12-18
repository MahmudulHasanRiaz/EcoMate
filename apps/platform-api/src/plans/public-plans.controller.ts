import { Controller, Get, Optional } from '@nestjs/common';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PlatformDatabaseService,
  mintSystemContext,
  type PlatformTx,
} from '../database';
import { PlatformPrismaService } from '../prisma/prisma.service';
import { resolveVersionPricing } from '../pricing/pricing-document';
import { decimalToNumber } from './plan-price';
import { publicAddOns, publicPlans } from './plans.drizzle';

// Platform P10-D dual-path public catalogue (flag OFF = Prisma
// byte-identical below). Registered at P10 integration: closure
// 'plans.public-reads' + env pass-throughs OFF, purpose
// 'plans.public-read' (SYSTEM-only public identity, operator
// roles [], default operationClass 'read', allowlist ['read']).
// DEC-27 soak before flag ON.
const PLANS_PUBLIC_READS_CLOSURE = 'plans.public-reads' as const;
const PLANS_PUBLIC_READ_PURPOSE = 'plans.public-read' as const;

@Controller('public')
export class PublicPlansController {
  constructor(
    private readonly prisma: PlatformPrismaService,
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  private publicReadsEnabled(): boolean {
    if (!this.platformDb || !this.closureFlags) return false;
    const known = this.closureFlags
      .snapshot()
      .some((state) => state.key === PLANS_PUBLIC_READS_CLOSURE);
    return (
      known && this.closureFlags.isEnabled(PLANS_PUBLIC_READS_CLOSURE)
    );
  }

  private publicRead<T>(
    job: string,
    fn: (tx: PlatformTx) => Promise<T>,
  ): Promise<T> {
    return this.platformDb!.withPlatform(
      mintSystemContext({
        job,
        purpose: PLANS_PUBLIC_READ_PURPOSE,
        operationClass: 'read',
      }),
      fn,
    );
  }

  @Get('plans')
  async list() {
    const plans: any[] = this.publicReadsEnabled()
      ? await this.publicRead('public-plans', (tx) => publicPlans(tx))
      : await this.prisma.plan.findMany({
      where: { isActive: true, isPublic: true },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      include: {
        versions: {
          orderBy: { version: 'desc' },
          take: 1,
        },
      },
        });

    return plans.map((plan) => {
      const currentVersion = plan.versions[0] ?? null;
      // Pricing summary for the landing cards (design §7, §11): the
      // landing renders metered plans honestly ("৳10/order, minimum
      // ৳500/mo", "first 2 months free") instead of a single price.
      // Trial visibility follows isPublic (Q5) — the filter above already
      // excludes private plans, so a private plan's trial never appears.
      const pricing = resolveVersionPricing(currentVersion ?? {});
      return {
        id: plan.id,
        slug: plan.slug,
        name: plan.name,
        description: plan.description,
        isFree: plan.isFree,
        badge: plan.badge,
        sortOrder: plan.sortOrder,
        // Decimal serializes to a JSON string ("1500"); the contract
        // (landing PublicPlan) says number — normalize at the source.
        price: decimalToNumber(currentVersion?.price),
        currency: currentVersion?.currency ?? 'BDT',
        interval: currentVersion?.interval ?? 'MONTHLY',
        trialDays: currentVersion?.trialDays ?? 0,
        features: currentVersion?.features ?? [],
        limits: currentVersion?.limits ?? {},
        baseFee: currentVersion ? (pricing.baseFee?.amount ?? null) : null,
        billingCycle: pricing.billingCycle ?? null,
        perOrderRate: pricing.metering?.ratePerUnit ?? null,
        minimumMonthly: pricing.metering?.minimumMonthly ?? null,
        includedOrders: pricing.metering?.included ?? null,
        freeMonths: pricing.freeMonths ?? 0,
        oneTimeFees: (pricing.oneTimeFees ?? []).map((fee) => ({
          label: fee.label,
          amount: fee.amount,
        })),
      };
    });
  }
/** Public add-on catalogue (console-configured prices/periods) for the
   * pricing page module cards + builder. Private add-ons never appear. */
  @Get('add-ons')
  async addOns() {
    const addOns: any[] = this.publicReadsEnabled()
      ? await this.publicRead('public-add-ons', (tx) => publicAddOns(tx))
      : await this.prisma.addOn.findMany({
          where: { isActive: true, isPublic: true },
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
        });
    return addOns.map((a) => ({
      id: a.id, slug: a.slug, name: a.name, description: a.description,
      price: decimalToNumber(a.price), currency: a.currency,
      interval: a.interval, intervalDays: (a as {intervalDays?:number|null}).intervalDays ?? null,
      features: a.features, sortOrder: a.sortOrder,
    }));
  }
}
