/**
 * Chunk 1, Piece A — recognition-date derivation parity tests.
 *
 * The materialised columns must reproduce metric-contract.resolveRevenueEvent
 * EXACTLY (plus firstDeliveredAt = earliest Delivered transition). These
 * tests lock that parity: every case asserts deriveRecognition /
 * recognitionPatchFromTimeline against resolveRevenueEvent itself, so a
 * future contract change fails here first instead of silently diverging
 * the stored columns from the P&L.
 *
 * Deliberately covered quirks (faithful, not fixed here):
 * - a trash/ignored-signal entry carrying status='Delivered' MOVES the
 *   date (the contract matches on entry.status only, no type filter);
 * - courier-code 'DELIVERED' (uppercase) does NOT count;
 * - a Partial order with no Delivered transition keeps revenueDate NULL
 *   (partial recognition stays a JS fallback in computePnl);
 * - an unparseable Delivered timestamp is ignored, never an invented date.
 */
import type { TransactionClient } from '../../database/shared-types';
import {
  resolveRevenueEvent,
  type TimelineEntry,
} from '../../business-analytics/metric-contract';
import {
  deriveRecognition,
  recognitionPatchFromTimeline,
  refreshOrderRecognition,
} from '../recognition-dates';

const d = (iso: string): Date => new Date(iso);

function entry(status: string, timestamp: string, extra?: object): TimelineEntry {
  return { status, timestamp, ...(extra ?? {}) } as TimelineEntry;
}

