import { setTimeout } from "node:timers/promises";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { resolveActivePlan } from "./entitlement.js";
import type { PlanSubscription } from "./entitlement.js";
import type { PlanCheckout, PolarPlanGateway } from "./gateway.js";
import {
  computeSyncBackoffMs,
  createInMemoryPlanAccessStore,
  DEFAULT_MAX_SYNC_BACKOFF_MS,
  refreshDuePlans,
  reservePlanCheckout,
  syncUserPlan,
} from "./sync.js";
import type { PlanTransitionConfig } from "./transition.js";

const tiers = ["pro", "studio", "scale"] as const;
type PaidTier = (typeof tiers)[number];

const config: PlanTransitionConfig<PaidTier> = {
  products: { pro: "pro-product", scale: undefined, studio: undefined },
  tiers,
};

const day = 86_400_000;
const silentLogger = { error: vi.fn(), warn: vi.fn() };

const fakeGateway = (options: {
  failFor?: Set<string>;
  subscriptions?: Map<string, PlanSubscription>;
  active?: Map<string, PlanSubscription[]>;
  recovered?: Map<string, PlanCheckout>;
}): PolarPlanGateway => ({
  activeSubscriptions: (userId) =>
    options.failFor?.has(userId)
      ? Promise.reject(new Error("Polar 503"))
      : Promise.resolve(options.active?.get(userId) ?? []),
  checkout: () => Promise.reject(new Error("no checkout expected")),
  recoverCheckout: (userId) =>
    Promise.resolve(options.recovered?.get(userId) ?? null),
  subscription: (id) => Promise.resolve(options.subscriptions?.get(id) ?? null),
});

const activeSub = (
  id: string,
  status = "active",
  now = Date.now()
): PlanSubscription => ({
  cancelAtPeriodEnd: false,
  currentPeriodEnd: new Date(now + 30 * day),
  id,
  productId: "pro-product",
  status,
});

describe("plan sync and outage resilience", () => {
  const store = createInMemoryPlanAccessStore<PaidTier>();

  beforeEach(() => {
    store.clear();
    silentLogger.error.mockReset();
    silentLogger.warn.mockReset();
  });

  const seedPaidUser = (
    userId: string,
    subscriptionId: string,
    syncedAgo = day
  ) => {
    store.seed(userId, {
      graceUntil: new Date(Date.now() + 37 * day),
      paidUntil: new Date(Date.now() + 30 * day),
      plan: "pro",
      subscriptionId,
      syncedAt: new Date(Date.now() - syncedAgo),
    });
    return userId;
  };

  it("computes bounded exponential backoff delays", () => {
    expect(computeSyncBackoffMs(1, { baseIntervalMs: 300_000 })).toBe(300_000);
    expect(computeSyncBackoffMs(2, { baseIntervalMs: 300_000 })).toBe(600_000);
    expect(computeSyncBackoffMs(3, { baseIntervalMs: 300_000 })).toBe(1_200_000);
    expect(computeSyncBackoffMs(99)).toBe(DEFAULT_MAX_SYNC_BACKOFF_MS);
  });

  it("keeps syncing other users when one user's Polar read fails and backs off the failing row", async () => {
    const broken = seedPaidUser("u-broken", "sub-broken", 2 * day);
    const healthy = seedPaidUser("u-healthy", "sub-healthy");
    const gateway = fakeGateway({
      active: new Map([[healthy, [activeSub("sub-healthy")]]]),
      failFor: new Set([broken]),
    });

    const result = await refreshDuePlans({
      config,
      gateway,
      logger: silentLogger,
      store,
    });
    expect(result).toEqual({ deferred: 0, failed: 1, synced: 1 });

    const brokenRow = await store.findByUserId(broken);
    const healthyRow = await store.findByUserId(healthy);

    expect(healthyRow?.syncFailures).toBe(0);
    expect(healthyRow?.syncedAt?.getTime()).toBeGreaterThan(Date.now() - 60_000);

    expect(brokenRow).toMatchObject({
      plan: "pro",
      subscriptionId: "sub-broken",
      syncError: "Polar 503",
      syncFailures: 1,
    });
    expect(brokenRow?.nextSyncAt?.getTime()).toBeGreaterThan(Date.now());
    // Still paid: a failing sync is never a cancellation.
    expect(resolveActivePlan(brokenRow, tiers)).toBe("pro");

    // Both rows now have future nextSyncAt, so a second pass is a clean no-op.
    expect(
      await refreshDuePlans({ config, gateway, logger: silentLogger, store })
    ).toEqual({ deferred: 0, failed: 0, synced: 0 });
  });

  it("keeps every paying user paid through a Polar outage", async () => {
    const users = ["a", "b", "c"].map((id) =>
      seedPaidUser(`u-${id}`, `sub-${id}`, 3 * day)
    );
    const gateway = fakeGateway({ failFor: new Set(users) });

    expect(
      await refreshDuePlans({ config, gateway, logger: silentLogger, store })
    ).toMatchObject({ failed: 3, synced: 0 });

    await expect(
      syncUserPlan(users[0]!, { config, gateway, logger: silentLogger, store })
    ).rejects.toThrow("Polar 503");

    for (const userId of users) {
      expect(resolveActivePlan(await store.findByUserId(userId), tiers)).toBe(
        "pro"
      );
    }
  });

  it("downgrades only on an authoritative end", async () => {
    const lapsing = seedPaidUser("u-lapsing", "sub-lapsing");
    const ended = seedPaidUser("u-ended", "sub-ended");
    const vanished = seedPaidUser("u-vanished", "sub-vanished");
    const past = new Date(Date.now() - day);

    const gateway = fakeGateway({
      subscriptions: new Map([
        [
          "sub-lapsing",
          { ...activeSub("sub-lapsing", "past_due"), currentPeriodEnd: past },
        ],
        [
          "sub-ended",
          { ...activeSub("sub-ended", "canceled"), endedAt: past },
        ],
      ]),
    });

    for (const userId of [lapsing, ended, vanished]) {
      await syncUserPlan(userId, { config, gateway, logger: silentLogger, store });
    }

    expect(resolveActivePlan(await store.findByUserId(lapsing), tiers)).toBe(
      "pro"
    );
    expect(await store.findByUserId(ended)).toMatchObject({
      paidUntil: null,
      plan: "free",
      subscriptionId: null,
    });
    // Missing from Polar while still inside paid time: keep access, flag syncError.
    expect(await store.findByUserId(vanished)).toMatchObject({
      plan: "pro",
      subscriptionId: "sub-vanished",
      syncError: "Tracked subscription not found in Polar",
    });
  });

  it("recovers an orphaned checkout reservation via recoverCheckout", async () => {
    const pendingAt = new Date(Date.now() - 60_000);
    store.seed("u-recover", {
      checkoutPendingAt: pendingAt,
      checkoutPlan: "pro",
    });
    const gateway = fakeGateway({
      recovered: new Map([
        [
          "u-recover",
          {
            expiresAt: new Date(Date.now() + 600_000),
            id: "co-recovered",
            status: "open",
            subscriptionId: null,
            url: "https://polar.sh/checkout/recovered",
          },
        ],
      ]),
    });

    await syncUserPlan("u-recover", { config, gateway, store });
    expect(await store.findByUserId("u-recover")).toMatchObject({
      checkoutId: "co-recovered",
      checkoutUrl: "https://polar.sh/checkout/recovered",
    });
  });

  it("defers remaining users when budgetMs is exhausted", async () => {
    seedPaidUser("u-1", "sub-1");
    seedPaidUser("u-2", "sub-2");
    let ticks = 0;
    const now = () => new Date(1_000_000 + ticks++ * 10_000);
    const gateway = fakeGateway({
      active: new Map([
        ["u-1", [activeSub("sub-1")]],
        ["u-2", [activeSub("sub-2")]],
      ]),
    });

    const result = await refreshDuePlans({
      budgetMs: 15_000,
      concurrency: 1,
      config,
      gateway,
      now,
      store,
      userIds: ["u-1", "u-2"],
    });
    expect(result.synced).toBe(1);
    expect(result.deferred).toBe(1);
  });
});

