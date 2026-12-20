import type { PlatformTx } from '../database';
import {
  effectiveRateCard,
  latestRateCard,
  rateCardHistory,
} from './rate-card.drizzle';

/** Fake-tx spec for rate-card reads (pricing.reads). */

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

const RAW_CARD: Record<string, unknown> = {
  id: 'card-1',
  version: 3,
  status: 'ACTIVE',
  effectiveFrom: '2026-12-01 00:00:00.000',
  effectiveTo: null,
  source: 'ASSUMPTION',
  createdById: 'u1',
  createdAt: '2026-11-30 10:00:00.000',
  updatedAt: '2026-11-30 10:00:00.000',
};

const RAW_ENTRY: Record<string, unknown> = {
  id: 'entry-1',
  rateCardId: 'card-1',
  meterKey: 'orders_per_month',
  unitCost: '0.500000',
  mcIdle: null,
  mcSat: '0.250000',
  variableSharePct: null,
  bindingPool: null,
  utilisationBand: null,
  stepCostBdt: null,
  stepCapacity: null,
  derivationMethod: 'ASSUMPTION',
  poolRef: null,
  retryFactorApplied: false,
  confidence: 'PROVISIONAL',
  window: null,
  derivedValue: null,
  drift: null,
  phasingSchedule: null,
  createdAt: '2026-11-30 10:00:00.000',
  updatedAt: '2026-11-30 10:00:00.000',
};

describe('rate-card drizzle reads', () => {
  it('latestRateCard: parent + entries batch, Decimal entries', async () => {
    const { tx, calls } = fakeTx([[RAW_CARD], [RAW_ENTRY]]);
    const card = await latestRateCard(tx);
    expect(calls[0].params).toEqual(['ACTIVE', 'SCHEDULED']);
    expect(calls[1].text).toContain('"rateCardId" = ANY($1)');
    expect(calls[1].params).toEqual([['card-1']]);
    expect(card?.entries[0].unitCost.toString()).toBe('0.5');
    expect(card?.entries[0].mcIdle).toBeNull();
    expect(card?.effectiveFrom.toISOString()).toBe('2026-12-01T00:00:00.000Z');
  });

  it('latestRateCard null skips the entries query', async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(latestRateCard(tx)).resolves.toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('effectiveRateCard binds at as wall time', async () => {
    const { tx, calls } = fakeTx([[RAW_CARD], []]);
    const at = new Date('2026-12-17T10:00:00.000Z');
    const card = await effectiveRateCard(tx, at);
    expect(calls[0].params).toEqual(['ACTIVE', '2026-12-17T10:00:00.000']);
    expect(card?.entries).toEqual([]);
  });

  it('rateCardHistory assembles entries per card', async () => {
    const other = { ...RAW_CARD, id: 'card-2', version: 2 };
    const { tx } = fakeTx([
      [RAW_CARD, other],
      [RAW_ENTRY, { ...RAW_ENTRY, id: 'entry-2', rateCardId: 'card-2' }],
    ]);
    const cards = await rateCardHistory(tx);
    expect(cards.map((c) => c.version)).toEqual([3, 2]);
    expect(cards[0].entries).toHaveLength(1);
    expect(cards[1].entries[0].id).toBe('entry-2');
  });
});
