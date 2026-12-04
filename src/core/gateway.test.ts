import { describe, expect, it, vi } from "vitest";

import {
  createPolarPlanGateway,
  formatPolarExternalId,
  getPolarCustomerState,
  isCheckoutRejectedError,
  isPolarNotFoundError,
  parsePolarExternalId,
  recoverCustomerCheckout,
} from "./gateway.js";
import type { PolarSdkGatewayClient, RecoverablePolarCheckout } from "./gateway.js";

const asyncPages = <T,>(pages: T[][]) => ({
  async *[Symbol.asyncIterator]() {
    for (const items of pages) {
      yield { result: { items } };
    }
  },
});

describe("Polar plan gateway and external ID helpers", () => {
  it("formats and parses namespaced Polar external IDs", () => {
    expect(formatPolarExternalId("u_123", "gifs")).toBe("gifs:u_123");
    expect(formatPolarExternalId("u_123")).toBe("u_123");
    expect(parsePolarExternalId("gifs:u_123", "gifs")).toBe("u_123");
    expect(parsePolarExternalId("flavors:u_123", "gifs")).toBeNull();
    expect(parsePolarExternalId("u_123")).toBe("u_123");
  });

  it("classifies 404 and deterministic checkout rejection errors", () => {
    const err404 = Object.assign(new Error("not found"), { statusCode: 404 });
    const err422 = Object.assign(new Error("invalid"), { statusCode: 422 });
    const err503 = Object.assign(new Error("unavailable"), { statusCode: 503 });

    expect(isPolarNotFoundError(err404)).toBe(true);
    expect(isPolarNotFoundError(err503)).toBe(false);
    expect(isPolarNotFoundError(new Error("network"))).toBe(false);

    expect(isCheckoutRejectedError(err422)).toBe(true);
    expect(isCheckoutRejectedError(err404)).toBe(true);
    expect(isCheckoutRejectedError(err503)).toBe(false);
    expect(isCheckoutRejectedError(new Error("ECONNRESET"))).toBe(false);
  });

  it("returns null on 404 from getPolarCustomerState and rethrows 5xx errors", async () => {
    const notFound = Object.assign(new Error("missing"), { statusCode: 404 });
    const serverErr = Object.assign(new Error("down"), { statusCode: 500 });

    expect(
      await getPolarCustomerState(
        {
          customers: {
            getStateExternal: vi.fn(async () => {
              throw notFound;
            }),
          },
        },
        "u_1",
        { namespace: "gifs" }
      )
    ).toBeNull();

    await expect(
      getPolarCustomerState(
        {
          customers: {
            getStateExternal: vi.fn(async () => {
              throw serverErr;
            }),
          },
        },
        "u_1"
      )
    ).rejects.toThrow("down");
  });

  it("recovers matching checkout created after startedAt across pages and stops early", async () => {
    const startedAt = new Date("2026-11-01T10:00:00Z");
    const items: RecoverablePolarCheckout[] = [
      {
        createdAt: new Date("2026-11-01T10:05:00Z"),
        expiresAt: new Date("2026-11-01T11:05:00Z"),
        id: "co_other_app",
        metadata: { apiUserId: "other" },
        status: "open",
        subscriptionId: null,
        url: "https://polar.sh/c/other",
      },
      {
        createdAt: new Date("2026-11-01T10:02:00Z"),
        expiresAt: new Date("2026-11-01T11:02:00Z"),
        id: "co_match",
        metadata: { apiUserId: "u_1" },
        status: "open",
        subscriptionId: null,
        url: "https://polar.sh/c/match",
      },
      {
        createdAt: new Date("2026-11-01T09:50:00Z"),
        expiresAt: new Date("2026-11-01T10:50:00Z"),
        id: "co_old",
        metadata: { apiUserId: "u_1" },
        status: "expired",
        subscriptionId: null,
        url: "https://polar.sh/c/old",
      },
    ];

    const list = vi.fn(async () => asyncPages([items.slice(0, 1), items.slice(1)]));
    const recovered = await recoverCustomerCheckout(
      { checkouts: { get: vi.fn(), list } },
      { metadataKey: "apiUserId", metadataValue: "u_1", userId: "u_1" },
      startedAt,
      { namespace: "gifs" }
    );

    expect(list).toHaveBeenCalledWith({
      externalCustomerId: "gifs:u_1",
      limit: 100,
      sorting: ["-created_at"],
    });
    expect(recovered?.id).toBe("co_match");
  });

  it("wraps Polar SDK client cleanly with createPolarPlanGateway", async () => {
    const sub = {
      currentPeriodEnd: new Date("2026-12-01T00:00:00Z"),
      id: "sub_1",
      productId: "prod_pro",
      status: "active",
    };
    const notFound = Object.assign(new Error("404"), { statusCode: 404 });
    const client: PolarSdkGatewayClient = {
      checkouts: {
        get: vi.fn(async ({ id }) => ({
          expiresAt: new Date("2026-12-01T00:00:00Z"),
          id,
          status: "open",
          subscriptionId: null,
          url: `https://polar.sh/c/${id}`,
        })),
        list: vi.fn(async () => asyncPages<RecoverablePolarCheckout>([])),
      },
      customers: {
        getStateExternal: vi.fn(async () => ({ activeSubscriptions: [sub] })),
      },
      subscriptions: {
        get: vi.fn(async ({ id }) => {
          if (id === "missing") {
            throw notFound;
          }
          return sub;
        }),
      },
    };

    const gateway = createPolarPlanGateway({
      checkoutMetadataKey: "apiUserId",
      client,
      namespace: "gifs",
    });

    expect(await gateway.activeSubscriptions("u_1")).toEqual([sub]);
    expect(await gateway.subscription("sub_1")).toEqual(sub);
    expect(await gateway.subscription("missing")).toBeNull();
    expect(await gateway.checkout("co_1")).toMatchObject({ id: "co_1" });
    expect(await gateway.recoverCheckout("u_1", new Date())).toBeNull();
  });
});
