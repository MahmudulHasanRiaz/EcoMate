import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PlatformDatabaseService,
} from '../database';
import { effectiveCommercialConfig } from './commercial-config.drizzle';
import { effectiveRateCard } from './rate-card.drizzle';
import {
  PRICING_MONEY_CLOSURE,
  marginTenantRows,
  maxHeldForBillingRow,
  pricingMoneyEnabled,
  runPricingMoneySystem,
  usageDailyWindowRows,
  usageTrendRows,
} from './pricing.money.drizzle';
import PDFDocument from 'pdfkit';
import { csvCell } from '../common/csv-cell';
import { PlatformPrismaService } from '../prisma/prisma.service';
import { CommercialConfigService, NoEffectiveCommercialConfigError } from './commercial-config.service';
import {
  isThinHeadroom,
  validateBaseFee,
  validateRate,
  type FloorProof,
} from './floor-engine';
import { MaxHeldService } from './max-held.service';
import { parsePricingDocument } from './pricing-document';
import { RateCardService } from './rate-card.service';

/**
 * Margin dashboard + per-tenant cost view + what-if simulation (2B,
 * B3/B4/B6, D1–D3).
 *
 * Money is EXAMPLE/placeholder until the first measured rate card +
 * Boss approval (G5): unit costs come from the rate card (ASSUMPTION
 * source until measured), plan prices are the operator's draft prices.
 * Nothing here publishes a price or changes billing — it only reports.
 *
 * Usage semantics: `UsageDaily` rows are month-to-date snapshots, so
 * the LATEST row per meter in the window is the period usage (same
 * reading as UsageService.getTenantUsage). Cost = Σ used × unitCost
 * from the effective rate card; revenue = plan base fee + the metered
 * orders bill (rate × billable orders, floored at the minimum monthly)
 * + priced-limit fees from max-held snapshots (2C — the same R-5
 * formula as the pricing engine; a limit with no snapshot in the
 * window contributes 0 and is disclosed, never guessed).
 *
 * Alerts (D2): CRITICAL alerts — loss-making tenant, margin below the
 * P1 minimum, a plan rate below its floor — surface FIRST on the
 * dashboard; anything else (thin headroom, missing data) is an
 * anomaly in the daily summary, not an immediate alert.
 */

export interface MarginMeterRow {
  meterKey: string;
  used: number | null;
  unitCostBdt: number | null;
  costBdt: number | null;
  /** False when the meter has usage but no rate-card entry (cost unknown). */
  priced: boolean;
}

export interface MarginAlert {
  severity: 'CRITICAL' | 'WARNING';
  kind: 'LOSS_MAKING' | 'MARGIN_BREACH' | 'RATE_BELOW_FLOOR' | 'THIN_HEADROOM' | 'MISSING_DATA';
  tenantId?: string | null;
  tenantName?: string | null;
  message: string;
}

export interface MarginTenantRow {
  tenantId: string;
  tenantSlug: string;
  tenantName: string;
  tenantStatus: string;
  planName: string | null;
  planVersionId: string | null;
  baseFeeBdt: number | null;
  revenueBdt: number | null;
  costBdt: number | null;
  marginPct: number | null;
  lossMaking: boolean;
  alerts: MarginAlert[];
  meters: MarginMeterRow[];
}

export interface FleetSummary {
  tenantCount: number;
  tenantsWithData: number;
  lossMakingCount: number;
  marginBreachCount: number;
  totalRevenueBdt: number;
  totalCostBdt: number;
  fleetMarginPct: number | null;
  /** P1 minimum margin from the effective config, when one exists. */
  minimumMarginPct: number | null;
  rateCardVersion: number | null;
  commercialConfigVersion: number | null;
  windowDays: number;
}

export interface MarginDashboard {
  generatedAt: string;
  summary: FleetSummary;
  /** CRITICAL alerts first — loss-makers and breaches before anything else. */
  alerts: MarginAlert[];
  /** Loss-making tenants FIRST, then margin ascending; no-data rows last. */
  tenants: MarginTenantRow[];
  notes: string[];
}

