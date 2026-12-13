// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { syncPolarCustomer } from "./core/customer-sync.js";
import { resolvePlanEntitlement } from "./core/entitlement.js";
import type { PlanSubscription } from "./core/entitlement.js";
import {
  createPolarPlanGateway,
  recoverCustomerCheckout,
} from "./core/gateway.js";
import type { PolarPlanGateway } from "./core/gateway.js";
import { formatPlanPrice, PlanType, SubscriptionInterval } from "./core/plans.js";
import type { PaymentPlan } from "./core/plans.js";
import {
  buildCheckoutStartedConversion,
  buildConversionPayload,
  buildPurchaseCompletedConversion,
  sendPostHogConversion,
} from "./core/purchase-tracking.js";
import {
  createInMemoryPlanAccessStore,
  refreshDuePlans,
  reservePlanCheckout,
  syncUserPlan,
} from "./core/sync.js";
import {
  createEmptyPlanAccessRecord,
  nextPlanAccess,
} from "./core/transition.js";
import type { PlanTransitionConfig } from "./core/transition.js";
import { ActiveSubscriptionCard } from "./react/active-subscription-card.js";
import { BillingIntervalToggle } from "./react/billing-interval-toggle.js";
import { PlanCard } from "./react/plan-card.js";
import { PricingGrid } from "./react/pricing-grid.js";

const tiers = ["pro", "studio", "scale"] as const;
type PaidTier = (typeof tiers)[number];
const config: PlanTransitionConfig<PaidTier> = {
  products: { pro: "prod-pro", scale: "prod-scale", studio: "prod-studio" },
  tiers,
};
const day = 86_400_000;

