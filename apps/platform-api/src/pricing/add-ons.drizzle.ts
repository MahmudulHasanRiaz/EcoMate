import { Prisma } from '../generated/prisma/client';
import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first read path for add-ons (pricing.reads, P2-D;
 * leads.reads pilot pattern). Pure functions on a PlatformTx — no
 * pool, no flag logic, no Prisma fallback (flag-off is the
 * rollback). Parameterized pure SQL only ($1 placeholders).
 *
 * Sites (6): list (addOn findMany + _count.subscriptions),
 * attachedTenants existence + active subscriptionAddOn rows with
 * tenant select, listAttached tenant + subscription existence and
 * subscriptionAddOn rows with full addOn. Exact Prisma shapes;
 * AddOnsService shaping (Number(price), active/state) is shared
 * verbatim on both paths. Money writes and every attach/detach/
 * convert guard read stay Prisma-pinned.
 *
 * Decimals: AddOn.price pinned ::text -> Prisma.Decimal (accounting
 * precedent). Dates: timestamp(3) wall time = UTC;
 * `(col AT TIME ZONE 'UTC')` + mapper normalisation; the
 * attachedTenants `now` binds as ISO text with Z stripped
 * (wall-time comparison, leads convention). No secret columns on
 * AddOn/SubscriptionAddOn/Tenant selects used here.
 *
 * Divergences (ordering only where Prisma left it unspecified):
 * list sortOrder ASC, createdAt ASC, id ASC; attachedTenants rows
 * startedAt ASC, id ASC (Prisma: no orderBy); listAttached
 * startedAt DESC, id DESC.
 */

export interface AddOnRow {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  price: Prisma.Decimal;
  currency: string;
  interval: string;
  intervalDays: number | null;
  features: string[];
  limits: unknown;
  isActive: boolean;
  isPublic: boolean;
  sortOrder: number;
  metering: unknown;
  createdAt: Date;
  updatedAt: Date;
}

export interface AddOnListRow extends AddOnRow {
  _count: { subscriptions: number };
}

export interface AttachedTenantRow {
  subscription: { tenant: { id: string; name: string; slug: string } };
}

export interface SubscriptionAddOnRow {
  id: string;
  subscriptionId: string;
  addOnId: string;
  startedAt: Date;
  endedAt: Date | null;
  trialGranted: boolean;
  quantity: number;
  confirmedAt: Date | null;
  priceOverride: Prisma.Decimal | null;
  intervalOverride: string | null;
  intervalDaysOverride: number | null;
  meteringOverride: unknown;
  addOn: AddOnRow;
}

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
    text,
  );
  return new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
}

function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

function addOnColumns(alias: string, prefix = ''): string {
  const c = (name: string) => `${alias}."${name}" AS "${prefix}${name}"`;
  const d = (name: string) =>
    `(${alias}."${name}" AT TIME ZONE 'UTC') AS "${prefix}${name}"`;
  return [
    c('id'),
    c('slug'),
    c('name'),
    c('description'),
    `${alias}.price::text AS "${prefix}price"`,
    c('currency'),
    c('interval'),
    c('intervalDays'),
    c('features'),
    c('limits'),
    c('isActive'),
    c('isPublic'),
    c('sortOrder'),
    c('metering'),
    d('createdAt'),
    d('updatedAt'),
  ].join(', ');
}

function mapAddOnRow(
  row: Record<string, unknown>,
  prefix = '',
): AddOnRow {
  const get = (name: string) => row[`${prefix}${name}`];
  return {
    id: get('id') as string,
    slug: get('slug') as string,
    name: get('name') as string,
    description: get('description') as string | null,
    price: new Prisma.Decimal(get('price') as string),
    currency: get('currency') as string,
    interval: get('interval') as string,
    intervalDays: get('intervalDays') as number | null,
    features: (get('features') as string[]) ?? [],
    limits: get('limits'),
    isActive: get('isActive') as boolean,
    isPublic: get('isPublic') as boolean,
    sortOrder: get('sortOrder') as number,
    metering: get('metering') ?? null,
    createdAt: toDate(get('createdAt')),
    updatedAt: toDate(get('updatedAt')),
  };
}

/** AddOnsService.list: add-ons + attached subscription count. */
export async function listAddOns(
  tx: PlatformTx,
  includeInactive: boolean,
): Promise<AddOnListRow[]> {
  const rows = await tx.query(
    `SELECT ${addOnColumns('a')}, ` +
      '(SELECT count(*)::text FROM "SubscriptionAddOn" sa ' +
      'WHERE sa."addOnId" = a.id) AS "_count_subscriptions" ' +
      'FROM "AddOn" a ' +
      (includeInactive ? '' : 'WHERE a."isActive" = true ') +
      'ORDER BY a."sortOrder" ASC, a."createdAt" ASC, a.id ASC',
    [],
  );
  return rows.map((row) => ({
    ...mapAddOnRow(row),
    _count: { subscriptions: Number(row._count_subscriptions ?? 0) },
  }));
}