export interface TenantCostView {
  tenant: { id: string; slug: string; name: string; status: string };
  planName: string | null;
  planVersionId: string | null;
  windowDays: number;
  meters: MarginMeterRow[];
  /** Daily orders + daily cost (orders meter) for the trend chart. */
  trend: { date: string; orders: number | null; costBdt: number | null }[];
  pricePaid: {
    baseFeeBdt: number | null;
    meteredBillBdt: number | null;
    totalRevenueBdt: number | null;
    totalCostBdt: number | null;
    marginPct: number | null;
  };
  alerts: MarginAlert[];
  notes: string[];
}

export interface WhatIfPlanChange {
  planVersionId: string;
  baseFeeBdt?: number | null;
  ratePerUnitBdt?: number | null;
}

export interface WhatIfInput {
  planChanges?: WhatIfPlanChange[];
  /** Override rate-card unit costs (meter → BDT) for the simulation. */
  unitCostOverrides?: Record<string, number>;
}

export interface WhatIfResult {
  before: FleetSummary;
  after: FleetSummary;
  /** Per-tenant deltas, loss-makers first. */
  tenants: {
    tenantId: string;
    tenantName: string;
    planName: string | null;
    beforeRevenueBdt: number | null;
    afterRevenueBdt: number | null;
    beforeMarginPct: number | null;
    afterMarginPct: number | null;
    belowFloor: boolean;
  }[];
  belowFloorPlans: { planVersionId: string; planName: string | null; floorBdt: number; rateBdt: number }[];
  notes: string[];
}

function toNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  const maybe = value as { toNumber?: () => number } | null;
  if (maybe && typeof maybe.toNumber === 'function') return maybe.toNumber();
  return Number(value);
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Loss-making rows first, then margin ascending; unknown margin last. */
export function sortMarginRows(rows: MarginTenantRow[]): MarginTenantRow[] {
  return [...rows].sort((a, b) => {
    if (a.lossMaking !== b.lossMaking) return a.lossMaking ? -1 : 1;
    if (a.marginPct === null && b.marginPct === null) return 0;
    if (a.marginPct === null) return 1;
    if (b.marginPct === null) return -1;
    return a.marginPct - b.marginPct;
  });
}

interface PricingDoc {
  baseFee?: { amount?: number; currency?: string };
  metering?: {
    metric?: string;
    included?: number;
    ratePerUnit?: number;
    minimumMonthly?: number | null;
  };
}

function parsePricingDoc(raw: unknown): PricingDoc | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const doc = raw as PricingDoc;
  if (!doc.baseFee && !doc.metering) return null;
  return doc;
}

function meteredBill(orders: number, metering: NonNullable<PricingDoc['metering']>): number {
  const billable = Math.max(0, orders - (metering.included ?? 0));
  const usage = billable * (metering.ratePerUnit ?? 0);
  return Math.max(usage, metering.minimumMonthly ?? 0);
}

@Injectable()
export class MarginService {
  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly configs: CommercialConfigService,
    private readonly rateCards: RateCardService,
    private readonly maxHeld: MaxHeldService,
    // pricing.money P8-C dual-path (flag OFF = Prisma
    // byte-identical). Optional for direct-construction specs.
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  private moneyDeps() {
    return { platformDb: this.platformDb, closureFlags: this.closureFlags };
  }

  private moneyEnabled(): boolean {
    return pricingMoneyEnabled(this.moneyDeps(), PRICING_MONEY_CLOSURE);
  }

  // ── Dashboard (B3) ────────────────────────────────────────────

  async getDashboard(days = 30): Promise<MarginDashboard> {
    const { rows, summary, notes } = await this.computeFleet(days, {});
    const alerts: MarginAlert[] = [];
    for (const row of rows) alerts.push(...row.alerts);
    alerts.sort((a, b) => {
      if (a.severity !== b.severity) return a.severity === 'CRITICAL' ? -1 : 1;
      return 0;
    });
    return {
      generatedAt: new Date().toISOString(),
      summary,
      alerts,
      tenants: sortMarginRows(rows),
      notes,
    };
  }

  // ── Per-tenant cost view (B4) ─────────────────────────────────

