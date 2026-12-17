import type { PlatformTx } from "../database";
import {
  SmsMoneyNoOpError,
  consumeSmsRow,
  grantFreeAllowanceRow,
  runSmsMoney,
  smsMoneyEnabled,
  smsTopUpAmountText,
} from "./sms-balance.money.drizzle";
import { DEFAULT_SAAS_SMS } from "./sms-balance.utils";

/**
 * Fake-tx spec for the sms-balance.money closure (P7-B): pins
 * the snapshot guard, fail-closed identity, exact amount text
 * and FEFO/idempotency SQL shape. Real-DB exactly-once + D1
 * rollback proof is the golden harness's job
 * (sms-balance.money.golden.spec.ts, coordinator moves to
 * test/golden).
 */

interface CapturedCall {
  text: string;
  params: unknown[];
}
type Response =
  | Array<Record<string, unknown>>
  | ((call: CapturedCall) => Array<Record<string, unknown>>);

function fakeTx(responses: Response[]) {
  const calls: CapturedCall[] = [];
  const queue = [...responses];
  const tx = {
    query: async (text: string, params: readonly unknown[] = []) => {
      const call = { text, params: [...params] };
      calls.push(call);
      const next = queue.shift() ?? [];
      return typeof next === "function" ? next(call) : next;
    },
  };
  return { tx: tx as unknown as PlatformTx, calls };
}

const SETTINGS = { ...DEFAULT_SAAS_SMS, pricePerUnit: 0.5 };

describe("smsMoneyEnabled / identity", () => {
  it("fail-to-Prisma when deps absent or closure unregistered", () => {
    expect(smsMoneyEnabled({})).toBe(false);
    expect(
      smsMoneyEnabled({
        platformDb: {} as never,
        closureFlags: {
          snapshot: () => [{ key: "sms-balance.reads" }],
          isEnabled: () => true,
        } as never,
      }),
    ).toBe(false);
    expect(
      smsMoneyEnabled({
        platformDb: {} as never,
        closureFlags: {
          snapshot: () => [{ key: "sms-balance.money" }],
          isEnabled: () => false,
        } as never,
      }),
    ).toBe(false);
  });

  it("operator money write without role fails closed before checkout", () => {
    const deps = {
      platformDb: { withPlatform: jest.fn() } as never,
      closureFlags: {} as never,
    };
    expect(() =>
      runSmsMoney(
        deps,
        { actor: { id: "x" } as never },
        { action: "a", entity: "E", entityId: null },
        async () => 1,
      ),
    ).toThrow("Operator identity with role is required");
    expect(
      (deps.platformDb as { withPlatform: jest.Mock }).withPlatform,
    ).not.toHaveBeenCalled();
  });

  it("exact bignumber rounding-once HALF_UP 2dp", () => {
    expect(smsTopUpAmountText(500)).toBe("500.00");
    expect(smsTopUpAmountText(2.675)).toBe("2.68");
    expect(smsTopUpAmountText(1.005)).toBe("1.01");
    expect(() => smsTopUpAmountText(Number.NaN)).toThrow(
      "Amount must be a finite number",
    );
  });
});

describe("grantFreeAllowanceRow", () => {
  it("already-claimed is a no-op sentinel after ensure+lock", async () => {
    const { tx, calls } = fakeTx([
      [],
      [
        {
          tenantId: "t1",
          balanceCached: 10,
          freeGrantClaimed: true,
          lowBalanceNotifiedAt: null,
        },
      ],
    ]);
    await expect(
      grantFreeAllowanceRow(tx, { tenantId: "t1", settings: SETTINGS }),
    ).rejects.toBeInstanceOf(SmsMoneyNoOpError);
    expect(calls[0].text).toContain("ON CONFLICT");
    expect(calls[1].text).toContain("FOR UPDATE");
    expect(calls).toHaveLength(2);
  });
});

describe("consumeSmsRow", () => {
  it("duplicate SEND reference resolves as no-op with spendable remaining", async () => {
    const { tx, calls } = fakeTx([
      [
        {
          tenantId: "t1",
          balanceCached: 12,
          freeGrantClaimed: true,
          lowBalanceNotifiedAt: null,
        },
      ],
      [{ id: "ledger-1" }],
      [{ total: "12" }],
    ]);
    const err = await consumeSmsRow(tx, {
      tenantId: "t1",
      count: 6,
      reference: "otp-1",
      settings: SETTINGS,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SmsMoneyNoOpError);
    expect((err as SmsMoneyNoOpError).result).toMatchObject({
      allowed: true,
      duplicate: true,
      remaining: 12,
    });
    expect(calls[1].text).toContain("'SEND'");
    expect(calls[1].params).toEqual(["t1", "otp-1"]);
  });

  it("FEFO drain locks lots, reference anchors first ledger row only", async () => {
    const { tx, calls } = fakeTx([
      [
        {
          tenantId: "t1",
          balanceCached: 18,
          freeGrantClaimed: true,
          lowBalanceNotifiedAt: null,
        },
      ],
      [], // no existing SEND
      [
        { id: "lot-soon", smsRemaining: 3 },
        { id: "lot-later", smsRemaining: 5 },
      ],
      [{ id: "lot-soon" }], // lot decrement
      [{ id: "ledger-1" }],
      [{ id: "lot-later" }],
      [{ id: "ledger-2" }],
      [{ tenantId: "t1" }], // cache decrement
    ]);
    const result = await consumeSmsRow(tx, {
      tenantId: "t1",
      count: 6,
      reference: "otp-1",
      settings: SETTINGS,
    });
    expect(result).toMatchObject({ allowed: true, remaining: 2 });
    expect(result.allocations).toEqual([
      { lotId: "lot-soon", taken: 3 },
      { lotId: "lot-later", taken: 3 },
    ]);
    expect(calls[2].text).toContain("NULLS LAST");
    expect(calls[2].text).toContain("FOR UPDATE");
    const ledgerCalls = calls.filter((c) =>
      c.text.includes('INSERT INTO "SmsBalanceLedger"'),
    );
    expect(ledgerCalls[0].params[6]).toBe("otp-1");
    expect(ledgerCalls[1].params[6]).toBeNull();
    expect(ledgerCalls[0].params[5]).toBe(15); // balanceAfter chain
    expect(ledgerCalls[1].params[5]).toBe(12);
  });

  it("insufficient balance is a no-op sentinel, nothing drained", async () => {
    const { tx, calls } = fakeTx([
      [
        {
          tenantId: "t1",
          balanceCached: 2,
          freeGrantClaimed: true,
          lowBalanceNotifiedAt: null,
        },
      ],
      [],
      [{ id: "lot-1", smsRemaining: 2 }],
    ]);
    const err = await consumeSmsRow(tx, {
      tenantId: "t1",
      count: 6,
      reference: "otp-2",
      settings: SETTINGS,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SmsMoneyNoOpError);
    expect((err as SmsMoneyNoOpError).result).toMatchObject({
      allowed: false,
      remaining: 2,
    });
    expect(calls).toHaveLength(3);
  });
});
