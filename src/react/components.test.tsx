// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PlanType, SubscriptionInterval } from "../core/plans.js";
import type { PaymentPlan } from "../core/plans.js";
import {
  ActiveSubscriptionCard,
  ActiveSubscriptionsList,
} from "./active-subscription-card.js";
import {
  BillingIntervalToggle,
  createBillingIntervalOptions,
} from "./billing-interval-toggle.js";
import { FeaturesList } from "./features-list.js";
import { PlanCard } from "./plan-card.js";
import { PricingGrid } from "./pricing-grid.js";

afterEach(() => {
  cleanup();
});

const samplePlans: PaymentPlan[] = [
  {
    description: "Billed monthly",
    interval: SubscriptionInterval.Monthly,
    name: "Pro Monthly",
    price: "$19",
    priceAmount: 19,
    productId: "prod_monthly",
    slug: "pro-monthly",
    type: PlanType.Subscription,
  },
  {
    description: "Billed annually",
    interval: SubscriptionInterval.Annual,
    name: "Pro Annual",
    price: "$190",
    priceAmount: 190,
    productId: "prod_annual",
    slug: "pro-annual",
    type: PlanType.Subscription,
  },
  {
    description: "Pay once, own forever",
    extraFeatures: ["Lifetime access, pay once"],
    name: "Lifetime Access",
    price: "$499",
    priceAmount: 499,
    productId: "prod_lifetime",
    slug: "lifetime",
    type: PlanType.OneTime,
  },
];

const defaultFeatures = ["All premium features", "Priority support", "API access"];

describe("FeaturesList", () => {
  it("renders standard and extra features with custom icons", () => {
    render(
      <FeaturesList
        checkIcon={<span data-testid="custom-check">✓</span>}
        extraFeatures={["Lifetime updates"]}
        features={["Unlimited exports", "Priority support"]}
      />
    );

    expect(screen.getByText("Unlimited exports")).toBeInTheDocument();
    expect(screen.getByText("Priority support")).toBeInTheDocument();
    expect(screen.getByText("Lifetime updates")).toBeInTheDocument();
    expect(screen.getAllByTestId("custom-check")).toHaveLength(2);
  });
});

describe("BillingIntervalToggle", () => {
  it("switches intervals, displays savings badge, and respects disabled options", () => {
    const onChange = vi.fn();
    const options = createBillingIntervalOptions({
      includeLifetime: true,
      savingsPercent: 17,
    });

    render(
      <BillingIntervalToggle
        onChange={onChange}
        options={options}
        value="annual"
      />
    );

    const annualBtn = screen.getByRole("button", { name: /Annual/i });
    const monthlyBtn = screen.getByRole("button", { name: /Monthly/i });
    const lifetimeBtn = screen.getByRole("button", { name: /Lifetime/i });

    expect(annualBtn).toHaveAttribute("aria-pressed", "true");
    expect(monthlyBtn).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText("Save 17%")).toBeInTheDocument();

    fireEvent.click(annualBtn);
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.click(monthlyBtn);
    expect(onChange).toHaveBeenCalledWith("monthly");

    fireEvent.click(lifetimeBtn);
    expect(onChange).toHaveBeenCalledWith("lifetime");
  });
});