  async getTenantCost(tenantId: string, days = 30): Promise<TenantCostView> {
    const { rows, notes } = await this.computeFleet(days, {}, tenantId);
    const row = rows[0];
    if (!row) throw new NotFoundException('tenant not found');
    const ordersEntry = row.meters.find((m) => m.meterKey === 'orders_per_month');
    const unitCost = ordersEntry?.unitCostBdt ?? null;
    const trend = await this.buildTrend(tenantId, days, unitCost);
    const baseFee = row.baseFeeBdt;
    return {
      tenant: {
        id: row.tenantId,
        slug: row.tenantSlug,
        name: row.tenantName,
        status: row.tenantStatus,
      },
      planName: row.planName,
      planVersionId: row.planVersionId,
      windowDays: days,
      meters: row.meters,
      trend,
      pricePaid: {
        baseFeeBdt: baseFee,
        meteredBillBdt:
          row.revenueBdt !== null && baseFee !== null
            ? round2(row.revenueBdt - baseFee)
            : null,
        totalRevenueBdt: row.revenueBdt,
        totalCostBdt: row.costBdt,
        marginPct: row.marginPct,
      },
      alerts: row.alerts,
      notes,
    };
  }

  // ── What-if simulation (B6) ───────────────────────────────────

  async simulate(input: WhatIfInput, days = 30): Promise<WhatIfResult> {
    const before = await this.computeFleet(days, {});
    const after = await this.computeFleet(days, input);
    const tenants = after.rows.map((row) => {
      const prev = before.rows.find((r) => r.tenantId === row.tenantId);
      return {
        tenantId: row.tenantId,
        tenantName: row.tenantName,
        planName: row.planName,
        beforeRevenueBdt: prev?.revenueBdt ?? null,
        afterRevenueBdt: row.revenueBdt,
        beforeMarginPct: prev?.marginPct ?? null,
        afterMarginPct: row.marginPct,
        belowFloor: row.alerts.some((a) => a.kind === 'RATE_BELOW_FLOOR'),
      };
    });
    tenants.sort((a, b) => {
      const aLoss = (a.afterMarginPct ?? Infinity) < 0;
      const bLoss = (b.afterMarginPct ?? Infinity) < 0;
      if (aLoss !== bLoss) return aLoss ? -1 : 1;
      return (a.afterMarginPct ?? Infinity) - (b.afterMarginPct ?? Infinity);
    });
    const belowFloorPlans = after.belowFloorPlans;
    return {
      before: before.summary,
      after: after.summary,
      tenants,
      belowFloorPlans,
      notes: [...before.notes, ...after.notes.filter((n) => !before.notes.includes(n))],
    };
  }

  // ── Floor check for the plan builder (B1) ─────────────────────

  async floorCheck(input: {
    kind: 'rate' | 'baseFee';
    priceOrRateBdt: number;
    meterKey?: string;
    includedUnits?: number;
    unitCostBdt?: number | null;
  }): Promise<FloorProof & { rateCardVersion: number; commercialConfigVersion: number }> {
    const config = await this.effectiveConfigOrThrow();
    const card = await this.rateCards.getEffective();
    if (!card) {
      throw new BadRequestException('no ACTIVE rate card — create and publish one first');
    }
    const meterKey = input.meterKey ?? 'orders_per_month';
    const entry = (card.entries as any[]).find((e) => e.meterKey === meterKey);
    const unitCost = input.unitCostBdt ?? entry?.unitCost ?? null;
    if (unitCost === null || unitCost === undefined) {
      throw new BadRequestException(`rate card has no unit cost for ${meterKey}`);
    }
    const common = {
      commercialConfigVersion: config.version,
      rateCardVersion: card.version,
      minimumMarginPct: config.minimumMarginPct,
      safetyBufferPct: config.safetyBufferPct,
    };
    const proof =
      input.kind === 'baseFee'
        ? validateBaseFee({
            ...common,
            baseFeeBdt: input.priceOrRateBdt,
            includedUnits: input.includedUnits ?? 0,
            unitCostBdt: unitCost,
          })
        : validateRate({
            ...common,
            unitCostBdt: unitCost,
            mcSatBdt: entry?.mcSat ?? null,
            utilisationPct: null,
            bindingPool: entry?.bindingPool ?? null,
            utilisationBand: entry?.utilisationBand ?? null,
            priceOrRateBdt: input.priceOrRateBdt,
            vatMode: (config.vatMode as 'INCLUSIVE' | 'EXCLUSIVE') ?? 'EXCLUSIVE',
            vatRatePct: config.vatRatePct,
          });
    return proof;
  }

