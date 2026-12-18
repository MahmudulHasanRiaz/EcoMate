/**
 * Marketing entity operations (Boss 2026-12-09):
 * - campaign / ad-set / ad on-off from EcoMate (incl. re-enabling old
 *   paused entities while the provider still holds them)
 * - actual spend per campaign / ad set / ad by date range
 * - product assignment at campaign AND ad-set AND ad level (multiple
 *   products per entity, multiple ad sets per campaign naturally),
 *   tenant-selected, with auto-detection suggestions from landing URL,
 *   entity name, and attributed-order product mix.
 *
 * P&L note: spend reaches the ledger through the existing pipeline
 * (campaign insights → MarketingConsumptionService.consumeInsightSpend
 * → Dr Marketing Expense journals; manual funding/consume endpoints
 * cover manual entry). This service never posts journals itself, so
 * ad-set/ad spend views cannot double-count into P&L.
 */
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { MarketingConnectionsService } from './marketing-connections.service';
import { ProviderAdapterFactory } from './provider-factory';
import type { MarketingEntityLevel } from './ad-provider.adapter';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  MarketingDrizzleRepository,
  marketingDrizzleRead,
  marketingDrizzleWrite,
} from './marketing-drizzle.repository';
import {
  MarketingSendDrizzleRepository,
  marketingDrizzleSend,
} from './marketing-send-drizzle.repository';

export type { MarketingEntityLevel };

interface EntityContext {
  level: MarketingEntityLevel;
  id: string;
  providerEntityId: string;
  providerParentId?: string;
  providerAccountId: string;
  platformSlug: string;
  connection: any;
  status: string;
  isArchived: boolean;
  deletedFromProvider: boolean;
  name: string;
  landingUrl?: string | null;
}

@Injectable()
export class MarketingEntitiesService {
  private readonly logger = new Logger(MarketingEntitiesService.name);

