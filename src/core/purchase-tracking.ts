import { safePolarLog } from "./customer-sync.js";
import type { PolarLogger } from "./customer-sync.js";
import { minorUnitsToMajor } from "./plans.js";
import { sha256Hex } from "./sha256.js";

export type PolarMetadata = Readonly<
  Record<string, string | number | boolean | null | undefined>
>;

/**
 * Polar sandbox traffic is always test traffic; only `"production"` handles real money.
 */
export const isPolarTestEnvironment = (
  environment: string | null | undefined
): boolean => environment !== "production";

export interface ConversionEvent<
  TProperties extends Record<string, string | number | boolean> = Record<
    string,
    string | number | boolean
  >,
> {
  event: string;
  id: string;
  userId: string;
  properties: TProperties;
}

export interface CheckoutStartedProperties
  extends Record<string, string | number | boolean> {
  $device_id: string;
  checkout_id: string;
  currency: string;
  is_test: boolean;
  plan: string;
  price: number;
  provider: string;
  tier: string;
}

export interface CheckoutStartedInput {
  checkoutId: string;
  deviceId: string;
  distinctId: string;
  plan: string;
  /** Price in minor currency units (cents), e.g. `1200` for $12. */
  priceCents?: number;
  /** Price in major currency units, e.g. `12` for $12 (used if `priceCents` is omitted). */
  priceAmount?: number;
  currency?: string;
  isTest: boolean;
  tier?: string;
  provider?: string;
}

/**
 * Build a sandbox-safe `checkout_started` funnel event joined to the browser
 * session via `$device_id` and `distinct_id`.
 */
export const buildCheckoutStartedConversion = (
  input: CheckoutStartedInput
): ConversionEvent<CheckoutStartedProperties> => {
  const currency = (input.currency ?? "USD").toUpperCase();
  const price =
    input.priceCents !== undefined
      ? minorUnitsToMajor(input.priceCents, currency)
      : (input.priceAmount ?? 0);

  return {
    event: "checkout_started",
    id: input.checkoutId,
    properties: {
      // Funnels join server events to the browser by device, not just by person.
      $device_id: input.deviceId,
      checkout_id: input.checkoutId,
      currency,
      is_test: input.isTest,
      plan: input.plan,
      price,
      provider: input.provider ?? "polar",
      tier: input.tier ?? input.plan,
    },
    userId: input.distinctId,
  };
};

export interface PaidOrder {
  id: string;
  netAmount: number;
  currency: string;
  billingReason: string;
  checkoutId: string | null;
  productId: string | null;
  metadata: PolarMetadata;
}

export interface PurchaseCompletedProperties
  extends Record<string, string | number | boolean> {
  $device_id: string;
  billing_reason: string;
  checkout_id: string;
  currency: string;
  is_test: boolean;
  order_id: string;
  plan: string;
  product_id: string;
  provider: string;
  revenue: number;
  synthetic: boolean;
  tier: string;
}

export interface PurchaseCompletedOptions {
  /**
   * Expected `metadata.app` value for this product.
   * When multiple apps share one Polar organization, orders from other apps
   * return `null` so revenue is never double-counted or misattributed.
   */
  app: string;
  isTest: boolean;
  /** Metadata key holding the app name (default: `"app"`). */
  appMetadataKey?: string;
  /** Metadata key holding PostHog distinct ID (default: `"posthog_distinct_id"`). */
  distinctIdMetadataKey?: string;
  /** Metadata key holding PostHog device ID (default: `"posthog_device_id"`). */
  deviceIdMetadataKey?: string;
  /** Fallback metadata keys checked for user ID when distinct ID is absent. */
  userIdMetadataKeys?: readonly string[];
  /** Metadata keys checked for plan slug. */
  planMetadataKeys?: readonly string[];
  /** Optional normalizer for extracted plan names (defaults to trimmed string or `"free"`). */
  normalizePlan?: (raw: string) => string;
  provider?: string;
}

