import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { csvCell } from '../common/csv-cell';
import { InjectPlatformDatabase, PlatformDatabaseService, mintOperatorContext, type PlatformClosureKey, type PlatformPurpose, type PlatformRole } from '../database';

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
    
    // Platform P3-A dual-path (flag OFF = Prisma byte-identical).
    // Optional for direct-construction specs; Nest injects via
    // AuditQueryModule's PlatformDatabaseModule + ClosureFlagsModule.
    
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    
  ) {}

  

  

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

  

  async list(query: AuditQuery, actor?: AuditActor) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));

    const { data, total } = await this.platformDb!.withPlatform(
      this.operatorCtx(actor),
      (tx) => listAuditLogs(tx, query, page, limit),
    );
    return {
      data,
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async detail(id: string, actor?: AuditActor) {
    const row = await this.platformDb!.withPlatform(
      this.operatorCtx(actor),
      (tx) => auditLogById(tx, id),
    );
    if (!row) throw new NotFoundException('Audit entry not found');
    return row;
  }

  async exportRows(query: AuditQuery, actor?: AuditActor) {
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