describe("kitze-polar-kit audit regressions", () => {
  it("prevents concurrent older observations and late failures from overwriting newer renewals", async () => {
    const store = createInMemoryPlanAccessStore<PaidTier>();
    const baseNow = new Date("2026-11-01T00:00:00Z");
    store.seed("u1", {
      graceUntil: new Date(baseNow.getTime() + 10 * day),
      paidUntil: new Date(baseNow.getTime() + 3 * day),
      plan: "pro",
      subscriptionId: "sub-1",
    });

    let resolveOlder!: (subs: PlanSubscription[]) => void;
    let resolveNewer!: (subs: PlanSubscription[]) => void;
    let call = 0;
    const gateway: PolarPlanGateway = {
      activeSubscriptions: () => {
        call += 1;
        if (call === 1) {
          return new Promise((r) => {
            resolveOlder = r;
          });
        }
        return new Promise((r) => {
          resolveNewer = r;
        });
      },
      checkout: async () => null,
      recoverCheckout: async () => null,
      subscription: async () => null,
    };

    const olderSync = syncUserPlan("u1", {
      config,
      gateway,
      maxAttempts: 1,
      now: () => baseNow,
      store,
    });
    const newerSync = syncUserPlan("u1", {
      config,
      gateway,
      maxAttempts: 1,
      now: () => new Date(baseNow.getTime() + 1_000),
      store,
    });

    await vi.waitFor(() => {
      expect(typeof resolveOlder).toBe("function");
      expect(typeof resolveNewer).toBe("function");
    });

    // Resolve newer renewal first (paidUntil +60d)
    resolveNewer([
      {
        amount: 2000,
        currency: "usd",
        currentPeriodEnd: new Date(baseNow.getTime() + 60 * day),
        id: "sub-1",
        productId: "prod-pro",
        status: "active",
      },
    ]);
    expect(await newerSync).toEqual({ applied: true });

    // Resolve older observation last (paidUntil +5d) -> must NOT regress newer renewal
    resolveOlder([
      {
        amount: 1000,
        currency: "usd",
        currentPeriodEnd: new Date(baseNow.getTime() + 5 * day),
        id: "sub-1",
        productId: "prod-pro",
        status: "active",
      },
    ]);
    expect(await olderSync).toEqual({ applied: false });
    expect((await store.findByUserId("u1"))?.paidUntil?.getTime()).toBe(
      baseNow.getTime() + 60 * day
    );

    // Late failure after newer success must not corrupt healthy row
    let rejectLate!: (err: Error) => void;
    const lateFailGateway: PolarPlanGateway = {
      activeSubscriptions: () =>
        new Promise((_resolve, reject) => {
          rejectLate = reject;
        }),
      checkout: async () => null,
      recoverCheckout: async () => null,
      subscription: async () => null,
    };
    const failingSync = syncUserPlan("u1", {
      config,
      gateway: lateFailGateway,
      logger: { error: vi.fn() },
      now: () => new Date(baseNow.getTime() + 2_000),
      store,
    });
    // Intervening mutation bumps revision
    await vi.waitFor(() => {
      expect(typeof rejectLate).toBe("function");
    });
    await store.update("u1", { syncedAt: new Date(baseNow.getTime() + 3_000) });
    rejectLate(new Error("late 503"));
    await expect(failingSync).rejects.toThrow("late 503");
    const finalRow = await store.findByUserId("u1");
    expect(finalRow?.syncFailures).toBe(0);
    expect(finalRow?.syncError).toBeNull();
  });

  it("protects checkout reservation finalization and rejection with reservation ownership", async () => {
    const store = createInMemoryPlanAccessStore<PaidTier>();
    let resolveCreate!: (val: { id: string; url: string; expiresAt: Date }) => void;
    let capturedReservationId = "";

    const p = reservePlanCheckout("u-own", "pro", {
      create: ({ reservationId }) => {
        capturedReservationId = reservationId;
        return new Promise((resolve) => {
          resolveCreate = resolve;
        });
      },
      store,
      tiers,
    });

    // Wait for reservation write
    await vi.waitFor(async () => {
      expect((await store.findByUserId("u-own"))?.checkoutReservationId).toBeTruthy();
    });
    expect(capturedReservationId).toBeTruthy();

    // Background reconciliation clears reservation and assigns a subscription
    await store.update("u-own", {
      checkoutPendingAt: null,
      checkoutPlan: null,
      checkoutReservationId: null,
      plan: "pro",
      subscriptionId: "sub-reconciled",
    });

    resolveCreate({
      expiresAt: new Date(Date.now() + 60_000),
      id: "co-stale",
      url: "https://polar.sh/co-stale",
    });
    await p;

    const row = await store.findByUserId("u-own");
    expect(row?.subscriptionId).toBe("sub-reconciled");
    expect(row?.checkoutId).toBeNull();
  });

  it("retains newly discovered checkout subscription on initial 404, handles missing checkout 404, preserves higher tier on missing sub, clears canceled grace, and does not reuse non-open checkout URLs", () => {
    const now = new Date("2026-11-10T00:00:00Z");

    // 1. Newly completed checkout with subscription returning 404 on first read
    const pendingRow = createEmptyPlanAccessRecord<PaidTier>("u1", "free", {
      checkoutId: "co-1",
      checkoutPendingAt: new Date(now.getTime() - 10_000),
      checkoutPlan: "pro",
    });
    const firstPatch = nextPlanAccess(
      pendingRow,
      {
        active: [],
        checkout: {
          expiresAt: new Date(now.getTime() + 60_000),
          id: "co-1",
          status: "succeeded",
          subscriptionId: "sub-brand-new",
          url: "https://polar.sh/co-1",
        },
        tracked: "missing",
      },
      config,
      now
    );
    expect(firstPatch).toMatchObject({
      checkoutId: null,
      checkoutUrl: null,
      subscriptionId: "sub-brand-new",
    });
    expect(firstPatch?.checkoutPendingAt).toBeInstanceOf(Date);

    // 2. Missing higher-tier subscription does not downgrade to lower active tier
    const studioRow = createEmptyPlanAccessRecord<PaidTier>("u2", "free", {
      graceUntil: new Date(now.getTime() + 10 * day),
      paidUntil: new Date(now.getTime() + 5 * day),
      plan: "studio",
      subscriptionId: "sub-studio",
    });
    const preservePatch = nextPlanAccess(
      studioRow,
      {
        active: [
          {
            currentPeriodEnd: new Date(now.getTime() + 30 * day),
            id: "sub-pro",
            productId: "prod-pro",
            status: "active",
          },
        ],
        checkout: null,
        tracked: "missing",
      },
      config,
      now
    );
    expect(preservePatch).not.toHaveProperty("plan");
    expect(preservePatch?.syncError).toContain("not found");

    // 3. Cancellation observed after period end ends subscription instead of keeping stale grace
    const canceledPatch = nextPlanAccess(
      studioRow,
      {
        active: [
          {
            cancelAtPeriodEnd: true,
            currentPeriodEnd: new Date(now.getTime() - 1_000),
            id: "sub-studio",
            productId: "prod-studio",
            status: "active",
          },
        ],
        checkout: null,
        tracked: null,
      },
      config,
      now
    );
    expect(canceledPatch).toMatchObject({
      graceUntil: null,
      paidUntil: null,
      plan: "free",
      subscriptionId: null,
    });

    // 4. Confirmed/succeeded checkout without subscriptionId clears reusable checkoutUrl
    const confirmedPatch = nextPlanAccess(
      pendingRow,
      {
        active: [],
        checkout: {
          expiresAt: new Date(now.getTime() + 60_000),
          id: "co-1",
          status: "confirmed",
          subscriptionId: null,
          url: "https://polar.sh/co-1",
        },
        tracked: null,
      },
      config,
      now
    );
    expect(confirmedPatch).toMatchObject({
      checkoutId: "co-1",
      checkoutUrl: null,
    });

    // 5. Permanently missing checkout (404) clears once stale/expired and does not throw
    const missingExpiredRow = createEmptyPlanAccessRecord<PaidTier>("u3", "free", {
      checkoutExpiresAt: new Date(now.getTime() - 2 * day),
      checkoutId: "co-deleted",
    });
    const missingPatch = nextPlanAccess(
      missingExpiredRow,
      { active: [], checkout: "missing", tracked: null },
      config,
      now
    );
    expect(missingPatch).toMatchObject({
      checkoutId: null,
      checkoutUrl: null,
    });
  });

  it("correlates checkout recovery by reservationId with clock skew and normalizes checkout 404 in gateway", async () => {
    const startedAt = new Date("2026-11-10T12:00:00Z");
    const client = {
      checkouts: {
        get: async () => {
          throw Object.assign(new Error("Not Found"), { statusCode: 404 });
        },
        list: async () =>
          (async function* () {
            yield {
              result: {
                items: [
                  {
                    createdAt: new Date(startedAt.getTime() + 5_000),
                    expiresAt: new Date(startedAt.getTime() + 60_000),
                    id: "co-other-plan",
                    metadata: { reservationId: "res-other", userId: "u1" },
                    status: "open",
                    subscriptionId: null,
                    url: "https://polar.sh/other",
                  },
                  {
                    // Created 2s before local startedAt due to clock skew
                    createdAt: new Date(startedAt.getTime() - 2_000),
                    expiresAt: new Date(startedAt.getTime() + 60_000),
                    id: "co-mine",
                    metadata: { reservationId: "res-mine", userId: "u1" },
                    status: "open",
                    subscriptionId: null,
                    url: "https://polar.sh/mine",
                  },
                ],
              },
            };
          })(),
      },
      customers: { getStateExternal: async () => ({ activeSubscriptions: [] }) },
      subscriptions: {
        get: async () => {
          throw Object.assign(new Error("Not Found"), { statusCode: 404 });
        },
      },
    };

    const recovered = await recoverCustomerCheckout(
      client,
      { metadataKey: "userId", metadataValue: "u1", reservationId: "res-mine", userId: "u1" },
      startedAt
    );
    expect(recovered?.id).toBe("co-mine");

    const gw = createPolarPlanGateway({ client });
    expect(await gw.checkout("co-missing")).toBeNull();
  });

  it("selects same-tier subscriptions deterministically regardless of input order", () => {
    const now = new Date("2026-11-10T00:00:00Z");
    const graceSub: PlanSubscription = {
      currentPeriodEnd: new Date(now.getTime() - day),
      id: "sub-a",
      productId: "prod-pro",
      status: "past_due",
    };
    const paidSub: PlanSubscription = {
      currentPeriodEnd: new Date(now.getTime() + 30 * day),
      id: "sub-b",
      productId: "prod-pro",
      status: "active",
    };

    const r1 = resolvePlanEntitlement([graceSub, paidSub], {
      now,
      products: config.products,
      tiers,
    });
    const r2 = resolvePlanEntitlement([paidSub, graceSub], {
      now,
      products: config.products,
      tiers,
    });
    expect(r1?.subscriptionId).toBe("sub-b");
    expect(r2?.subscriptionId).toBe("sub-b");
  });

  it("does not count unapplied syncs as synced and aborts stalled in-flight requests when budgetMs elapses", async () => {
    const store = createInMemoryPlanAccessStore<PaidTier>();
    store.seed("u1", { subscriptionId: "sub-1" });

    // Missing gateway -> applied: false -> synced must be 0, deferred 1
    const noGw = await refreshDuePlans({
      config,
      gateway: null,
      store,
      userIds: ["u1"],
    });
    expect(noGw).toEqual({ deferred: 1, failed: 0, synced: 0 });

    // Abort-aware stalled gateway respects budgetMs
    const stalledGw: PolarPlanGateway = {
      activeSubscriptions: (_userId, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () =>
            reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
          );
        }),
      checkout: async () => null,
      recoverCheckout: async () => null,
      subscription: async () => null,
    };
    const budgetRes = await refreshDuePlans({
      budgetMs: 25,
      config,
      gateway: stalledGw,
      store,
      userIds: ["u1"],
    });
    expect(budgetRes).toEqual({ deferred: 1, failed: 0, synced: 0 });
  });

  it("handles formatter errors, multi-record customer lookup, currency exponents, payload identity protection, and throwing loggers", async () => {
    const throwingLogger = {
      error: () => {
        throw new Error("logger exploded");
      },
      warn: () => {
        throw new Error("warn exploded");
      },
    };

    // 1. Throwing formatExternalId caught when throwOnError is false
    const client = {
      customers: {
        create: vi.fn(),
        list: vi.fn(),
        update: vi.fn(),
      },
    };
    const fmtErr = await syncPolarCustomer(
      { email: "a@b.com", id: "u1" },
      {
        client,
        formatExternalId: () => {
          throw new Error("bad id");
        },
        logger: throwingLogger,
      }
    );
    expect(fmtErr.status).toBe("error");

    // 2. Multiple customer records: exact match wins regardless of order; otherwise ambiguous
    client.customers.list.mockResolvedValueOnce({
      result: {
        items: [
          { externalId: "other:u1", id: "c1" },
          { externalId: "app:u1", id: "c2" },
        ],
      },
    });
    const matched = await syncPolarCustomer(
      { email: "a@b.com", id: "u1" },
      { client, logger: throwingLogger, namespace: "app" }
    );
    expect(matched).toEqual({
      customerId: "c2",
      externalId: "app:u1",
      status: "already_linked",
    });

    client.customers.list.mockResolvedValueOnce({
      result: {
        items: [
          { externalId: null, id: "c1" },
          { externalId: null, id: "c2" },
        ],
      },
    });
    const ambig = await syncPolarCustomer(
      { email: "a@b.com", id: "u1" },
      { client, logger: throwingLogger, namespace: "app" }
    );
    expect(ambig).toEqual({
      customerIds: ["c1", "c2"],
      requestedExternalId: "app:u1",
      status: "ambiguous",
    });

    // 3. Currency formatting and minor-unit conversions for USD, JPY, KWD
    expect(formatPlanPrice(1000, { currency: "JPY", fromCents: true })).toBe("¥1,000");
    expect(
      formatPlanPrice(1.234, { currency: "KWD", stripTrailingZeros: false })
    ).toContain("1.234");
    expect(
      buildCheckoutStartedConversion({
        checkoutId: "c1",
        currency: "JPY",
        deviceId: "d1",
        distinctId: "u1",
        isTest: true,
        plan: "pro",
        priceCents: 1500,
      }).properties.price
    ).toBe(1500);
    expect(
      buildPurchaseCompletedConversion(
        {
          billingReason: "purchase",
          checkoutId: "c1",
          currency: "KWD",
          id: "o1",
          metadata: { app: "demo", userId: "u1" },
          netAmount: 1234,
          productId: "p1",
        },
        { app: "demo", isTest: true }
      )?.properties.revenue
    ).toBe(1.234);

    // 4. Authoritative payload fields cannot be overwritten by custom properties
    const payload = buildConversionPayload(
      {
        event: "purchase_completed",
        id: "ord_1",
        properties: {
          $insert_id: "spoofed",
          app: "spoofed-app",
          distinct_id: "spoofed-user",
          plan: "pro",
        },
        userId: "real-user",
      },
      { app: "real-app" }
    );
    expect(payload.properties.$insert_id).not.toBe("spoofed");
    expect(payload.properties.app).toBe("real-app");
    expect(payload.properties.distinct_id).toBe("real-user");

    // 5. Throwing logger does not reject sendPostHogConversion
    const delivered = await sendPostHogConversion(
      { event: "test", id: "1", properties: {}, userId: "u1" },
      {
        apiKey: "phc_test",
        fetch: async () => new Response("err", { status: 500 }),
        host: "https://ph.test",
        logger: throwingLogger,
      }
    );
    expect(delivered).toBe(false);
  });

  it("pairs per-family annual savings, handles lifetime-only/async catalogs, guards invalid subscription dates, hides canceling renewal text, and disables inert PlanCard CTAs", () => {
    const multiTierPlans: PaymentPlan[] = [
      {
        family: "basic",
        interval: SubscriptionInterval.Monthly,
        name: "Basic",
        priceAmount: 10,
        productId: "p1",
        slug: "basic-monthly",
        type: PlanType.Subscription,
      },
      {
        family: "basic",
        interval: SubscriptionInterval.Annual,
        name: "Basic Annual",
        priceAmount: 100,
        productId: "p2",
        slug: "basic-annual",
        type: PlanType.Subscription,
      },
      {
        family: "pro",
        interval: SubscriptionInterval.Monthly,
        name: "Pro",
        priceAmount: 20,
        productId: "p3",
        slug: "pro-monthly",
        type: PlanType.Subscription,
      },
      {
        family: "pro",
        interval: SubscriptionInterval.Annual,
        name: "Pro Annual",
        priceAmount: 240, // 0% savings
        productId: "p4",
        slug: "pro-annual",
        type: PlanType.Subscription,
      },
    ];

    const { rerender } = render(
      <PricingGrid plans={multiTierPlans} showIntervalToggle />
    );
    // Basic Annual gets 17% badge; Pro Annual has 0% savings -> only 1 card savings badge (+ 1 toggle badge)
    expect(screen.getAllByText("Save 17%")).toHaveLength(2);

    // Lifetime-only catalog in select mode renders the lifetime plan instead of empty grid
    const lifetimeOnly: PaymentPlan[] = [
      {
        name: "Lifetime",
        priceAmount: 99,
        productId: "p-life",
        slug: "lifetime",
        type: PlanType.OneTime,
      },
    ];
    rerender(
      <PricingGrid
        plans={lifetimeOnly}
        showIntervalToggle
        toggleMode="select"
      />
    );
    expect(screen.getAllByText("Lifetime").length).toBeGreaterThanOrEqual(1);

    // Invalid dates do not crash ActiveSubscriptionCard, and canceling hides renewal wording
    render(
      <ActiveSubscriptionCard
        subscription={{
          amount: 1900,
          cancelAtPeriodEnd: true,
          currency: "USD",
          currentPeriodEnd: "not-a-date",
          graceUntil: "also-invalid",
          id: "sub-bad",
          recurringInterval: "month",
          status: "active",
        }}
      />
    );
    expect(screen.getByText("Cancels on Unknown date")).toBeTruthy();
    expect(screen.queryByText(/Renews every/)).toBeNull();

    // PlanCard without actionUrl/onSelect/renderAction renders a disabled button
    render(<PlanCard features={["Feature"]} name="NoAction" price="$0" />);
    const btn = screen.getByRole("button", { name: "Get started" });
    expect((btn as HTMLButtonElement).disabled).toBe(true);

    // Compile-time check: custom union without options is rejected by TypeScript
    type Custom = "a" | "b";
    const _invalid = (
      // @ts-expect-error custom union requires explicit options
      <BillingIntervalToggle<Custom> onChange={() => {}} value="a" />
    );
    expect(_invalid).toBeTruthy();
  });
});
