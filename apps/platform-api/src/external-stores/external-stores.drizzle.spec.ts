import type { PlatformTx } from "../database";
import {
  resolveBindingByProviderDomain,
  resolveBindingByStoreId,
} from "./external-stores.drizzle";

/**
 * Fake-tx spec for external-stores.reads (P3-C): pins the exact
 * Prisma select shape { tenantId, status } and — adversarially —
 * that identity/credential-adjacent columns (identityFingerprint,
 * providerStoreId, domainNormalised) are never selected on the
 * resolve path. Real-DB proof is the golden run.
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

const SECRET_COLUMNS = [
  "identityFingerprint",
  "providerStoreId",
  "domainNormalised",
  "credential",
  "token",
  "secret",
  "password",
];

describe("resolveBindingByStoreId", () => {
  it("selects only tenantId+status by PK; maps exact shape", async () => {
    const { tx, calls } = fakeTx([
      [{ tenantId: "tenant-1", status: "ACTIVE" }],
    ]);
    await expect(resolveBindingByStoreId(tx, "store-1")).resolves.toEqual({
      tenantId: "tenant-1",
      status: "ACTIVE",
    });
    expect(calls[0].text).toBe(
      'SELECT "tenantId", status FROM "TenantExternalStoreBinding" ' +
        'WHERE "storeId" = $1 LIMIT 1',
    );
    expect(calls[0].params).toEqual(["store-1"]);
    for (const col of SECRET_COLUMNS) {
      expect(calls[0].text).not.toContain(col);
    }
  });

  it("unknown store -> null (service generic-404s)", async () => {
    const { tx } = fakeTx([[]]);
    await expect(resolveBindingByStoreId(tx, "nope")).resolves.toBeNull();
  });
});

describe("resolveBindingByProviderDomain", () => {
  it("binds provider enum-cast + normalised domain; secret-free select", async () => {
    const { tx, calls } = fakeTx([
      [{ tenantId: "tenant-1", status: "PENDING" }],
    ]);
    await expect(
      resolveBindingByProviderDomain(tx, "SHOPIFY", "shop.example.com"),
    ).resolves.toEqual({ tenantId: "tenant-1", status: "PENDING" });
    expect(calls[0].text).toContain('provider = $1::"StoreProvider"');
    expect(calls[0].params).toEqual(["SHOPIFY", "shop.example.com"]);
    // domainNormalised appears only as the WHERE column, never selected.
    expect(calls[0].text.startsWith('SELECT "tenantId", status FROM')).toBe(
      true,
    );
    expect(calls[0].text).not.toContain("identityFingerprint");
    expect(calls[0].text).not.toContain("providerStoreId");
  });

  it("unbound domain -> null, indistinguishable from unknown", async () => {
    const { tx } = fakeTx([[]]);
    await expect(
      resolveBindingByProviderDomain(tx, "WOOCOMMERCE", "x.example.com"),
    ).resolves.toBeNull();
  });
});