/** attachedTenants existence check (full row shape, Prisma parity). */
export async function addOnById(
  tx: PlatformTx,
  id: string,
): Promise<AddOnRow | null> {
  const rows = await tx.query(
    `SELECT ${addOnColumns('a')} FROM "AddOn" a WHERE a.id = $1 LIMIT 1`,
    [id],
  );
  return rows.length > 0 ? mapAddOnRow(rows[0]) : null;
}

/** attachedTenants: currently-attached rows with tenant select. */
export async function attachedTenantRows(
  tx: PlatformTx,
  addOnId: string,
  now: Date,
): Promise<AttachedTenantRow[]> {
  const at = now.toISOString().replace('Z', '');
  const rows = await tx.query(
    'SELECT t.id AS "tenant_id", t.name AS "tenant_name", ' +
      't.slug AS "tenant_slug" ' +
      'FROM "SubscriptionAddOn" sa ' +
      'JOIN "Subscription" s ON s.id = sa."subscriptionId" ' +
      'JOIN "Tenant" t ON t.id = s."tenantId" ' +
      'WHERE sa."addOnId" = $1 AND sa."startedAt" <= $2 ' +
      'AND (sa."endedAt" IS NULL OR sa."endedAt" > $2) ' +
      'ORDER BY sa."startedAt" ASC, sa.id ASC',
    [addOnId, at],
  );
  return rows.map((row) => ({
    subscription: {
      tenant: {
        id: row.tenant_id as string,
        name: row.tenant_name as string,
        slug: row.tenant_slug as string,
      },
    },
  }));
}

/** listAttached existence checks. */
export async function tenantExists(
  tx: PlatformTx,
  tenantId: string,
): Promise<{ id: string } | null> {
  const rows = await tx.query(
    'SELECT id FROM "Tenant" WHERE id = $1 LIMIT 1',
    [tenantId],
  );
  return rows.length > 0 ? { id: rows[0].id as string } : null;
}

export async function subscriptionIdForTenant(
  tx: PlatformTx,
  tenantId: string,
): Promise<{ id: string } | null> {
  const rows = await tx.query(
    'SELECT id FROM "Subscription" WHERE "tenantId" = $1 LIMIT 1',
    [tenantId],
  );
  return rows.length > 0 ? { id: rows[0].id as string } : null;
}

/** listAttached: subscription add-on rows with full addOn, newest first. */
export async function subscriptionAddOnRows(
  tx: PlatformTx,
  subscriptionId: string,
): Promise<SubscriptionAddOnRow[]> {
  const rows = await tx.query(
    'SELECT sa.id, sa."subscriptionId", sa."addOnId", ' +
      '(sa."startedAt" AT TIME ZONE \'UTC\') AS "startedAt", ' +
      '(sa."endedAt" AT TIME ZONE \'UTC\') AS "endedAt", ' +
      'sa."trialGranted", sa.quantity, ' +
      '(sa."confirmedAt" AT TIME ZONE \'UTC\') AS "confirmedAt", ' +
      'sa."priceOverride"::text AS "priceOverride", ' +
      'sa."intervalOverride", sa."intervalDaysOverride", ' +
      'sa."meteringOverride", ' +
      `${addOnColumns('a', 'addOn_')} ` +
      'FROM "SubscriptionAddOn" sa JOIN "AddOn" a ON a.id = sa."addOnId" ' +
      'WHERE sa."subscriptionId" = $1 ' +
      'ORDER BY sa."startedAt" DESC, sa.id DESC',
    [subscriptionId],
  );
  return rows.map((row) => ({
    id: row.id as string,
    subscriptionId: row.subscriptionId as string,
    addOnId: row.addOnId as string,
    startedAt: toDate(row.startedAt),
    endedAt: toDateOrNull(row.endedAt),
    trialGranted: row.trialGranted as boolean,
    quantity: row.quantity as number,
    confirmedAt: toDateOrNull(row.confirmedAt),
    priceOverride:
      row.priceOverride === null || row.priceOverride === undefined
        ? null
        : new Prisma.Decimal(row.priceOverride as string),
    intervalOverride: (row.intervalOverride as string | null) ?? null,
    intervalDaysOverride:
      (row.intervalDaysOverride as number | null) ?? null,
    meteringOverride: row.meteringOverride ?? null,
    addOn: mapAddOnRow(row, 'addOn_'),
  }));
}