describe("checkout reservation concurrency and failure safety", () => {
  const store = createInMemoryPlanAccessStore<PaidTier>();

  const checkout = {
    expiresAt: new Date(Date.now() + 600_000),
    id: "checkout-id",
    url: "https://polar.sh/checkout/test",
  };

  beforeEach(() => {
    store.clear();
  });

  it("creates only one provider checkout during a concurrent race and reuses it", async () => {
    let calls = 0;
    const create = async () => {
      calls += 1;
      await setTimeout(25);
      return checkout;
    };

    const results = await Promise.allSettled(
      Array.from({ length: 3 }, () =>
        reservePlanCheckout("u-race", "pro", { create, store, tiers })
      )
    );

    expect(calls).toBe(1);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(
      await reservePlanCheckout("u-race", "pro", { create, store, tiers })
    ).toEqual({
      checkoutId: checkout.id,
      reused: true,
      url: checkout.url,
    });
    expect(calls).toBe(1);

    await expect(
      reservePlanCheckout("u-race", "studio", { create, store, tiers })
    ).rejects.toThrow("Another plan");
  });

  it("locks reservation after an ambiguous provider failure, and releases on 4xx rejection", async () => {
    await expect(
      reservePlanCheckout("u-ambiguous", "pro", {
        create: () => Promise.reject(new Error("connection lost")),
        store,
        tiers,
      })
    ).rejects.toThrow("uncertain");

    await expect(
      reservePlanCheckout("u-ambiguous", "pro", {
        create: () => Promise.reject(new Error("must not call")),
        store,
        tiers,
      })
    ).rejects.toThrow("being verified");

    expect(await store.findByUserId("u-ambiguous")).toMatchObject({
      checkoutPlan: "pro",
      paidUntil: null,
      plan: "free",
    });

    // Deterministic 422 rejection releases the reservation so retry succeeds.
    const rejectedError = Object.assign(new Error("Unprocessable"), {
      statusCode: 422,
    });
    await expect(
      reservePlanCheckout("u-rejected", "pro", {
        create: () => Promise.reject(rejectedError),
        store,
        tiers,
      })
    ).rejects.toThrow("rejected");

    expect(
      await reservePlanCheckout("u-rejected", "pro", {
        create: async () => checkout,
        store,
        tiers,
      })
    ).toMatchObject({ reused: false, url: checkout.url });
  });

  it("requires billing portal when user already has a subscription", async () => {
    store.seed("u-existing", { subscriptionId: "sub-existing" });
    await expect(
      reservePlanCheckout("u-existing", "pro", {
        create: () => Promise.reject(new Error("must not call provider")),
        store,
        tiers,
      })
    ).rejects.toThrow("already have a subscription");
  });
});
