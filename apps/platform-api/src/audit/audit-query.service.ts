import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { csvCell } from '../common/csv-cell';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PlatformDatabaseService,
  mintOperatorContext,
  type PlatformClosureKey,
  type PlatformPurpose,
  type PlatformRole,
} from '../database';
import { PlatformPrismaService } from '../prisma/prisma.service';
import { auditLogById, exportAuditRows, listAuditLogs } from './audit.drizzle';

/** Authenticated operator identity for dual-path context minting. */
export interface AuditActor {
  id: string;
  role: string;
}

// Coordinator integration (P3): register 'audit.reads' in
// closure-flags.registry.ts and 'audit.read' in PLATFORM_PURPOSES /
// PLATFORM_PURPOSE_ROLES (PLATFORM_READ_ROLES — list/detail are
// READ_ROLES-guarded) / PLATFORM_PURPOSE_DEFAULT_OPERATION_CLASS,
// plus PLATFORM_DRIZZLE_CLOSURE_AUDIT_READS env pass-throughs.
// Casts drop once registered; until then the flag cannot enable.
const AUDIT_READS = 'audit.reads' as PlatformClosureKey;
const AUDIT_READ_PURPOSE = 'audit.read' as PlatformPurpose;

// Platform P10-D exportRows dual-path (flag OFF = Prisma
// byte-identical). Registered at P10 integration: closure
// 'audit.export' + env pass-throughs OFF, purpose 'audit.export'
// (operator roles SUPERADMIN/BILLING — the export controller
// guard; default operationClass 'read', allowlist
// ['read', 'write'] so the audited export overrides to 'write',
// leads.export precedent). DEC-27 soak before flag ON.
const AUDIT_EXPORT_CLOSURE = 'audit.export' as const;
const AUDIT_EXPORT_PURPOSE = 'audit.export' as const;

// Re-exported for existing importers; the guard lives in common/csv-cell.
export { csvCell };

export interface AuditQuery {
  page?: string;
  limit?: string;
  actorId?: string;
  tenantId?: string;
  action?: string;
  entity?: string;
  entityId?: string;
  from?: string;
  to?: string;
  search?: string;
}

/** Hard cap on export rows — the payload carries `truncated` past it. */
export const AUDIT_EXPORT_ROW_CAP = 5000;

const actorSelect = {
  id: true,
  email: true,
  name: true,
} as const;

const tenantSelect = {
  id: true,
  slug: true,
  name: true,
} as const;

