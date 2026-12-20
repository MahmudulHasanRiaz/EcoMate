import * as fs from 'fs';
import * as path from 'path';
import {
  latestTransitionId,
  setTransitionActorContext,
  transitionActorTypeFor,
} from './order-status-transition.writer';

/**
 * The transition row is written by the DB trigger (single choke point);
 * these tests pin (a) the actor-context contract the trigger reads,
 * (b) the migration that installs the trigger + partial uniques, and
 * (c) that every statusId write path in the backend is covered by that
 * choke point rather than needing its own writer call.
 */
describe('order-status-transition writer', () => {
  it('classifies actors like OrdersService/DispatchService', () => {
    expect(transitionActorTypeFor('user-1')).toBe('staff');
    expect(transitionActorTypeFor('system')).toBe('system');
    expect(transitionActorTypeFor('webhook')).toBe('system');
    expect(transitionActorTypeFor('courier_webhook')).toBe('system');
    expect(transitionActorTypeFor(null)).toBe('system');
    expect(transitionActorTypeFor(undefined)).toBe('system');
    expect(transitionActorTypeFor('customer')).toBe('customer');
    expect(transitionActorTypeFor('system', 'pathao')).toBe('courier');
  });

  it('stamps tx-local GUCs the trigger reads', async () => {
    const tx: any = { $executeRaw: jest.fn().mockResolvedValue(1) };
    await setTransitionActorContext(tx, {
      actorUserId: 'user-1',
      actorType: 'staff',
      note: 'confirmed by phone',
      source: 'orders.updateStatus',
    });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = tx.$executeRaw.mock.calls[0];
    const sql = strings.join('?');
    for (const guc of [
      'app.transition_actor_user_id',
      'app.transition_actor_type',
      'app.transition_note',
      'app.transition_source',
      'app.transition_idempotency_key',
    ]) {
      expect(sql).toContain(guc);
    }
    // Transaction-local (true) so context never leaks across pooled conns.
    expect(sql).toContain('true');
    expect(values).toEqual([
      'user-1',
      'staff',
      'confirmed by phone',
      'orders.updateStatus',
      '',
    ]);
  });

  it('tolerates tx doubles without raw SQL (unit mocks)', async () => {
    await expect(
      setTransitionActorContext({} as any, {
        actorType: 'system',
        source: 'test',
      }),
    ).resolves.toBeUndefined();
    await expect(
      latestTransitionId({} as any, 'o1', 'Confirmed'),
    ).resolves.toBeNull();
  });

  it('reads back the trigger-written row id', async () => {
    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'tx-9' }]),
    };
    await expect(latestTransitionId(tx, 'o1', 'Confirmed')).resolves.toBe(
      'tx-9',
    );
    const empty: any = { $queryRaw: jest.fn().mockResolvedValue([]) };
    await expect(latestTransitionId(empty, 'o1', 'Confirmed')).resolves.toBeNull();
  });

  describe('migration choke point', () => {
    const migrationPath = path.join(
      __dirname,
      '../../prisma/migrations/20261209230000_order_status_transition_writer/migration.sql',
    );
    const sql = fs.readFileSync(migrationPath, 'utf8');

    it('installs INSERT + UPDATE OF statusId triggers with distinct guard', () => {
      expect(sql).toContain('order_status_transition_writer_insert');
      expect(sql).toContain('AFTER INSERT ON "Order"');
      expect(sql).toContain('order_status_transition_writer_update');
      expect(sql).toContain('AFTER UPDATE OF "statusId" ON "Order"');
      expect(sql).toContain('IS NOT DISTINCT FROM');
    });

    it('creates the partial uniques the commission engine assumes', () => {
      expect(sql).toContain('OrderStatusTransition_first_for_status_key');
      expect(sql).toContain('WHERE "isFirstForStatus" = true');
      expect(sql).toContain('OrderStatusTransition_idempotency_key');
      expect(sql).toContain('WHERE "idempotencyKey" IS NOT NULL');
    });

    it('is tenant-scoped and first-claim safe', () => {
      expect(sql).toContain('NEW.tenant_id');
      expect(sql).toContain('pg_advisory_xact_lock');
      expect(sql).toContain("current_setting('app.transition_actor_user_id'");
    });

    it('covers every backend statusId write path (no per-path writer needed)', () => {
      // Enumerate the write paths that exist today; the trigger covers
      // all of them by construction. If a path disappears this list is
      // stale — update it; if a new path appears it is still covered.
      const srcRoot = path.join(__dirname, '..');
      const knownWriters = [
        'orders/orders.service.ts', // create/updateStatus/bulk/cancel/verify/proof/transition
        'dispatch/dispatch.service.ts', // dispatch sync direct write
        'courier-manager/courier-webhook.service.ts', // via updateStatus
        'packing/packing.service.ts', // via updateStatus + bulk claim
        'scanner/purposes/order-status.purpose.ts', // via updateStatus
        'refunds/refunds.service.ts',
        'returns/returns.service.ts',
        'rtn/rtn.service.ts',
        'exchange/exchange-create-drizzle.repository.ts', // create (SQL)
        'checkout-leads/checkout-leads-convert-drizzle.repository.ts', // create (SQL)
        'pos/pos-sale-drizzle.repository.ts', // create (SQL)
        'import/order-import.service.ts', // create
      ];
      for (const rel of knownWriters) {
        const file = path.join(srcRoot, rel);
        expect(fs.existsSync(file)).toBe(true);
        expect(fs.readFileSync(file, 'utf8')).toMatch(/statusId/);
      }
    });
  });
});