  // ── Exports (D3: CSV + PDF) ───────────────────────────────────

  async exportCsv(days = 30): Promise<string> {
    const { rows, summary } = await this.computeFleet(days, {});
    const lines = [
      '# EXAMPLE figures - not measured yet (G5). Do not quote as real.',
      `# Generated ${new Date().toISOString()} - window ${days} days`,
      'tenant,plan,revenue_bdt,cost_bdt,margin_pct,loss_making',
      ...sortMarginRows(rows).map((r) =>
        [
          csvCell(r.tenantName),
          csvCell(r.planName ?? ''),
          csvCell(r.revenueBdt),
          csvCell(r.costBdt),
          csvCell(r.marginPct),
          r.lossMaking ? 'yes' : 'no',
        ].join(','),
      ),
      `FLEET,,${summary.totalRevenueBdt},${summary.totalCostBdt},${summary.fleetMarginPct ?? ''},`,
    ];
    return lines.join('\n') + '\n';
  }

  async exportPdf(days = 30): Promise<Buffer> {
    const dashboard = await this.getDashboard(days);
    const doc = new PDFDocument({ margin: 40 });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    const done = new Promise<Buffer>((resolve) => {
      doc.on('end', () => resolve(Buffer.concat(chunks)));
    });
    doc.fontSize(16).text('EcoMate margin report', { underline: true });
    doc.moveDown(0.5);
    doc.fontSize(10).text(`Generated ${dashboard.generatedAt} · window ${days} days · EXAMPLE figures (G5)`);
    doc.moveDown(0.5);
    const s = dashboard.summary;
    doc
      .fontSize(11)
      .text(
        `Fleet: ${s.tenantCount} tenants · ${s.lossMakingCount} loss-making · ` +
          `revenue ৳${s.totalRevenueBdt.toLocaleString('en-US')} · ` +
          `cost ৳${s.totalCostBdt.toLocaleString('en-US')} · ` +
          `fleet margin ${s.fleetMarginPct === null ? '—' : `${s.fleetMarginPct.toFixed(1)}%`}`,
      );
    doc.moveDown(0.5);
    if (dashboard.alerts.length > 0) {
      doc.fontSize(11).text('Alerts (critical first):');
      for (const alert of dashboard.alerts) {
        doc.fontSize(10).text(`- [${alert.severity}] ${alert.message}`);
      }
      doc.moveDown(0.5);
    }
    doc.fontSize(11).text('Tenants (loss-making first):');
    for (const row of dashboard.tenants) {
      doc
        .fontSize(10)
        .text(
          `${row.tenantName} · ${row.planName ?? 'no plan'} · ` +
            `revenue ${row.revenueBdt === null ? '—' : `৳${row.revenueBdt.toLocaleString('en-US')}`} · ` +
            `cost ${row.costBdt === null ? '—' : `৳${row.costBdt.toLocaleString('en-US')}`} · ` +
            `margin ${row.marginPct === null ? '—' : `${row.marginPct.toFixed(1)}%`}`,
        );
    }
    doc.end();
    return done;
  }

  // ── Internals ─────────────────────────────────────────────────

  private async effectiveConfigOrThrow() {
    try {
      return await this.configs.getEffectiveConfig();
    } catch (err) {
      if (err instanceof NoEffectiveCommercialConfigError) {
        throw new BadRequestException(
          'no ACTIVE commercial config — set margin and buffer before pricing',
        );
      }
      throw err;
    }
  }

