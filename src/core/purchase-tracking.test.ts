import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import {
  buildCheckoutStartedConversion,
  buildConversionPayload,
  buildPurchaseCompletedConversion,
  deterministicInsertId,
  extractCookieSessionId,
  isPolarTestEnvironment,
  sendPostHogConversion,
} from "./purchase-tracking.js";
import { sha256Hex } from "./sha256.js";

const order = {
  billingReason: "purchase",
  checkoutId: "checkout-1",
  currency: "usd",
  id: "order-1",
  metadata: {
    apiPlan: "pro",
    apiUserId: "user-1",
    app: "gifs.so",
    posthog_device_id: "device-1",
    posthog_distinct_id: "visitor-1",
  },
  netAmount: 1200,
  productId: "product-1",
};

describe("sandbox-safe purchase tracking", () => {
  it("classifies sandbox/non-production environments as test traffic", () => {
    expect(isPolarTestEnvironment("sandbox")).toBe(true);
    expect(isPolarTestEnvironment(undefined)).toBe(true);
    expect(isPolarTestEnvironment("production")).toBe(false);
  });

  it("attributes checkout_started to the visitor's PostHog ID and device ID", () => {
    expect(
      buildCheckoutStartedConversion({
        checkoutId: "checkout-1",
        deviceId: "device-1",
        distinctId: "visitor-1",
        isTest: false,
        plan: "scale",
        priceCents: 9900,
      })
    ).toEqual({
      event: "checkout_started",
      id: "checkout-1",
      properties: {
        $device_id: "device-1",
        checkout_id: "checkout-1",
        currency: "USD",
        is_test: false,
        plan: "scale",
        price: 99,
        provider: "polar",
        tier: "scale",
      },
      userId: "visitor-1",
    });
  });

  it("reports paid orders for this app as revenue for the checkout's visitor", () => {
    expect(
      buildPurchaseCompletedConversion(order, {
        app: "gifs.so",
        isTest: true,
      })
    ).toMatchObject({
      event: "purchase_completed",
      id: "order-1",
      properties: {
        $device_id: "device-1",
        checkout_id: "checkout-1",
        currency: "USD",
        is_test: true,
        plan: "pro",
        provider: "polar",
        revenue: 12,
        synthetic: false,
      },
      userId: "visitor-1",
    });
  });

  it("falls back to the user ID for checkouts created before device tracking", () => {
    const {
      posthog_device_id: _device,
      posthog_distinct_id: _distinct,
      ...metadata
    } = order.metadata;
    const conversion = buildPurchaseCompletedConversion(
      { ...order, metadata },
      { app: "gifs.so", isTest: false }
    );
    expect(conversion?.userId).toBe("user-1");
    expect(conversion?.properties.$device_id).toBe("user-1");
  });

  it("sends $device_id and deterministic $insert_id matching node:crypto SHA-256", () => {
    for (const sample of ["", "abc", "checkout_started:checkout-1", "purchase_completed:order-1", "a".repeat(200)]) {
      expect(sha256Hex(sample)).toBe(
        createHash("sha256").update(sample).digest("hex")
      );
    }

    const started = buildConversionPayload(
      buildCheckoutStartedConversion({
        checkoutId: "checkout-1",
        deviceId: "device-1",
        distinctId: "visitor-1",
        isTest: false,
        plan: "pro",
        priceCents: 1200,
      }),
      { app: "gifs.so" }
    );
    const purchased = buildPurchaseCompletedConversion(order, {
      app: "gifs.so",
      isTest: false,
    });
    expect(started.properties).toMatchObject({
      $device_id: "device-1",
      $insert_id: deterministicInsertId("checkout_started", "checkout-1"),
      app: "gifs.so",
      distinct_id: "visitor-1",
    });
    expect(
      purchased && buildConversionPayload(purchased).properties
    ).toMatchObject({
      $device_id: "device-1",
      distinct_id: "visitor-1",
    });
  });

  it("ignores orders from other apps in the shared Polar organization", () => {
    expect(
      buildPurchaseCompletedConversion(
        { ...order, metadata: { app: "tinkerer.club" } },
        { app: "gifs.so", isTest: false }
      )
    ).toBeNull();
    expect(
      buildPurchaseCompletedConversion(
        { ...order, metadata: {} },
        { app: "gifs.so", isTest: false }
      )
    ).toBeNull();
  });

  it("marks synthetic verification orders", () => {
    expect(
      buildPurchaseCompletedConversion(
        { ...order, metadata: { ...order.metadata, synthetic: true } },
        { app: "gifs.so", isTest: false }
      )?.properties.synthetic
    ).toBe(true);
  });

  it("extracts validated UUID session cookies and delivers to PostHog safely", async () => {
    const validUuid = "550e8400-e29b-41d4-a716-446655440000";
    expect(
      extractCookieSessionId(
        `foo=bar; gifs_analytics_session=${validUuid}; theme=dark`,
        "gifs_analytics_session"
      )
    ).toBe(validUuid);
    expect(
      extractCookieSessionId(
        new Headers({ cookie: "gifs_analytics_session=not-a-uuid" }),
        "gifs_analytics_session"
      )
    ).toBeUndefined();

    const conversion = buildCheckoutStartedConversion({
      checkoutId: "checkout-1",
      deviceId: validUuid,
      distinctId: "visitor-1",
      isTest: true,
      plan: "pro",
      priceAmount: 19,
    });

    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    expect(
      await sendPostHogConversion(conversion, {
        apiKey: "phc_test",
        app: "gifs.so",
        fetch: fetchMock,
        host: "https://posthog.example.com",
      })
    ).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();

    // Disabled or failed network delivery never throws.
    expect(
      await sendPostHogConversion(conversion, {
        apiKey: "phc_test",
        enabled: false,
        fetch: fetchMock,
        host: "https://posthog.example.com",
      })
    ).toBe(false);

    const logger = { error: vi.fn() };
    expect(
      await sendPostHogConversion(conversion, {
        apiKey: "phc_test",
        fetch: vi.fn(async () => {
          throw new Error("timeout");
        }),
        host: "https://posthog.example.com",
        logger,
      })
    ).toBe(false);
    expect(logger.error).toHaveBeenCalledOnce();
  });
});
