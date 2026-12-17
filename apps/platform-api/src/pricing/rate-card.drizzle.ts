import { Prisma } from '../generated/prisma/client';
import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first read path for rate cards (pricing.reads, P2-D;
 * leads.reads pilot pattern). Pure functions on a PlatformTx — no
 * pool, no flag logic, no Prisma fallback (flag-off is the
 * rollback). Parameterized pure SQL only ($1 placeholders).
 *
 * Sites (3): getLatest (latest ACTIVE/SCHEDULED by effectiveFrom),
 * getEffective (ACTIVE in force at `at`, highest version),
 * listHistory (all versions desc) — each card + entries include,
 * assembled from a parent query + one bounded entries batch on the
 * same tx (never join-pagination). Exact Prisma shapes;
 * RateCardService.toNumbers shaping is shared verbatim. Create /
 * publish / activateDue guard reads and money writes stay pinned.
 *
 * Decimals: entry money/rate columns pinned ::text ->
 * Prisma.Decimal (accounting precedent); toNumbers then applies
 * toNumber() exactly as on the Prisma path. Dates: timestamp(3)
 * wall time = UTC; `(col AT TIME ZONE 'UTC')` + mapper
 * normalisation; `at` binds as ISO text with Z stripped.
 *
 * Divergences (ordering only where Prisma left it unspecified):
 * getLatest effectiveFrom DESC, version DESC (Prisma: effectiveFrom
 * desc alone — a same-instant ACTIVE+SCHEDULED pair now resolves to
 * the newer version deterministically); entries createdAt ASC, id
 * ASC (Prisma include: unspecified).
 */

export interface RateCardEntryRow {
  id: string;
  rateCardId: string;
  meterKey: string;
  unitCost: Prisma.Decimal;
  mcIdle: Prisma.Decimal | null;
  mcSat: Prisma.Decimal | null;
  variableSharePct: Prisma.Decimal | null;
  bindingPool: string | null;
  utilisationBand: string | null;
  stepCostBdt: Prisma.Decimal | null;
  stepCapacity: number | null;
  derivationMethod: string;
  poolRef: string | null;
  retryFactorApplied: boolean;
  confidence: string;
  window: string | null;
  derivedValue: Prisma.Decimal | null;
  drift: Prisma.Decimal | null;
  phasingSchedule: unknown;
  createdAt: Date;
  updatedAt: Date;
}

export interface RateCardRow {
  id: string;
  version: number;
  status: string;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  source: string;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
  entries: RateCardEntryRow[];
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

function decOrNull(value: unknown): Prisma.Decimal | null {
  return value === null || value === undefined
    ? null
    : new Prisma.Decimal(value as string);
}

const CARD_COLUMNS =
  'id, version, status, ' +
  '("effectiveFrom" AT TIME ZONE \'UTC\') AS "effectiveFrom", ' +
  '("effectiveTo" AT TIME ZONE \'UTC\') AS "effectiveTo", ' +
  'source, "createdById", ' +
  '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"';

function mapCardRow(row: Record<string, unknown>): Omit<RateCardRow, 'entries'> {
  return {
    id: row.id as string,
    version: row.version as number,
    status: row.status as string,
    effectiveFrom: toDate(row.effectiveFrom),
    effectiveTo: toDateOrNull(row.effectiveTo),
    source: row.source as string,
    createdById: row.createdById as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

async function attachEntries(
  tx: PlatformTx,
  cards: Array<Omit<RateCardRow, 'entries'>>,
): Promise<RateCardRow[]> {
  if (cards.length === 0) return [];
  const rows = await tx.query(
    'SELECT id, "rateCardId", "meterKey", "unitCost"::text AS "unitCost", ' +
      '"mcIdle"::text AS "mcIdle", "mcSat"::text AS "mcSat", ' +
      '"variableSharePct"::text AS "variableSharePct", "bindingPool", ' +
      '"utilisationBand", "stepCostBdt"::text AS "stepCostBdt", ' +
      '"stepCapacity", "derivationMethod", "poolRef", ' +
      '"retryFactorApplied", confidence, "window", ' +
      '"derivedValue"::text AS "derivedValue", drift::text AS drift, ' +
      '"phasingSchedule", ' +
      '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
      '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt" ' +
      'FROM "RateCardEntry" WHERE "rateCardId" = ANY($1) ' +
      'ORDER BY "createdAt" ASC, id ASC',
    [cards.map((card) => card.id)],
  );
  const byCard = new Map<string, RateCardEntryRow[]>();
  for (const row of rows) {
    const entry: RateCardEntryRow = {
      id: row.id as string,
      rateCardId: row.rateCardId as string,
      meterKey: row.meterKey as string,
      unitCost: new Prisma.Decimal(row.unitCost as string),
      mcIdle: decOrNull(row.mcIdle),
      mcSat: decOrNull(row.mcSat),
      variableSharePct: decOrNull(row.variableSharePct),
      bindingPool: row.bindingPool as string | null,
      utilisationBand: row.utilisationBand as string | null,
      stepCostBdt: decOrNull(row.stepCostBdt),
      stepCapacity: row.stepCapacity as number | null,
      derivationMethod: row.derivationMethod as string,
      poolRef: row.poolRef as string | null,
      retryFactorApplied: row.retryFactorApplied as boolean,
      confidence: row.confidence as string,
      window: row.window as string | null,
      derivedValue: decOrNull(row.derivedValue),
      drift: decOrNull(row.drift),
      phasingSchedule: row.phasingSchedule ?? null,
      createdAt: toDate(row.createdAt),
      updatedAt: toDate(row.updatedAt),
    };
    const list = byCard.get(entry.rateCardId) ?? [];
    list.push(entry);
    byCard.set(entry.rateCardId, list);
  }
  return cards.map((card) => ({ ...card, entries: byCard.get(card.id) ?? [] }));
}

/** RateCardService.getLatest: latest ACTIVE or SCHEDULED card. */
export async function latestRateCard(
  tx: PlatformTx,
): Promise<RateCardRow | null> {
  const rows = await tx.query(
    `SELECT ${CARD_COLUMNS} FROM "RateCard" ` +
      'WHERE status IN ($1::"RateCardStatus", $2::"RateCardStatus") ' +
      'ORDER BY "effectiveFrom" DESC, version DESC LIMIT 1',
    ['ACTIVE', 'SCHEDULED'],
  );
  if (rows.length === 0) return null;
  const [card] = await attachEntries(tx, [mapCardRow(rows[0])]);
  return card;
}

/** RateCardService.getEffective: ACTIVE card in force at `at`. */
export async function effectiveRateCard(
  tx: PlatformTx,
  at: Date,
): Promise<RateCardRow | null> {
  const wall = at.toISOString().replace('Z', '');
  const rows = await tx.query(
    `SELECT ${CARD_COLUMNS} FROM "RateCard" ` +
      'WHERE status = $1::"RateCardStatus" AND "effectiveFrom" <= $2 ' +
      'AND ("effectiveTo" IS NULL OR "effectiveTo" > $2) ' +
      'ORDER BY version DESC LIMIT 1',
    ['ACTIVE', wall],
  );
  if (rows.length === 0) return null;
  const [card] = await attachEntries(tx, [mapCardRow(rows[0])]);
  return card;
}

/** RateCardService.listHistory: every card, newest version first. */
export async function rateCardHistory(
  tx: PlatformTx,
): Promise<RateCardRow[]> {
  const rows = await tx.query(
    `SELECT ${CARD_COLUMNS} FROM "RateCard" ORDER BY version DESC`,
    [],
  );
  return attachEntries(tx, rows.map(mapCardRow));
}