describe('recognition-dates (Chunk 1, Piece A)', () => {
  describe('deriveRecognition parity with resolveRevenueEvent', () => {
    const cases: Array<{
      name: string;
      timeline: TimelineEntry[];
      dispatchDeliveredAt: Date | null;
      currentStatus?: string;
    }> = [
      {
        name: 'no delivery anywhere',
        timeline: [entry('Confirmed', '2026-01-01T00:00:00.000Z')],
        dispatchDeliveredAt: null,
      },
      {
        name: 'single Delivered transition',
        timeline: [
          entry('Confirmed', '2026-01-01T00:00:00.000Z'),
          entry('Delivered', '2026-01-10T10:00:00.000Z'),
        ],
        dispatchDeliveredAt: null,
      },
      {
        name: 'latest Delivered wins over earlier one',
        timeline: [
          entry('Delivered', '2026-01-10T10:00:00.000Z'),
          entry('Return Pending', '2026-01-11T10:00:00.000Z'),
          entry('Delivered', '2026-01-12T10:00:00.000Z'),
        ],
        dispatchDeliveredAt: null,
      },
      {
        name: 'backdated: later array entry, earlier timestamp loses',
        timeline: [
          entry('Delivered', '2026-01-12T10:00:00.000Z'),
          entry('Delivered', '2026-01-10T10:00:00.000Z'),
        ],
        dispatchDeliveredAt: null,
      },
      {
        name: 'dispatch fallback only',
        timeline: [entry('Shipping', '2026-01-05T10:00:00.000Z')],
        dispatchDeliveredAt: d('2026-01-15T10:00:00.000Z'),
      },
      {
        name: 'timeline beats a later dispatch date',
        timeline: [entry('Delivered', '2026-01-10T10:00:00.000Z')],
        dispatchDeliveredAt: d('2026-01-20T10:00:00.000Z'),
      },
      {
        name: 'unparseable Delivered ignored, parseable one kept',
        timeline: [
          entry('Delivered', 'not-a-date'),
          entry('Delivered', '2026-01-10T10:00:00.000Z'),
        ],
        dispatchDeliveredAt: null,
      },
      {
        name: 'only unparseable Delivered: undated, dispatch still applies',
        timeline: [entry('Delivered', 'not-a-date')],
        dispatchDeliveredAt: d('2026-01-15T10:00:00.000Z'),
      },
      {
        name: 'Partial order, no delivery: unrecognised (partial is separate)',
        timeline: [
          entry('Delivered', '2026-01-10T10:00:00.000Z'),
          entry('Partial', '2026-01-11T10:00:00.000Z'),
        ],
        dispatchDeliveredAt: null,
        currentStatus: 'Partial',
      },
    ];

    it.each(cases)(
      'matches resolveRevenueEvent: $name',
      ({ timeline, dispatchDeliveredAt, currentStatus }) => {
        const expected = resolveRevenueEvent({
          timeline,
          dispatchDeliveredAt,
          currentStatus,
        });
        const got = deriveRecognition(timeline, dispatchDeliveredAt, currentStatus);
        expect(got.revenueDate?.getTime() ?? null).toBe(
          expected.revenueDate?.getTime() ?? null,
        );
        expect(got.revenueDateSource).toBe(expected.revenueDateSource);
      },
    );
  });

  describe('firstDeliveredAt', () => {
    it('is the EARLIEST Delivered transition while revenueDate is the latest', () => {
      const timeline = [
        entry('Delivered', '2026-01-12T10:00:00.000Z'),
        entry('Delivered', '2026-01-10T10:00:00.000Z'),
        entry('Delivered', '2026-01-11T10:00:00.000Z'),
      ];
      const got = deriveRecognition(timeline, null);
      expect(got.firstDeliveredAt?.toISOString()).toBe('2026-01-10T10:00:00.000Z');
      expect(got.revenueDate?.toISOString()).toBe('2026-01-12T10:00:00.000Z');
      expect(got.revenueDateSource).toBe('timeline');
    });

    it('stays NULL on the dispatch fallback (timeline only)', () => {
      const got = deriveRecognition(
        [entry('Shipping', '2026-01-05T10:00:00.000Z')],
        d('2026-01-15T10:00:00.000Z'),
      );
      expect(got.firstDeliveredAt).toBeNull();
      expect(got.revenueDate?.toISOString()).toBe('2026-01-15T10:00:00.000Z');
      expect(got.revenueDateSource).toBe('dispatch');
    });
  });

  describe('recognitionPatchFromTimeline (writer patch)', () => {
    it('returns {} when there is no Delivered entry (never clobbers dispatch fallback)', () => {
      expect(
        recognitionPatchFromTimeline([
          entry('Confirmed', '2026-01-01T00:00:00.000Z'),
        ]),
      ).toEqual({});
      expect(recognitionPatchFromTimeline([])).toEqual({});
      expect(recognitionPatchFromTimeline(null)).toEqual({});
    });

    it('returns {} for courier-code DELIVERED (contract matches canonical only)', () => {
      expect(
        recognitionPatchFromTimeline([
          entry('DELIVERED', '2026-01-20T10:00:00.000Z', { type: 'courier' }),
        ]),
      ).toEqual({});
    });

    it('returns {} for a Partial-only timeline (partial is not materialised)', () => {
      expect(
        recognitionPatchFromTimeline([
          entry('Shipping', '2026-01-05T10:00:00.000Z'),
          entry('Partial', '2026-01-11T10:00:00.000Z'),
        ]),
      ).toEqual({});
    });

    it('stamps timeline values when a Delivered entry exists', () => {
      expect(
        recognitionPatchFromTimeline([
          entry('Delivered', '2026-01-10T10:00:00.000Z'),
          entry('Delivered', '2026-01-12T10:00:00.000Z'),
        ]),
      ).toEqual({
        firstDeliveredAt: d('2026-01-10T10:00:00.000Z'),
        revenueDate: d('2026-01-12T10:00:00.000Z'),
        revenueDateSource: 'timeline',
      });
    });

    it('faithfully follows the trash-entry quirk (status=Delivered moves the date)', () => {
      expect(
        recognitionPatchFromTimeline([
          entry('Delivered', '2026-01-10T10:00:00.000Z'),
          entry('Delivered', '2026-01-20T10:00:00.000Z', {
            type: 'trash',
            note: 'Order moved to trash',
          }),
        ]),
      ).toEqual({
        firstDeliveredAt: d('2026-01-10T10:00:00.000Z'),
        revenueDate: d('2026-01-20T10:00:00.000Z'),
        revenueDateSource: 'timeline',
      });
    });
  });

  describe('refreshOrderRecognition (dispatch-side refresh)', () => {
    function mockTx(orderRow: any, dispatchMax: Date | null) {
      return {
        order: {
          findFirst: jest.fn().mockResolvedValue(orderRow),
          update: jest.fn().mockResolvedValue({}),
        },
        dispatch: {
          aggregate: jest.fn().mockResolvedValue({ _max: { deliveredAt: dispatchMax } }),
        },
      } as unknown as TransactionClient;
    }

    it('writes the full derivation from live timeline + dispatch MAX', async () => {
      const tx = mockTx(
        {
          timeline: [entry('Shipping', '2026-01-05T10:00:00.000Z')],
          firstDeliveredAt: null,
          revenueDate: null,
          revenueDateSource: null,
        },
        d('2026-01-15T10:00:00.000Z'),
      );
      await refreshOrderRecognition(tx, 'order-1');
      expect(tx.order.update).toHaveBeenCalledWith({
        where: { id: 'order-1' },
        data: {
          firstDeliveredAt: null,
          revenueDate: d('2026-01-15T10:00:00.000Z'),
          revenueDateSource: 'dispatch',
        },
      });
    });

    it('prefers timeline over dispatch and skips the write when unchanged', async () => {
      const tx = mockTx(
        {
          timeline: [entry('Delivered', '2026-01-10T10:00:00.000Z')],
          firstDeliveredAt: d('2026-01-10T10:00:00.000Z'),
          revenueDate: d('2026-01-10T10:00:00.000Z'),
          revenueDateSource: 'timeline',
        },
        d('2026-01-20T10:00:00.000Z'),
      );
      await refreshOrderRecognition(tx, 'order-1');
      expect(tx.order.update).not.toHaveBeenCalled();
    });

    it('clears a dispatch-sourced date when the delivery is retracted', async () => {
      const tx = mockTx(
        {
          timeline: [entry('Shipping', '2026-01-05T10:00:00.000Z')],
          firstDeliveredAt: null,
          revenueDate: d('2026-01-15T10:00:00.000Z'),
          revenueDateSource: 'dispatch',
        },
        null,
      );
      await refreshOrderRecognition(tx, 'order-1');
      expect(tx.order.update).toHaveBeenCalledWith({
        where: { id: 'order-1' },
        data: {
          firstDeliveredAt: null,
          revenueDate: null,
          revenueDateSource: null,
        },
      });
    });

    it('does nothing when the order does not exist', async () => {
      const tx = mockTx(null, null);
      await refreshOrderRecognition(tx, 'missing');
      expect(tx.order.update).not.toHaveBeenCalled();
    });
  });
});
