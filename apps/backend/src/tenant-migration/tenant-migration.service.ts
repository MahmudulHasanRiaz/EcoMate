import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { requireTenant } from '../tenancy/tenant-context';
import {
  defaultReconnectChecklist,
  extendExpiry,
  isValidValidityHours,
  issueLinkToken,
  linkExpiresAt,
  hashLinkSecret,
  linkSecretMatches,
  parseLinkToken,
  MIGRATION_LINK_VALIDITY_HOURS,
  type MigrationDirection,
  type MigrationMode,
  type MigrationTransport,
} from './migration-protocol';

/**
 * Store migration (Single <-> Multi), phase 1: job + secured link
 * lifecycle. The data-plane (full copy -> delta -> cutover, .ecomate
 * file) implements the protocol in migration-protocol.ts /
 * migration-package.ts; until that packet lands, jobs honestly stay in
 * created/link_issued/claimed and no transfer is faked.
 *
 * Safety rules (Boss, 2026-12-21):
 * - feature `store_migration` default locked in ALL plans; per-
 *   subscription unlock/override only (controller feature gate).
 * - only the tenant Super Admin runs it (controller role gate).
 * - link code is single-use, revocable, selectable validity
 *   (1/6/12/24/72h), extendable mid-transfer; only its sha256 is stored.
 * - source is never mutated by issuing/claiming a link.
 */
@Injectable()
export class TenantMigrationService {
  private readonly logger = new Logger(TenantMigrationService.name);

  constructor(
    @Optional()
    @Inject(DATABASE_SERVICE)
    private readonly database?: DatabaseService,
  ) {}

  private db(): DatabaseService {
    if (!this.database) {
      throw new BadRequestException('Migration storage is not configured');
    }
    return this.database;
  }

  async list() {
    const { tenantId } = requireTenant();
    const rows = await this.db().withTenant(tenantId, (tx) =>
      tx.query(
        `SELECT id, direction, mode, transport, phase, progress,
                "snapshotBackupId", "errorMessage", "createdBy",
                "createdAt", "updatedAt", "completedAt"
           FROM "TenantMigrationJob"
          ORDER BY "createdAt" DESC
          LIMIT 50`,
      ),
    );
    return { items: rows };
  }

