import { describe, expect, it } from "vitest";

import {
  DEFAULT_PLAN_GRACE_MS,
  planForProduct,
  resolveActivePlan,
  resolveEntitlementState,
  resolvePlanEntitlement,
  subscriptionPhase,
} from "./entitlement.js";

const now = new Date("2026-09-06T12:00:00Z");
const future = new Date("2026-10-06T12:00:00Z");
const tiers = ["pro", "studio", "scale"] as const;
const products = {
  pro: "pro-product",
  scale: "scale-product",
  studio: "studio-product",
};

const subscription = (productId: string, status = "active") => ({
  cancelAtPeriodEnd: false,
  currentPeriodEnd: future,
  id: productId,
  productId,
  status,
});
const ago = (ms: number) => new Date(now.getTime() - ms);

describe("plan entitlements and outage grace periods", () => {
  it("accepts only configured plan products in a paid phase and chooses the highest tier", () => {
    const result = resolvePlanEntitlement(
      [
        subscription("pro-product"),
        subscription("studio-product"),
        subscription("scale-product"),
        subscription("sponsor-product"),
      ],
      { now, products, tiers }
    );
    expect(result?.plan).toBe("scale");
    expect(
      resolvePlanEntitlement([subscription("sponsor-product")], {
        now,
        products,
        tiers,
      })
    ).toBeNull();
    expect(
      resolvePlanEntitlement(
        [{ ...subscription("pro-product", "canceled"), currentPeriodEnd: now }],
        { now, products, tiers }
      )
    ).toBeNull();
    expect(
      resolvePlanEntitlement([subscription("pro-product", "incomplete")], {
        now,
        products,
        tiers,
      })
    ).toBeNull();
  });

  it("maps product IDs to configured tiers", () => {
    expect(planForProduct("studio-product", tiers, products)).toBe("studio");
    expect(planForProduct("unknown-product", tiers, products)).toBeNull();
  });

  it("keeps a renewing or past_due subscription in grace past its period end", () => {
    const renewing = {
      ...subscription("pro-product"),
      currentPeriodEnd: ago(60_000),
    };
    expect(
      resolvePlanEntitlement([renewing], { now, products, tiers })
    ).toMatchObject({
      graceUntil: new Date(
        renewing.currentPeriodEnd.getTime() + DEFAULT_PLAN_GRACE_MS
      ),
      plan: "pro",
    });
    expect(
      subscriptionPhase({ ...renewing, status: "past_due" }, now).kind
    ).toBe("entitled");
    expect(
      resolvePlanEntitlement([{ ...renewing, cancelAtPeriodEnd: true }], {
        now,
        products,
        tiers,
      })
    ).toBeNull();
  });

  it("maps Polar statuses to explicit phases", () => {
    const phase = (status: string) =>
      subscriptionPhase(
        { ...subscription("pro-product", status), currentPeriodEnd: ago(1) },
        now
      ).kind;
    expect(phase("canceled")).toBe("ended");
    expect(phase("unpaid")).toBe("ended");
    expect(phase("incomplete_expired")).toBe("ended");
    expect(phase("incomplete")).toBe("pending");
    expect(phase("paused_by_new_polar_status")).toBe("unknown");
    expect(
      subscriptionPhase(
        { ...subscription("pro-product", "canceled"), endsAt: future },
        now
      )
    ).toMatchObject({ graceUntil: future, kind: "entitled" });
  });

  it("trusts the last known paid state regardless of sync age", () => {
    const paid = { graceUntil: null, paidUntil: future, plan: "pro" };
    // A sync that last succeeded long ago must not drop a paying customer.
    expect(resolveActivePlan(paid, tiers, { now })).toBe("pro");
    expect(resolveEntitlementState(paid, tiers, { now })).toEqual({
      kind: "paid",
      plan: "pro",
      until: future,
    });
    expect(resolveActivePlan({ ...paid, paidUntil: null }, tiers, { now })).toBe(
      "free"
    );
    expect(resolveActivePlan({ ...paid, paidUntil: now }, tiers, { now })).toBe(
      "free"
    );
    expect(resolveActivePlan({ ...paid, plan: "sponsor" }, tiers, { now })).toBe(
      "free"
    );
    const lapsed = { ...paid, graceUntil: future, paidUntil: ago(86_400_000) };
    expect(resolveEntitlementState(lapsed, tiers, { now })).toEqual({
      kind: "grace",
      plan: "pro",
      until: future,
    });
    expect(resolveActivePlan(lapsed, tiers, { now })).toBe("pro");
    expect(
      resolveActivePlan({ ...lapsed, graceUntil: ago(1) }, tiers, { now })
    ).toBe("free");
  });

  it("supports custom freePlan names and custom grace durations", () => {
    const sub = {
      ...subscription("pro-product"),
      currentPeriodEnd: ago(3_600_000),
    };
    expect(
      resolvePlanEntitlement([sub], {
        graceMs: 1_800_000,
        now,
        products,
        tiers,
      })
    ).toBeNull();
    expect(
      resolveEntitlementState(null, tiers, { freePlan: "starter", now })
    ).toEqual({
      kind: "free",
      plan: "starter",
    });
  });
});
