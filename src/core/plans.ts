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
  /** Optional plan family identifier used to pair monthly/annual variants for savings calculations. */
  family?: string;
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

const currencyDigitCache = new Map<string, number>();

/**
 * Determine the standard ISO 4217 minor-unit exponent (fractional digits)
 * for a currency code (e.g. USD -> 2, JPY -> 0, KWD -> 3).
 */
export const getCurrencyMinorUnitDigits = (currency = "USD"): number => {
  const normalized = currency.toUpperCase();
  const cached = currencyDigitCache.get(normalized);
  if (cached !== undefined) {
    return cached;
  }
  let digits = 2;
  try {
    const resolved = new Intl.NumberFormat("en-US", {
      currency: normalized,
      style: "currency",
    }).resolvedOptions();
    if (typeof resolved.maximumFractionDigits === "number") {
      digits = resolved.maximumFractionDigits;
    }
  } catch {
    digits = 2;
  }
  currencyDigitCache.set(normalized, digits);
  return digits;
};

/**
 * Convert an amount in currency-specific minor units (e.g. USD cents, JPY yen,
 * KWD fils) to major units using the currency's ISO 4217 exponent.
 */
export const minorUnitsToMajor = (amount: number, currency = "USD"): number => {
  const digits = getCurrencyMinorUnitDigits(currency);
  return digits === 0 ? amount : amount / 10 ** digits;
};

export interface FormatPlanPriceOptions {
  currency?: string;
  locale?: string;
  /** Set true when `amount` is in minor currency units (e.g. USD cents, JPY yen, KWD fils). */
  fromCents?: boolean;
  /** Alias for `fromCents` when working with non-cent currencies (e.g. JPY, KWD). */
  fromMinorUnits?: boolean;
  /** Omit `.00` / `.000` for whole currency amounts (default: true). */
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
    fromMinorUnits = false,
    stripTrailingZeros = true,
  } = options;
  const normalizedCurrency = currency.toUpperCase();
  const minorDigits = getCurrencyMinorUnitDigits(normalizedCurrency);
  const majorAmount =
    fromCents || fromMinorUnits
      ? minorUnitsToMajor(amount, normalizedCurrency)
      : amount;
  const isWhole = Number.isInteger(majorAmount);
  const fractionDigits = stripTrailingZeros && isWhole ? 0 : minorDigits;

  return new Intl.NumberFormat(locale, {
    currency: normalizedCurrency,
    maximumFractionDigits: fractionDigits,
    minimumFractionDigits: fractionDigits,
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
