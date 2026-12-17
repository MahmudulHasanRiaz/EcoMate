import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for accounts (packet16-E, dual-path
 * flag-off, hr-schedule pattern). Pure reads only: findAll
 * and findOne (account scalars + children scalars, the
 * Prisma include { children: true } shape — children carry
 * no nested children key, exactly as Prisma returns them)
 * and getChartOfAccounts (all account scalars; tree
 * assembly stays in the service, shared by both paths).
 *
 * Writes (packet20b, 'accounts.writes'): create/update/
 * remove, each ONE read-write withTenant tx folding the
 * Prisma path's code/parent/ancestor/journal-line/gateway-
 * mapping pre-checks into the same transaction as the
 * write (never split across pools). Account is chart-of-
 * accounts config: no money column, no secret, no stock,
 * no exactly-once surface (journal/gateway rows are only
 * counted as delete guards, never written). Guard errors
 * are the service's exact Nest exceptions/messages;
 * 23505 -> coded P2002 and 23503 -> coded P2003 (raw, as
 * Prisma surfaced them: the service has no catch for
 * either). id app-generated (Prisma uuid() client-side);
 * createdAt=updatedAt=(now() AT TIME ZONE 'UTC') on
 * insert, updatedAt bumped on update incl. empty-data
 * updates; undefined fields stripped, explicit null binds
 * NULL. Only DTO fields are written (isSystem/createdBy
 * are never mass-assignable; createdBy comes from the
 * authenticated user id argument).
 *
 * Parameterized pure SQL on tx.query (SQL-first, DEC-1):
 * $1 is the tenant id in every query (explicit
 * tenant_id = $1 defence in depth on top of withTenant
 * RLS). Children are one bounded parent-first query
 * ("parentId" = ANY($ids::text[]), never a deep join,
 * never N+1), fetched regardless of the findAll type
 * filter exactly as Prisma's include does. Column spec is
 * the Prisma scalar fields in model order (tenantId first,
 * 14 fields verified against schema.prisma — a schema
 * change to Account must update it in the same change or
 * the golden diff fails). type enum pinned ::text;
 * createdAt/updatedAt via AT TIME ZONE 'UTC' (TIMESTAMP(3)
 * wall-time-as-UTC on any host TZ). Ordering mirrors
 * Prisma (findAll code ASC; chart type ASC, code ASC —
 * ORDER BY the enum column itself, so DB enum order as on
 * the Prisma path); id ASC only orders Prisma-unspecified
 * ties, likewise children code ASC, id ASC.
 *
 * Failure contract: errors surface; no silent Prisma
 * fallback. Selection lives in AccountsService via
 * ClosureFlagsService ('accounts.reads' / 'accounts.
 * writes'); this repository is flag-agnostic. findOne
 * returns null when absent (service maps to the same
 * NotFoundException).
 */

type ColKind = 'v' | 't' | 'e';
type ColSpec = readonly [field: string, column: string, kind: ColKind];
type Row = Record<string, unknown>;
type Tx = {
  query: <T extends Row = Row>(sql: string, params?: readonly unknown[]) => Promise<T[]>;
};

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** 23505 -> P2002, 23503 -> P2003 (Prisma shapes); else raw. */
function rethrowPgAsPrisma(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505')
    throw codedError(
      'P2002',
      'Unique constraint failed (Account tenant/code)',
      err,
    );
  if (code === '23503')
    throw codedError('P2003', 'Foreign key constraint failed (Account)', err);
  throw err;
}

export interface CreateAccountInput {
  code: string;
  name: string;
  type: string;
  parentId?: string | null;
  description?: string | null;
  isActive?: boolean;
  isGroup?: boolean;
}

export type UpdateAccountInput = Partial<CreateAccountInput>;

const ACCOUNT_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['code', 'code', 'v'],
  ['name', 'name', 'v'],
  ['type', 'type', 'e'],
  ['parentId', 'parentId', 'v'],
  ['description', 'description', 'v'],
  ['isActive', 'isActive', 'v'],
  ['isGroup', 'isGroup', 'v'],
  ['isSystem', 'isSystem', 'v'],
  ['createdBy', 'createdBy', 'v'],
  ['updatedBy', 'updatedBy', 'v'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
];

function colsSql(alias: string): string {
  return ACCOUNT_SPEC.map(([field, column, kind]) => {
    const col = `${alias}."${column}"`;
    if (kind === 'e') return `${col}::text AS "${field}"`;
    if (kind === 't') return `(${col} AT TIME ZONE 'UTC') AS "${field}"`;
    return `${col} AS "${field}"`;
  }).join(', ');
}

function mapRow(row: Row): Row {
  const out: Row = {};
  for (const [field, , kind] of ACCOUNT_SPEC) {
    const value = row[field];
    if (kind === 't') {
      out[field] = value instanceof Date ? value : new Date(value as string);
    } else {
      out[field] = value ?? null;
    }
  }
  return out;
}

export class AccountsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private async withChildren(
    tx: Tx,
    tenantId: string,
    accountRows: Row[],
  ): Promise<Row[]> {
    const accounts = accountRows.map(mapRow);
    if (accounts.length === 0) return accounts;
    const childRows = await tx.query(
      `SELECT ${colsSql('a')} FROM "Account" a ` +
        `WHERE a.tenant_id = $1 AND a."parentId" = ANY($2::text[]) ` +
        `ORDER BY a.code ASC, a.id ASC`,
      [tenantId, accounts.map((a) => a.id as string)],
    );
    const byParent = new Map<string, Row[]>();
    for (const row of childRows) {
      const child = mapRow(row);
      const list = byParent.get(child.parentId as string) ?? [];
      list.push(child);
      byParent.set(child.parentId as string, list);
    }
    for (const account of accounts) {
      account.children = byParent.get(account.id as string) ?? [];
    }
    return accounts;
  }

  /** findAll (optional type filter) with children. */
  async findAll(tenantId: string, type?: string): Promise<Row[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        let where = 'a.tenant_id = $1';
        if (type) {
          params.push(type);
          // Bind with enum cast: an invalid type is a Postgres
          // error where Prisma raised a validation error (error
          // shape differs; valid values behave identically).
          where += ` AND a.type = $2::"AccountType"`;
        }
        const rows = await tx.query(
          `SELECT ${colsSql('a')} FROM "Account" a WHERE ${where} ` +
            `ORDER BY a.code ASC, a.id ASC`,
          params,
        );
        return this.withChildren(tx, tenantId, rows);
      },
      READ_OPTIONS,
    );
  }

  /** findOne with children, or null when absent. */
  async findOne(tenantId: string, id: string): Promise<Row | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${colsSql('a')} FROM "Account" a ` +
            `WHERE a.tenant_id = $1 AND a.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (rows.length === 0) return null;
        const [account] = await this.withChildren(tx, tenantId, rows);
        return account;
      },
      READ_OPTIONS,
    );
  }

  /** getChartOfAccounts source rows (scalars only). */
  async findAllForChart(tenantId: string): Promise<Row[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${colsSql('a')} FROM "Account" a ` +
            `WHERE a.tenant_id = $1 ` +
            `ORDER BY a.type ASC, a.code ASC, a.id ASC`,
          [tenantId],
        );
        return rows.map(mapRow);
      },
      READ_OPTIONS,
    );
  }

  /** Parent guards shared by create/update (exact service errors). */
  private async assertParent(
    tx: Tx,
    tenantId: string,
    parentId: string,
  ): Promise<void> {
    const parent = await tx.query(
      `SELECT a.id, a."isGroup" FROM "Account" a ` +
        `WHERE a.tenant_id = $1 AND a.id = $2 LIMIT 1`,
      [tenantId, parentId],
    );
    if (parent.length === 0)
      throw new NotFoundException(
        `Parent account with ID ${parentId} not found`,
      );
    if (!parent[0].isGroup)
      throw new BadRequestException('Parent account must be a group account');
  }

  /** create leg: code + parent pre-checks + INSERT, one tx. */
  async createAccount(
    tenantId: string,
    input: CreateAccountInput,
    userId?: string,
  ): Promise<Row> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const existing = await tx.query(
          `SELECT a.id FROM "Account" a ` +
            `WHERE a.tenant_id = $1 AND a.code = $2 LIMIT 1`,
          [tenantId, input.code],
        );
        if (existing.length > 0)
          throw new ConflictException(
            `Account with code ${input.code} already exists`,
          );
        if (input.parentId)
          await this.assertParent(tx, tenantId, input.parentId);
        try {
          const rows = await tx.query(
            `INSERT INTO "Account" AS a ` +
              `(tenant_id, id, code, name, type, "parentId", description, ` +
              `"isActive", "isGroup", "isSystem", "createdBy", "updatedBy", ` +
              `"createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, $4, $5::"AccountType", $6, $7, $8, $9, ` +
              `false, $10, NULL, ${NOW_UTC}, ${NOW_UTC}) ` +
              `RETURNING ${colsSql('a')}`,
            [
              tenantId,
              randomUUID(),
              input.code,
              input.name,
              input.type,
              input.parentId ?? null,
              input.description ?? null,
              input.isActive ?? true,
              input.isGroup ?? false,
              userId ?? null,
            ],
          );
          // Prisma include { children: true } on a fresh row: [].
          return { ...mapRow(rows[0]), children: [] };
        } catch (err) {
          rethrowPgAsPrisma(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * update leg: load (404) -> code conflict -> parent/cycle
   * guards -> UPDATE ... RETURNING + children, one tx.
   */
  async updateAccount(
    tenantId: string,
    id: string,
    input: UpdateAccountInput,
  ): Promise<Row> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT ${colsSql('a')} FROM "Account" a ` +
            `WHERE a.tenant_id = $1 AND a.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0)
          throw new NotFoundException(`Account with ID ${id} not found`);
        const account = mapRow(current[0]);
        if (input.code && input.code !== account.code) {
          const existing = await tx.query(
            `SELECT a.id FROM "Account" a ` +
              `WHERE a.tenant_id = $1 AND a.code = $2 LIMIT 1`,
            [tenantId, input.code],
          );
          if (existing.length > 0)
            throw new ConflictException(
              `Account with code ${input.code} already exists`,
            );
        }
        if (input.parentId !== undefined) {
          if (input.parentId === id)
            throw new BadRequestException('Account cannot be its own parent');
          if (input.parentId) {
            await this.assertParent(tx, tenantId, input.parentId);
            let currentId: string | null = input.parentId;
            while (currentId) {
              if (currentId === id)
                throw new BadRequestException(
                  'Cannot set parent to a descendant account (cycle detected)',
                );
              const ancestor = await tx.query(
                `SELECT a."parentId" FROM "Account" a ` +
                  `WHERE a.tenant_id = $1 AND a.id = $2 LIMIT 1`,
                [tenantId, currentId],
              );
              currentId = (ancestor[0]?.parentId as string | null) ?? null;
            }
          }
        }
        const sets: string[] = [];
        const params: unknown[] = [tenantId, id];
        const fields: Array<[keyof UpdateAccountInput, string]> = [
          ['code', 'code'],
          ['name', 'name'],
          ['type', 'type'],
          ['parentId', '"parentId"'],
          ['description', 'description'],
          ['isActive', '"isActive"'],
          ['isGroup', '"isGroup"'],
        ];
        for (const [key, column] of fields) {
          if (input[key] !== undefined) {
            params.push(input[key]);
            sets.push(
              key === 'type'
                ? `${column} = $${params.length}::"AccountType"`
                : `${column} = $${params.length}`,
            );
          }
        }
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        try {
          const rows = await tx.query(
            `UPDATE "Account" AS a SET ${sets.join(', ')} ` +
              `WHERE a.tenant_id = $1 AND a.id = $2 ` +
              `RETURNING ${colsSql('a')}`,
            params,
          );
          if (rows.length === 0)
            throw new NotFoundException(`Account with ID ${id} not found`);
          const [updated] = await this.withChildren(tx, tenantId, rows);
          return updated;
        } catch (err) {
          if (err instanceof NotFoundException) throw err;
          rethrowPgAsPrisma(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * remove leg: load (404) -> system/children/journal/gateway
   * guards (exact service order/messages; journal + gateway
   * rows counted only, never written) -> DELETE, one tx.
   * Returns the deleted row without children (Prisma delete
   * shape, no include).
   */
  async removeAccount(tenantId: string, id: string): Promise<Row> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT ${colsSql('a')} FROM "Account" a ` +
            `WHERE a.tenant_id = $1 AND a.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0)
          throw new NotFoundException(`Account with ID ${id} not found`);
        const account = mapRow(current[0]);
        if (account.isSystem)
          throw new BadRequestException(
            'System accounts cannot be deleted. Deactivate the account instead.',
          );
        const children = await tx.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM "Account" a ` +
            `WHERE a.tenant_id = $1 AND a."parentId" = $2`,
          [tenantId, id],
        );
        if (children[0].count > 0)
          throw new BadRequestException('Cannot delete account with children');
        const journal = await tx.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM "JournalEntryLine" j ` +
            `WHERE j.tenant_id = $1 AND j."accountId" = $2`,
          [tenantId, id],
        );
        if (journal[0].count > 0)
          throw new BadRequestException(
            'Account has journal entries and cannot be deleted. Deactivate it instead.',
          );
        const gateways = await tx.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM "PaymentGateway" g ` +
            `WHERE g.tenant_id = $1 AND g."accountId" = $2`,
          [tenantId, id],
        );
        if (gateways[0].count > 0)
          throw new BadRequestException(
            'Account is a gateway settlement account. Change the gateway mapping first.',
          );
        try {
          const rows = await tx.query(
            `DELETE FROM "Account" AS a ` +
              `WHERE a.tenant_id = $1 AND a.id = $2 ` +
              `RETURNING ${colsSql('a')}`,
            [tenantId, id],
          );
          if (rows.length === 0)
            throw new NotFoundException(`Account with ID ${id} not found`);
          return mapRow(rows[0]);
        } catch (err) {
          if (err instanceof NotFoundException) throw err;
          rethrowPgAsPrisma(err);
        }
      },
      WRITE_OPTIONS,
    );
  }
}