describe("PlanCard", () => {
  it("renders anchor CTA with href when actionUrl is given without onSelect", () => {
    render(
      <PlanCard
        actionUrl="/api/auth/checkout/pro-annual"
        badge="Recommended"
        description="Annual billing"
        features={defaultFeatures}
        isHighlighted
        name="Pro Annual"
        price="$190"
        priceLabel="/year"
        savings={17}
      />
    );

    expect(screen.getByText("Recommended")).toBeInTheDocument();
    expect(screen.getByText("Save 17%")).toBeInTheDocument();
    const link = screen.getByRole("link", { name: "Get started" });
    expect(link).toHaveAttribute("href", "/api/auth/checkout/pro-annual");
  });

  it("renders button CTA when onSelect is provided and disables when current plan", () => {
    const onSelect = vi.fn();
    const { rerender } = render(
      <PlanCard
        features={defaultFeatures}
        name="Pro Monthly"
        onSelect={onSelect}
        price="$19"
        priceLabel="/month"
      />
    );

    const btn = screen.getByRole("button", { name: "Get started" });
    fireEvent.click(btn);
    expect(onSelect).toHaveBeenCalledOnce();

    rerender(
      <PlanCard
        features={defaultFeatures}
        isCurrentPlan
        name="Pro Monthly"
        onSelect={onSelect}
        price="$19"
        priceLabel="/month"
      />
    );

    const disabledBtn = screen.getByRole("button", { name: "Current plan" });
    expect(disabledBtn).toBeDisabled();
  });

  it("supports custom renderAction for framework routers (Next/TanStack/Inertia)", () => {
    render(
      <PlanCard
        actionUrl="/checkout/pro"
        features={defaultFeatures}
        footer={<span>Cancel anytime</span>}
        name="Pro"
        price="$19"
        renderAction={({ href, label }) => (
          <a data-router="inertia" href={href}>
            {label}
          </a>
        )}
      />
    );

    const custom = screen.getByRole("link", { name: "Get started" });
    expect(custom).toHaveAttribute("data-router", "inertia");
    expect(screen.getByText("Cancel anytime")).toBeInTheDocument();
  });
});

describe("PricingGrid", () => {
  it("renders all plans side-by-side with auth-aware URLs and automatic annual savings", () => {
    const { rerender } = render(
      <PricingGrid
        defaultFeatures={defaultFeatures}
        isAuthenticated={false}
        plans={samplePlans}
        signInUrl="/login"
      />
    );

    expect(screen.getByText("Pro Monthly")).toBeInTheDocument();
    expect(screen.getByText("Pro Annual")).toBeInTheDocument();
    expect(screen.getByText("Lifetime Access")).toBeInTheDocument();
    expect(screen.getByText("Save 17%")).toBeInTheDocument();
    expect(screen.getByText("Lifetime access, pay once")).toBeInTheDocument();

    const links = screen.getAllByRole("link", { name: "Get started" });
    expect(links.every((link) => link.getAttribute("href") === "/login")).toBe(
      true
    );

    rerender(
      <PricingGrid
        checkoutBasePath="/billing/checkout"
        currentPlanSlug="pro-annual"
        defaultFeatures={defaultFeatures}
        isAuthenticated
        plans={samplePlans}
      />
    );

    expect(screen.getByRole("button", { name: "Current plan" })).toBeDisabled();
    const authLinks = screen.getAllByRole("link", { name: "Get started" });
    expect(authLinks[0]).toHaveAttribute("href", "/billing/checkout/pro-monthly");
    expect(authLinks[1]).toHaveAttribute("href", "/billing/checkout/lifetime");
  });

  it("filters plans interactively with showIntervalToggle in filter and select modes", () => {
    const onSelectPlan = vi.fn();
    const { rerender } = render(
      <PricingGrid
        defaultFeatures={defaultFeatures}
        onSelectPlan={onSelectPlan}
        plans={samplePlans}
        showIntervalToggle
        toggleMode="filter"
      />
    );

    // Defaults to annual + keeps Lifetime visible in filter mode.
    expect(screen.queryByText("Pro Monthly")).not.toBeInTheDocument();
    expect(screen.getByText("Pro Annual")).toBeInTheDocument();
    expect(screen.getByText("Lifetime Access")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Monthly/i }));
    expect(screen.getByText("Pro Monthly")).toBeInTheDocument();
    expect(screen.queryByText("Pro Annual")).not.toBeInTheDocument();
    expect(screen.getByText("Lifetime Access")).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole("button", { name: "Get started" })[0]!);
    expect(onSelectPlan).toHaveBeenCalledWith(
      expect.objectContaining({ slug: "pro-monthly" })
    );

    // Select mode includes Lifetime in the toggle and isolates the active tier.
    rerender(
      <PricingGrid
        defaultFeatures={defaultFeatures}
        plans={samplePlans}
        selectedInterval="lifetime"
        showIntervalToggle
        toggleMode="select"
      />
    );
    expect(screen.queryByText("Pro Monthly")).not.toBeInTheDocument();
    expect(screen.queryByText("Pro Annual")).not.toBeInTheDocument();
    expect(screen.getByText("Lifetime Access")).toBeInTheDocument();
  });
});

