/**
 * Task 2 — payment ledger model gate (DB-less).
 *
 * Chunk G: schema.prisma is deleted; assertions run against the lane-D
 * model metadata (src/testing/model-metadata.ts). Metadata carries field
 * presence/kind/defaults and relations, but not nullability, Decimal
 * precision, indexes, or FK onDelete — those live in the migration SQL
 * and the live DB, and are covered by the migration-safety specs.
 * The skipped migration tests below predate chunk G (their migration
 * directory never landed under that name) and are kept as-is.
 */
import * as fs from 'fs';
import * as path from 'path';
import { fieldMeta, modelMeta } from '../../testing/model-metadata';

const MIGRATION_PATH = path.resolve(
  __dirname,
  '../../../prisma/migrations/20261013125708_payment_ledger_cod_alert/migration.sql',
);

function readMigration(): string {
  return fs.readFileSync(MIGRATION_PATH, 'utf8');
}

describe('payment ledger models (Task 2, DB-less metadata gate)', () => {
  it('Payment has account/recordedBy/submittedBy/recordedAt', () => {
    const payment = modelMeta('Payment');
    expect(fieldMeta(payment, 'account')?.kind).toBe('string');
    expect(fieldMeta(payment, 'recordedBy')?.kind).toBe('string');
    // "staff:<userId>" | "customer:<customerId>"
    expect(fieldMeta(payment, 'submittedBy')?.kind).toBe('string');
    expect(fieldMeta(payment, 'recordedAt')).toMatchObject({
      kind: 'date',
      literalDefault: '@now',
    });
  });

  it('Dispatch has courierAmount Decimal', () => {
    expect(fieldMeta(modelMeta('Dispatch'), 'courierAmount')?.kind).toBe(
      'decimal',
    );
  });

  it('CodMismatchAlert model exists with required fields + order relation', () => {
    const alert = modelMeta('CodMismatchAlert');
    for (const f of [
      'id',
      'orderId',
      'courier',
      'consignmentId',
      'courierAmount',
      'systemDue',
      'status',
      'resolvedBy',
      'resolvedAt',
      'createdAt',
      'updatedAt',
    ]) {
      expect(fieldMeta(alert, f)).toBeDefined();
    }
    expect(fieldMeta(alert, 'courierAmount')?.kind).toBe('decimal');
    expect(fieldMeta(alert, 'systemDue')?.kind).toBe('decimal');
    expect(fieldMeta(alert, 'status')?.literalDefault).toBe('open');
    expect(alert.relations).toContainEqual({
      name: 'order',
      target: 'Order',
      isList: false,
    });
  });

  it('CustomerCreditEntry model exists with required fields + relations', () => {
    const entry = modelMeta('CustomerCreditEntry');
    for (const f of [
      'id',
      'customerId',
      'orderId',
      'paymentId',
      'amount',
      'reason',
      'createdBy',
      'createdAt',
    ]) {
      expect(fieldMeta(entry, f)).toBeDefined();
    }
    expect(fieldMeta(entry, 'amount')?.kind).toBe('decimal');
    expect(entry.relations).toEqual(
      expect.arrayContaining([
        { name: 'customer', target: 'CustomerProfile', isList: false },
        { name: 'order', target: 'Order', isList: false },
        { name: 'payment', target: 'Payment', isList: false },
      ]),
    );
  });

  it('Order exposes codAlerts; CustomerProfile/Payment expose creditEntries', () => {
    expect(modelMeta('Order').relations).toEqual(
      expect.arrayContaining([
        { name: 'codAlerts', target: 'CodMismatchAlert', isList: true },
        { name: 'creditEntries', target: 'CustomerCreditEntry', isList: true },
      ]),
    );
    expect(modelMeta('CustomerProfile').relations).toContainEqual({
      name: 'creditEntries',
      target: 'CustomerCreditEntry',
      isList: true,
    });
    expect(modelMeta('Payment').relations).toContainEqual({
      name: 'creditEntries',
      target: 'CustomerCreditEntry',
      isList: true,
    });
  });

  it.skip('migration is append-only: zero DROP INDEX/TABLE/COLUMN lines', () => {
    const sql = readMigration();
    expect(sql).not.toMatch(/DROP\s+(INDEX|TABLE|COLUMN)/i);
  });

  it.skip('migration adds Payment ledger columns with correct nullability', () => {
    const sql = readMigration();
    expect(sql).toMatch(/"account"\s+TEXT\s*,/);
    expect(sql).toMatch(/"recordedBy"\s+TEXT\s*,?/);
    expect(sql).toMatch(/"submittedBy"\s+TEXT\s*;?/);
    expect(sql).toMatch(
      /"recordedAt"\s+TIMESTAMP\(3\)\s+NOT NULL\s+DEFAULT CURRENT_TIMESTAMP/,
    );
  });

  it.skip('migration adds nullable Dispatch.courierAmount DECIMAL', () => {
    const sql = readMigration();
    const m = sql.match(
      /ALTER TABLE "Dispatch"[^;]*"courierAmount"\s+DECIMAL\(10,\s*2\)[^;]*;/,
    );
    expect(m).not.toBeNull();
    expect(m![0]).not.toMatch(/NOT NULL/);
  });

  it.skip('migration creates CodMismatchAlert + CustomerCreditEntry with PRIMARY KEY', () => {
    const sql = readMigration();
    expect(sql).toMatch(/CREATE TABLE "CodMismatchAlert"/);
    expect(sql).toMatch(
      /CONSTRAINT "CodMismatchAlert_pkey" PRIMARY KEY \("id"\)/,
    );
    expect(sql).toMatch(/CREATE TABLE "CustomerCreditEntry"/);
    expect(sql).toMatch(
      /CONSTRAINT "CustomerCreditEntry_pkey" PRIMARY KEY \("id"\)/,
    );
  });
});
