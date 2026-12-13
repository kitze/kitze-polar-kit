import { useState } from "react";
import type { ReactNode } from "react";

import {
  calculateAnnualSavingsPercent,
  formatIntervalLabel,
  formatPlanPrice,
  PlanType,
  resolvePlanActionUrl,
  SubscriptionInterval,
} from "../core/plans.js";
import type { PaymentPlan } from "../core/plans.js";
import {
  BillingIntervalToggle,
  createBillingIntervalOptions,
} from "./billing-interval-toggle.js";
import type {
  BillingIntervalChoice,
  BillingIntervalOption,
  BillingIntervalToggleClassNames,
} from "./billing-interval-toggle.js";
import { PlanCard } from "./plan-card.js";
import type {
  PlanCardActionRenderProps,
  PlanCardClassNames,
  PlanCardProps,
} from "./plan-card.js";
import { cn } from "./utils.js";

export interface PricingGridClassNames {
  root?: string;
  toggleWrapper?: string;
  toggle?: BillingIntervalToggleClassNames;
  grid?: string;
  item?: string;
  card?: PlanCardClassNames;
}

export interface PricingGridProps {
  plans: readonly PaymentPlan[];
  /** Fallback feature list used for plans that do not define `plan.features`. */
  defaultFeatures?: readonly string[];
  /** Extra highlighted features keyed by plan slug. */
  extraFeaturesBySlug?: Readonly<Record<string, readonly string[]>>;
  /** Whether the viewer is signed in (controls default `resolvePlanActionUrl`). */
  isAuthenticated?: boolean;
  /** Currently active plan slug (marks card as current plan and disables CTA). */
  currentPlanSlug?: string | null;
  /** Plan slug to visually highlight (defaults to annual plan or `plan.isHighlighted`). */
  highlightedSlug?: string | null;
  /** Checkout base path used by default URL resolver (default: `"/api/auth/checkout"`). */
  checkoutBasePath?: string;
  /** Sign-in redirect URL when `isAuthenticated` is false (default: `"/signup"`). */
  signInUrl?: string;
  /** Override URL resolution per plan. */
  getActionUrl?: (plan: PaymentPlan) => string;
  /** Callback when a user clicks a plan CTA (switches CTA from `<a>` to `<button>`). */
  onSelectPlan?: (plan: PaymentPlan) => void;
  /** Show a billing interval toggle above the cards (default: false). */
  showIntervalToggle?: boolean;
  /**
   * How the interval toggle filters cards when `showIntervalToggle` is true:
   * - `"filter"` (default): shows subscriptions matching the selected interval plus one-time plans when `alwaysShowOneTime` is true.
   * - `"select"`: includes Lifetime in the toggle and displays only plans matching the chosen option (great for compact/mobile layouts).
   */
  toggleMode?: "filter" | "select";
  /** Keep one-time/lifetime plans visible alongside monthly/annual subscriptions in `"filter"` mode (default: true). */
  alwaysShowOneTime?: boolean;
  /** Controlled selected interval. */
  selectedInterval?: BillingIntervalChoice;
  /** Uncontrolled initial interval (defaults to `"annual"` if present, else `"monthly"`). */
  defaultInterval?: BillingIntervalChoice;
  /** Callback when the selected interval changes. */
  onIntervalChange?: (interval: BillingIntervalChoice) => void;
  /** Override toggle options. */
  intervalOptions?: readonly BillingIntervalOption<BillingIntervalChoice>[];
  /** Override calculated annual savings percentage. */
  savingsPercent?: number;
  /** Badge applied to annual/highlighted plan when `plan.badge` is not set. */
  recommendedBadge?: string;
  /** Slug currently in a loading state (disables that card's CTA). */
  loadingPlanSlug?: string | null;
  /** Custom CTA renderer forwarded to `<PlanCard />`. */
  renderAction?: (
    plan: PaymentPlan,
    props: PlanCardActionRenderProps
  ) => ReactNode;
  /** Custom card renderer to replace `<PlanCard />` while reusing PricingGrid layout and toggle logic. */
  renderCard?: (plan: PaymentPlan, cardProps: PlanCardProps) => ReactNode;
  className?: string;
  classNames?: PricingGridClassNames;
  checkIcon?: ReactNode;
  extraCheckIcon?: ReactNode;
}

