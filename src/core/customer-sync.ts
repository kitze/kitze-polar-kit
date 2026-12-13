import { formatPolarExternalId } from "./gateway.js";

export interface PolarCustomerRecord {
  id: string;
  email?: string;
  externalId?: string | null;
  name?: string | null;
}

/**
 * Minimal structural subset of `@polar-sh/sdk`'s `Polar` client needed for
 * shared-organization safe customer sync.
 */
export interface PolarCustomerClient {
  customers: {
    list: (input: {
      email: string;
    }) => Promise<{ result: { items: readonly PolarCustomerRecord[] } }>;
    create: (input: {
      email: string;
      externalId: string;
      name?: string;
    }) => Promise<unknown>;
    update: (input: {
      id: string;
      customerUpdate: { externalId: string };
    }) => Promise<unknown>;
  };
}

export interface SyncPolarCustomerUser {
  id: string;
  email: string;
  name?: string | null;
}

export interface PolarLogger {
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
}

/**
 * Invoke a custom logger method without ever allowing logging failures
 * (synchronous throws or returned rejected promises) to disrupt callers.
 */
export const safePolarLog = (
  logger: PolarLogger | null | undefined,
  level: "warn" | "error",
  ...args: unknown[]
): void => {
  const fn = logger?.[level];
  if (typeof fn !== "function") {
    return;
  }
  try {
    const result: unknown = fn.apply(logger, args);
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      void Promise.resolve(result).catch(() => {});
    }
  } catch {
    // Logging must never break billing or analytics error-isolation guarantees.
  }
};

export interface SyncPolarCustomerOptions {
  client: PolarCustomerClient | null | undefined;
  /** Set false to disable customer sync without removing call sites (default: true). */
  enabled?: boolean;
  /** Optional app namespace prefix, e.g. `"gifs"` -> `"gifs:<userId>"`. */
  namespace?: string;
  /** Custom external ID formatter (overrides `namespace` when provided). */
  formatExternalId?: (userId: string) => string;
  /** Logger for conflicts and Polar failures (defaults to `console`). */
  logger?: PolarLogger;
  /** Re-throw Polar API errors instead of swallowing them (default: false — sign-up never fails). */
  throwOnError?: boolean;
}

export type SyncPolarCustomerResult =
  | { status: "skipped"; reason: "disabled" | "no_client" }
  | { status: "created"; externalId: string }
  | { status: "already_linked"; customerId: string; externalId: string }
  | { status: "linked_existing"; customerId: string; externalId: string }
  | {
      status: "conflict";
      customerId: string;
      existingExternalId: string;
      requestedExternalId: string;
    }
  | {
      status: "ambiguous";
      customerIds: string[];
      requestedExternalId: string;
    }
  | { status: "error"; error: unknown };

/**
 * Link a freshly created user to a Polar customer without ever blocking sign-up
 * or hijacking another app's customer in a shared Polar organization.
 */
export const syncPolarCustomer = async (
  user: SyncPolarCustomerUser,
  options: SyncPolarCustomerOptions
): Promise<SyncPolarCustomerResult> => {
  if (options.enabled === false) {
    return { reason: "disabled", status: "skipped" };
  }
  const { client } = options;
  if (!client) {
    return { reason: "no_client", status: "skipped" };
  }

  const logger = options.logger ?? console;

  try {
    const externalId = options.formatExternalId
      ? options.formatExternalId(user.id)
      : formatPolarExternalId(user.id, options.namespace);

    const { result } = await client.customers.list({ email: user.email });
    const items = result.items;

    if (items.length === 0) {
      await client.customers.create({
        email: user.email,
        externalId,
        ...(user.name ? { name: user.name } : {}),
      });
      return { externalId, status: "created" };
    }

    const exactMatch = items.find((item) => item.externalId === externalId);
    if (exactMatch) {
      return {
        customerId: exactMatch.id,
        externalId,
        status: "already_linked",
      };
    }

    if (items.length > 1) {
      const customerIds = items.map((item) => item.id);
      safePolarLog(
        logger,
        "warn",
        `[polar] multiple customers (${customerIds.join(", ")}) matched ${user.email} without exact external id ${externalId}; leaving untouched.`
      );
      return {
        customerIds,
        requestedExternalId: externalId,
        status: "ambiguous",
      };
    }

    const existing = items[0]!;
    if (existing.externalId && existing.externalId !== externalId) {
      safePolarLog(
        logger,
        "warn",
        `[polar] customer ${existing.id} for ${user.email} already belongs to external id ${existing.externalId}; not relinking to ${externalId}.`
      );
      return {
        customerId: existing.id,
        existingExternalId: existing.externalId,
        requestedExternalId: externalId,
        status: "conflict",
      };
    }

    await client.customers.update({
      customerUpdate: { externalId },
      id: existing.id,
    });
    return {
      customerId: existing.id,
      externalId,
      status: "linked_existing",
    };
  } catch (error) {
    safePolarLog(
      logger,
      "error",
      `[polar] customer sync failed for ${user.email}; sign-up continues.`,
      error
    );
    if (options.throwOnError) {
      throw error;
    }
    return { error, status: "error" };
  }
};
