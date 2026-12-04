import { describe, expect, it } from "vitest";

import {
  createEmptyPlanAccessRecord,
  DEFAULT_CHECKOUT_RESERVATION_TTL_MS,
  DEFAULT_CHECKOUT_STALE_MS,
  nextPlanAccess,
} from "./transition.js";
import type { PlanObservation, PlanTransitionConfig } from "./transition.js";

const now = new Date("2026-11-07T12:00:00Z");
const tiers = ["pro", "studio", "scale"] as const;
type PaidTier = (typeof tiers)[number];

const config: PlanTransitionConfig<PaidTier> = {
  products: { pro: "pro-product", scale: undefined, studio: undefined },
  tiers,
};
const ago = (ms: number) => new Date(now.getTime() - ms);

const row = (overrides: Parameters<typeof createEmptyPlanAccessRecord<PaidTier>>[2]) =>
  createEmptyPlanAccessRecord<PaidTier>("user", "free", overrides);

const nothing: PlanObservation = { active: [], checkout: null, tracked: null };

const checkout = (
  status: string,
  subscriptionId: string | null = null,
  expiresAt = ago(-60_000)
) => ({
  expiresAt,
  id: "co",
  status,
  subscriptionId,
  url: "https://polar.sh/checkout/co",
});

describe("plan access transition state machine", () => {
  it("returns null when there is no previous row and no active entitlement", () => {
    expect(nextPlanAccess(null, nothing, config, now)).toBeNull();
  });

  it("releases a reservation no checkout was ever found for after its TTL deadline", () => {
    const stuck = row({
      checkoutPendingAt: ago(DEFAULT_CHECKOUT_RESERVATION_TTL_MS + 1),
      checkoutPlan: "pro",
    });
    expect(nextPlanAccess(stuck, nothing, config, now)).toMatchObject({
      checkoutPendingAt: null,
      checkoutPlan: null,
    });
    const fresh = row({ checkoutPendingAt: ago(60_000), checkoutPlan: "pro" });
    expect(nextPlanAccess(fresh, nothing, config, now)).not.toHaveProperty(
      "checkoutPendingAt"
    );
  });

  it("hands a paid checkout to its subscription even before it is active", () => {
    const open = row({ checkoutId: "co", checkoutPendingAt: ago(60_000) });
    const subscription = {
      currentPeriodEnd: ago(-86_400_000),
      id: "sub-new",
      productId: "pro-product",
      status: "incomplete",
    };
    const observed: PlanObservation = {
      active: [],
      checkout: checkout("succeeded", "sub-new"),
      tracked: subscription,
    };
    expect(nextPlanAccess(open, observed, config, now)).toMatchObject({
      checkoutId: null,
      checkoutPendingAt: null,
      subscriptionId: "sub-new",
    });
    const ended: PlanObservation = {
      ...observed,
      tracked: { ...subscription, status: "incomplete_expired" },
    };
    expect(nextPlanAccess(open, ended, config, now)).toMatchObject({
      checkoutPendingAt: null,
      plan: "free",
      subscriptionId: null,
    });
  });

  it("keeps an open checkout and releases expired, failed, or stale ones", () => {
    const open = row({ checkoutId: "co", checkoutPendingAt: ago(60_000) });
    expect(
      nextPlanAccess(open, { ...nothing, checkout: checkout("open") }, config, now)
    ).toMatchObject({ checkoutId: "co", checkoutUrl: expect.any(String) });

    for (const status of ["expired", "failed"]) {
      expect(
        nextPlanAccess(
          open,
          { ...nothing, checkout: checkout(status) },
          config,
          now
        )
      ).toMatchObject({ checkoutId: null, checkoutPendingAt: null });
    }

    const staleCheckout = checkout(
      "open",
      null,
      ago(DEFAULT_CHECKOUT_STALE_MS + 1)
    );
    expect(
      nextPlanAccess(open, { ...nothing, checkout: staleCheckout }, config, now)
    ).toMatchObject({ checkoutId: null, checkoutPendingAt: null });
  });

  it("keeps a vanished tracked subscription while paid, then detaches once expired", () => {
    const activePaid = row({
      graceUntil: ago(-86_400_000 * 7),
      paidUntil: ago(-86_400_000),
      plan: "pro",
      subscriptionId: "sub-missing",
    });
    const missingObserved: PlanObservation = {
      active: [],
      checkout: null,
      tracked: "missing",
    };
    expect(nextPlanAccess(activePaid, missingObserved, config, now)).toMatchObject({
      syncError: "Tracked subscription not found in Polar",
      syncFailures: 0,
    });
    expect(nextPlanAccess(activePaid, missingObserved, config, now)).not.toHaveProperty(
      "plan"
    );

    const expiredPaid = row({
      graceUntil: ago(1_000),
      paidUntil: ago(86_400_000),
      plan: "pro",
      subscriptionId: "sub-missing",
    });
    expect(nextPlanAccess(expiredPaid, missingObserved, config, now)).toMatchObject({
      plan: "free",
      subscriptionId: null,
      syncError: "Tracked subscription not found in Polar",
    });
  });

  it("keeps last known state and records a warning on unknown Polar subscription status", () => {
    const paid = row({
      paidUntil: ago(-86_400_000),
      plan: "pro",
      subscriptionId: "sub-1",
    });
    const unknownObserved: PlanObservation = {
      active: [],
      checkout: null,
      tracked: {
        currentPeriodEnd: ago(-86_400_000),
        id: "sub-1",
        productId: "pro-product",
        status: "future_polar_state",
      },
    };
    const patch = nextPlanAccess(paid, unknownObserved, config, now);
    expect(patch).toMatchObject({
      syncError: "Unknown subscription status future_polar_state",
    });
    expect(patch).not.toHaveProperty("plan");
  });
});