  private async computeFleet(
    days: number,
    whatIf: WhatIfInput,
    onlyTenantId?: string,
  ): Promise<{
    rows: MarginTenantRow[];
    summary: FleetSummary;
    notes: string[];
    belowFloorPlans: WhatIfResult['belowFloorPlans'];
  }> {
    const windowStart = new Date(Date.now() - days * 86_400_000);
    // pricing.money P8-C: one read leg (sentinel rollback, no
    // audit) gathers config + card (existing batch-B tx helpers)
    // + tenants + usage + held limits; the compute loop below is
    // shared verbatim. floorCheck stays on the config/card
    // services (batch-B legs, pinned).
    const sqlInputs = this.moneyEnabled()
      ? await runPricingMoneySystem(
          this.moneyDeps(),
          'margin-fleet-read',
          null,
          async (tx) => {
            const now = new Date();
            const configRow = await effectiveCommercialConfig(tx, now);
            const cardRow = await effectiveRateCard(tx, now);
            const tenantRows = await marginTenantRows(tx, onlyTenantId);
            const usage = await usageDailyWindowRows(
              tx,
              tenantRows.map((t) => t.id),
              windowStart,
            );
            const held = new Map<string, number | null>();
            for (const tenant of tenantRows) {
              const pv =
                tenant.subscriptionPlanVersion ?? tenant.planVersion;
              const limits = pv?.pricing
                ? (parsePricingDocument(pv.pricing).pricedLimits ?? [])
                : [];
              for (const limit of limits) {
                held.set(
                  `${tenant.id}:${limit.limitKey}`,
                  await maxHeldForBillingRow(
                    tx,
                    tenant.id,
                    limit.limitKey,
                    MaxHeldService.dhakaDay(windowStart)
                      .toISOString()
                      .slice(0, 10),
                    MaxHeldService.dhakaDay(now).toISOString().slice(0, 10),
                  ),
                );
              }
            }
            const pvShape = (
              pv: (typeof tenantRows)[number]['planVersion'],
            ) =>
              pv
                ? {
                    id: pv.id,
                    price: pv.priceText,
                    pricing: pv.pricing,
                    plan: { name: pv.planName },
                  }
                : null;
            return {
              config: configRow
                ? {
                    version: configRow.version,
                    minimumMarginPct: Number(configRow.minimumMarginPct),
                    safetyBufferPct: Number(configRow.safetyBufferPct),
                    vatMode: configRow.vatMode,
                    vatRatePct:
                      configRow.vatRatePct === null
                        ? null
                        : Number(configRow.vatRatePct),
                  }
                : null,
              card: cardRow
                ? {
                    version: cardRow.version,
                    entries: cardRow.entries.map((entry) => ({
                      meterKey: entry.meterKey,
                      unitCost: Number(entry.unitCost),
                      mcSat:
                        entry.mcSat === null ? null : Number(entry.mcSat),
                      bindingPool: entry.bindingPool,
                      utilisationBand: entry.utilisationBand,
                    })),
                  }
                : null,
              tenants: tenantRows.map((tenant) => ({
                id: tenant.id,
                slug: tenant.slug,
                name: tenant.name,
                status: tenant.status,
                planVersion: pvShape(tenant.planVersion),
                subscription: tenant.subscriptionPlanVersion
                  ? { planVersion: pvShape(tenant.subscriptionPlanVersion) }
                  : null,
              })),
              usageRows: usage.map((row) => ({
                tenantId: row.tenantId,
                date: new Date(`${row.date}T00:00:00.000Z`),
                metric: row.metric,
                value: row.valueText,
              })),
              held,
            };
          },
        )
      : null;
    const config =
      sqlInputs?.config ??
      (await this.configs.getEffectiveConfig().catch((err) => {
        if (err instanceof NoEffectiveCommercialConfigError) return null;
        throw err;
      }));
    const card = sqlInputs?.card ?? (await this.rateCards.getEffective());
    const notes: string[] = [];
    if (!config) notes.push('No ACTIVE commercial config — margin-breach alerts are off.');
    if (!card) notes.push('No ACTIVE rate card — costs are unknown until a card is published.');
    notes.push(
      'Revenue includes priced-limit fees from max-held snapshots where a snapshot exists in the window; a priced limit with no snapshot contributes ৳0 (disclosed below). Figures are EXAMPLE until the first measured rate card + Boss approval (G5).',
    );
    let pricedLimitMissing = 0;

    const tenants =
      sqlInputs?.tenants ??
      (await this.prisma.tenant.findMany({
      // System tenant (console inbox) carries no margin.
      where: onlyTenantId
        ? { id: onlyTenantId, status: { not: 'DELETED' }, isSystem: false }
        : { status: { not: 'DELETED' }, isSystem: false },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        slug: true,
        name: true,
        status: true,
        planVersion: {
          select: { id: true, price: true, pricing: true, plan: { select: { name: true } } },
        },
        subscription: {
          select: {
            status: true,
            planVersion: {
              select: { id: true, price: true, pricing: true, plan: { select: { name: true } } },
            },
          },
        },
      }}));
    const ids = tenants.map((t) => t.id);
    const usageRows =
      sqlInputs?.usageRows ??
      (ids.length === 0
        ? []
        : await this.prisma.usageDaily.findMany({
            where: { tenantId: { in: ids }, date: { gte: windowStart } },
            orderBy: { date: 'asc' },
          }));

