import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const revalidateTag = vi.fn();
vi.mock("next/cache", () => ({
  revalidateTag: (...args: unknown[]) => revalidateTag(...args),
}));

import { POST } from "../route";

const TENANT_ID = "00000000-0000-4000-8000-000000000001";
const OTHER_TENANT_ID = "00000000-0000-4000-8000-000000000002";

function request(url: string, secret?: string): Request {
  return new Request(url, {
    method: "POST",
    headers: secret ? { "x-revalidation-secret": secret } : {},
  });
}

describe("POST /api/revalidate (storefront)", () => {
  beforeEach(() => {
    revalidateTag.mockClear();
    process.env.REVALIDATION_SECRET = "reval-secret";
  });

  afterEach(() => {
    delete process.env.REVALIDATION_SECRET;
  });

  it("revalidates only tags scoped to the requested tenant", async () => {
    const res = await POST(
      request(
        `https://shop.example.com/api/revalidate?tags=products,config&tenantId=${TENANT_ID}`,
        "reval-secret",
      ),
    );

    expect(res.status).toBe(200);
    expect(revalidateTag).toHaveBeenCalledTimes(2);
    expect(revalidateTag).toHaveBeenCalledWith(`t:${TENANT_ID}:products`, {
      expire: 0,
    });
    expect(revalidateTag).toHaveBeenCalledWith(`t:${TENANT_ID}:config`, {
      expire: 0,
    });
  });

  it("website purge also expires the tenant fan-out tag (host-fallback entries)", async () => {
    const websiteId = "00000000-0000-4000-8000-0000000000aa";
    const res = await POST(
      new Request("https://shop.example.com/api/revalidate", {
        method: "POST",
        headers: {
          "x-revalidation-secret": "reval-secret",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          tenantId: TENANT_ID,
          websiteId,
          tags: ["config"],
        }),
      }),
    );
    expect(res.status).toBe(200);
    expect(revalidateTag).toHaveBeenCalledWith(
      `t:${TENANT_ID}:w:${websiteId}:config`,
      { expire: 0 },
    );
    expect(revalidateTag).toHaveBeenCalledWith(`t:${TENANT_ID}:config`, {
      expire: 0,
    });
  });

  it("ignores tags pre-scoped to a different tenant", async () => {
    const res = await POST(
      request(
        `https://shop.example.com/api/revalidate?tags=t:${OTHER_TENANT_ID}:products&tenantId=${TENANT_ID}`,
        "reval-secret",
      ),
    );

    expect(res.status).toBe(400);
    expect(revalidateTag).not.toHaveBeenCalled();
  });

  it("fails closed without the shared secret", async () => {
    const res = await POST(
      request(
        `https://shop.example.com/api/revalidate?tags=products&tenantId=${TENANT_ID}`,
      ),
    );

    expect(res.status).toBe(401);
    expect(revalidateTag).not.toHaveBeenCalled();
  });

  it("fails closed when REVALIDATION_SECRET is unset", async () => {
    delete process.env.REVALIDATION_SECRET;
    const res = await POST(
      request(
        `https://shop.example.com/api/revalidate?tags=products&tenantId=${TENANT_ID}`,
        "reval-secret",
      ),
    );

    expect(res.status).toBe(401);
    expect(revalidateTag).not.toHaveBeenCalled();
  });

  it("requires a tenantId UUID", async () => {
    const res = await POST(
      request(
        "https://shop.example.com/api/revalidate?tags=products",
        "reval-secret",
      ),
    );

    expect(res.status).toBe(400);
    expect(revalidateTag).not.toHaveBeenCalled();
  });
});
