import type { PlanSubscription } from "./entitlement.js";

export interface PlanCheckout {
  id: string;
  url: string;
  expiresAt: Date;
  status: string;
  subscriptionId: string | null;
}

export interface RecoverablePolarCheckout extends PlanCheckout {
  createdAt: Date;
  metadata: Readonly<Record<string, string | number | boolean | null | undefined>>;
}

export interface RecoverCheckoutOptions {
  reservationId?: string;
  signal?: AbortSignal;
}

/**
 * Everything billing plan sync reads from Polar.
 * Inject a fake implementation in unit tests or wrap `@polar-sh/sdk` via
 * `createPolarPlanGateway`.
 */
export interface PolarPlanGateway {
  activeSubscriptions: (
    userId: string,
    signal?: AbortSignal
  ) => Promise<PlanSubscription[]>;
  /** Return `null` when Polar responds 404 for the subscription ID. */
  subscription: (
    id: string,
    signal?: AbortSignal
  ) => Promise<PlanSubscription | null>;
  /** Return `null` when Polar responds 404 for the checkout ID. */
  checkout: (id: string, signal?: AbortSignal) => Promise<PlanCheckout | null>;
  recoverCheckout: (
    userId: string,
    since: Date,
    options?: RecoverCheckoutOptions
  ) => Promise<PlanCheckout | null>;
}

/**
 * Minimal structural subset of `@polar-sh/sdk`'s `Polar` client used by
 * `createPolarPlanGateway`, `getPolarCustomerState`, and `recoverCustomerCheckout`.
 */
export interface PolarSdkGatewayClient {
  customers: {
    getStateExternal: (input: {
      externalId: string;
    }) => Promise<{ activeSubscriptions?: PlanSubscription[] }>;
  };
  subscriptions: {
    get: (input: { id: string }) => Promise<PlanSubscription>;
  };
  checkouts: {
    get: (input: { id: string }) => Promise<PlanCheckout>;
    list: (input: {
      externalCustomerId: string;
      limit?: number;
      sorting?: string[];
    }) => Promise<
      AsyncIterable<{ result: { items: readonly RecoverablePolarCheckout[] } }>
    >;
  };
}

/**
 * Namespace a user ID for a shared Polar organization (e.g. `gifs:user_123`).
 * When `namespace` is omitted or blank, returns `userId` unchanged.
 */
export const formatPolarExternalId = (
  userId: string,
  namespace?: string
): string => {
  const prefix = namespace?.trim();
  return prefix ? `${prefix}:${userId}` : userId;
};

/**
 * Parse a namespaced Polar `externalId` back to the app's user ID.
 * Returns `null` if the external ID does not belong to the given namespace.
 */
export const parsePolarExternalId = (
  externalId: string,
  namespace?: string
): string | null => {
  const prefix = namespace?.trim();
  if (!prefix) {
    return externalId || null;
  }
  const expectedPrefix = `${prefix}:`;
  if (!externalId.startsWith(expectedPrefix)) {
    return null;
  }
  const userId = externalId.slice(expectedPrefix.length);
  return userId || null;
};

const getErrorStatusCode = (error: unknown): number | undefined => {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  if ("statusCode" in error && typeof error.statusCode === "number") {
    return error.statusCode;
  }
  if ("status" in error && typeof error.status === "number") {
    return error.status;
  }
  return undefined;
};

/** True when an error carries HTTP 404 (works with `@polar-sh/sdk` errors and plain objects). */
export const isPolarNotFoundError = (error: unknown): boolean =>
  getErrorStatusCode(error) === 404;

const REJECTED_STATUS_CODES = new Set([400, 401, 403, 404, 422]);

/**
 * True when Polar deterministically rejected checkout creation (4xx validation/auth),
 * meaning no checkout was created and the reservation can be safely released.
 * Network errors and 5xx responses return `false` because Polar may have created
 * the checkout before the response was lost.
 */
export const isCheckoutRejectedError = (error: unknown): boolean => {
  const statusCode = getErrorStatusCode(error);
  return statusCode !== undefined && REJECTED_STATUS_CODES.has(statusCode);
};

export interface PolarExternalIdOptions {
  namespace?: string;
  formatExternalId?: (userId: string) => string;
}

const resolveExternalId = (
  userId: string,
  options: PolarExternalIdOptions
): string =>
  options.formatExternalId
    ? options.formatExternalId(userId)
    : formatPolarExternalId(userId, options.namespace);

/**
 * Fetch a customer's Polar state by external ID, returning `null` on 404.
 */
export const getPolarCustomerState = async <
  TState = { activeSubscriptions?: PlanSubscription[] },