    // Latest snapshot per (tenant, meter) — month-to-date semantics.
    // `emails_sent_saas` is the legacy UsageDaily metric written by the
    // email-balance path; the rate card prices it as `emails_sent`, so
    // alias it here or those sends cost ৳0 in margin. Rows arrive in
    // date order, so the newest snapshot wins; an explicit
    // `emails_sent` row on the same day is not overwritten by the alias.
    const latest = new Map<string, Map<string, number>>();
    const latestDate = new Map<string, Map<string, number>>();
    for (const row of usageRows as any[]) {
      const value = toNumber(row.value);
      if (!Number.isFinite(value)) continue;
      const metric =
        row.metric === 'emails_sent_saas' ? 'emails_sent' : row.metric;
      const rowDate = new Date(row.date).getTime();
      const perTenant = latest.get(row.tenantId) ?? new Map<string, number>();
      const perTenantDate =
        latestDate.get(row.tenantId) ?? new Map<string, number>();
      const seenDate = perTenantDate.get(metric);
      const isAlias = row.metric !== metric;
      if (
        seenDate === undefined ||
        rowDate > seenDate ||
        (rowDate === seenDate && !isAlias)
      ) {
        perTenant.set(metric, value);
        perTenantDate.set(metric, rowDate);
      }
      latest.set(row.tenantId, perTenant);
      latestDate.set(row.tenantId, perTenantDate);
    }

    const cardEntries = new Map<string, any>();
    for (const entry of ((card?.entries as any[]) ?? [])) {
      cardEntries.set(entry.meterKey, entry);
    }
    const unitCostOf = (meterKey: string): number | null => {
      if (whatIf.unitCostOverrides && whatIf.unitCostOverrides[meterKey] !== undefined) {
        return whatIf.unitCostOverrides[meterKey];
      }
      const entry = cardEntries.get(meterKey);
      return entry ? toNumber(entry.unitCost) : null;
    };

    const rows: MarginTenantRow[] = [];
    const belowFloorPlans: WhatIfResult['belowFloorPlans'] = [];
    let totalRevenue = 0;
    let totalCost = 0;
    let lossMakingCount = 0;
    let marginBreachCount = 0;
    let tenantsWithData = 0;