  constructor(
    private prisma: PrismaService,
    private connections: MarketingConnectionsService,
    private providerFactory: ProviderAdapterFactory,
    // Drizzle read path (packet10, 'marketing.reads'). @Optional,
    // appended after the existing params, so existing tests and any
    // boot without those modules keep working on the Prisma path
    // (fail-to-Prisma). MarketingModule imports both; construction
    // never connects (lazy pool), so flag-off boot is unchanged.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleReads = database
      ? new MarketingDrizzleRepository(database)
      : undefined;
    this.drizzleSend = database
      ? new MarketingSendDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzleReads?: MarketingDrizzleRepository;
  private readonly drizzleSend?: MarketingSendDrizzleRepository;

  /** Dual-path selection; see marketing-drizzle.repository.ts. */
  private drizzleRead() {
    return marketingDrizzleRead(this.flags, this.drizzleReads);
  }

  /**
   * Packet19-B safe writes ('marketing.writes', flag OFF):
   * product-assignment closures only. Entity on/off has its
   * own send-claim closure below, never this selection.
   */
  private drizzleWrite() {
    return marketingDrizzleWrite(this.flags, this.drizzleReads);
  }

  /** Packet30-D 'marketing.send-claim' selector (flag OFF). */
  private drizzleSendClaim() {
    return marketingDrizzleSend(this.flags, this.drizzleSend);
  }

  // ── Entity loading ──────────────────────────────────────────────────

  private async loadEntity(
    level: MarketingEntityLevel,
    id: string,
  ): Promise<EntityContext> {
    if (level === 'campaign') {
      const c = await this.prisma.marketingCampaign.findFirst({
        where: { id },
        include: {
          adAccount: {
            include: { connection: { include: { platform: true } } },
          },
        },
      });
      if (!c) throw new NotFoundException('Campaign not found');
      return {
        level,
        id: c.id,
        providerEntityId: c.providerCampaignId,
        providerAccountId: c.adAccount.providerAccountId,
        platformSlug: c.adAccount.connection.platform.slug,
        connection: c.adAccount.connection,
        status: c.status,
        isArchived: c.isArchived,
        deletedFromProvider: c.deletedFromProvider,
        name: c.name,
      };
    }
    if (level === 'adset') {
      const s = await this.prisma.marketingAdSet.findFirst({
        where: { id },
        include: {
          campaign: {
            include: {
              adAccount: {
                include: { connection: { include: { platform: true } } },
              },
            },
          },
        },
      });
      if (!s) throw new NotFoundException('Ad set not found');
      return {
        level,
        id: s.id,
        providerEntityId: s.providerAdSetId,
        providerParentId: s.campaign.providerCampaignId,
        providerAccountId: s.campaign.adAccount.providerAccountId,
        platformSlug: s.campaign.adAccount.connection.platform.slug,
        connection: s.campaign.adAccount.connection,
        status: s.status,
        isArchived: s.isArchived,
        deletedFromProvider: s.deletedFromProvider,
        name: s.name,
      };
    }
    const a = await this.prisma.marketingAd.findFirst({
      where: { id },
      include: {
        adSet: {
          include: {
            campaign: {
              include: {
                adAccount: {
                  include: { connection: { include: { platform: true } } },
                },
              },
            },
          },
        },
      },
    });
    if (!a) throw new NotFoundException('Ad not found');
    return {
      level,
      id: a.id,
      providerEntityId: a.providerAdId,
      providerParentId: a.adSet.providerAdSetId,
      providerAccountId: a.adSet.campaign.adAccount.providerAccountId,
      platformSlug: a.adSet.campaign.adAccount.connection.platform.slug,
      connection: a.adSet.campaign.adAccount.connection,
      status: a.status,
      isArchived: a.isArchived,
      deletedFromProvider: a.deletedFromProvider,
      name: a.name,
      landingUrl: a.landingUrl,
    };
  }

  // ── On / off ────────────────────────────────────────────────────────

  async setEntityStatus(
    level: MarketingEntityLevel,
    id: string,
    status: 'ACTIVE' | 'PAUSED',
    userId?: string,
  ) {
    const send = this.drizzleSendClaim();
    if (send) {
      // Claim tx: row lock + identical validation + conditional
      // status flip (exactly one sender). Provider send and the
      // Prisma secret leg (token load/decrypt/refresh — tokens
      // never selected by Drizzle) stay outside the tx.
      let adapter: ReturnType<ProviderAdapterFactory['getAdapter']>;
      const claim = await send.repository.claimEntityStatus(
        send.tenantId,
        level,
        id,
        status,
        { clearArchived: true },
        (c) => {
          if (c.deletedFromProvider || c.priorStatus === 'DELETED') {
            throw new BadRequestException(
              `This ${level} was deleted at the provider and cannot be re-enabled. Duplicate it in the provider ads manager instead.`,
            );
          }
          if (c.connectionStatus !== 'connected') {
            throw new BadRequestException(
              'The ad account connection is not active. Reconnect it first.',
            );
          }
          adapter = this.providerFactory.getAdapter(c.platformSlug);
          if (!adapter.setEntityStatus) {
            throw new BadRequestException(
              `On/off control is not available for ${c.platformSlug} yet.`,
            );
          }
        },
      );
      if (!claim) {
        throw new NotFoundException(
          level === 'campaign'
            ? 'Campaign not found'
            : level === 'adset'
              ? 'Ad set not found'
              : 'Ad not found',
        );
      }
      if (!claim.claimed) {
        // Duplicate of an applied/in-flight claim: no second
        // provider send, no second audit (pinned divergence).
        return { ok: true, level, id, status };
      }
      try {
        const connection =
          await this.prisma.marketingConnection.findFirst({
            where: { id: claim.connectionId as string },
          });
        if (!connection) {
          throw new Error('connection not found');
        }
        await adapter!.withTokenRefresh(
          connection,
          (c) => this.connections.getDecryptedToken(c),
          (connId) => this.connections.refreshLongLivedToken(connId),
          (token) =>
            adapter!.setEntityStatus!(
              token,
              level,
              claim.providerEntityId,
              status,
              {
                providerAccountId: claim.providerAccountId,
                providerParentId: claim.providerParentId,
              },
            ),
        );
      } catch (err) {
        await send.repository
          .revertEntityStatus(send.tenantId, claim, status)
          .catch(() => undefined);
        throw new BadRequestException(
          `Failed to ${status === 'ACTIVE' ? 'enable' : 'pause'} ${level}: ${err instanceof Error ? err.message : 'unknown error'}`,
        );
      }
      await send.repository.finalizeEntityStatus(
        send.tenantId,
        level,
        id,
        status,
        {
          clearArchived: true,
          audit: {
            action: `${level}.${status === 'ACTIVE' ? 'enable' : 'pause'}`,
            entityType: level,
            actorId: userId,
            metadata: { provider: claim.platformSlug },
          },
        },
      );
      return { ok: true, level, id, status };
    }
    const entity = await this.loadEntity(level, id);
    if (entity.deletedFromProvider || entity.status === 'DELETED') {
      throw new BadRequestException(
        `This ${level} was deleted at the provider and cannot be re-enabled. Duplicate it in the provider ads manager instead.`,
      );
    }
    if (entity.connection.status !== 'connected') {
      throw new BadRequestException(
        'The ad account connection is not active. Reconnect it first.',
      );
    }
    const adapter = this.providerFactory.getAdapter(entity.platformSlug);
    if (!adapter.setEntityStatus) {
      throw new BadRequestException(
        `On/off control is not available for ${entity.platformSlug} yet.`,
      );
    }
    try {
      await adapter.withTokenRefresh(
        entity.connection,
        (c) => this.connections.getDecryptedToken(c),
        (connId) => this.connections.refreshLongLivedToken(connId),
        (token) =>
          adapter.setEntityStatus!(
            token,
            level,
            entity.providerEntityId,
            status,
            {
              providerAccountId: entity.providerAccountId,
              providerParentId: entity.providerParentId,
            },
          ),
      );
    } catch (err) {
      throw new BadRequestException(
        `Failed to ${status === 'ACTIVE' ? 'enable' : 'pause'} ${level}: ${err instanceof Error ? err.message : 'unknown error'}`,
      );
    }
    const data = {
      status,
      isArchived: false,
      lastSyncedAt: new Date(),
    };
    if (level === 'campaign') {
      await this.prisma.marketingCampaign.update({
        where: { id },
        data: { ...data, effectiveStatus: status },
      });
    } else if (level === 'adset') {
      await this.prisma.marketingAdSet.update({ where: { id }, data });
    } else {
      await this.prisma.marketingAd.update({ where: { id }, data });
    }
    await this.prisma.marketingAuditLog.create({
      data: {
        action: `${level}.${status === 'ACTIVE' ? 'enable' : 'pause'}`,
        entityType: level,
        entityId: id,
        actorId: userId,
        metadata: { provider: entity.platformSlug },
      },
    });
    return { ok: true, level, id, status };
  }

  // ── Spend by date range ─────────────────────────────────────────────

  async spendByLevel(
    level: MarketingEntityLevel,
    fromDate?: string,
    toDate?: string,
    adAccountId?: string,
  ) {
    const where: any = {};
    if (fromDate || toDate) {
      where.date = {};
      if (fromDate) where.date.gte = new Date(`${fromDate}T00:00:00Z`);
      if (toDate) where.date.lte = new Date(`${toDate}T00:00:00Z`);
    }
    const groupKey =
      level === 'campaign'
        ? 'campaignId'
        : level === 'adset'
          ? 'adSetId'
          : 'adId';
    if (adAccountId) {
      if (level === 'campaign') where.campaign = { adAccountId };
      else if (level === 'adset') where.adSet = { campaign: { adAccountId } };
      else where.ad = { adSet: { campaign: { adAccountId } } };
    }
    const drizzle = this.drizzleRead();
    const { grouped, names, assignments } = drizzle
      ? await drizzle.repository.spendByLevel(
          drizzle.tenantId,
          level,
          fromDate ? new Date(`${fromDate}T00:00:00Z`) : undefined,
          toDate ? new Date(`${toDate}T00:00:00Z`) : undefined,
          adAccountId,
        )
      : await (async () => {
          const model: any =
            level === 'campaign'
              ? this.prisma.marketingCampaignInsight
              : level === 'adset'
                ? this.prisma.marketingAdSetInsight
                : this.prisma.marketingAdInsight;
          const grouped = await model.groupBy({
            by: [groupKey],
            where,
            _sum: {
              spend: true,
              impressions: true,
              clicks: true,
              purchases: true,
              purchaseValue: true,
            },
            orderBy: { _sum: { spend: 'desc' } },
          });
          const ids = grouped.map((g: any) => g[groupKey]);
          const names = await this.entityNames(level, ids);
          const assignments = await this.assignmentsFor(level, ids);
          return { grouped, names, assignments };
        })();
    return {
      level,
      fromDate: fromDate ?? null,
      toDate: toDate ?? null,
      rows: grouped.map((g: any) => ({
        entityId: g[groupKey],
        name: names.get(g[groupKey]) ?? null,
        spend: Number(g._sum.spend ?? 0),
        impressions: g._sum.impressions ?? 0,
        clicks: g._sum.clicks ?? 0,
        purchases: g._sum.purchases ?? 0,
        purchaseValue: Number(g._sum.purchaseValue ?? 0),
        products: assignments.get(g[groupKey]) ?? [],
      })),
      totalSpend: grouped.reduce(
        (sum: number, g: any) => sum + Number(g._sum.spend ?? 0),
        0,
      ),
    };
  }

  private async entityNames(
    level: MarketingEntityLevel,
    ids: string[],
  ): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows: { id: string; name: string }[] =
      level === 'campaign'
        ? await this.prisma.marketingCampaign.findMany({
            where: { id: { in: ids } },
            select: { id: true, name: true },
          })
        : level === 'adset'
          ? await this.prisma.marketingAdSet.findMany({
              where: { id: { in: ids } },
              select: { id: true, name: true },
            })
          : await this.prisma.marketingAd.findMany({
              where: { id: { in: ids } },
              select: { id: true, name: true },
            });
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  // ── Product assignment ──────────────────────────────────────────────

  private entityFk(level: MarketingEntityLevel, id: string) {
    return level === 'campaign'
      ? { campaignId: id }
      : level === 'adset'
        ? { adSetId: id }
        : { adId: id };
  }

  async listAssignments(level: MarketingEntityLevel, id: string) {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      // Secret-free entity existence check (packet13f): the
      // Prisma loadEntity joins the token-bearing connection,
      // which a pure read must never select.
      const entity = await drizzle.repository.entityRead(
        drizzle.tenantId, level, id,
      );
      if (!entity) {
        throw new NotFoundException(
          level === 'campaign'
            ? 'Campaign not found'
            : level === 'adset'
              ? 'Ad set not found'
              : 'Ad not found',
        );
      }
      return drizzle.repository.assignmentsWithProductNames(
        drizzle.tenantId, level, id,
      );
    }
    await this.loadEntity(level, id);
    const rows = await this.prisma.marketingProductAssignment.findMany({
      where: { level, ...this.entityFk(level, id) },
      orderBy: { createdAt: 'asc' },
    });
    return this.withProductNames(rows);
  }

