import { ConflictException, NotFoundException } from '@nestjs/common';

// Purpose 'ad-dispatch.write' is coordinator-registered later; the
// real minter throws on it pre-registration (fail-to-Prisma in prod
// via the unknown closure key). Stub ONLY the minter here so the
// service wiring/descriptor is provable now; the golden proves the
// real facade with a registered stand-in purpose.
jest.mock('../database', () => ({
  ...jest.requireActual('../database'),
  mintOperatorContext: (input: unknown) => input,
}));
import type { PlatformTx } from '../database';
import { AdDispatchService } from './ad-dispatch.service';
import { retryDispatch } from './ad-dispatch.writes.drizzle';

/**
 * Fake-tx + wiring spec for ad-dispatch.writes (P5-E): retry only.
 * Real-DB shape + audit rollback proof is the golden harness's job
 * (test/golden/platform-p5e-misc-writes.golden.spec.ts).
 */

interface CapturedCall {
  text: string;
  params: unknown[];
}

function fakeTx(responses: Array<Array<Record<string, unknown>>>) {
  const calls: CapturedCall[] = [];
  const queue = [...responses];
  const tx = {
    query: async (text: string, params: readonly unknown[] = []) => {
      calls.push({ text, params: [...params] });
      return queue.shift() ?? [];
    },
  };
  return { tx: tx as unknown as PlatformTx, calls };
}

const FAILED_ROW: Record<string, unknown> = {
  id: 'dispatch-1',
  leadId: 'lead-1',
  platform: 'meta',
  eventName: 'Lead',
  status: 'failed',
  attempts: 6,
  lastError: 'boom',
  nextRetryAt: null,
  sentAt: null,
  createdAt: '2026-12-01 00:00:00.000',
  updatedAt: '2026-12-01 01:00:00.000',
};

describe('retryDispatch (ad-dispatch.writes)', () => {
  it('resets a failed row via conditional UPDATE, returns audit identity', async () => {
    const updated = {
      ...FAILED_ROW,
      status: 'pending',
      attempts: 0,
      lastError: null,
      updatedAt: '2026-12-17 12:00:00.000',
    };
    const { tx, calls } = fakeTx([[FAILED_ROW], [updated]]);
    const result = await retryDispatch(tx, 'dispatch-1');
    expect(result.dispatch).toMatchObject({
      id: 'dispatch-1',
      status: 'pending',
      attempts: 0,
      lastError: null,
      nextRetryAt: null,
    });
    expect(result.dispatch.createdAt).toBeInstanceOf(Date);
    expect(result).toMatchObject({
      leadId: 'lead-1',
      platform: 'meta',
      eventName: 'Lead',
    });
    expect(calls).toHaveLength(2);
    expect(calls[1].text).toContain(`WHERE id = $1 AND status = 'failed'`);
    expect(calls[1].text).toContain('RETURNING');
    expect(calls[1].params[0]).toBe('dispatch-1');
    // updatedAt bound as wall-time text, never a Date.
    expect(typeof calls[1].params[1]).toBe('string');
    expect(calls[1].params[1]).not.toContain('Z');
  });

  it('404s a missing row without issuing the UPDATE', async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(retryDispatch(tx, 'missing')).rejects.toThrow(
      NotFoundException,
    );
    await expect(retryDispatch(tx, 'missing')).rejects.toThrow(
      'Dispatch not found',
    );
    expect(calls).toHaveLength(2); // one SELECT per attempt, no UPDATE
    expect(calls.every((c) => c.text.startsWith('SELECT'))).toBe(true);
  });

  it('409s pending/sent rows with the Prisma message, no UPDATE', async () => {
    for (const status of ['pending', 'sent']) {
      const { tx, calls } = fakeTx([[{ ...FAILED_ROW, status }]]);
      await expect(retryDispatch(tx, 'dispatch-1')).rejects.toThrow(
        new ConflictException(
          `Only a failed dispatch can be retried (current status: ${status})`,
        ),
      );
      expect(calls).toHaveLength(1);
    }
  });

  it('concurrent transition (0 rows updated) 409s with fresh status', async () => {
    const { tx, calls } = fakeTx([
      [FAILED_ROW],
      [],
      [{ status: 'pending' }],
    ]);
    await expect(retryDispatch(tx, 'dispatch-1')).rejects.toThrow(
      'Only a failed dispatch can be retried (current status: pending)',
    );
    expect(calls).toHaveLength(3);
  });

  it('row deleted mid-retry 404s', async () => {
    const { tx } = fakeTx([[FAILED_ROW], [], []]);
    await expect(retryDispatch(tx, 'dispatch-1')).rejects.toThrow(
      NotFoundException,
    );
  });
});

describe('AdDispatchService.retry dual-path wiring', () => {
  function build(enabled: boolean) {
    const prisma = {
      adDispatch: {
        findUnique: jest.fn().mockResolvedValue({ ...FAILED_ROW }),
        update: jest.fn(),
      },
    } as any;
    const audit = { record: jest.fn().mockResolvedValue(undefined) };
    const withPlatform = jest.fn(async (_ctx: any, fn: any, opts: any) => {
      const { tx } = fakeTx([
        [FAILED_ROW],
        [{ ...FAILED_ROW, status: 'pending', attempts: 0, lastError: null }],
      ]);
      const result = await fn(tx);
      // Facade contract: audit descriptor resolves from the result.
      expect(opts.audit(result)).toEqual({
        action: 'ad-dispatch.retry',
        entity: 'AdDispatch',
        entityId: 'dispatch-1',
        after: { leadId: 'lead-1', platform: 'meta', eventName: 'Lead' },
      });
      return result;
    });
    const platformDb = { withPlatform } as any;
    const flags = {
      isEnabled: jest.fn((key: string) =>
        enabled ? key === 'ad-dispatch.writes' : false,
      ),
    } as any;
    const service = new AdDispatchService(
      prisma,
      {} as any,
      audit as any,
      {} as any,
      platformDb,
      flags,
    );
    return { service, prisma, audit, withPlatform, flags };
  }

  const ACTOR = {
    id: '11111111-1111-4111-8111-111111111111',
    role: 'SUPPORT',
  };

  it('flag ON: SQL path, in-tx audit descriptor, no audit.record, no Prisma', async () => {
    const h = build(true);
    const updated = await h.service.retry('dispatch-1', ACTOR.id, ACTOR);
    expect(updated.status).toBe('pending');
    expect(h.withPlatform).toHaveBeenCalledTimes(1);
    expect(h.audit.record).not.toHaveBeenCalled();
    expect(h.prisma.adDispatch.findUnique).not.toHaveBeenCalled();
  });

  it('flag ON without operator identity 400s before any DB work', async () => {
    const h = build(true);
    await expect(h.service.retry('dispatch-1', ACTOR.id)).rejects.toThrow(
      'Operator identity is required for this write',
    );
    expect(h.withPlatform).not.toHaveBeenCalled();
  });

  it('flag OFF: Prisma path untouched (unknown-key safe)', async () => {
    const h = build(false);
    h.prisma.adDispatch.update.mockResolvedValue({
      ...FAILED_ROW,
      status: 'pending',
    });
    const updated = await h.service.retry('dispatch-1', ACTOR.id, ACTOR);
    expect(updated.status).toBe('pending');
    expect(h.withPlatform).not.toHaveBeenCalled();
    expect(h.audit.record).toHaveBeenCalledTimes(1);
  });
});
