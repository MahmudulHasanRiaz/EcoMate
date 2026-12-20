import type { PlatformTx } from '../database';
import {
  commercialConfigByVersion,
  commercialConfigHistory,
  effectiveCommercialConfig,
  latestActivationRun,
} from './commercial-config.drizzle';

/** Fake-tx spec for commercial-config reads (pricing.reads). */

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

const RAW_CONFIG: Record<string, unknown> = {
  id: 'cfg-1',
  version: 2,
  status: 'ACTIVE',
  effectiveFrom: '2026-12-01 00:00:00.000',
  effectiveTo: null,
  changeReason: 'launch',
  immediate: false,
  emergencyReason: null,
  selfApproved: false,
  supersedesVersion: 1,
  createdById: 'u1',
  approvedById: 'u2',
  minimumMarginPct: '20.00',
  safetyBufferPct: '5.00',
  tierMarginPct: '2.50',
  absoluteMarginFloorPct: '10.00',
  defaultOverageMode: 'OVERAGE',
  defaultSoftCeilingMultiple: '1.50',
  defaultHardCeilingMultiple: '2.00',
  consistencyDivergencePct: '3.00',
  overrideDefaultExpiryDays: 90,
  paygIdleRatioAssumptionPct: '40.00',
  paygDormancyDays: 60,
  configChangeGraceDays: 7,
  vatMode: 'EXCLUSIVE',
  vatRatePct: null,
  overheadBudgetBdt: null,
  createdAt: '2026-11-30 10:00:00.000',
  updatedAt: '2026-11-30 10:00:00.000',
};

describe('commercial-config drizzle reads', () => {
  it('effectiveCommercialConfig: wall-time bind, Decimal mapping', async () => {
    const { tx, calls } = fakeTx([[RAW_CONFIG]]);
    const at = new Date('2026-12-17T10:00:00.000Z');
    const row = await effectiveCommercialConfig(tx, at);
    expect(calls[0].params).toEqual(['ACTIVE', '2026-12-17T10:00:00.000']);
    expect(row?.minimumMarginPct.toString()).toBe('20');
    expect(Number(row?.defaultSoftCeilingMultiple)).toBe(1.5);
    expect(row?.vatRatePct).toBeNull();
    expect(row?.effectiveFrom.toISOString()).toBe('2026-12-01T00:00:00.000Z');
  });

  it('byVersion / history / null shapes', async () => {
    const { tx, calls } = fakeTx([[RAW_CONFIG], [RAW_CONFIG], []]);
    await expect(commercialConfigByVersion(tx, 2)).resolves.toMatchObject({
      version: 2,
    });
    expect(calls[0].params).toEqual([2]);
    await expect(commercialConfigHistory(tx)).resolves.toHaveLength(1);
    await expect(commercialConfigByVersion(tx, 99)).resolves.toBeNull();
  });

  it('latestActivationRun selects frozen fields only, no report', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          commercialConfigVersion: 2,
          frozenPlanVersionIds: ['v1', 'v2'],
          createdAt: '2026-12-01 00:00:00.000',
        },
      ],
      [],
    ]);
    const run = await latestActivationRun(tx);
    expect(calls[0].text).not.toContain('report');
    expect(calls[0].params).toEqual(['ACTIVATION']);
    expect(run?.frozenPlanVersionIds).toEqual(['v1', 'v2']);
    expect(run?.createdAt.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    await expect(latestActivationRun(tx)).resolves.toBeNull();
  });
});
