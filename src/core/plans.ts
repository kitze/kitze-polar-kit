export type PolarEnvironment = "sandbox" | "production";

export const PlanType = {
  Subscription: "subscription",
  OneTime: "one-time",
} as const;

export type PlanType = (typeof PlanType)[keyof typeof PlanType];

export const SubscriptionInterval = {
  Monthly: "monthly",
  Annual: "annual",
} as const;

export type SubscriptionInterval =
  (typeof SubscriptionInterval)[keyof typeof SubscriptionInterval];

export interface BasePlanDefinition {
  slug: string;
  name: string;
  description?: string;
  type: PlanType;
  interval?: SubscriptionInterval;
  /** Formatted display price (e.g. "$19"). Computed via `formatPlanPrice` when omitted. */
  price?: string;
  /** Price in major currency units (e.g. 19 for $19, 190 for $190). */
  priceAmount: number;
  /** ISO 4217 currency code (defaults to "USD"). */
  currency?: string;
  badge?: string;
  features?: readonly string[];
  extraFeatures?: readonly string[];
  isHighlighted?: boolean;
  ctaLabel?: string;
}

interface BasePlanWithProduct extends BasePlanDefinition {
  productId: string;
}

export interface SubscriptionPlan extends BasePlanWithProduct {
  type: typeof PlanType.Subscription;
  interval: SubscriptionInterval;
}

export interface OneTimePlan extends BasePlanWithProduct {
  type: typeof PlanType.OneTime;
}

export type PaymentPlan = SubscriptionPlan | OneTimePlan;

export interface PolarProductMapping {
  productId: string;
  slug: string;
}

export interface EnvironmentProductIds {
  sandbox: Readonly<Record<string, string | undefined>>;
  production: Readonly<Record<string, string | undefined>>;
}

export interface ResolvePlansOptions {
  onMissingProductId?: (slug: string) => void;
  onMissingInterval?: (slug: string) => void;
}

/**
 * Resolve abstract plan definitions against an environment-specific product ID map.
 * Plans missing a product ID (or subscription plans missing an interval) are omitted.
 */
export const resolvePlansForEnv = (
  basePlans: readonly BasePlanDefinition[],
  productIds: Readonly<Record<string, string | undefined>>,
  options: ResolvePlansOptions = {}
): PaymentPlan[] => {
  const resolved: PaymentPlan[] = [];

  for (const basePlan of basePlans) {
    const productId = productIds[basePlan.slug]?.trim();
    if (!productId) {
      options.onMissingProductId?.(basePlan.slug);
      continue;
    }

    if (basePlan.type === PlanType.Subscription) {
      if (!basePlan.interval) {
        options.onMissingInterval?.(basePlan.slug);
        continue;
      }
      resolved.push({
        ...basePlan,
        interval: basePlan.interval,
        productId,
        type: PlanType.Subscription,
      });
      continue;
    }

    resolved.push({
      ...basePlan,
      productId,
      type: PlanType.OneTime,
    });
  }

  return resolved;
};

/**
 * Convenience wrapper selecting either sandbox or production Polar product IDs.
 */
export const getPlansForEnvironment = (
  basePlans: readonly BasePlanDefinition[],
  productIdsByEnv: EnvironmentProductIds,
  environment: PolarEnvironment,
  options: ResolvePlansOptions = {}
): PaymentPlan[] =>
  resolvePlansForEnv(
    basePlans,
    environment === "production"
      ? productIdsByEnv.production
      : productIdsByEnv.sandbox,
    options
  );

/**
 * Map resolved payment plans to the `{ productId, slug }` array expected by
 * Polar checkout / Better Auth Polar plugins.
 */
export const toPolarPluginProducts = (
  plans: readonly PaymentPlan[]
): PolarProductMapping[] =>
  plans.map((plan) => ({
    productId: plan.productId,
    slug: plan.slug,
  }));

/**
 * Compute percentage saved by paying annually compared to 12 monthly payments.
 * Returns a non-negative integer (e.g. `17` for 17% savings).
 */
export const calculateAnnualSavingsPercent = (
  monthlyAmount: number,
  annualAmount: number
): number => {
  if (monthlyAmount <= 0 || annualAmount < 0) {
    return 0;
  }
  const annualAtMonthlyRate = monthlyAmount * 12;
  if (annualAmount >= annualAtMonthlyRate) {
    return 0;
  }
  return Math.max(0, Math.round(100 - (annualAmount / annualAtMonthlyRate) * 100));
};

/**
 * Compute the effective monthly price of an annual plan.
 */
export const calculateMonthlyEquivalent = (
  annualAmount: number,
  decimals = 2
): number => {
  if (annualAmount <= 0) {
    return 0;
  }
  const factor = 10 ** decimals;
  return Math.round((annualAmount / 12) * factor) / factor;
};

export interface FormatPlanPriceOptions {
  currency?: string;
  locale?: string;
  /** Set true when `amount` is in minor units (cents), e.g. `1900` -> "$19". */
  fromCents?: boolean;
  /** Omit `.00` for whole currency amounts (default: true). */
  stripTrailingZeros?: boolean;
}

/**
 * Format a numeric plan amount as a localized currency string.
 */
export const formatPlanPrice = (
  amount: number,
  options: FormatPlanPriceOptions = {}
): string => {
  const {
    currency = "USD",
    locale = "en-US",
    fromCents = false,
    stripTrailingZeros = true,
  } = options;
  const majorAmount = fromCents ? amount / 100 : amount;
  const isWhole = Number.isInteger(majorAmount);

  return new Intl.NumberFormat(locale, {
    currency: currency.toUpperCase(),
    maximumFractionDigits: stripTrailingZeros && isWhole ? 0 : 2,
    minimumFractionDigits: stripTrailingZeros && isWhole ? 0 : 2,
    style: "currency",
  }).format(majorAmount);
};

/**
 * Default display suffix for a plan type/interval (e.g. "/month", "/year", "/lifetime").
 */
export const formatIntervalLabel = (
  type: PlanType,
  interval?: SubscriptionInterval
): string => {
  if (type === PlanType.OneTime) {
    return "/lifetime";
  }
  return interval === SubscriptionInterval.Annual ? "/year" : "/month";
};

/**
 * Build a checkout route URL for a given plan slug.
 */
export const buildCheckoutPath = (
  planSlug: string,
  basePath = "/api/auth/checkout"
): string => {
  const normalizedBase = basePath.endsWith("/")
    ? basePath.slice(0, -1)
    : basePath;
  return `${normalizedBase}/${encodeURIComponent(planSlug)}`;
};

export interface ResolvePlanActionUrlOptions {
  planSlug?: string;
  isAuthenticated: boolean;
  checkoutBasePath?: string;
  signInUrl?: string;
  fallbackUrl?: string;
}

/**
 * Resolve the target URL for a pricing CTA based on authentication state.
 */
export const resolvePlanActionUrl = ({
  planSlug,
  isAuthenticated,
  checkoutBasePath = "/api/auth/checkout",
  signInUrl = "/signup",
  fallbackUrl = "#",
}: ResolvePlanActionUrlOptions): string => {
  if (!planSlug) {
    return fallbackUrl;
  }
  if (!isAuthenticated) {
    return signInUrl;
  }
  return buildCheckoutPath(planSlug, checkoutBasePath);
};