@Injectable()
export class AuditQueryService {
  constructor(
    private readonly prisma: PlatformPrismaService,
    // Platform P3-A dual-path (flag OFF = Prisma byte-identical).
    // Optional for direct-construction specs; Nest injects via
    // AuditQueryModule's PlatformDatabaseModule + ClosureFlagsModule.
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  private readsEnabled(): boolean {
    return !!(
      this.platformDb && this.closureFlags?.isEnabled(AUDIT_READS)
    );
  }

  private exportEnabled(): boolean {
    if (!this.platformDb || !this.closureFlags) return false;
    const known = this.closureFlags
      .snapshot()
      .some((state) => state.key === (AUDIT_EXPORT_CLOSURE as string));
    return known && this.closureFlags.isEnabled(AUDIT_EXPORT_CLOSURE);
  }

  private operatorCtx(actor: AuditActor | undefined) {
    if (!actor?.id || !actor?.role) {
      throw new BadRequestException(
        'Operator identity is required for this read',
      );
    }
    return mintOperatorContext({
      operatorId: actor.id,
      role: actor.role as PlatformRole,
      purpose: AUDIT_READ_PURPOSE,
      operationClass: 'read',
    });
  }

  private buildWhere(query: AuditQuery): any {
    const where: any = {};
    if (query.actorId) where.actorId = query.actorId;
    if (query.tenantId) where.tenantId = query.tenantId;
    if (query.entity) where.entity = query.entity;
    if (query.entityId) where.entityId = query.entityId;
    if (query.action) {
      where.action = { contains: query.action, mode: 'insensitive' };
    }
    if (query.from || query.to) {
      const createdAt: any = {};
      if (query.from) {
        const from = new Date(query.from);
        if (!Number.isNaN(from.getTime())) createdAt.gte = from;
      }
      if (query.to) {
        const to = new Date(query.to);
        if (!Number.isNaN(to.getTime())) createdAt.lte = to;
      }
      if (Object.keys(createdAt).length > 0) where.createdAt = createdAt;
    }
    const search = query.search?.trim();
    if (search) {
      where.OR = [
        { action: { contains: search, mode: 'insensitive' } },
        { entity: { contains: search, mode: 'insensitive' } },
      ];
    }
    return where;
  }

  async list(query: AuditQuery, actor?: AuditActor) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));

    if (this.readsEnabled()) {
      const { data, total } = await this.platformDb!.withPlatform(
        this.operatorCtx(actor),
        (tx) => listAuditLogs(tx, query, page, limit),
      );
      return {
        data,
        meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
      };
    }

    const where = this.buildWhere(query);

    // List rows omit the before/after JSON payloads (detail/export
    // still return them); count runs beside the page, not in a tx.
    const [data, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          actorType: true,
          actorId: true,
          tenantId: true,
          action: true,
          entity: true,
          entityId: true,
          ip: true,
          userAgent: true,
          createdAt: true,
          actor: { select: actorSelect },
          tenant: { select: tenantSelect },
        },
      }),
      this.prisma.auditLog.count({ where }),
    ]);

    return {
      data,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async detail(id: string, actor?: AuditActor) {
    if (this.readsEnabled()) {
      const row = await this.platformDb!.withPlatform(
        this.operatorCtx(actor),
        (tx) => auditLogById(tx, id),
      );
      if (!row) throw new NotFoundException('Audit entry not found');
      return row;
    }
    const row = await this.prisma.auditLog.findUnique({
      where: { id },
      include: { actor: { select: actorSelect }, tenant: { select: tenantSelect } },
    });
    if (!row) throw new NotFoundException('Audit entry not found');
    return row;
  }

  async exportRows(query: AuditQuery, actor?: AuditActor) {
    if (this.exportEnabled()) {
      // D1: audited fail-closed export (design §4) — the
      // audit.export row lands in the same write tx; a failed
      // audit insert rolls the export back. Prisma exported
      // unaudited (audit-count gain, Boss call at flip).
      // Operator identity required (fail closed, leads pattern).
      if (!actor?.id || !actor?.role) {
        throw new BadRequestException(
          'Operator identity is required for this read',
        );
      }
      return this.platformDb!.withPlatform(
        mintOperatorContext({
          operatorId: actor.id,
          role: actor.role as PlatformRole,
          purpose: AUDIT_EXPORT_PURPOSE,
          operationClass: 'write',
        }),
        (tx) => exportAuditRows(tx, query, AUDIT_EXPORT_ROW_CAP),
        {
          audit: (r: { rows: unknown[]; truncated: boolean }) => ({
            action: 'audit.export',
            entity: 'AuditLog',
            entityId: 'export',
            after: {
              rows: r.rows.length,
              truncated: r.truncated,
              actorId: query.actorId ?? null,
              tenantId: query.tenantId ?? null,
              entity: query.entity ?? null,
              entityId: query.entityId ?? null,
              action: query.action ?? null,
              from: query.from ?? null,
              to: query.to ?? null,
              search: query.search ?? null,
            },
          }),
        },
      );
    }
    const where = this.buildWhere(query);
    const rows = await this.prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: AUDIT_EXPORT_ROW_CAP + 1,
      include: { actor: { select: actorSelect }, tenant: { select: tenantSelect } },
    });
    const truncated = rows.length > AUDIT_EXPORT_ROW_CAP;
    return { rows: truncated ? rows.slice(0, AUDIT_EXPORT_ROW_CAP) : rows, truncated };
  }

  toCsv(rows: any[]): string {
    const header = [
      'id',
      'createdAt',
      'actorType',
      'actorId',
      'actorEmail',
      'actorName',
      'tenantId',
      'tenantSlug',
      'action',
      'entity',
      'entityId',
      'ip',
      'userAgent',
      'before',
      'after',
    ];
    const lines = [header.join(',')];
    for (const row of rows) {
      lines.push(
        [
          row.id,
          row.createdAt instanceof Date
            ? row.createdAt.toISOString()
            : row.createdAt,
          row.actorType,
          row.actorId,
          row.actor?.email,
          row.actor?.name,
          row.tenantId,
          row.tenant?.slug,
          row.action,
          row.entity,
          row.entityId,
          row.ip,
          row.userAgent,
          row.before,
          row.after,
        ]
          .map(csvCell)
          .join(','),
      );
    }
    return lines.join('\n') + '\n';
  }
}
