import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';
import {
  mapSizeChartRow,
  type SizeChartRow,
} from './size-charts-drizzle.repository';

/**
 * Packet43-B — 'size-charts.product-resolution' (flag OFF,
 * fail-to-Prisma).
 *
 * Whole closure: SizeChartsService.findByProductSlug — the one
 * uncovered residue leg in this module (packet4 reads +
 * packet16-J writes already dual-path; the product -> legacy
 * category -> multi-category resolution stayed Prisma, noted in
 * the service). Standalone read-only op, no caller tx, no
 * money/stock/secret surface, so it converts as ONE withTenant
 * tx: resolution + candidate chart fetch together, instead of
 * Prisma resolution + one findOne tx per candidate.
 *
 * Semantics preserved: candidate priority product chart, then
 * legacy category chart, then multi-category charts; missing /
 * inactive candidates skipped (inactive = unassigned, admin
 * "Hidden" toggle); no active candidate -> null; missing
 * product reported via productFound=false so the service throws
 * the identical 404. Multi-category order was unspecified on
 * the Prisma path (nested select, no orderBy); SQL pins
 * categoryId ASC as the deterministic tiebreaker — only orders
 * rows Prisma left unspecified. One deliberate delta: chart
 * fetch errors surface instead of being swallowed by the
 * Prisma path's catch(() => null) around findOne (resolution
 * errors already surfaced); flag OFF keeps today's behaviour.
 *
 * Context rule (tracking.settings-read pattern): engage only
 * with an ALS tenant context — the Prisma findFirst predicates
 * slug only and relies on RLS. Context-less callers stay
 * Prisma, pinned. Enabled-but-unwired throws.
 *
 * SQL-first: parameterized pure SQL on tx.query, explicit
 * tenant_id = $1 predicate on every table + RLS, one shared
 * pool via withTenant. (tenant_id, slug) is unique on Product,
 * so LIMIT 1 is exact findFirst parity. Chart columns reuse
 * mapSizeChartRow; timestamps AT TIME ZONE 'UTC' as in the
 * reads repository (TIMESTAMP(3) wall-time-as-UTC).
 *
 * Golden: src/size-charts/__tests__/
 * packet43b-product-resolution.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const KEY = 'size-charts.product-resolution' as ClosureKey;

type Tx = Pick<TenantTx, 'query'>;

export interface ProductResolutionResult {
  productFound: boolean;
  chart: SizeChartRow | null;
}

export function selectSizeChartsProductResolution(
  flags: ClosureFlagsService | undefined,
  repository: SizeChartsProductResolutionDrizzleRepository | undefined,
): {
  repository: SizeChartsProductResolutionDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "size-charts.product-resolution" is enabled but ' +
        'DatabaseService is not wired into SizeChartsModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class SizeChartsProductResolutionDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async resolveByProductSlug(
    tenantId: string,
    slug: string,
  ): Promise<ProductResolutionResult> {
    return this.database.withTenant(
      tenantId,
      async (tx: Tx) => {
        const products = await tx.query(
          `SELECT p.id, p."sizeChartId" AS "productChartId", ` +
            `c."sizeChartId" AS "categoryChartId" ` +
            `FROM "Product" p ` +
            `LEFT JOIN "Category" c ` +
            `ON c.id = p."categoryId" AND c.tenant_id = $1 ` +
            `WHERE p.tenant_id = $1 AND p.slug = $2 LIMIT 1`,
          [tenantId, slug],
        );
        if (products.length === 0) {
          return { productFound: false, chart: null };
        }
        const product = products[0] as {
          id: string;
          productChartId: string | null;
          categoryChartId: string | null;
        };
        const multi = await tx.query(
          `SELECT c."sizeChartId" AS "chartId" ` +
            `FROM "ProductCategory" pc ` +
            `JOIN "Category" c ` +
            `ON c.id = pc."categoryId" AND c.tenant_id = $1 ` +
            `WHERE pc.tenant_id = $1 AND pc."productId" = $2 ` +
            `ORDER BY pc."categoryId" ASC`,
          [tenantId, product.id],
        );
        const ids = [
          product.productChartId,
          product.categoryChartId,
          ...(multi as Array<{ chartId: string | null }>).map(
            (r) => r.chartId,
          ),
        ].filter(Boolean) as string[];
        if (ids.length === 0) return { productFound: true, chart: null };
        const rows = await tx.query(
          `SELECT s.tenant_id AS "tenantId", s.id, s.name, ` +
            `s.description, s.image, s."tableData", s."isActive", ` +
            `(s."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `(s."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
            `FROM "SizeChart" s ` +
            `WHERE s.tenant_id = $1 AND s.id = ANY($2::text[])`,
          [tenantId, ids],
        );
        const byId = new Map(
          (rows as Array<Record<string, unknown>>).map((r) => [
            r.id as string,
            mapSizeChartRow(r),
          ]),
        );
        for (const id of ids) {
          const chart = byId.get(id);
          if (chart && chart.isActive !== false) {
            return { productFound: true, chart };
          }
        }
        return { productFound: true, chart: null };
      },
      READ_OPTIONS,
    );
  }
}
