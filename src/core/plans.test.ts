import { describe, expect, it, vi } from "vitest";

import {
  buildCheckoutPath,
  calculateAnnualSavingsPercent,
  calculateMonthlyEquivalent,
  formatIntervalLabel,
  formatPlanPrice,
  getPlansForEnvironment,
  PlanType,
  resolvePlanActionUrl,
  resolvePlansForEnv,
  SubscriptionInterval,
  toPolarPluginProducts,
} from "./plans.js";
import type { BasePlanDefinition } from "./plans.js";

const basePlans: BasePlanDefinition[] = [
  {
    description: "Monthly subscription for pro features.",
    interval: SubscriptionInterval.Monthly,
    name: "Pro Monthly",
    price: "$19",
    priceAmount: 19,
    slug: "pro-monthly",
    type: PlanType.Subscription,
  },
  {
    description: "Annual subscription for pro features.",
    interval: SubscriptionInterval.Annual,
    name: "Pro Annual",
    price: "$190",
    priceAmount: 190,
    slug: "pro-annual",
    type: PlanType.Subscription,
  },
  {
    description: "One-time payment for lifetime access.",
    name: "Lifetime Access",
    price: "$499",
    priceAmount: 499,
    slug: "lifetime",
    type: PlanType.OneTime,
  },
];

describe("plan definitions and pricing math", () => {
  it("resolves plans per environment and skips unconfigured product IDs", () => {
    const missing = vi.fn();
    const plans = getPlansForEnvironment(
      basePlans,
      {
        production: {
          "pro-annual": "prod_annual",
          "pro-monthly": "",
        },
        sandbox: {
          lifetime: "sbx_life",
          "pro-annual": "sbx_annual",
          "pro-monthly": "sbx_monthly",
        },
      },
      "production",
      { onMissingProductId: missing }
    );

    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({
      interval: "annual",
      productId: "prod_annual",
      slug: "pro-annual",
      type: "subscription",
    });
    expect(missing).toHaveBeenCalledWith("pro-monthly");
    expect(missing).toHaveBeenCalledWith("lifetime");
  });

  it("reports subscription plans missing an interval", () => {
    const missingInterval = vi.fn();
    const resolved = resolvePlansForEnv(
      [
        {
          name: "Broken Sub",
          priceAmount: 10,
          slug: "broken-sub",
          type: PlanType.Subscription,
        },
      ],
      { "broken-sub": "prod_broken" },
      { onMissingInterval: missingInterval }
    );
    expect(resolved).toEqual([]);
    expect(missingInterval).toHaveBeenCalledWith("broken-sub");
  });

  it("maps plans to Polar plugin product format", () => {
    const resolved = resolvePlansForEnv(basePlans, {
      lifetime: "id_life",
      "pro-annual": "id_annual",
      "pro-monthly": "id_monthly",
    });
    expect(toPolarPluginProducts(resolved)).toEqual([
      { productId: "id_monthly", slug: "pro-monthly" },
      { productId: "id_annual", slug: "pro-annual" },
      { productId: "id_life", slug: "lifetime" },
    ]);
  });

  it("computes annual savings percentage and monthly equivalent safely", () => {
    expect(calculateAnnualSavingsPercent(19, 190)).toBe(17);
    expect(calculateAnnualSavingsPercent(10, 120)).toBe(0);
    expect(calculateAnnualSavingsPercent(10, 150)).toBe(0);
    expect(calculateAnnualSavingsPercent(0, 100)).toBe(0);
    expect(calculateAnnualSavingsPercent(10, -5)).toBe(0);

    expect(calculateMonthlyEquivalent(190)).toBe(15.83);
    expect(calculateMonthlyEquivalent(120)).toBe(10);
    expect(calculateMonthlyEquivalent(0)).toBe(0);
  });

  it("formats prices and interval labels", () => {
    expect(formatPlanPrice(19)).toBe("$19");
    expect(formatPlanPrice(19.5)).toBe("$19.50");
    expect(formatPlanPrice(1900, { fromCents: true })).toBe("$19");
    expect(
      formatPlanPrice(1900, { fromCents: true, stripTrailingZeros: false })
    ).toBe("$19.00");
    expect(formatPlanPrice(4900, { currency: "eur", fromCents: true })).toContain(
      "49"
    );

    expect(formatIntervalLabel(PlanType.Subscription, SubscriptionInterval.Monthly)).toBe(
      "/month"
    );
    expect(formatIntervalLabel(PlanType.Subscription, SubscriptionInterval.Annual)).toBe(
      "/year"
    );
    expect(formatIntervalLabel(PlanType.OneTime)).toBe("/lifetime");
  });

  it("builds checkout paths and resolves auth-aware action URLs", () => {
    expect(buildCheckoutPath("pro-annual")).toBe("/api/auth/checkout/pro-annual");
    expect(buildCheckoutPath("pro-annual", "/billing/checkout/")).toBe(
      "/billing/checkout/pro-annual"
    );
    expect(
      resolvePlanActionUrl({ isAuthenticated: false, planSlug: "pro-annual" })
    ).toBe("/signup");
    expect(
      resolvePlanActionUrl({
        checkoutBasePath: "/polar/checkout",
        isAuthenticated: true,
        planSlug: "pro-annual",
      })
    ).toBe("/polar/checkout/pro-annual");
    expect(resolvePlanActionUrl({ isAuthenticated: true })).toBe("#");
  });
});