const metadataString = (
  metadata: PolarMetadata,
  key: string
): string | undefined => {
  const value = metadata[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  const str = String(value);
  return str.length > 0 ? str : undefined;
};

const firstMetadataString = (
  metadata: PolarMetadata,
  keys: readonly string[]
): string | undefined => {
  for (const key of keys) {
    const value = metadataString(metadata, key);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
};

/**
 * Convert a paid Polar webhook/order payload into a sandbox-safe
 * `purchase_completed` conversion event.
 *
 * Returns `null` when the order belongs to a different app in a shared Polar
 * organization or carries no attributable user/distinct ID.
 */
export const buildPurchaseCompletedConversion = (
  order: PaidOrder,
  options: PurchaseCompletedOptions
): ConversionEvent<PurchaseCompletedProperties> | null => {
  const appKey = options.appMetadataKey ?? "app";
  if (metadataString(order.metadata, appKey) !== options.app) {
    return null;
  }

  const distinctIdKey = options.distinctIdMetadataKey ?? "posthog_distinct_id";
  const deviceIdKey = options.deviceIdMetadataKey ?? "posthog_device_id";
  const userIdKeys = options.userIdMetadataKeys ?? ["userId", "apiUserId"];
  const planKeys = options.planMetadataKeys ?? ["plan", "apiPlan"];

  const distinctId =
    metadataString(order.metadata, distinctIdKey) ??
    firstMetadataString(order.metadata, userIdKeys);
  if (!distinctId) {
    return null;
  }

  const rawPlan = firstMetadataString(order.metadata, planKeys) ?? "";
  const plan = options.normalizePlan
    ? options.normalizePlan(rawPlan)
    : rawPlan || "free";

  const currency = order.currency.toUpperCase();
  return {
    event: "purchase_completed",
    id: order.id,
    properties: {
      // Checkouts created before device tracking only know the distinct ID.
      $device_id: metadataString(order.metadata, deviceIdKey) ?? distinctId,
      billing_reason: order.billingReason,
      checkout_id: order.checkoutId ?? "",
      currency,
      is_test: options.isTest,
      order_id: order.id,
      plan,
      product_id: order.productId ?? "",
      provider: options.provider ?? "polar",
      revenue: minorUnitsToMajor(order.netAmount, currency),
      synthetic: metadataString(order.metadata, "synthetic") === "true",
      tier: plan,
    },
    userId: distinctId,
  };
};

export interface PostHogConversionPayload {
  event: string;
  properties: Record<string, string | number | boolean>;
}

/**
 * Deterministic UUIDv5-formatted `$insert_id` for idempotent conversion capture
 * (e.g. PostHog deduplication across webhook retries).
 */
export const deterministicInsertId = (event: string, id: string): string => {
  const hash = sha256Hex(`${event}:${id}`);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
};

/**
 * Wrap a `ConversionEvent` into an idempotent PostHog capture payload.
 */
export const buildConversionPayload = (
  conversion: ConversionEvent,
  options: { app?: string } = {}
): PostHogConversionPayload => ({
  event: conversion.event,
  properties: {
    ...conversion.properties,
    $insert_id: deterministicInsertId(conversion.event, conversion.id),
    ...(options.app ? { app: options.app } : {}),
    distinct_id: conversion.userId,
  },
});

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Extract a validated UUID analytics session/device cookie from a `Cookie`
 * header or `Headers` instance.
 */
export const extractCookieSessionId = (
  cookieHeaderOrHeaders: string | Headers | null | undefined,
  cookieName: string
): string | undefined => {
  const cookieHeader =
    typeof cookieHeaderOrHeaders === "string"
      ? cookieHeaderOrHeaders
      : cookieHeaderOrHeaders?.get("cookie");
  if (!cookieHeader) {
    return undefined;
  }

  const prefix = `${cookieName}=`;
  const raw = cookieHeader
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix))
    ?.slice(prefix.length);

  if (!raw) {
    return undefined;
  }
  const decoded = decodeURIComponent(raw);
  return UUID_PATTERN.test(decoded) ? decoded : undefined;
};

export interface PostHogDeliveryConfig {
  apiKey?: string | null;
  host?: string | null;
  app?: string;
  /** Set false to disable network delivery (e.g. in local dev/test). Default: true. */
  enabled?: boolean;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
  logger?: PolarLogger;
}

/**
 * Fire-and-forget delivery of a conversion event to PostHog `/capture/`.
 * Never throws so analytics outages never interrupt sign-up or payment webhooks.
 * Returns `true` if PostHog acknowledged with a 2xx response.
 */
export const sendPostHogConversion = async (
  conversion: ConversionEvent,
  config: PostHogDeliveryConfig
): Promise<boolean> => {
  if (config.enabled === false || !config.apiKey || !config.host) {
    return false;
  }

  const fetchFn = config.fetch ?? globalThis.fetch;
  const logger = config.logger ?? console;
  const timeoutMs = config.timeoutMs ?? 3_000;

  try {
    const response = await fetchFn(new URL("/capture/", config.host), {
      body: JSON.stringify({
        api_key: config.apiKey,
        ...buildConversionPayload(conversion, { app: config.app }),
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      safePolarLog(
        logger,
        "error",
        "[polar-kit] PostHog conversion delivery failed",
        response.status
      );
      return false;
    }
    return true;
  } catch (error) {
    safePolarLog(
      logger,
      "error",
      "[polar-kit] PostHog conversion delivery failed",
      error
    );
    return false;
  }
};