    for (const tenant of tenants as any[]) {
      const planVersion = tenant.subscription?.planVersion ?? tenant.planVersion ?? null;
      const doc = parsePricingDoc(planVersion?.pricing);
      const planChange = whatIf.planChanges?.find((c) => c.planVersionId === planVersion?.id);
      const baseFee =
        planChange?.baseFeeBdt !== undefined && planChange?.baseFeeBdt !== null
          ? planChange.baseFeeBdt
          : doc?.baseFee?.amount ?? (planVersion ? toNumber(planVersion.price) : null);
      const metering = doc?.metering ?? null;
      const ratePerUnit =
        planChange?.ratePerUnitBdt !== undefined && planChange?.ratePerUnitBdt !== null
          ? planChange.ratePerUnitBdt
          : metering?.ratePerUnit ?? null;

      const used = latest.get(tenant.id) ?? new Map<string, number>();
      const meters: MarginMeterRow[] = [];
      let cost: number | null = 0;
      let costKnown = true;
      const meterKeys = new Set<string>([...used.keys(), ...cardEntries.keys()]);
      for (const meterKey of meterKeys) {
        const usedValue = used.get(meterKey) ?? null;
        const unitCost = unitCostOf(meterKey);
        if (usedValue === null || usedValue === undefined) {
          meters.push({ meterKey, used: null, unitCostBdt: unitCost, costBdt: null, priced: unitCost !== null });
          continue;
        }
        if (unitCost === null) {
          costKnown = false;
          meters.push({ meterKey, used: usedValue, unitCostBdt: null, costBdt: null, priced: false });
          continue;
        }
        const meterCost = round2(usedValue * unitCost);
        meters.push({ meterKey, used: usedValue, unitCostBdt: unitCost, costBdt: meterCost, priced: true });
        cost = (cost ?? 0) + meterCost;
      }
      if (!costKnown) cost = null;

      let revenue: number | null = null;
      if (baseFee !== null && baseFee !== undefined) {
        revenue = baseFee;
        if (metering && ratePerUnit !== null && ratePerUnit !== undefined) {
          const orders = used.get('orders_per_month') ?? 0;
          revenue = round2(
            baseFee + meteredBill(orders, { ...metering, ratePerUnit }),
          );
        }
      }

      // Priced-limit fees (R-5, 2C): the engine's formula —
      // max(0, floor(held) − included) × unitPrice — from the max-held
      // snapshots in the window. A limit with no snapshot contributes
      // 0 and is counted for disclosure, never guessed.
      if (revenue !== null && planVersion?.pricing) {
        const fullDoc = parsePricingDocument(planVersion.pricing);
        for (const limit of fullDoc?.pricedLimits ?? []) {
          const held = sqlInputs
            ? (sqlInputs.held.get(`${tenant.id}:${limit.limitKey}`) ?? null)
            : await this.maxHeld.maxHeldForBilling(
                tenant.id,
                limit.limitKey,
                windowStart,
                new Date(),
              );
          if (held === null) {
            pricedLimitMissing += 1;
            continue;
          }
          const fee = round2(
            Math.max(0, Math.floor(held) - limit.included) * limit.unitPrice,
          );
          revenue = round2(revenue + fee);
        }
      }

      const marginPct =
        revenue !== null && revenue > 0 && cost !== null
          ? round2(((revenue - cost) / revenue) * 100)
          : revenue !== null && revenue === 0 && cost !== null && cost > 0
            ? -100
            : null;
      const lossMaking = marginPct !== null && marginPct < 0;
      if (marginPct !== null) tenantsWithData += 1;
      if (lossMaking) lossMakingCount += 1;
      if (revenue !== null) totalRevenue = round2(totalRevenue + revenue);
      if (cost !== null) totalCost = round2(totalCost + cost);

      const alerts: MarginAlert[] = [];
      if (lossMaking) {
        alerts.push({
          severity: 'CRITICAL',
          kind: 'LOSS_MAKING',
          tenantId: tenant.id,
          tenantName: tenant.name,
          message: `${tenant.name} is loss-making (margin ${marginPct}%).`,
        });
      }
      if (config && marginPct !== null && marginPct < config.minimumMarginPct) {
        marginBreachCount += 1;
        alerts.push({
          severity: 'CRITICAL',
          kind: 'MARGIN_BREACH',
          tenantId: tenant.id,
          tenantName: tenant.name,
          message: `${tenant.name} margin ${marginPct}% is below the P1 minimum ${config.minimumMarginPct}%.`,
        });
      }
      // Floor check on the plan's per-order rate (B1/B6).
      if (config && card && ratePerUnit !== null && ratePerUnit !== undefined) {
        const ordersEntry = cardEntries.get('orders_per_month');
        if (ordersEntry) {
          const proof = validateRate({
            commercialConfigVersion: config.version,
            rateCardVersion: card.version,
            minimumMarginPct: config.minimumMarginPct,
            safetyBufferPct: config.safetyBufferPct,
            unitCostBdt: toNumber(ordersEntry.unitCost),
            mcSatBdt: ordersEntry.mcSat != null ? toNumber(ordersEntry.mcSat) : null,
            priceOrRateBdt: ratePerUnit,
            vatMode: (config.vatMode as 'INCLUSIVE' | 'EXCLUSIVE') ?? 'EXCLUSIVE',
            vatRatePct: config.vatRatePct,
          });
          if (proof.result === 'FAIL') {
            alerts.push({
              severity: 'CRITICAL',
              kind: 'RATE_BELOW_FLOOR',
              tenantId: tenant.id,
              tenantName: tenant.name,
              message: `${tenant.name} plan rate ৳${ratePerUnit}/order is below its floor ৳${proof.floorBdt.toFixed(2)}/order.`,
            });
            if (
              planVersion &&
              !belowFloorPlans.some((p) => p.planVersionId === planVersion.id)
            ) {
              belowFloorPlans.push({
                planVersionId: planVersion.id,
                planName: planVersion.plan?.name ?? null,
                floorBdt: round2(proof.floorBdt),
                rateBdt: ratePerUnit,
              });
            }
          } else if (isThinHeadroom(proof)) {
            alerts.push({
              severity: 'WARNING',
              kind: 'THIN_HEADROOM',
              tenantId: tenant.id,
              tenantName: tenant.name,
              message: `${tenant.name} plan rate headroom is thin (${proof.headroomPct.toFixed(1)}% of floor).`,
            });
          }
        }
      }
      if (cost === null || revenue === null) {
        alerts.push({
          severity: 'WARNING',
          kind: 'MISSING_DATA',
          tenantId: tenant.id,
          tenantName: tenant.name,
          message: `${tenant.name} has incomplete margin data (${cost === null ? 'cost unknown — usage without a rate-card entry' : 'no price on file'}).`,
        });
      }

      rows.push({
        tenantId: tenant.id,
        tenantSlug: tenant.slug,
        tenantName: tenant.name,
        tenantStatus: tenant.status,
        planName: planVersion?.plan?.name ?? null,
        planVersionId: planVersion?.id ?? null,
        baseFeeBdt: baseFee,
        revenueBdt: revenue,
        costBdt: cost,
        marginPct,
        lossMaking,
        alerts,
        meters: meters.sort((a, b) => a.meterKey.localeCompare(b.meterKey)),
      });
    }

