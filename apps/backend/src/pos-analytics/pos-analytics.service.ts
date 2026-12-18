import {
  BadRequestException,
  Inject,
  Injectable,
  Optional,
} from '@nestjs/common';
import * as ExcelJS from 'exceljs-hardened';
import { PrismaService } from '../prisma/prisma.service';
import { SALE_ORDER_KIND, saleOrderOnlyWhere } from '../orders/order-scope';
import {
  POS_ANALYTICS_SCOPES,
  PosAnalyticsQueryDto,
} from './dto/pos-analytics-query.dto';
import {
  POS_DATE_BASIS,
  POS_FORMULA_VERSION,
  PosRange,
  resolvePosRange,
} from './pos-analytics-range';
import { DHAKA_OFFSET_MS } from '../common/utils/dhaka-time';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { PosAnalyticsDrizzleRepository } from './pos-analytics-drizzle.repository';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';

/** Order statuses that never count (spec §3/§9). Compared case-insensitively. */
const EXCLUDED_STATUS_NAMES = new Set(['cancelled', 'returned', 'damaged']);

/**
 * Refund rows that reduce net sales: an approval/completion status AND
 * processedAt set. `pending`/`rejected` never count (spec §3; verified
 * against refunds.service: pending → approved → completed, processedAt is
 * stamped on every status transition out of pending).
 */
const PROCESSED_REFUND_STATUSES = new Set(['approved', 'completed']);

/** Fixed DB page size for the export row producer (spec §6 memory rule). */
const FETCH_CHUNK = 500;

/** Transactions pageSize ceiling (contract). */
const PAGE_SIZE_CAP = 100;

export interface AnalyticsRequest {
  sessionId?: string;
  userId: string;
  query: PosAnalyticsQueryDto;
  /** Any client-supplied showroomId — always rejected (fail closed). */
  forgedShowroomId?: string;
}

export interface ReportRow {
  orderId: string;
  displayId: string;
  reportingAt: Date;
  customerName: string;
  staffName: string;
  itemsSummary: string;
  quantity: number;
  discount: number;
  grossTotal: number;
  refundsTotal: number;
  netTotal: number;
  paymentMethods: string[];
  status: string;
  fullyRefunded: boolean;
  lines: Array<{ name: string; qty: number; unitPrice: number }>;
}

interface ScopeContext {
  /** Set only when 'pos-analytics.reads' selected the Drizzle path. */
  drizzle?: { repository: PosAnalyticsDrizzleRepository; tenantId: string };
  showroomId: string;
  showroomName: string;
  showroomSlug: string;
  mineCashierId?: string;
  range: PosRange;
  scope: string;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

function dhakaWall(d: Date): { date: string; time: string } {
  const s = new Date(d.getTime() + DHAKA_OFFSET_MS);
  const p = (n: number) => String(n).padStart(2, '0');
  return {
    date: `${s.getUTCFullYear()}-${p(s.getUTCMonth() + 1)}-${p(s.getUTCDate())}`,
    time: `${p(s.getUTCHours())}:${p(s.getUTCMinutes())}`,
  };
}

@Injectable()
export class PosAnalyticsService {
  private readonly drizzleReads?: PosAnalyticsDrizzleRepository;