>(
  client: {
    customers: {
      getStateExternal: (input: { externalId: string }) => Promise<TState>;
    };
  },
  userId: string,
  options: PolarExternalIdOptions = {}
): Promise<TState | null> => {
  try {
    return await client.customers.getStateExternal({
      externalId: resolveExternalId(userId, options),
    });
  } catch (error) {
    if (isPolarNotFoundError(error)) {
      return null;
    }
    throw error;
  }
};

export interface RecoverCheckoutMatch {
  userId: string;
  metadataKey: string;
  metadataValue: string;
  /** Optional unique reservation ID stored in checkout metadata for exact correlation. */
  reservationId?: string;
  /** Metadata key holding the reservation ID (default: "reservationId"). */
  reservationMetadataKey?: string;
}

export interface RecoverCustomerCheckoutOptions extends PolarExternalIdOptions {
  pageLimit?: number;
  /** Tolerate client/provider clock skew when filtering by `startedAt` (default: 5 minutes). */
  clockSkewMs?: number;
  signal?: AbortSignal;
}

export const DEFAULT_CHECKOUT_CLOCK_SKEW_MS = 5 * 60_000;

/**
 * Recover a Polar checkout created after `startedAt` when Polar accepted the
 * request but the response or database write was lost.
 */
export const recoverCustomerCheckout = async (
  client: Pick<PolarSdkGatewayClient, "checkouts">,
  match: RecoverCheckoutMatch,
  startedAt: Date,
  options: RecoverCustomerCheckoutOptions = {}
): Promise<RecoverablePolarCheckout | null> => {
  if (options.signal?.aborted) {
    throw options.signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  const clockSkewMs = Math.max(
    0,
    options.clockSkewMs ?? DEFAULT_CHECKOUT_CLOCK_SKEW_MS
  );
  const cutoff = new Date(startedAt.getTime() - clockSkewMs);
  const reservationKey = match.reservationMetadataKey ?? "reservationId";

  const pages = await client.checkouts.list({
    externalCustomerId: resolveExternalId(match.userId, options),
    limit: options.pageLimit ?? 100,
    sorting: ["-created_at"],
  });

  for await (const page of pages) {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new DOMException("Aborted", "AbortError");
    }
    for (const checkout of page.result.items) {
      if (checkout.createdAt < cutoff) {
        return null;
      }
      if (match.reservationId) {
        if (checkout.metadata[reservationKey] === match.reservationId) {
          return checkout;
        }
        continue;
      }
      if (checkout.metadata[match.metadataKey] === match.metadataValue) {
        return checkout;
      }
    }
  }

  return null;
};

export interface CreatePolarPlanGatewayOptions extends PolarExternalIdOptions {
  client: PolarSdkGatewayClient;
  /** Metadata key stored on checkouts to match the user during recovery (default: "userId"). */
  checkoutMetadataKey?: string;
  /** Metadata key stored on checkouts to match a specific reservation (default: "reservationId"). */
  reservationMetadataKey?: string;
  clockSkewMs?: number;
  pageLimit?: number;
}

/**
 * Build a `PolarPlanGateway` backed by a `@polar-sh/sdk` client instance.
 */
export const createPolarPlanGateway = (
  options: CreatePolarPlanGatewayOptions
): PolarPlanGateway => {
  const {
    client,
    checkoutMetadataKey = "userId",
    reservationMetadataKey = "reservationId",
    clockSkewMs,
    formatExternalId,
    namespace,
    pageLimit,
  } = options;
  const idOptions: PolarExternalIdOptions = { formatExternalId, namespace };

  const throwIfAborted = (signal?: AbortSignal) => {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("Aborted", "AbortError");
    }
  };

  return {
    activeSubscriptions: async (userId, signal) => {
      throwIfAborted(signal);
      const state = await getPolarCustomerState(client, userId, idOptions);
      return state?.activeSubscriptions ?? [];
    },
    checkout: async (id, signal) => {
      throwIfAborted(signal);
      try {
        return await client.checkouts.get({ id });
      } catch (error) {
        if (isPolarNotFoundError(error)) {
          return null;
        }
        throw error;
      }
    },
    recoverCheckout: (userId, since, recoverOpts) =>
      recoverCustomerCheckout(
        client,
        {
          metadataKey: checkoutMetadataKey,
          metadataValue: userId,
          reservationId: recoverOpts?.reservationId,
          reservationMetadataKey,
          userId,
        },
        since,
        {
          ...idOptions,
          clockSkewMs,
          pageLimit,
          signal: recoverOpts?.signal,
        }
      ),
    subscription: async (id, signal) => {
      throwIfAborted(signal);
      try {
        return await client.subscriptions.get({ id });
      } catch (error) {
        if (isPolarNotFoundError(error)) {
          return null;
        }
        throw error;
      }
    },
  };
};
