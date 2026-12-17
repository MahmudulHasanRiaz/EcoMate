import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  SearchDrizzleRepository,
  selectSearchReads,
} from './search-drizzle.repository';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { getTenantContext } from '../tenancy/tenant-context';
import { PrismaService } from '../prisma/prisma.service';
import { extractScanIdentifier } from '../scanner/scanner-resolver';

export interface SearchResult {
  orders: Array<{
    id: string;
    displayId: string;
    total: number;
    status: string;
    customerName: string | null;
    phone: string | null;
  }>;
  products: Array<{
    id: string;
    name: string;
    sku: string | null;
    price: number;
  }>;
  customers: Array<{
    id: string;
    name: string;
    phone: string;
    email: string;
  }>;
}

@Injectable()
export class SearchService {
  private readonly logger = new Logger(SearchService.name);

  private readonly drizzleReads?: SearchDrizzleRepository;
  constructor(
    private prisma: PrismaService,
    // Drizzle read path (packet12-C, 'search.reads', flag-off).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new SearchDrizzleRepository(database)
      : undefined;
  }
  private drizzleRead() {
    return selectSearchReads(this.flags, this.drizzleReads);
  }

  async search(query: string, limit = 5): Promise<SearchResult> {
    const cleanQuery = extractScanIdentifier(query || '');
    const sanitized = cleanQuery.replace(/[%_\\]/g, ' ').trim();
    if (sanitized.length < 2) {
      return { orders: [], products: [], customers: [] };
    }
    // Service-level cap (DTO allows 100): global search is a typeahead,
    // 20 per entity is the product need; larger limits just widen the
    // trigram scan + payload for every keystroke (gorust-audit-c).
    const cappedLimit = Math.min(Math.max(1, limit), 20);
    const pattern = `%${sanitized}%`;
    const prefix = `${sanitized}%`;

    // The three searches are independent; run them concurrently instead of
    // serially. safeFetch still isolates failures per entity type, so a
    // failing branch resolves to [] without rejecting the others.
    const prismaRead = async (): Promise<SearchResult> => {
      const [orders, products, customers] = await Promise.all([
        this.safeFetch(
          () => this.searchOrders(pattern, prefix, cappedLimit, sanitized),
          'orders',
        ),
        this.safeFetch(
          () => this.searchProducts(pattern, prefix, cappedLimit, sanitized),
          'products',
        ),
        this.safeFetch(
          () => this.searchCustomers(pattern, prefix, cappedLimit, sanitized),
          'customers',
        ),
      ]);
      return { orders, products, customers };
    };
    // Packet47-G shadow dual-read (search.reads), OFF default;
    // read-only closure. When the closure flag is flipped ON the
    // branches above already serve Drizzle and runRead refuses to
    // dual-run a flipped closure, so no double execution.
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'search.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? async (): Promise<SearchResult> => {
              const [orders, products, customers] = await Promise.all([
                repo
                  .orders(tenantId, sanitized, cappedLimit)
                  .then((rows) =>
                    rows.map((r: any) => ({ ...r, total: Number(r.total) })),
                  ),
                repo
                  .products(tenantId, sanitized, cappedLimit)
                  .then((rows) =>
                    rows.map((r: any) => ({ ...r, price: Number(r.price) })),
                  ),
                repo.customers(tenantId, sanitized, cappedLimit),
              ]);
              return { orders, products, customers };
            }
          : null,
      ) ?? prismaRead()
    );
  }

  private async safeFetch<T>(
    fn: () => Promise<T[]>,
    label: string,
  ): Promise<T[]> {
    try {
      return await fn();
    } catch (err) {
      this.logger.error(
        `Search failed for ${label}: ${(err as Error).message}`,
      );
      return [];
    }
  }

  private async searchOrders(
    pattern: string,
    prefix: string,
    limit: number,
    sanitized: string,
  ) {
    const d = this.drizzleRead();
    if (d) {
      const rows = await d.repository.orders(d.tenantId, sanitized, limit);
      return rows.map((r: any) => ({ ...r, total: Number(r.total) }));
    }
    type OrderRow = {
      id: string;
      displayId: string;
      total: string;
      status: string;
      customerName: string | null;
      phone: string | null;
    };
    // Tenant scoping: this service receives no tenant id; isolation is RLS.
    // PrismaService resolves the request tenant and its pool sets
    // app.tenant_id, so the tenant_isolation policy filters every table
    // below (Order, CustomerProfile, Product) — same mechanism the
    // products branch already relies on. ci-guards raw-sql-tenant-column
    // only forbids the wrong column name in raw SQL; it does not require
    // an explicit tenant_id predicate here.
    // Identity collapse: Order.customerId references CustomerProfile
    // (name/phone/email), not the dropped staff "User" identity.
    const rows = await this.prisma.$queryRawUnsafe<OrderRow[]>(
      `SELECT o.id, o."displayId" AS "displayId", o.total::text AS total,
              os.name AS status,
              COALESCE(cp.name, o."guestName") AS "customerName",
              COALESCE(cp.phone, o."guestPhone") AS phone
       FROM "Order" o
       LEFT JOIN "OrderStatus" os ON os.id = o."statusId"
       LEFT JOIN "CustomerProfile" cp ON cp.id = o."customerId"
       WHERE o."displayId" ILIKE $1
          OR o."guestName" ILIKE $1
          OR o."guestPhone" ILIKE $1
          OR cp.phone ILIKE $1
          OR cp.name ILIKE $1
       ORDER BY (o."displayId" ILIKE $3 OR o."guestPhone" ILIKE $3
                 OR cp.phone ILIKE $3) DESC,
                o."createdAt" DESC
       LIMIT $2::int`,
      pattern,
      limit,
      prefix,
    );
    return rows.map((r) => ({ ...r, total: Number(r.total) }));
  }

  private async searchProducts(
    pattern: string,
    prefix: string,
    limit: number,
    sanitized: string,
  ) {
    const d = this.drizzleRead();
    if (d) {
      const rows = await d.repository.products(d.tenantId, sanitized, limit);
      return rows.map((r: any) => ({ ...r, price: Number(r.price) }));
    }
    type ProductRow = {
      id: string;
      name: string;
      sku: string | null;
      price: string;
    };
    const rows = await this.prisma.$queryRawUnsafe<ProductRow[]>(
      `SELECT id, name, sku,
        CASE
          WHEN type = 'variable' THEN COALESCE((SELECT MIN(COALESCE("salePrice", price)) FROM "ProductVariant" WHERE "productId" = id AND COALESCE("salePrice", price) IS NOT NULL), "basePrice")
          ELSE COALESCE("salePrice", "basePrice")
        END::text AS price
       FROM "Product"
       WHERE "isActive" = true AND (name ILIKE $1 OR sku ILIKE $1
          OR EXISTS (SELECT 1 FROM "ProductVariant" pv
                     WHERE pv."productId" = "Product".id AND pv.sku ILIKE $1))
       ORDER BY (sku ILIKE $3 OR name ILIKE $3) DESC, name ASC
       LIMIT $2::int`,
      pattern,
      limit,
      prefix,
    );
    return rows.map((r) => ({ ...r, price: Number(r.price) }));
  }

  private async searchCustomers(
    pattern: string,
    prefix: string,
    limit: number,
    sanitized: string,
  ) {
    const d = this.drizzleRead();
    if (d) return d.repository.customers(d.tenantId, sanitized, limit);
    type CustomerRow = {
      id: string;
      name: string;
      phone: string;
      email: string;
    };
    // CustomerProfile is the canonical customer identity (name/phone are
    // NOT NULL, email is nullable — COALESCE keeps the string shape).
    // Tenant isolation via RLS, as documented in searchOrders.
    const rows = await this.prisma.$queryRawUnsafe<CustomerRow[]>(
      `SELECT id,
              name,
              phone,
              COALESCE(email, '') AS email
       FROM "CustomerProfile"
       WHERE (name ILIKE $1
          OR email ILIKE $1
          OR phone ILIKE $1)
       ORDER BY (phone ILIKE $3 OR name ILIKE $3) DESC, name ASC
       LIMIT $2::int`,
      pattern,
      limit,
      prefix,
    );
    return rows;
  }
}