  constructor(
    private readonly prisma: PrismaService,
    // Optional (appended last) so existing tests/boot without the
    // database modules keep working on Prisma (fail-to-Prisma);
    // construction never connects (lazy pool).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new PosAnalyticsDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet16-D, hr-schedule pattern):
   * 'pos-analytics.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_POS_ANALYTICS_READS (+ cohort), gated by
   * DRIZZLE_DATABASE_ENABLED. Anything else is Prisma; rollback
   * is flipping the flag off. Both module reads are pure
   * (session resolve + order chunk scan); there are no writes.
   * Enabled but unwired throws rather than silently serving
   * Prisma.
   */
  private drizzleRead(): {
    repository: PosAnalyticsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('pos-analytics.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "pos-analytics.reads" is enabled but ' +
          'DatabaseService is not wired into PosAnalyticsModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  // ---------------------------------------------------------------- scope ---

  private async resolveContext(req: AnalyticsRequest): Promise<ScopeContext> {
    if (req.forgedShowroomId !== undefined && req.forgedShowroomId !== null) {
      throw new BadRequestException(
        'showroomId is not accepted: the showroom is resolved server-side from x-pos-session-id',
      );
    }
    if (!req.sessionId) {
      throw new BadRequestException(
        'POS session required (x-pos-session-id header)',
      );
    }
    const drizzle = this.drizzleRead();
    // Packet53-G shadow (OFF): session resolve only, assembled
    // {status, showroom} shape; the order-chunk scan (money
    // aggregates) is not dual-run.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const sessionId = req.sessionId;
    const prismaSession = async () => {
      const row = await this.prisma.posSession.findFirst({
        where: { id: sessionId },
        include: { showroom: true, cashier: true },
      });
      return row
        ? {
            status: row.status as string,
            showroom: row.showroom
              ? {
                  id: row.showroom.id,
                  name: row.showroom.name,
                  slug: row.showroom.slug,
                  type: row.showroom.type as string,
                }
              : null,
          }
        : null;
    };
    const session: any = drizzle
      ? await drizzle.repository.getSession(drizzle.tenantId, req.sessionId)
      : ((await shadowReadOrNull(
          this.shadow,
          'pos-analytics.reads',
          tenantId,
          prismaSession,
          repo && tenantId ? () => repo.getSession(tenantId, sessionId) : null,
        )) ?? (await prismaSession()));
    if (!session) {
      throw new BadRequestException('POS session not found');
    }
    if ((session as any).status !== 'open') {
      throw new BadRequestException('POS session is not active');
    }
    const showroom = (session as any).showroom;
    if (!showroom || showroom.type !== 'showroom') {
      throw new BadRequestException(
        'POS session must belong to a showroom warehouse',
      );
    }

    const scope = req.query.scope ?? 'showroom';
    if (!(POS_ANALYTICS_SCOPES as readonly string[]).includes(scope)) {
      throw new BadRequestException(`unknown scope: ${scope}`);
    }
    const range = resolvePosRange(req.query ?? {});
    return {
      ...(drizzle ? { drizzle } : {}),
      showroomId: showroom.id,
      showroomName: showroom.name,
      showroomSlug: showroom.slug,
      mineCashierId: scope === 'mine' ? req.userId : undefined,
      range,
      scope,
    };
  }

  // ------------------------------------------------------------ row mapping ---

  /** Latest PAID payment completion (verifiedAt else createdAt), else Order.createdAt. */
  private reportingAtOf(order: any): Date {
    const paid = (order.payments ?? []).filter((p: any) => p.status === 'PAID');
    let latest: Date | null = null;
    for (const p of paid) {
      const at = p.verifiedAt
        ? new Date(p.verifiedAt)
        : p.createdAt
          ? new Date(p.createdAt)
          : null;
      if (at && !Number.isNaN(at.getTime()) && (!latest || at > latest)) {
        latest = at;
      }
    }
    if (latest) return latest;
    const created = order.createdAt ? new Date(order.createdAt) : null;
    return created && !Number.isNaN(created.getTime()) ? created : new Date(0);
  }

  private processedRefundTotal(order: any): number {
    return (order.refunds ?? [])
      .filter(
        (r: any) =>
          PROCESSED_REFUND_STATUSES.has(String(r.status)) &&
          r.processedAt != null,
      )
      .reduce((s: number, r: any) => s + num(r.amount), 0);
  }

  private toReportRow(order: any): ReportRow | null {
    // In-memory inclusion guards (mirror the DB where-clause; the DB is the
    // real filter in production, these keep chunked scans honest).
    if (order.trashedAt != null) return null;
    if (order.source !== 'POS') return null;
    // Non-sale kinds are never showroom revenue: a return/exchange row must not
    // appear in gross sales, net sales or units sold next to its original.
    if ((order.kind ?? 'SALE') !== SALE_ORDER_KIND) return null;
    if (order.paymentStatus !== 'PAID') return null;
    const statusName = String(order.status?.name ?? 'Unknown');
    if (EXCLUDED_STATUS_NAMES.has(statusName.toLowerCase())) return null;

    const grossTotal = round2(num(order.total));
    const refundsTotal = round2(this.processedRefundTotal(order));
    const fullyRefunded =
      Math.round(refundsTotal * 100) >= Math.round(grossTotal * 100);
    const netTotal = fullyRefunded ? 0 : round2(grossTotal - refundsTotal);

    const items = order.items ?? [];
    const lines = items.length
      ? items.map((i: any) => ({
          name:
            i.product?.name ??
            i.variant?.product?.name ??
            i.combo?.name ??
            i.variant?.sku ??
            'Item',
          qty: i.quantity ?? 0,
          unitPrice: round2(num(i.price)),
        }))
      : [{ name: '—', qty: 0, unitPrice: 0 }];
    const itemNames = lines.map((l) => `${l.name} ×${l.qty}`);
    const joined = itemNames.join(', ');
    const itemsSummary =
      joined.length > 120 ? `${joined.slice(0, 117)}…` : joined;

    const paid = (order.payments ?? []).filter((p: any) => p.status === 'PAID');
    const paymentMethods: string[] = [
      ...new Set<string>(paid.map((p: any) => String(p.gatewayCode))),
    ];

    const cashier = order.posSession?.cashier;
    const staffName =
      [cashier?.firstName, cashier?.lastName]
        .filter(Boolean)
        .join(' ')
        .trim() || 'Unknown';
    const customerName =
      order.guestName ||
      order.customer?.name ||
      order.guestPhone ||
      order.customer?.phone ||
      'Walk-in';

    return {
      orderId: order.id,
      displayId: order.displayId,
      reportingAt: this.reportingAtOf(order),
      customerName,
      staffName,
      itemsSummary,
      quantity: items.reduce((s: number, i: any) => s + (i.quantity ?? 0), 0),
      discount: round2(num(order.discount)),
      grossTotal,
      refundsTotal,
      netTotal,
      paymentMethods,
      status: fullyRefunded ? 'Refunded' : statusName,
      fullyRefunded,
      lines,
    };
  }

  // --------------------------------------------------------------- fetching ---

  private orderInclude() {
    return {
      status: { select: { name: true } },
      payments: {
        select: {
          status: true,
          amount: true,
          gatewayCode: true,
          verifiedAt: true,
          createdAt: true,
        },
      },
      refunds: { select: { amount: true, status: true, processedAt: true } },
      items: {
        select: {
          quantity: true,
          price: true,
          product: { select: { name: true } },
          variant: {
            select: { sku: true, product: { select: { name: true } } },
          },
          combo: { select: { name: true } },
        },
      },
      posSession: {
        select: {
          cashierId: true,
          cashier: { select: { firstName: true, lastName: true } },
        },
      },
      customer: { select: { name: true, phone: true } },
    };
  }

  /**
   * Chunked row producer: pages the DB in fixed-size chunks and yields one
   * ReportRow per in-scope sale. Shared by overview, transactions and export
   * so all three always agree; a future async export job can reuse it as-is.
   */
  async *streamReportRows(ctx: ScopeContext): AsyncGenerator<ReportRow> {
    let cursor: string | undefined;
    for (;;) {
      const batch: any[] = ctx.drizzle
        ? await ctx.drizzle.repository.fetchOrderChunk(ctx.drizzle.tenantId, {
            showroomId: ctx.showroomId,
            mineCashierId: ctx.mineCashierId,
            rangeEnd: ctx.range.end,
            cursor,
            take: FETCH_CHUNK,
          })
        : await this.prisma.order.findMany({
            where: {
              trashedAt: null,
              source: 'POS',
              // Real filter for the report: only SALE rows are showroom revenue.
              ...saleOrderOnlyWhere(),
              paymentStatus: 'PAID',
              createdAt: { lte: ctx.range.end },
              posSession: {
                showroomId: ctx.showroomId,
                ...(ctx.mineCashierId ? { cashierId: ctx.mineCashierId } : {}),
              },
            },
            take: FETCH_CHUNK,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            orderBy: { id: 'asc' },
            include: this.orderInclude(),
          });
      if (!batch.length) break;
      for (const order of batch) {
        // Belt-and-braces: the DB clause above is authoritative, but the
        // reporting-day bucket and the status/refund rules are computed here.
        if (
          ctx.mineCashierId &&
          order.posSession?.cashierId !== ctx.mineCashierId
        ) {
          continue;
        }
        const row = this.toReportRow(order);
        if (!row) continue;
        if (
          row.reportingAt < ctx.range.start ||
          row.reportingAt > ctx.range.end
        ) {
          continue;
        }
        yield row;
      }
      if (batch.length < FETCH_CHUNK) break;
      cursor = batch[batch.length - 1].id;
    }
  }

  private async collectRows(ctx: ScopeContext): Promise<ReportRow[]> {
    const rows: ReportRow[] = [];
    for await (const row of this.streamReportRows(ctx)) rows.push(row);
    return rows;
  }

  /** All in-range listed rows (counted sales + flagged full refunds). */
  async collectExportRows(
    req: AnalyticsRequest,
  ): Promise<{ rows: ReportRow[] }> {
    const ctx = await this.resolveContext(req);
    return { rows: await this.collectRows(ctx) };
  }

  /**
   * Allocate an order-level amount (net sales, discount) across its item
   * lines, proportional to each line's gross value, in integer cents so the
   * parts sum EXACTLY to the whole (the residual lands on the last line).
   * Lines with no gross value split evenly. Exported rows then reconcile:
   * Σ "Line Total" === the printed TOTAL row === dashboard net sales.
   */
  private allocateAcrossLines(lineGross: number[], amount: number): number[] {
    const n = lineGross.length;
    if (n === 0) return [];
    const cents = Math.round((Number.isFinite(amount) ? amount : 0) * 100);
    const totalGross = lineGross.reduce((s, g) => s + g, 0);
    const shares: number[] = [];
    let allocated = 0;
    for (let i = 0; i < n; i += 1) {
      if (i === n - 1) {
        shares.push(cents - allocated);
        break;
      }
      const share =
        totalGross > 0
          ? Math.floor((cents * lineGross[i]) / totalGross)
          : Math.floor(cents / n);
      allocated += share;
      shares.push(share);
    }
    return shares.map((c) => c / 100);
  }

  private sortRows(
    rows: ReportRow[],
    query: PosAnalyticsQueryDto,
  ): ReportRow[] {
    const dir = query.order === 'asc' ? 1 : -1;
    const key =
      query.sort === 'total'
        ? (r: ReportRow) => r.netTotal
        : (r: ReportRow) => r.reportingAt.getTime();
    return [...rows].sort((a, b) => {
      const d = key(a) - key(b);
      if (d !== 0) return d * dir;
      // Stable tiebreak: displayId ascending, independent of direction.
      return a.displayId < b.displayId ? -1 : a.displayId > b.displayId ? 1 : 0;
    });
  }

  // --------------------------------------------------------------- endpoints ---

  async getOverview(req: AnalyticsRequest) {
    const ctx = await this.resolveContext(req);
    const rows = (await this.collectRows(ctx)).filter((r) => !r.fullyRefunded);
    const grossSales = round2(rows.reduce((s, r) => s + r.grossTotal, 0));
    const refundsTotal = round2(rows.reduce((s, r) => s + r.refundsTotal, 0));
    const netSales = round2(rows.reduce((s, r) => s + r.netTotal, 0));
    const totalOrders = rows.length;
    return {
      data: {
        netSales,
        grossSales,
        refundsTotal,
        discountTotal: round2(rows.reduce((s, r) => s + r.discount, 0)),
        totalOrders,
        unitsSold: rows.reduce((s, r) => s + r.quantity, 0),
        avgOrderValue: totalOrders > 0 ? round2(netSales / totalOrders) : 0,
      },
      meta: {
        range: { from: ctx.range.from, to: ctx.range.to },
        scope: ctx.scope,
        formulaVersion: POS_FORMULA_VERSION,
        dateBasis: POS_DATE_BASIS,
      },
    };
  }

  async getTransactions(req: AnalyticsRequest) {
    const ctx = await this.resolveContext(req);
    const rows = this.sortRows(await this.collectRows(ctx), req.query ?? {});
    const page = Math.max(1, Math.floor(num(req.query?.page) || 1));
    const pageSize = Math.min(
      PAGE_SIZE_CAP,
      Math.max(1, Math.floor(num(req.query?.pageSize) || 20)),
    );
    const total = rows.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const slice = rows.slice((page - 1) * pageSize, page * pageSize);
    return {
      data: slice.map((r) => ({
        orderId: r.orderId,
        displayId: r.displayId,
        reportingAt: r.reportingAt.toISOString(),
        customerName: r.customerName,
        staffName: r.staffName,
        itemsSummary: r.itemsSummary,
        quantity: r.quantity,
        discount: r.discount,
        total: r.netTotal,
        paymentMethods: r.paymentMethods,
        status: r.status,
      })),
      meta: {
        range: { from: ctx.range.from, to: ctx.range.to },
        scope: ctx.scope,
        formulaVersion: POS_FORMULA_VERSION,
        dateBasis: POS_DATE_BASIS,
        page,
        pageSize,
        total,
        totalPages,
      },
    };
  }

  // ----------------------------------------------------------------- export ---

  async buildExport(
    req: AnalyticsRequest,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const ctx = await this.resolveContext(req);
    if (process.env.POS_EXPORT_STREAMING === '1') {
      return this.buildExportStreaming(req, ctx);
    }
    const wb = new ExcelJS.Workbook();
    wb.creator = 'EcoMate POS';
    const ws = wb.addWorksheet('POS Sales');

    const BDT = '৳#,##0.00';
    const titleFont = { bold: true, size: 14 };
    const labelFont = { bold: true };
    const summaryFill = {
      type: 'pattern' as const,
      pattern: 'solid' as const,
      fgColor: { argb: 'FFF2F2F2' },
    };

    let r = 1;
    ws.getCell(`A${r}`).value = 'POS Sales Report';
    ws.getCell(`A${r}`).font = titleFont;
    r += 1;
    ws.getCell(`A${r}`).value = `Showroom: ${ctx.showroomName}`;
    r += 1;
    ws.getCell(`A${r}`).value =
      `Period: ${ctx.range.from} to ${ctx.range.to} (${ctx.range.periodDays} days)`;
    r += 1;
    const gen = dhakaWall(new Date());
    ws.getCell(`A${r}`).value =
      `Generated: ${gen.date} ${gen.time} (Asia/Dhaka) by ${req.userId}`;
    r += 2;

    // One DB pass in fixed-size chunks (streamReportRows): KPIs accumulate
    // while order-level rows collect (small); item lines ride on the rows so
    // no per-order re-query is needed.
    const detail: ReportRow[] = [];
    let gross = 0;
    let refunds = 0;
    let net = 0;
    let discountSum = 0;
    let orders = 0;
    let units = 0;
    for await (const row of this.streamReportRows(ctx)) {
      detail.push(row);
      if (!row.fullyRefunded) {
        gross += row.grossTotal;
        refunds += row.refundsTotal;
        net += row.netTotal;
        discountSum += row.discount;
        orders += 1;
        units += row.quantity;
      }
    }
    const kpi = {
      gross: round2(gross),
      refunds: round2(refunds),
      net: round2(net),
      discount: round2(discountSum),
      orders,
      units,
    };
    const summaryRows: Array<[string, number | string]> = [
      ['Gross sales (BDT)', kpi.gross],
      ['Refunds (BDT)', kpi.refunds],
      ['Net sales (BDT)', kpi.net],
      ['Discount (BDT)', kpi.discount],
      ['Orders counted', kpi.orders],
      ['Units sold', kpi.units],
      [
        'Avg order value (BDT)',
        kpi.orders > 0 ? round2(kpi.net / kpi.orders) : 0,
      ],
    ];
    for (const [label, value] of summaryRows) {
      ws.getCell(`A${r}`).value = label;
      ws.getCell(`A${r}`).font = labelFont;
      ws.getCell(`B${r}`).value = value;
      if (typeof value === 'number') ws.getCell(`B${r}`).numFmt = BDT;
      ws.getCell(`A${r}`).fill = summaryFill;
      ws.getCell(`B${r}`).fill = summaryFill;
      r += 1;
    }
    r += 1;

    // Detail header.
    const headers = [
      'Order No',
      'Date',
      'Time',
      'Customer',
      'Staff',
      'Product',
      'Qty',
      'Unit Price (BDT)',
      'Discount (BDT)',
      'Line Total (BDT)',
      'Payment Method',
      'Status',
    ];
    const headerRowIdx = r;
    headers.forEach((h, i) => {
      const cell = ws.getRow(headerRowIdx).getCell(i + 1);
      cell.value = h;
      cell.font = labelFont;
      cell.fill = summaryFill;
    });
    ws.autoFilter = {
      from: { row: headerRowIdx, column: 1 },
      to: { row: headerRowIdx, column: headers.length },
    };
    ws.views = [{ state: 'frozen', ySplit: headerRowIdx }];
    r += 1;

    // Detail rows: one per order ITEM. Order-level money (discount, refunds)
    // is allocated across the order's lines proportionally to their gross
    // value, with the cent-exact residual on the last line — so the visible
    // column SUM equals the printed TOTAL row AND the dashboard net sales
    // (spec §6 «totals row matching dashboard net sales», §8). A fully
    // refunded order contributes 0 to every line (flagged, zero net).
    const money = (cell: ExcelJS.Cell, v: number) => {
      cell.value = v;
      cell.numFmt = BDT;
    };
    for (const row of detail) {
      const wall = dhakaWall(row.reportingAt);
      const lineGross = row.lines.map((l) => round2(l.qty * l.unitPrice));
      const lineNet = this.allocateAcrossLines(
        lineGross,
        row.fullyRefunded ? 0 : row.netTotal,
      );
      const lineDiscount = this.allocateAcrossLines(
        lineGross,
        row.fullyRefunded ? 0 : row.discount,
      );
      row.lines.forEach((it, idx) => {
        const excelRow = ws.addRow([
          row.displayId,
          wall.date,
          wall.time,
          row.customerName,
          row.staffName,
          it.name,
          it.qty,
          it.unitPrice,
          lineDiscount[idx],
          lineNet[idx],
          row.paymentMethods.join('/'),
          row.status,
        ]);
        money(excelRow.getCell(8), it.unitPrice);
        money(excelRow.getCell(9), lineDiscount[idx]);
        money(excelRow.getCell(10), lineNet[idx]);
      });
    }

    // Totals row matches dashboard net sales.
    const totalRow = ws.addRow([
      `TOTAL (Net Sales, ${kpi.orders} orders)`,
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      kpi.net,
      '',
      '',
    ]);
    totalRow.font = labelFont;
    totalRow.fill = summaryFill;
    money(totalRow.getCell(10), kpi.net);

    ws.columns = [
      { width: 18 },
      { width: 12 },
      { width: 8 },
      { width: 18 },
      { width: 16 },
      { width: 30 },
      { width: 6 },
      { width: 16 },
      { width: 14 },
      { width: 16 },
      { width: 14 },
      { width: 12 },
    ];

    const buffer = Buffer.from(await wb.xlsx.writeBuffer());
    const safeSlug = ctx.showroomSlug.replace(/[^A-Za-z0-9-_]+/g, '-');
    return {
      buffer,
      filename: `POS-Sales-${safeSlug}-${ctx.range.from}_${ctx.range.to}.xlsx`,
    };
  }

  /**
   * Streaming XLSX export behind POS_EXPORT_STREAMING=1 (Go/Rust
   * audit slice B). The default path collects every detail row and
   * builds the workbook in memory: measured 50k rows = ~11 s and
   * ~770 MB heap in ExcelJS writeBuffer. The streaming
   * WorkbookWriter commits rows to a temp file as they are produced
   * (measured ~2.9 s, ~25 MB heap, same content/styles) — this is
   * why XLSX writing was NOT moved to Rust: the perfect fix already
   * ships in the existing dependency, and a Rust writer would still
   * pay napi row-crossing plus formatting-parity risk.
   *
   * Layout parity: identical cells, fonts, fills, number formats,
   * autoFilter, frozen pane and column widths. The summary block
   * precedes the detail, so KPIs need a first pass; detail rows are
   * produced by a second streamReportRows pass instead of being
   * collected (one extra chunked DB scan, bounded memory). The
   * finished file is read back into a Buffer for the existing
   * controller contract — the XLSX itself is ~2.4 MB at 50k rows;
   * streaming it to the response is a follow-up if exports grow.
   */
  private async buildExportStreaming(
    req: AnalyticsRequest,
    ctx: ScopeContext,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const { mkdtemp, readFile, rm } = await import('fs/promises');
    const { tmpdir } = await import('os');
    const { join } = await import('path');
    const dir = await mkdtemp(join(tmpdir(), 'pos-export-'));
    const filePath = join(dir, 'export.xlsx');
    try {
      // Pass 1: KPIs only, nothing collected.
      let gross = 0;
      let refunds = 0;
      let net = 0;
      let discountSum = 0;
      let orders = 0;
      let units = 0;
      for await (const row of this.streamReportRows(ctx)) {
        if (!row.fullyRefunded) {
          gross += row.grossTotal;
          refunds += row.refundsTotal;
          net += row.netTotal;
          discountSum += row.discount;
          orders += 1;
          units += row.quantity;
        }
      }
      const kpi = {
        gross: round2(gross),
        refunds: round2(refunds),
        net: round2(net),
        discount: round2(discountSum),
        orders,
        units,
      };

      const wb = new ExcelJS.stream.xlsx.WorkbookWriter({
        filename: filePath,
        useStyles: true,
      });
      wb.creator = 'EcoMate POS';
      // Streaming writer takes views via worksheet options only
      // (no setter — verified against exceljs-hardened 5.1.1).
      const ws = wb.addWorksheet('POS Sales', {
        views: [{ state: 'frozen', ySplit: 14 }],
      });
      ws.columns = [
        { width: 18 },
        { width: 12 },
        { width: 8 },
        { width: 18 },
        { width: 16 },
        { width: 30 },
        { width: 6 },
        { width: 16 },
        { width: 14 },
        { width: 16 },
        { width: 14 },
        { width: 12 },
      ];

      const BDT = '৳#,##0.00';
      const titleFont = { bold: true, size: 14 };
      const labelFont = { bold: true };
      const summaryFill = {
        type: 'pattern' as const,
        pattern: 'solid' as const,
        fgColor: { argb: 'FFF2F2F2' },
      };
      const headers = [
        'Order No',
        'Date',
        'Time',
        'Customer',
        'Staff',
        'Product',
        'Qty',
        'Unit Price (BDT)',
        'Discount (BDT)',
        'Line Total (BDT)',
        'Payment Method',
        'Status',
      ];
      // Deterministic layout: 4 title rows + blank + 7 summary rows
      // + blank = header at row 14 (same arithmetic as buildExport).
      const headerRowIdx = 14;
      ws.autoFilter = {
        from: { row: headerRowIdx, column: 1 },
        to: { row: headerRowIdx, column: headers.length },
      };

      const gen = dhakaWall(new Date());
      const summaryRows: Array<[string, number | string]> = [
        ['Gross sales (BDT)', kpi.gross],
        ['Refunds (BDT)', kpi.refunds],
        ['Net sales (BDT)', kpi.net],
        ['Discount (BDT)', kpi.discount],
        ['Orders counted', kpi.orders],
        ['Units sold', kpi.units],
        [
          'Avg order value (BDT)',
          kpi.orders > 0 ? round2(kpi.net / kpi.orders) : 0,
        ],
      ];
      const headRows: Array<Array<string | number>> = [
        ['POS Sales Report'],
        [`Showroom: ${ctx.showroomName}`],
        [
          `Period: ${ctx.range.from} to ${ctx.range.to} (${ctx.range.periodDays} days)`,
        ],
        [`Generated: ${gen.date} ${gen.time} (Asia/Dhaka) by ${req.userId}`],
        [],
        ...summaryRows.map(([label, value]) => [label, value]),
        [],
        headers,
      ];
      headRows.forEach((values, idx) => {
        const row = ws.addRow(values);
        const r = idx + 1;
        if (r === 1) row.getCell(1).font = titleFont;
        if (r >= 6 && r <= 12) {
          row.getCell(1).font = labelFont;
          row.getCell(1).fill = summaryFill;
          row.getCell(2).fill = summaryFill;
          if (typeof values[1] === 'number') row.getCell(2).numFmt = BDT;
        }
        if (r === headerRowIdx) {
          headers.forEach((_, i) => {
            row.getCell(i + 1).font = labelFont;
            row.getCell(i + 1).fill = summaryFill;
          });
        }
        row.commit();
      });

      // Pass 2: detail rows, committed as produced. Allocation
      // semantics identical to buildExport (cent-exact residual).
      const money = (cell: ExcelJS.Cell, v: number) => {
        cell.value = v;
        cell.numFmt = BDT;
      };
      for await (const row of this.streamReportRows(ctx)) {
        const wall = dhakaWall(row.reportingAt);
        const lineGross = row.lines.map((l) => round2(l.qty * l.unitPrice));
        const lineNet = this.allocateAcrossLines(
          lineGross,
          row.fullyRefunded ? 0 : row.netTotal,
        );
        const lineDiscount = this.allocateAcrossLines(
          lineGross,
          row.fullyRefunded ? 0 : row.discount,
        );
        row.lines.forEach((it, idx) => {
          const excelRow = ws.addRow([
            row.displayId,
            wall.date,
            wall.time,
            row.customerName,
            row.staffName,
            it.name,
            it.qty,
            it.unitPrice,
            lineDiscount[idx],
            lineNet[idx],
            row.paymentMethods.join('/'),
            row.status,
          ]);
          money(excelRow.getCell(8), it.unitPrice);
          money(excelRow.getCell(9), lineDiscount[idx]);
          money(excelRow.getCell(10), lineNet[idx]);
          excelRow.commit();
        });
      }

      const totalRow = ws.addRow([
        `TOTAL (Net Sales, ${kpi.orders} orders)`,
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        kpi.net,
        '',
        '',
      ]);
      totalRow.font = labelFont;
      totalRow.fill = summaryFill;
      money(totalRow.getCell(10), kpi.net);
      totalRow.commit();

      ws.commit();
      await wb.commit();
      const buffer = await readFile(filePath);
      const safeSlug = ctx.showroomSlug.replace(/[^A-Za-z0-9-_]+/g, '-');
      return {
        buffer,
        filename: `POS-Sales-${safeSlug}-${ctx.range.from}_${ctx.range.to}.xlsx`,
      };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