describe("ActiveSubscriptionCard and ActiveSubscriptionsList", () => {
  const fixedNow = new Date("2026-10-10T12:00:00Z");

  it("renders active subscription details and portal action", () => {
    const onManage = vi.fn();
    render(
      <ActiveSubscriptionCard
        now={fixedNow}
        onManageBilling={onManage}
        subscription={{
          amount: 1900,
          cancelAtPeriodEnd: false,
          currency: "usd",
          currentPeriodEnd: "2026-11-01T00:00:00Z",
          id: "sub_1",
          planName: "Pro Plan",
          recurringInterval: "month",
          status: "active",
        }}
      />
    );

    expect(screen.getByText("Pro Plan")).toBeInTheDocument();
    expect(screen.getByText("Active")).toBeInTheDocument();
    expect(screen.getByText("$19.00")).toBeInTheDocument();
    expect(screen.getByText("Renews every month")).toBeInTheDocument();
    expect(
      screen.getByText("Current period ends: November 01, 2026")
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Manage billing" }));
    expect(onManage).toHaveBeenCalledOnce();
  });

  it("renders canceling and grace-period states clearly", () => {
    const { rerender } = render(
      <ActiveSubscriptionCard
        now={fixedNow}
        subscription={{
          amount: 19000,
          cancelAtPeriodEnd: true,
          currency: "usd",
          currentPeriodEnd: "2026-11-01T00:00:00Z",
          id: "sub_cancel",
          recurringInterval: "year",
          status: "active",
        }}
      />
    );

    expect(screen.getByText("Cancels on November 01, 2026")).toBeInTheDocument();
    expect(
      screen.queryByText(/Current period ends:/i)
    ).not.toBeInTheDocument();

    rerender(
      <ActiveSubscriptionCard
        now={fixedNow}
        subscription={{
          amount: 1900,
          cancelAtPeriodEnd: false,
          currency: "usd",
          currentPeriodEnd: "2026-10-08T00:00:00Z",
          graceUntil: "2026-10-15T00:00:00Z",
          id: "sub_grace",
          recurringInterval: "month",
          status: "past_due",
        }}
      />
    );

    expect(screen.getByText("Grace period")).toBeInTheDocument();
    expect(
      screen.getByText("Grace access until: October 15, 2026")
    ).toBeInTheDocument();
  });

  it("renders empty state and list of subscriptions", () => {
    const { rerender } = render(<ActiveSubscriptionsList subscriptions={[]} />);
    expect(screen.getByText("No active subscriptions found.")).toBeInTheDocument();

    rerender(
      <ActiveSubscriptionsList
        cardProps={{ manageBillingUrl: "/api/auth/portal", now: fixedNow }}
        subscriptions={[
          {
            amount: 1200,
            currency: "usd",
            currentPeriodEnd: "2026-11-01T00:00:00Z",
            id: "sub_a",
            planName: "API Pro",
            recurringInterval: "month",
            status: "active",
          },
        ]}
      />
    );

    expect(screen.getByText("Active Subscriptions")).toBeInTheDocument();
    expect(screen.getByText("API Pro")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Manage billing" })).toHaveAttribute(
      "href",
      "/api/auth/portal"
    );
  });
});