const inferPlanFamily = (plan: PaymentPlan): string => {
  if (plan.family) {
    return plan.family;
  }
  const strippedSlug = plan.slug
    .toLowerCase()
    .replace(/(?:[-_](?:monthly|annual|yearly|month|year))$/u, "");
  if (strippedSlug !== plan.slug.toLowerCase() && strippedSlug.length > 0) {
    return strippedSlug;
  }
  return plan.name.trim().toLowerCase();
};

const planCurrency = (plan: PaymentPlan): string =>
  (plan.currency ?? "USD").toUpperCase();

const computeSavingsForAnnualPlan = (
  annualPlan: PaymentPlan,
  allPlans: readonly PaymentPlan[]
): number => {
  const family = inferPlanFamily(annualPlan);
  const currency = planCurrency(annualPlan);
  const matchingMonthly = allPlans.filter(
    (candidate) =>
      candidate.type === PlanType.Subscription &&
      candidate.interval === SubscriptionInterval.Monthly &&
      planCurrency(candidate) === currency &&
      inferPlanFamily(candidate) === family
  );
  if (matchingMonthly.length !== 1) {
    return 0;
  }
  return calculateAnnualSavingsPercent(
    matchingMonthly[0]!.priceAmount,
    annualPlan.priceAmount
  );
};

