import { Injectable, Logger, Optional } from '@nestjs/common';
import * as database from '../database';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PLATFORM_CLOSURE_REGISTRY,
  PLATFORM_PURPOSES,
  PLATFORM_PURPOSE_SYSTEM_JOBS,
  PlatformDatabaseService,
  mintSystemContext,
  type MintSystemContextInput,
  type PlatformClosureKey,
  type PlatformPurpose,
} from '../database';
import { PlatformPrismaService } from '../prisma/prisma.service';

export interface AuditRecordInput {
  actorId?: string | null;
  tenantId?: string | null;
  action: string;
  entity: string;
  entityId?: string | null;
  before?: unknown;
  after?: unknown;
  ip?: string | null;
  userAgent?: string | null;
}

/**
 * Packet33-C: standalone audit writer dual-path.
 *
 * Converted write closures do NOT use this service: they pass an
 * audit descriptor to withPlatform and the facade inserts the
 * row in-tx, fail-closed (D1) — never both. This writer covers
 * the remaining legs: Prisma-fallback mutations (flag OFF) and
 * post-external-call audit rows (tenant-media proxy,
 * impersonation, owner reset, export…), where the external
 * mutation already happened and a fail-closed audit would be
 * worse than today's fail-open record. That contract is
 * preserved on both paths: record() never throws.
 *
 * SQL path (proposed closure 'audit.writes', purpose
 * 'audit.write', exact system job 'audit-record'): the facade
 * descriptor IS the row, inserted in its own tx. Attribution
 * parity needs the descriptor.actorId override (PLATFORM +
 * actorId) outside the secret purposes, so the path engages
 * only when ALL of these are registered (shared files,
 * coordinator-owned — propose, never edit here):
 *   1. closure 'audit.writes' in the registry + flag ON,
 *   2. purpose 'audit.write' (roles [], system jobs exactly
 *      ['audit-record'], default/class 'write'),
 *   3. an exported PLATFORM_AUDIT_ACTOR_OVERRIDE_PURPOSES set
 *      containing 'audit.write', honoured by the facade's
 *      assertAuditActorOverride for system identity.
 * Until then every record stays Prisma byte-identical
 * (fail-to-Prisma, never a mint/override throw). A non-UUID
 * actorId (e.g. a job name) also stays Prisma: today it
 * FK-fails fail-open, and the facade override rightly rejects
 * it. Records carrying ip/userAgent (packet35-D): ip/UA ride the
 * minted context, not the descriptor — the facade already binds
 * ctx.ip/ctx.userAgent into the AuditLog insert
 * (database.service #insertAudit). MintSystemContextInput does
 * not declare ip/userAgent yet (shared context.ts; coordinator
 * to add the two fields and drop the cast below), but mint()
 * forwards them today, and record() VERIFIES the minted ctx
 * carries them before engaging: if forwarding ever regresses,
 * ip/UA records fall back to Prisma instead of silently losing
 * audit data. actorId absent
 * records SYSTEM + NULL on the SQL path (Prisma: PLATFORM +
 * NULL — stated divergence).
 *
 * Secrets: before/after are bound as jsonb params only, never
 * logged; the failure log carries action/entity + error
 * name/code only (pg/Prisma messages can embed bound values).
 */
const AUDIT_WRITES_CLOSURE = 'audit.writes' as PlatformClosureKey;
const AUDIT_WRITE_PURPOSE = 'audit.write' as PlatformPurpose;
const AUDIT_RECORD_JOB = 'audit-record';
const ACTOR_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(
    private readonly prisma: PlatformPrismaService,
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  private sqlEnabled(input: AuditRecordInput): boolean {
    if (input.actorId != null && !ACTOR_UUID_RE.test(input.actorId)) {
      return false;
    }
    const overridePurposes = (
      database as unknown as {
        PLATFORM_AUDIT_ACTOR_OVERRIDE_PURPOSES?: ReadonlySet<string>;
      }
    ).PLATFORM_AUDIT_ACTOR_OVERRIDE_PURPOSES;
    return !!(
      this.platformDb &&
      this.closureFlags &&
      AUDIT_WRITES_CLOSURE in PLATFORM_CLOSURE_REGISTRY &&
      this.closureFlags.isEnabled(AUDIT_WRITES_CLOSURE) &&
      (PLATFORM_PURPOSES as readonly string[]).includes(AUDIT_WRITE_PURPOSE) &&
      (
        PLATFORM_PURPOSE_SYSTEM_JOBS[AUDIT_WRITE_PURPOSE] as
          | readonly string[]
          | undefined
      )?.includes(AUDIT_RECORD_JOB) &&
      overridePurposes?.has(AUDIT_WRITE_PURPOSE)
    );
  }

  async record(input: AuditRecordInput): Promise<void> {
    try {
      const ctx = this.sqlEnabled(input)
        ? mintSystemContext({
            job: AUDIT_RECORD_JOB,
            purpose: AUDIT_WRITE_PURPOSE,
            operationClass: 'write',
            tenantIds: input.tenantId ? [input.tenantId] : undefined,
            // Packet35-D: see header — cast until MintSystemContextInput
            // declares ip/userAgent (coordinator shared edit).
            ip: input.ip ?? undefined,
            userAgent: input.userAgent ?? undefined,
          })
        : null;
      // Engage only if the minted ctx provably carries ip/UA
      // (facade binds ctx.ip/ctx.userAgent); else Prisma parity.
      if (
        ctx &&
        (ctx.ip ?? null) === (input.ip ?? null) &&
        (ctx.userAgent ?? null) === (input.userAgent ?? null)
      ) {
        await this.platformDb!.withPlatform(
          ctx,
          async () => undefined,
          {
            audit: {
              // Gated override (see header): PLATFORM + actorId
              // parity with the Prisma writer.
              ...(input.actorId ? { actorId: input.actorId } : {}),
              action: input.action,
              entity: input.entity,
              entityId: input.entityId ?? null,
              tenantId: input.tenantId ?? null,
              // null -> undefined so the column stays SQL NULL
              // (Prisma Json null), not jsonb 'null'.
              before: input.before ?? undefined,
              after: input.after ?? undefined,
              // ip/userAgent ride ctx (packet35-D), never descriptor.
            },
          },
        );
        return;
      }
      await this.prisma.auditLog.create({
        data: {
          actorType: 'PLATFORM',
          actorId: input.actorId ?? null,
          tenantId: input.tenantId ?? null,
          action: input.action,
          entity: input.entity,
          entityId: input.entityId ?? null,
          before: (input.before ?? undefined) as any,
          after: (input.after ?? undefined) as any,
          ip: input.ip ?? null,
          userAgent: input.userAgent ?? null,
        },
      });
    } catch (err) {
      // Auditing must never hide the primary operation's result. The
      // mutation itself already succeeded. Log name/code only —
      // error messages can embed bound before/after values.
      const code = (err as { code?: unknown })?.code;
      this.logger.error(
        `Failed to write audit log ${input.action} ${input.entity}: ` +
          `${err instanceof Error ? err.name : 'unknown error'}` +
          `${typeof code === 'string' ? ` (${code})` : ''}`,
      );
    }
  }
}
