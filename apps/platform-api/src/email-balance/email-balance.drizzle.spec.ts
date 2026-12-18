import type { PlatformTx } from "../database";
import {
  emailBalanceView,
  emailInternalBalanceData,
  emailOverviewData,
  emailTenantHeader,
  emailTopUpHistory,
} from "./email-balance.drizzle";

/**
 * Fake-tx spec for the email-balance.reads closure (P3-E): pins
 * display-only scope shapes (counts-only balance view, Decimal
 * ::text top-up history, overview aggregate), wall-time expiry
 * binding, id tiebreakers, and that no secret/money-decision
 * column is selected. Real-DB proof is the golden harness's job.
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

const NOW = new Date("2026-12-17T12:00:00.000Z");

describe("email-balance.drizzle (email-balance.reads)", () => {
  it("tenant header selects display columns only, null when absent", async () => {
    const { tx, calls } = fakeTx([
      [{ id: "t1", name: "Shop", slug: "shop", status: "ACTIVE" }],
    ]);
    await expect(emailTenantHeader(tx, "t1")).resolves.toEqual({
      id: "t1",
      name: "Shop",
      slug: "shop",
      status: "ACTIVE",
    });
    expect(calls[0].params).toEqual(["t1"]);
    expect(calls[0].text).not.toMatch(/ownerEmail|password|secret/i);
    const empty = fakeTx([[]]);
    await expect(emailTenantHeader(empty.tx, "nope")).resolves.toBeNull();
  });

  it("balance view: spendable display aggregate + lots/ledger/top-ups, counts only", async () => {
    const { tx, calls } = fakeTx([
      [{ total: "42" }],
      [
        {
          id: "lot1",
          source: "TOPUP",
          emailsTotal: 100,
          emailsRemaining: 42,
          expiresAt: "2027-01-01 00:00:00.000",
          createdAt: "2026-12-01 00:00:00.000",
        },
      ],
      [
        {
          id: "led1",
          kind: "SEND",
          delta: -1,
          balanceAfter: 42,
          reference: "job1",
          note: null,
          createdAt: "2026-12-17 11:00:00.000",
        },
      ],
      [{ total: "7" }],
      [
        {
          id: "tu1",
          invoiceId: "inv1",
          emailsGranted: 100,
          status: "PAID",
          createdAt: "2026-12-01 00:00:00.000",
          paidAt: null,
        },
      ],
    ]);
    const view = await emailBalanceView(tx, "t1", {
      page: 2,
      limit: 20,
      now: NOW,
    });
    expect(view.balance).toBe(42);
    expect(view.lots[0].expiresAt).toEqual(
      new Date("2027-01-01T00:00:00.000Z"),
    );
    expect(view.ledgerTotal).toBe(7);
    expect(view.topUps[0]).not.toHaveProperty("amountBDT");
    // Wall-time cutoff (Z stripped), tenant bound, page offset bound.
    expect(calls[0].params).toEqual(["t1", "2026-12-17T12:00:00.000"]);
    expect(calls[0].text).toContain('"expiresAt" IS NULL');
    expect(calls[2].params).toEqual(["t1", 20, 20]);
    for (const call of calls) {
      expect(call.text).not.toMatch(/amountBDT|rateSnapshot|FOR UPDATE/);
    }
    expect(calls[1].text).toContain("NULLS FIRST");
    expect(calls[2].text).toContain("id DESC");
  });

  it("internal data binds now/horizon wall-time", async () => {
    const horizon = new Date("2026-12-24T12:00:00.000Z");
    const { tx, calls } = fakeTx([[{ total: "0" }], []]);
    const data = await emailInternalBalanceData(tx, "t1", NOW, horizon);
    expect(data).toEqual({ balance: 0, expiring: [] });
    expect(calls[1].params).toEqual([
      "t1",
      "2026-12-17T12:00:00.000",
      "2026-12-24T12:00:00.000",
    ]);
  });

  it("top-up history: Decimal from ::text, invoice include, status cast", async () => {
    const { tx, calls } = fakeTx([
      [
        {
          id: "tu1",
          tenantId: "t1",
          invoiceId: "inv1",
          amountBDT: "123.40",
          emailsGranted: 100,
          rateSnapshot: '{"unit":100,"pricePerUnit":"1.234"}',
          status: "PAID",
          createdAt: "2026-12-01 00:00:00.000",
          paidAt: "2026-12-02 00:00:00.000",
          invoice_id: "inv1",
          invoice_number: "INV-1",
          invoice_status: "PAID",
        },
      ],
      [{ total: "1" }],
    ]);
    const { data, total } = await emailTopUpHistory(tx, "t1", {
      status: "PAID",
      page: 1,
      limit: 20,
    });
    expect(total).toBe(1);
    expect(data[0].amountBDT.toString()).toBe("123.4");
    expect(JSON.stringify(data[0].amountBDT)).toBe('"123.4"');
    expect(data[0].invoice).toEqual({
      id: "inv1",
      number: "INV-1",
      status: "PAID",
    });
    expect(data[0].rateSnapshot).toEqual({
      unit: 100,
      pricePerUnit: "1.234",
    });
    expect(calls[0].text).toContain('"amountBDT"::text');
    expect(calls[0].text).toContain('::"EmailTopUpStatus"');
    expect(calls[0].params).toEqual(["t1", "PAID", 20, 0]);
    expect(calls[1].params).toEqual(["t1", "PAID"]);
  });

  it("overview: low accounts, expiring lots, PAID volume aggregate shape", async () => {
    const { tx, calls } = fakeTx([
      [
        {
          tenantId: "t1",
          balanceCached: 3,
          freeGrantClaimed: true,
          lowBalanceNotifiedAt: null,
          updatedAt: "2026-12-17 10:00:00.000",
          tenant_id: "t1",
          tenant_slug: "shop",
          tenant_name: "Shop",
          tenant_status: "ACTIVE",
        },
      ],
      [],
      [{ count: "2", emailsGranted: "300", amountBDT: "370.20" }],
    ]);
    const data = await emailOverviewData(tx, {
      threshold: 50,
      now: NOW,
      weekOut: new Date("2026-12-24T12:00:00.000Z"),
    });
    expect(data.lowAccounts[0].tenant.status).toBe("ACTIVE");
    expect(data.volume._count.id).toBe(2);
    expect(data.volume._sum.emailsGranted).toBe(300);
    expect(data.volume._sum.amountBDT?.toString()).toBe("370.2");
    expect(calls[0].params).toEqual([50]);
    expect(calls[2].text).toContain("status = 'PAID'");
    expect(calls[2].text).toContain('SUM("amountBDT")::text');
  });

  it("overview volume null sums stay null (Prisma aggregate parity)", async () => {
    const { tx } = fakeTx([
      [],
      [],
      [{ count: "0", emailsGranted: null, amountBDT: null }],
    ]);
    const data = await emailOverviewData(tx, {
      threshold: 50,
      now: NOW,
      weekOut: NOW,
    });
    expect(data.volume).toEqual({
      _count: { id: 0 },
      _sum: { emailsGranted: null, amountBDT: null },
    });
  });
});