    const fleetMarginPct =
      totalRevenue > 0 ? round2(((totalRevenue - totalCost) / totalRevenue) * 100) : null;
    if (pricedLimitMissing > 0) {
      notes.push(
        `${pricedLimitMissing} priced limit(s) had no max-held snapshot in the window and contributed ৳0 to revenue — run the held-limit-snapshots job so the next dashboard includes them.`,
      );
    }
    return {
      rows,
      summary: {
        tenantCount: tenants.length,
        tenantsWithData,
        lossMakingCount,
        marginBreachCount,
        totalRevenueBdt: round2(totalRevenue),
        totalCostBdt: round2(totalCost),
        fleetMarginPct,
        minimumMarginPct: config?.minimumMarginPct ?? null,
        rateCardVersion: card?.version ?? null,
        commercialConfigVersion: config?.version ?? null,
        windowDays: days,
      },
      notes,
      belowFloorPlans,
    };
  }

  private async buildTrend(
    tenantId: string,
    days: number,
    ordersUnitCost: number | null,
  ): Promise<TenantCostView['trend']> {
    const windowStart = new Date(Date.now() - days * 86_400_000);
    // pricing.money P8-C read leg (sentinel rollback, no audit).
    const rows = this.moneyEnabled()
      ? (
          await runPricingMoneySystem(
            this.moneyDeps(),
            'margin-trend-read',
            null,
            (tx) => usageTrendRows(tx, tenantId, windowStart),
          )
        ).map((row) => ({
          date: new Date(`${row.date}T00:00:00.000Z`),
          value: row.valueText,
        }))
      : await this.prisma.usageDaily.findMany({
          where: { tenantId, metric: 'orders_per_month', date: { gte: windowStart } },
          orderBy: { date: 'asc' },
        });
    return (rows as any[]).map((row) => {
      const orders = toNumber(row.value);
      return {
        date: new Date(row.date).toISOString().slice(0, 10),
        orders: Number.isFinite(orders) ? orders : null,
        costBdt:
          ordersUnitCost !== null && Number.isFinite(orders)
            ? round2(orders * ordersUnitCost)
            : null,
      };
    });
  }
}
