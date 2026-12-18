import { randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Packet37-D backend residue-2 secret/external (flag OFF,
 * fail-to-Prisma): 'courier-manager.secret-accounts' dual-path
 * for the masked courier credential-account CRUD that packet9/11
 * pinned as secret surface. 29 Prisma delegate sites:
 * - CourierAccountsService (15): listAccounts findMany;
 *   createAccount existing-findMany + create + clear-defaults
 *   updateMany; updateAccount findFirst + default-guard
 *   findMany + update; setDefault findFirst + clear-defaults +
 *   update; deleteAccount findFirst + default-guard findMany +
 *   Dispatch count + assignment count + delete.
 * - SteadfastCredentialSetsService (14): listSets findMany;
 *   createSet existing-findMany + create + clear-defaults;
 *   updateSet findFirst + update; deleteSet findFirst +
 *   Dispatch count + findMany + delete; setDefault findFirst +
 *   clear-defaults + update; isMultiSet findMany.
 *
 * STRICT SECRET RULE: plaintext never enters this repository
 * (services encrypt before / decrypt after, exactly as the
 * Prisma path) and ciphertext is an internal row field only —
 * service results are meta (labels, flags, fieldsPresent names)
 * and DELETE returns id only. Steadfast list/meta legs select
 * presence booleans (`"apiKeyEnc" IS NOT NULL`), never the
 * ciphertext. Nothing here logs; error messages carry no
 * credential material (23505/23503 map to coded P2002/P2003
 * with table name only). Golden sentinel asserts neither
 * plaintext nor ciphertext appears in any result or log.
 *
 * PINNED on Prisma (secret-returning / external legs, by
 * design): revealSet, resolveAuth/resolveOne, verifyWebhook,
 * webhookSecretCandidates, resolveForOrder/resolveDefault/
 * resolveForDispatchRecord + legacy CourierCredentials reads,
 * CourierTokenService token issue/cache, controller legacy
 * CourierCredentials CRUD. Those return decrypted secrets to
 * internal callers / the authorised reveal endpoint and are a
 * separate Boss-gated design, not this masked-CRUD closure.
 *
 * Whole-op tx: each write is ONE withTenant tx (Prisma path
 * already $transactions most; steadfast updateSet find+update
 * tightens to one tx, result unchanged). A per-tenant
 * pg_advisory_xact_lock serialises account writes so the
 * single-default invariant holds under concurrent
 * create/setDefault/delete (hardening vs the Prisma
 * read-then-clear race; admin-volume ops only). Guards and
 * exact Nest messages stay in the services via callbacks
 * receiving counts/rows read inside the tx; credential merge
 * (blank=keep, null=clear) likewise stays in the service
 * prepare callback — decrypt/encrypt is CPU-only, no external
 * call inside the tx.
 *
 * SQL-first: parameterized pure SQL ($1 tenant in every
 * statement, defence in depth over withTenant RLS), explicit
 * column lists, TIMESTAMP(3) AT TIME ZONE 'UTC' reads and
 * (now() AT TIME ZONE 'UTC') writes incl. clear-defaults
 * updatedAt bump (Prisma @updatedAt on updateMany), app-
 * generated ids, allowlisted SET columns only. Registry entry
 * + DRIZZLE_CLOSURE_COURIER_MANAGER_SECRET_ACCOUNTS (+_TENANTS)
 * companions are coordinator-owned at integration; the
 * ClosureKey cast goes away then. Defaults OFF.
 */

export const COURIER_SECRET_ACCOUNTS_CLOSURE =
  'courier-manager.secret-accounts' as ClosureKey;

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

type Row = Record<string, unknown>;

/** Internal row: ciphertext fields never leave the service layer. */
export interface CourierSecretAccountRow {
  tenantId: string;
  id: string;
  courier: string;
  label: string;
  enabled: boolean;
  mode: string;
  credentialsEnc: string | null;
  apiKeyEnc: string | null;
  secretKeyEnc: string | null;
  webhookSecretEnc: string | null;
  isDefault: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** Steadfast meta row: presence booleans only, no ciphertext. */
export interface SteadfastSetMetaRow {
  id: string;
  label: string;
  isDefault: boolean;
  hasApiKey: boolean;
  hasSecret: boolean;
  hasWebhook: boolean;
  createdAt: Date;
}

export interface SecretAccountCreateInput {
  courier: string;
  label: string;
  enabled: boolean;
  mode: string;
  isDefaultRequested: boolean;
  credentialsEnc: string | null;
  apiKeyEnc: string | null;
  secretKeyEnc: string | null;
  webhookSecretEnc: string | null;
}

/** Allowlisted patch; undefined = untouched, null = clear. */
export interface SecretAccountPatch {
  label?: string;
  enabled?: boolean;
  mode?: string;
  credentialsEnc?: string | null;
  apiKeyEnc?: string | null;
  secretKeyEnc?: string | null;
  webhookSecretEnc?: string | null;
}

const ROW_COLS =
  `s.tenant_id AS "tenantId", s.id, s.courier, s.label, s.enabled, ` +
  `s.mode, s."credentialsEnc", s."apiKeyEnc", s."secretKeyEnc", ` +
  `s."webhookSecretEnc", s."isDefault", ` +
  `(s."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `(s."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

const META_COLS =
  `s.id, s.label, s."isDefault", ` +
  `(s."apiKeyEnc" IS NOT NULL) AS "hasApiKey", ` +
  `(s."secretKeyEnc" IS NOT NULL) AS "hasSecret", ` +
  `(s."webhookSecretEnc" IS NOT NULL) AS "hasWebhook", ` +
  `(s."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`;

const toDate = (v: unknown): Date =>
  v instanceof Date ? v : new Date(v as string);

function mapRow(r: Row): CourierSecretAccountRow {
  return {
    tenantId: r.tenantId as string,
    id: r.id as string,
    courier: r.courier as string,
    label: r.label as string,
    enabled: r.enabled as boolean,
    mode: r.mode as string,
    credentialsEnc: (r.credentialsEnc as string | null) ?? null,
    apiKeyEnc: (r.apiKeyEnc as string | null) ?? null,
    secretKeyEnc: (r.secretKeyEnc as string | null) ?? null,
    webhookSecretEnc: (r.webhookSecretEnc as string | null) ?? null,
    isDefault: r.isDefault as boolean,
    createdAt: toDate(r.createdAt),
    updatedAt: toDate(r.updatedAt),
  };
}

function mapMeta(r: Row): SteadfastSetMetaRow {
  return {
    id: r.id as string,
    label: r.label as string,
    isDefault: r.isDefault as boolean,
    hasApiKey: r.hasApiKey === true,
    hasSecret: r.hasSecret === true,
    hasWebhook: r.hasWebhook === true,
    createdAt: toDate(r.createdAt),
  };
}

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** 23505 -> P2002, 23503 -> P2003; message carries no secret material. */
function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505')
    throw codedError(
      'P2002',
      'Unique constraint failed (CourierCredentialSet tenant/courier/label)',
      err,
    );
  if (code === '23503')
    throw codedError(
      'P2003',
      'Foreign key constraint failed (CourierCredentialSet)',
      err,
    );
  throw err;
}

export function selectCourierSecretAccounts(
  repository: CourierSecretAccountsDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: CourierSecretAccountsDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (no tenant to scope withTenant to).
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(COURIER_SECRET_ACCOUNTS_CLOSURE, tenantId))
    return null;
  if (!repository)
    throw new Error(
      'Closure "courier-manager.secret-accounts" is enabled but ' +
        'DatabaseService is not wired into CourierManagerModule; ' +
        'refusing to silently fall back to Prisma',
    );
  return { repository, tenantId: requireTenantId() };
}

export class CourierSecretAccountsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private write<T>(tenantId: string, fn: (tx: any) => Promise<T>): Promise<T> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await tx.query(
          `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
          [`courier-secret-accounts:${tenantId}`],
        );
        return fn(tx);
      },
      WRITE_OPTIONS,
    );
  }

  private async clearOtherDefaults(
    tx: any,
    tenantId: string,
    courier: string,
    keepId: string,
  ): Promise<void> {
    await tx.query(
      `UPDATE "CourierCredentialSet" AS s SET "isDefault" = false, ` +
        `"updatedAt" = ${NOW_UTC} ` +
        `WHERE s.tenant_id = $1 AND s.courier = $2 ` +
        `AND s."isDefault" = true AND s.id <> $3`,
      [tenantId, courier, keepId],
    );
  }

  private async countByCourier(
    tx: any,
    tenantId: string,
    courier: string,
  ): Promise<number> {
    const rows = await tx.query(
      `SELECT count(*)::int AS n FROM "CourierCredentialSet" s ` +
        `WHERE s.tenant_id = $1 AND s.courier = $2`,
      [tenantId, courier],
    );
    return rows[0].n as number;
  }

  private async rowById(
    tx: any,
    tenantId: string,
    id: string,
  ): Promise<CourierSecretAccountRow | null> {
    const rows = await tx.query(
      `SELECT ${ROW_COLS} FROM "CourierCredentialSet" s ` +
        `WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1`,
      [tenantId, id],
    );
    return rows.length ? mapRow(rows[0]) : null;
  }

  /** listAccounts leg (internal rows; service maps to meta only). */
  async listAccounts(
    tenantId: string,
    courier?: string,
  ): Promise<CourierSecretAccountRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        let where = 's.tenant_id = $1';
        if (courier) {
          params.push(courier);
          where += ` AND s.courier = $2`;
        }
        const rows = await tx.query(
          `SELECT ${ROW_COLS} FROM "CourierCredentialSet" s ` +
            `WHERE ${where} ORDER BY s.courier ASC, s."isDefault" DESC, ` +
            `s."createdAt" ASC, s.id ASC`,
          params,
        );
        return rows.map(mapRow);
      },
      READ_OPTIONS,
    );
  }

  /** listSets leg: presence booleans only, ciphertext never selected. */
  async listSteadfastSets(tenantId: string): Promise<SteadfastSetMetaRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${META_COLS} FROM "CourierCredentialSet" s ` +
            `WHERE s.tenant_id = $1 AND s.courier = 'steadfast' ` +
            `ORDER BY s."isDefault" DESC, s."createdAt" ASC, s.id ASC`,
          [tenantId],
        );
        return rows.map(mapMeta);
      },
      READ_OPTIONS,
    );
  }

  /** isMultiSet leg: count only. */
  async countSteadfastSets(tenantId: string): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => this.countByCourier(tx, tenantId, 'steadfast'),
      READ_OPTIONS,
    );
  }

  /**
   * create leg (both services): existing count -> service guard
   * callback -> INSERT -> clear other defaults when default.
   * First account for a courier is default automatically.
   */
  async createAccount(
    tenantId: string,
    input: SecretAccountCreateInput,
    assertCanAdd: (existingCount: number) => void,
  ): Promise<CourierSecretAccountRow> {
    return this.write(tenantId, async (tx) => {
      const existing = await this.countByCourier(tx, tenantId, input.courier);
      assertCanAdd(existing);
      const makeDefault = input.isDefaultRequested || existing === 0;
      try {
        const rows = await tx.query(
          `INSERT INTO "CourierCredentialSet" AS s ` +
            `(tenant_id, id, courier, label, enabled, mode, ` +
            `"credentialsEnc", "apiKeyEnc", "secretKeyEnc", ` +
            `"webhookSecretEnc", "isDefault", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, ` +
            `${NOW_UTC}, ${NOW_UTC}) RETURNING ${ROW_COLS}`,
          [
            tenantId,
            randomUUID(),
            input.courier,
            input.label,
            input.enabled,
            input.mode,
            input.credentialsEnc,
            input.apiKeyEnc,
            input.secretKeyEnc,
            input.webhookSecretEnc,
            makeDefault,
          ],
        );
        const row = mapRow(rows[0]);
        if (makeDefault)
          await this.clearOtherDefaults(tx, tenantId, input.courier, row.id);
        return row;
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }

  /**
   * update leg (both services): row read -> service prepare
   * callback (guards + credential merge, exact messages) ->
   * allowlisted UPDATE. Empty patch still bumps updatedAt,
   * as Prisma update with empty data does.
   */
  async updateAccount(
    tenantId: string,
    id: string,
    notFoundMessage: string,
    prepare: (
      row: CourierSecretAccountRow,
      courierCount: number,
    ) => SecretAccountPatch,
  ): Promise<CourierSecretAccountRow> {
    return this.write(tenantId, async (tx) => {
      const row = await this.rowById(tx, tenantId, id);
      if (!row) throw new NotFoundException(notFoundMessage);
      const courierCount = await this.countByCourier(tx, tenantId, row.courier);
      const patch = prepare(row, courierCount);
      const fields: Array<[keyof SecretAccountPatch, string]> = [
        ['label', 'label'],
        ['enabled', 'enabled'],
        ['mode', 'mode'],
        ['credentialsEnc', '"credentialsEnc"'],
        ['apiKeyEnc', '"apiKeyEnc"'],
        ['secretKeyEnc', '"secretKeyEnc"'],
        ['webhookSecretEnc', '"webhookSecretEnc"'],
      ];
      const sets: string[] = [];
      const params: unknown[] = [tenantId, id];
      for (const [key, column] of fields) {
        if (patch[key] !== undefined) {
          params.push(patch[key]);
          sets.push(`${column} = $${params.length}`);
        }
      }
      sets.push(`"updatedAt" = ${NOW_UTC}`);
      try {
        const rows = await tx.query(
          `UPDATE "CourierCredentialSet" AS s SET ${sets.join(', ')} ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 RETURNING ${ROW_COLS}`,
          params,
        );
        if (!rows.length) throw new NotFoundException(notFoundMessage);
        return mapRow(rows[0]);
      } catch (err) {
        if (err instanceof NotFoundException) throw err;
        rethrowMapped(err);
      }
    });
  }

  /**
   * setDefault leg (both services): row read -> service guard
   * callback -> clear other defaults -> set default, one tx.
   */
  async setDefault(
    tenantId: string,
    id: string,
    notFoundMessage: string,
    assertCanSetDefault: (row: CourierSecretAccountRow) => void,
  ): Promise<CourierSecretAccountRow> {
    return this.write(tenantId, async (tx) => {
      const row = await this.rowById(tx, tenantId, id);
      if (!row) throw new NotFoundException(notFoundMessage);
      assertCanSetDefault(row);
      await this.clearOtherDefaults(tx, tenantId, row.courier, id);
      const rows = await tx.query(
        `UPDATE "CourierCredentialSet" AS s SET "isDefault" = true, ` +
          `"updatedAt" = ${NOW_UTC} ` +
          `WHERE s.tenant_id = $1 AND s.id = $2 RETURNING ${ROW_COLS}`,
        [tenantId, id],
      );
      if (!rows.length) throw new NotFoundException(notFoundMessage);
      return mapRow(rows[0]);
    });
  }

  /**
   * delete leg (both services): row read + counts (courier
   * accounts, Dispatch refs, assignment refs) -> service guard
   * callback (exact messages, Prisma check order) -> DELETE
   * RETURNING id only.
   */
  async deleteAccount(
    tenantId: string,
    id: string,
    notFoundMessage: string,
    assertCanDelete: (
      row: CourierSecretAccountRow,
      counts: {
        courierCount: number;
        dispatchCount: number;
        assignmentCount: number;
      },
    ) => void,
  ): Promise<{ deleted: boolean }> {
    return this.write(tenantId, async (tx) => {
      const row = await this.rowById(tx, tenantId, id);
      if (!row) throw new NotFoundException(notFoundMessage);
      const courierCount = await this.countByCourier(tx, tenantId, row.courier);
      const dispatchRows = await tx.query(
        `SELECT count(*)::int AS n FROM "Dispatch" d ` +
          `WHERE d.tenant_id = $1 AND d."credentialSetId" = $2`,
        [tenantId, id],
      );
      const assignmentRows = await tx.query(
        `SELECT count(*)::int AS n FROM "CourierChannelAssignment" a ` +
          `WHERE a.tenant_id = $1 AND a."accountId" = $2`,
        [tenantId, id],
      );
      assertCanDelete(row, {
        courierCount,
        dispatchCount: dispatchRows[0].n as number,
        assignmentCount: assignmentRows[0].n as number,
      });
      const rows = await tx.query(
        `DELETE FROM "CourierCredentialSet" AS s ` +
          `WHERE s.tenant_id = $1 AND s.id = $2 RETURNING s.id`,
        [tenantId, id],
      );
      if (!rows.length) throw new NotFoundException(notFoundMessage);
      return { deleted: true };
    });
  }
}