  async assignProducts(
    level: MarketingEntityLevel,
    id: string,
    productIds: string[],
    userId?: string,
    source: 'manual' | 'auto' = 'manual',
    confidence?: number,
  ) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.assignProductsWrite(
        drizzle.tenantId,
        level,
        id,
        [...new Set(productIds)],
        userId,
        source,
        confidence,
      );
    }
    await this.loadEntity(level, id);
    const unique = [...new Set(productIds)];
    const products = await this.prisma.product.findMany({
      where: { id: { in: unique } },
      select: { id: true },
    });
    if (products.length !== unique.length) {
      throw new BadRequestException('One or more products were not found');
    }
    const fk = this.entityFk(level, id);
    for (const productId of unique) {
      const existing = await this.prisma.marketingProductAssignment.findFirst({
        where: { level, ...fk, productId },
      });
      if (existing) {
        // Manual assignment overrides an auto guess's provenance.
        if (source === 'manual' && existing.source !== 'manual') {
          await this.prisma.marketingProductAssignment.update({
            where: { id: existing.id },
            data: { source: 'manual', confidence: null, createdBy: userId },
          });
        }
        continue;
      }
      await this.prisma.marketingProductAssignment.create({
        data: {
          level,
          ...fk,
          productId,
          source,
          confidence: source === 'auto' ? confidence : null,
          createdBy: userId,
        },
      });
    }
    await this.prisma.marketingAuditLog.create({
      data: {
        action: 'product_assignment.assign',
        entityType: level,
        entityId: id,
        actorId: userId,
        metadata: { productIds: unique, source },
      },
    });
    return this.listAssignments(level, id);
  }

  /**
   * Singular assignment for the admin cell (reconciled 2026-12-09):
   * the entity ends with exactly this product (manual) or none.
   * The multi-product endpoints above remain available; this is the
   * replace-semantics view the UI edits. The feature is new, so no
   * pre-existing multi-assignments are destroyed in practice.
   */
  async setSingleAssignment(
    level: MarketingEntityLevel,
    id: string,
    productId: string | null,
    userId?: string,
  ) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      const rows = await drizzle.repository.setSingleAssignmentWrite(
        drizzle.tenantId,
        level,
        id,
        productId,
        userId,
      );
      return this.shapeSingleAssignment(rows);
    }
    await this.loadEntity(level, id);
    const fk = this.entityFk(level, id);
    if (productId) {
      const product = await this.prisma.product.findFirst({
        where: { id: productId },
        select: { id: true },
      });
      if (!product) throw new BadRequestException('Product not found');
    }
    await this.prisma.marketingProductAssignment.deleteMany({
      where: {
        level,
        ...fk,
        ...(productId ? { productId: { not: productId } } : {}),
      },
    });
    if (productId) {
      await this.assignProducts(level, id, [productId], userId, 'manual');
    } else {
      await this.prisma.marketingAuditLog.create({
        data: {
          action: 'product_assignment.clear',
          entityType: level,
          entityId: id,
          actorId: userId,
        },
      });
    }
    const rows = await this.listAssignments(level, id);
    return this.shapeSingleAssignment(rows);
  }

  private shapeSingleAssignment(rows: any[]) {
    const first: any = rows[0] ?? null;
    return {
      assignedProduct: first
        ? { id: first.productId, name: first.productName }
        : null,
      assignmentSource: first?.source ?? null,
      assignedProducts: rows.map((r: any) => ({
        id: r.productId,
        name: r.productName,
        source: r.source,
      })),
    };
  }

  async unassignProduct(
    level: MarketingEntityLevel,
    id: string,
    productId: string,
    userId?: string,
  ) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      await drizzle.repository.unassignProductWrite(
        drizzle.tenantId,
        level,
        id,
        productId,
        userId,
      );
      return { success: true };
    }
    const fk = this.entityFk(level, id);
    const existing = await this.prisma.marketingProductAssignment.findFirst({
      where: { level, ...fk, productId },
    });
    if (!existing) throw new NotFoundException('Assignment not found');
    await this.prisma.marketingProductAssignment.delete({
      where: { id: existing.id },
    });
    await this.prisma.marketingAuditLog.create({
      data: {
        action: 'product_assignment.unassign',
        entityType: level,
        entityId: id,
        actorId: userId,
        metadata: { productId },
      },
    });
    return { success: true };
  }

  private async assignmentsFor(level: MarketingEntityLevel, ids: string[]) {
    const map = new Map<string, any[]>();
    if (ids.length === 0) return map;
    const fkKey =
      level === 'campaign'
        ? 'campaignId'
        : level === 'adset'
          ? 'adSetId'
          : 'adId';
    const rows = await this.prisma.marketingProductAssignment.findMany({
      where: { level, [fkKey]: { in: ids } },
    });
    const enriched = await this.withProductNames(rows);
    for (const row of enriched) {
      const key = (row as any)[fkKey];
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push({
        productId: row.productId,
        productName: (row as any).productName,
        source: row.source,
      });
    }
    return map;
  }

  private async withProductNames(rows: any[]) {
    if (rows.length === 0) return rows;
    const products = await this.prisma.product.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.productId))] } },
      select: { id: true, name: true, slug: true },
    });
    const byId = new Map(products.map((p) => [p.id, p]));
    return rows.map((r) => ({
      ...r,
      productName: byId.get(r.productId)?.name ?? null,
      productSlug: byId.get(r.productId)?.slug ?? null,
    }));
  }

  // ── Auto-detection ──────────────────────────────────────────────────

  /**
   * Suggest product assignments for one entity. Signals, strongest
   * first: ad landing URL product slug (0.95), entity name containing
   * product slug/name (0.8), attributed-order product mix share
   * (share itself, needs ≥3 attributed orders). Already-assigned
   * products are excluded. Suggestions are NOT applied here.
   */
  async suggestProducts(level: MarketingEntityLevel, id: string) {
    const drizzle = this.drizzleRead();
    const entity: { name: string; landingUrl?: string | null } = drizzle
      ? await (async () => {
          const read = await drizzle.repository.entityRead(
            drizzle.tenantId, level, id,
          );
          if (!read) {
            throw new NotFoundException(
              level === 'campaign'
                ? 'Campaign not found'
                : level === 'adset'
                  ? 'Ad set not found'
                  : 'Ad not found',
            );
          }
          return read;
        })()
      : await this.loadEntity(level, id);
    const assigned = new Set(
      (await this.listAssignments(level, id)).map((a: any) => a.productId),
    );
    const products: any[] = drizzle
      ? await drizzle.repository.productSlugScan(drizzle.tenantId)
      : await this.prisma.product.findMany({
          select: { id: true, name: true, slug: true },
          take: 5000,
        });
    const suggestions = new Map<
      string,
      {
        productId: string;
        productName: string;
        confidence: number;
        signal: string;
      }
    >();
    const consider = (
      product: { id: string; name: string },
      confidence: number,
      signal: string,
    ) => {
      if (assigned.has(product.id)) return;
      const prev = suggestions.get(product.id);
      if (!prev || confidence > prev.confidence) {
        suggestions.set(product.id, {
          productId: product.id,
          productName: product.name,
          confidence,
          signal,
        });
      }
    };

    const landing = (entity.landingUrl ?? '').toLowerCase();
    const nameNorm = normalize(entity.name);
    for (const product of products) {
      if (!product.slug) continue;
      if (landing && landing.includes(product.slug.toLowerCase())) {
        consider(product, 0.95, 'landing_url');
      } else if (
        nameNorm.includes(normalize(product.slug)) ||
        (product.name.length >= 4 && nameNorm.includes(normalize(product.name)))
      ) {
        consider(product, 0.8, 'entity_name');
      }
    }

    // Attributed-order product mix.
    const attributionWhere =
      level === 'campaign'
        ? { campaignId: id }
        : level === 'adset'
          ? { adSetId: id }
          : { adId: id };
    const mix = drizzle
      ? await drizzle.repository.attributionMixInputs(
          drizzle.tenantId, level, id,
        )
      : null;
    const attributions = mix
      ? mix.orderIds.map((orderId) => ({ orderId }))
      : await this.prisma.orderAttribution.findMany({
          where: attributionWhere,
          select: { orderId: true },
          take: 500,
        });
    if (attributions.length >= 3) {
      const items = mix
        ? mix.itemProductIds.map((productId) => ({ productId }))
        : await this.prisma.orderItem.findMany({
            where: {
              orderId: { in: attributions.map((a) => a.orderId) },
              productId: { not: null },
            },
            select: { productId: true },
          });
      const counts = new Map<string, number>();
      for (const item of items) {
        if (item.productId) {
          counts.set(item.productId, (counts.get(item.productId) ?? 0) + 1);
        }
      }
      const total = [...counts.values()].reduce((a, b) => a + b, 0);
      const byId = new Map(products.map((p) => [p.id, p]));
      for (const [productId, count] of counts) {
        const product = byId.get(productId);
        if (product && total > 0) {
          consider(
            product,
            Math.round((count / total) * 1000) / 1000,
            'attributed_orders',
          );
        }
      }
    }

    return {
      level,
      entityId: id,
      suggestions: [...suggestions.values()].sort(
        (a, b) => b.confidence - a.confidence,
      ),
    };
  }

  /** Apply only high-confidence (≥0.9) suggestions as source=auto. */
  async autoAssignProducts(
    level: MarketingEntityLevel,
    id: string,
    userId?: string,
  ) {
    const { suggestions } = await this.suggestProducts(level, id);
    const applied: typeof suggestions = [];
    for (const s of suggestions) {
      if (s.confidence >= 0.9) {
        await this.assignProducts(
          level,
          id,
          [s.productId],
          userId,
          'auto',
          s.confidence,
        );
        applied.push(s);
      }
    }
    return { applied, suggestions };
  }
}

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-');
}