export const PricingGrid = ({
  plans,
  defaultFeatures = [],
  extraFeaturesBySlug,
  isAuthenticated = false,
  currentPlanSlug,
  highlightedSlug,
  checkoutBasePath = "/api/auth/checkout",
  signInUrl = "/signup",
  getActionUrl,
  onSelectPlan,
  showIntervalToggle = false,
  toggleMode = "filter",
  alwaysShowOneTime = true,
  selectedInterval: controlledInterval,
  defaultInterval,
  onIntervalChange,
  intervalOptions,
  savingsPercent,
  recommendedBadge = "Recommended",
  loadingPlanSlug,
  renderAction,
  renderCard,
  className,
  classNames,
  checkIcon,
  extraCheckIcon,
}: PricingGridProps) => {
  const hasMonthlyPlan = plans.some(
    (plan) =>
      plan.type === PlanType.Subscription &&
      plan.interval === SubscriptionInterval.Monthly
  );
  const hasAnnualPlan = plans.some(
    (plan) =>
      plan.type === PlanType.Subscription &&
      plan.interval === SubscriptionInterval.Annual
  );
  const hasLifetimePlan = plans.some((plan) => plan.type === PlanType.OneTime);

  const savingsBySlug = new Map<string, number>();
  for (const plan of plans) {
    if (
      plan.type === PlanType.Subscription &&
      plan.interval === SubscriptionInterval.Annual
    ) {
      const value =
        savingsPercent ?? computeSavingsForAnnualPlan(plan, plans);
      savingsBySlug.set(plan.slug, value);
    }
  }

  const toggleSavingsPercent =
    savingsPercent ??
    Array.from(savingsBySlug.values()).reduce(
      (max, value) => (value > max ? value : max),
      0
    );

  const availableIntervals: BillingIntervalChoice[] = [];
  if (hasMonthlyPlan) {
    availableIntervals.push(SubscriptionInterval.Monthly);
  }
  if (hasAnnualPlan) {
    availableIntervals.push(SubscriptionInterval.Annual);
  }
  if (toggleMode === "select" && hasLifetimePlan) {
    availableIntervals.push("lifetime");
  } else if (
    !hasMonthlyPlan &&
    !hasAnnualPlan &&
    hasLifetimePlan
  ) {
    availableIntervals.push("lifetime");
  }

  const bestAvailableInterval: BillingIntervalChoice = hasAnnualPlan
    ? SubscriptionInterval.Annual
    : hasMonthlyPlan
      ? SubscriptionInterval.Monthly
      : hasLifetimePlan
        ? "lifetime"
        : SubscriptionInterval.Annual;

  const initialInterval: BillingIntervalChoice =
    defaultInterval ?? bestAvailableInterval;

  const [uncontrolledInterval, setUncontrolledInterval] =
    useState<BillingIntervalChoice>(initialInterval);

  const effectiveUncontrolledInterval =
    availableIntervals.length > 0 &&
    !availableIntervals.includes(uncontrolledInterval)
      ? bestAvailableInterval
      : uncontrolledInterval;

  const activeInterval = controlledInterval ?? effectiveUncontrolledInterval;
  const handleIntervalChange = (next: BillingIntervalChoice) => {
    if (controlledInterval === undefined) {
      setUncontrolledInterval(next);
    }
    onIntervalChange?.(next);
  };

  const visiblePlans = showIntervalToggle
    ? plans.filter((plan) => {
        if (plan.type === PlanType.OneTime) {
          if (toggleMode === "select") {
            return activeInterval === "lifetime";
          }
          return alwaysShowOneTime || activeInterval === "lifetime";
        }
        return plan.interval === activeInterval;
      })
    : plans;

  const resolvedToggleOptions =
    intervalOptions ??
    createBillingIntervalOptions({
      includeAnnual: hasAnnualPlan,
      includeLifetime:
        (toggleMode === "select" && hasLifetimePlan) ||
        (!hasMonthlyPlan && !hasAnnualPlan && hasLifetimePlan),
      includeMonthly: hasMonthlyPlan,
      savingsPercent: toggleSavingsPercent,
    });

  return (
    <div className={cn("flex w-full flex-col gap-8", className, classNames?.root)}>
      {showIntervalToggle ? (
        <div
          className={cn(
            "flex justify-center",
            classNames?.toggleWrapper
          )}
        >
          <BillingIntervalToggle
            classNames={classNames?.toggle}
            onChange={handleIntervalChange}
            options={resolvedToggleOptions}
            savingsPercent={toggleSavingsPercent}
            value={activeInterval}
          />
        </div>
      ) : null}

      <div
        className={cn(
          "grid w-full grid-cols-1 items-stretch gap-8 md:grid-cols-2 lg:grid-cols-3",
          visiblePlans.length === 1 && "mx-auto max-w-md md:grid-cols-1 lg:grid-cols-1",
          visiblePlans.length === 2 && "mx-auto max-w-4xl lg:grid-cols-2",
          classNames?.grid
        )}
      >
        {visiblePlans.map((plan) => {
          const isAnnual =
            plan.type === PlanType.Subscription &&
            plan.interval === SubscriptionInterval.Annual;
          const isHighlighted =
            highlightedSlug !== undefined
              ? plan.slug === highlightedSlug
              : (plan.isHighlighted ?? isAnnual);
          const isCurrentPlan =
            currentPlanSlug !== undefined &&
            currentPlanSlug !== null &&
            plan.slug === currentPlanSlug;

          const price =
            plan.price ??
            formatPlanPrice(plan.priceAmount, {
              currency: plan.currency,
            });
          const priceLabel = formatIntervalLabel(
            plan.type,
            plan.type === PlanType.Subscription ? plan.interval : undefined
          );
          const actionUrl = getActionUrl
            ? getActionUrl(plan)
            : resolvePlanActionUrl({
                checkoutBasePath,
                isAuthenticated,
                planSlug: plan.slug,
                signInUrl,
              });

          const cardProps: PlanCardProps = {
            actionUrl,
            badge:
              plan.badge ?? (isHighlighted ? recommendedBadge : undefined),
            checkIcon,
            classNames: classNames?.card,
            ctaLabel: plan.ctaLabel,
            description: plan.description,
            extraCheckIcon,
            extraFeatures:
              extraFeaturesBySlug?.[plan.slug] ?? plan.extraFeatures,
            features: plan.features ?? defaultFeatures,
            isCurrentPlan,
            isHighlighted,
            loading: loadingPlanSlug === plan.slug,
            name: plan.name,
            onSelect: onSelectPlan ? () => onSelectPlan(plan) : undefined,
            price,
            priceLabel,
            renderAction: renderAction
              ? (actionProps) => renderAction(plan, actionProps)
              : undefined,
            savings:
              isAnnual && (savingsBySlug.get(plan.slug) ?? 0) > 0
                ? savingsBySlug.get(plan.slug)
                : undefined,
          };

          return (
            <div key={plan.slug} className={cn("flex", classNames?.item)}>
              {renderCard ? renderCard(plan, cardProps) : <PlanCard {...cardProps} />}
            </div>
          );
        })}
      </div>
    </div>
  );
};
