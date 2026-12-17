import {
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { CreateSizeChartDto, UpdateSizeChartDto } from './dto/size-chart.dto';
import { SizeChartsDrizzleRepository } from './size-charts-drizzle.repository';

@Injectable()
export class SizeChartsService {
  private readonly drizzleRepo?: SizeChartsDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so existing
   * tests and any boot without those modules keep working on the
   * Prisma path (fail-to-Prisma). SizeChartsModule imports both;
   * construction never connects (lazy pool), so flag-off boot is
   * unchanged.
   */
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleRepo = database
      ? new SizeChartsDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet4, tags pattern): the
   * closure-flag system is the only enable path — 'size-charts.reads'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_SIZE_CHARTS_READS
   * (+ optional tenant cohort), gated by the DRIZZLE_DATABASE_ENABLED
   * master switch. Anything else — flags unwired, default off, master
   * off, cohort mismatch — is the Prisma path. Rollback is flipping
   * the closure flag off.
   *
   * The cohort check uses the tenant from request context when one
   * is present (cohort configured + no tenant = off, per closure-flag
   * semantics); requireTenantId() runs only once Drizzle is selected,
   * for the query itself, so the Prisma path never gains a tenant-
   * context requirement it did not have. Enabled but no
   * DatabaseService wired is a misconfiguration and throws — silently
   * serving Prisma would mask it, and a Drizzle error likewise
   * surfaces instead of falling back. Writes have their own
   * closure ('size-charts.writes', drizzleWrite below).
   *
   * 'size-charts.reads' is registered in closure-flags.registry.ts
   * with env companions (packet 4 integration); defaults off.
   */
  private drizzleRead(): {
    repository: SizeChartsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('size-charts.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleRepo) {
      throw new Error(
        'Closure "size-charts.reads" is enabled but DatabaseService ' +
          'is not wired into SizeChartsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleRepo, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet16-J, blocked-entries pattern):
   * 'size-charts.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_SIZE_CHARTS_WRITES (+ optional
   * DRIZZLE_CLOSURE_SIZE_CHARTS_WRITES_TENANTS cohort), gated by
   * DRIZZLE_DATABASE_ENABLED. Default off = Prisma; rollback is
   * flipping the flag off. The registry entry + env companions land
   * in the packet16 integration packet (not touched here; the
   * ClosureKey cast goes away then) — until registered, production
   * warns + fails to Prisma and dev/test throw on the unknown key.
   * Flags-unwired short-circuits before tenant context is touched.
   */
  private drizzleWrite(): {
    repository: SizeChartsDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled('size-charts.writes' as ClosureKey, tenantId)
    ) {
      return null;
    }
    if (!this.drizzleRepo) {
      throw new Error(
        'Closure "size-charts.writes" is enabled but DatabaseService ' +
          'is not wired into SizeChartsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleRepo, tenantId: requireTenantId() };
  }

  async findAll() {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findAll(drizzle.tenantId);
    }
    return this.prisma.sizeChart.findMany({
      orderBy: { createdAt: 'desc' },
    });
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    const chart = drizzle
      ? await drizzle.repository.findOne(drizzle.tenantId, id)
      : await this.prisma.sizeChart.findFirst({ where: { id } });
    if (!chart) throw new NotFoundException('Size chart not found');
    return chart;
  }

  // Writes flip only under 'size-charts.writes' and never inherit
  // the reads flag: with reads on / writes off, update/remove still
  // probe with their own prisma.sizeChart.findFirst.
  async create(dto: CreateSizeChartDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.create(drizzle.tenantId, dto);
    }
    return this.prisma.sizeChart.create({
      data: dto as any,
    });
  }

  async update(id: string, dto: UpdateSizeChartDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        return await drizzle.repository.update(drizzle.tenantId, id, dto);
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException('Size chart not found');
        }
        throw err;
      }
    }
    const chart = await this.prisma.sizeChart.findFirst({ where: { id } });
    if (!chart) throw new NotFoundException('Size chart not found');
    return this.prisma.sizeChart.update({
      where: { id },
      data: dto as any,
    });
  }

  async remove(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        await drizzle.repository.remove(drizzle.tenantId, id);
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException('Size chart not found');
        }
        throw err;
      }
      return { message: 'Size chart deleted' };
    }
    const chart = await this.prisma.sizeChart.findFirst({ where: { id } });
    if (!chart) throw new NotFoundException('Size chart not found');
    await this.prisma.sizeChart.delete({ where: { id } });
    return { message: 'Size chart deleted' };
  }

  // Storefront resolution: product → legacy category → multi categories.
  // Inactive charts behave as unassigned (admin "Hidden" toggle) — findOne
  // stays unfiltered so the admin panel can still manage inactive charts.
  //
  // Dual-path note: the product/category resolution stays on Prisma
  // (cross-module read, not this closure); only the per-id chart
  // fetch inherits the flipped findOne, so flag-on this becomes
  // Prisma resolution + one read-only withTenant tx per candidate id
  // tried (duplicate ids are not deduped — pre-existing loop shape).
  // The pre-existing catch(() => null) also swallows Drizzle errors
  // and the no-tenant-context ForbiddenException when the flag is on
  // (chart silently absent on the storefront instead of surfacing);
  // narrowing that catch to NotFoundException changes Prisma-path
  // behaviour too, so it is left for a deliberate decision before
  // flag-on, not smuggled into this batch.
  async findByProductSlug(slug: string) {
    const product = await this.prisma.product.findFirst({
      where: { slug },
      select: {
        sizeChartId: true,
        category: { select: { sizeChartId: true } },
        productCategories: {
          select: { category: { select: { sizeChartId: true } } },
        },
      },
    });
    if (!product) throw new NotFoundException('Product not found');

    const ids = [
      product.sizeChartId,
      product.category?.sizeChartId,
      ...product.productCategories.map((pc) => pc.category.sizeChartId),
    ].filter(Boolean) as string[];
    for (const id of ids) {
      const chart = await this.findOne(id).catch(() => null);
      if (chart && chart.isActive !== false) return chart;
    }

    return null;
  }
}