  async create(
    dto: {
      direction: MigrationDirection;
      mode?: MigrationMode;
      transport?: MigrationTransport;
      validityHours?: number;
    },
    user: any,
  ) {
    const { tenantId } = requireTenant();
    const validityHours = dto.validityHours ?? 12;
    if (!isValidValidityHours(validityHours)) {
      throw new BadRequestException(
        `validityHours must be one of ${MIGRATION_LINK_VALIDITY_HOURS.join(', ')}`,
      );
    }
    const jobId = randomUUID();
    const linkId = randomUUID();
    const { token, secretHash } = issueLinkToken();
    const expiresAt = linkExpiresAt(new Date(), validityHours);
    await this.db().withTenant(tenantId, async (tx) => {
      await tx.query(
        `INSERT INTO "TenantMigrationJob"
           (id, direction, mode, transport, phase, "reconnectChecklist", "createdBy")
         VALUES ($1, $2, $3, $4, 'link_issued', $5::jsonb, $6)`,
        [
          jobId,
          dto.direction,
          dto.mode ?? 'replace',
          dto.transport ?? 'online',
          JSON.stringify(defaultReconnectChecklist()),
          user?.id ?? null,
        ],
      );
      await tx.query(
        `INSERT INTO "TenantMigrationLink"
           (id, "jobId", "secretHash", "validityHours", "expiresAt", "createdBy")
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [linkId, jobId, secretHash, validityHours, expiresAt, user?.id ?? null],
      );
    });
    this.logger.log(
      `migration link issued tenant=${tenantId} job=${jobId} direction=${dto.direction}`,
    );
    // The raw token is returned exactly once; only its hash is stored.
    return { jobId, linkId, token, expiresAt, validityHours };
  }

  async extendLink(linkId: string, validityHours: number) {
    const { tenantId } = requireTenant();
    if (!isValidValidityHours(validityHours)) {
      throw new BadRequestException(
        `validityHours must be one of ${MIGRATION_LINK_VALIDITY_HOURS.join(', ')}`,
      );
    }
    return this.db().withTenant(tenantId, async (tx) => {
      const rows: any[] = await tx.query(
        `SELECT "expiresAt", "revokedAt" FROM "TenantMigrationLink" WHERE id = $1`,
        [linkId],
      );
      if (!rows[0]) throw new NotFoundException('Migration link not found');
      if (rows[0].revokedAt) {
        throw new BadRequestException('Migration link is revoked');
      }
      const expiresAt = extendExpiry(
        new Date(rows[0].expiresAt),
        new Date(),
        validityHours,
      );
      await tx.query(
        `UPDATE "TenantMigrationLink"
            SET "expiresAt" = $2, "validityHours" = $3, "updatedAt" = CURRENT_TIMESTAMP
          WHERE id = $1`,
        [linkId, expiresAt, validityHours],
      );
      return { linkId, expiresAt };
    });
  }

  async revokeLink(linkId: string) {
    const { tenantId } = requireTenant();
    return this.db().withTenant(tenantId, async (tx) => {
      const rows: any[] = await tx.query(
        `UPDATE "TenantMigrationLink"
            SET "revokedAt" = CURRENT_TIMESTAMP, "updatedAt" = CURRENT_TIMESTAMP
          WHERE id = $1 AND "revokedAt" IS NULL
          RETURNING "jobId"`,
        [linkId],
      );
      if (!rows[0]) throw new NotFoundException('Migration link not found');
      await tx.query(
        `UPDATE "TenantMigrationJob"
            SET phase = 'revoked', "updatedAt" = CURRENT_TIMESTAMP
          WHERE id = $1 AND phase IN ('created', 'link_issued')`,
        [rows[0].jobId],
      );
      return { linkId, revoked: true };
    });
  }

  /**
   * Claim a link (target side). Single-use: the UPDATE only succeeds
   * while claimedAt IS NULL, so a replayed code can never re-claim.
   * Runs in the issuing tenant's context (the link row is RLS-scoped).
   */
  async claim(token: string) {
    const { tenantId } = requireTenant();
    const parsed = parseLinkToken(token);
    if (!parsed) throw new BadRequestException('Invalid migration code');
    return this.db().withTenant(tenantId, async (tx) => {
      const rows: any[] = await tx.query(
        `SELECT id, "jobId", "secretHash", "expiresAt", "claimedAt", "revokedAt"
           FROM "TenantMigrationLink" WHERE "secretHash" = $1`,
        [hashLinkSecret(parsed.secret)],
      );
      const link = rows[0];
      if (!link || !linkSecretMatches(parsed.secret, link.secretHash)) {
        throw new BadRequestException('Invalid migration code');
      }
      if (link.revokedAt) {
        throw new BadRequestException('Migration link is revoked');
      }
      if (new Date(link.expiresAt) <= new Date()) {
        throw new BadRequestException('Migration link has expired');
      }
      const claimed: any[] = await tx.query(
        `UPDATE "TenantMigrationLink"
            SET "claimedAt" = CURRENT_TIMESTAMP, "updatedAt" = CURRENT_TIMESTAMP
          WHERE id = $1 AND "claimedAt" IS NULL
          RETURNING "jobId"`,
        [link.id],
      );
      if (!claimed[0]) {
        throw new BadRequestException('Migration link was already used');
      }
      await tx.query(
        `UPDATE "TenantMigrationJob"
            SET phase = 'claimed', "updatedAt" = CURRENT_TIMESTAMP
          WHERE id = $1`,
        [link.jobId],
      );
      this.logger.log(
        `migration link claimed tenant=${tenantId} job=${link.jobId}`,
      );
      return { jobId: link.jobId, phase: 'claimed' };
    });
  }
}
