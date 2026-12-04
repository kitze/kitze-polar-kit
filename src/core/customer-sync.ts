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
  | { status: "error"; error: unknown };

/**
 * Link a freshly created user to a Polar customer without ever blocking sign-up
 * or hijacking another app's customer in a shared Polar organization.
 *
 * Behavior:
 * - If no customer exists for the email: creates one with `externalId`.
 * - If a customer exists with the same `externalId`: no-op (`already_linked`).
 * - If a customer exists with a different `externalId`: warns and leaves it
 *   untouched (`conflict`) instead of force-overwriting another app's user ID.
 * - If a customer exists with no `externalId`: links it (`linked_existing`).
 * - If Polar throws: logs and returns `{ status: "error" }` so sign-up continues
 *   (unless `throwOnError: true` is explicitly passed).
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
  const externalId = options.formatExternalId
    ? options.formatExternalId(user.id)
    : formatPolarExternalId(user.id, options.namespace);

  try {
    const { result } = await client.customers.list({ email: user.email });
    const [existing] = result.items;

    if (!existing) {
      await client.customers.create({
        email: user.email,
        externalId,
        ...(user.name ? { name: user.name } : {}),
      });
      return { externalId, status: "created" };
    }

    if (existing.externalId && existing.externalId !== externalId) {
      logger.warn?.(
        `[polar] customer ${existing.id} for ${user.email} already belongs to external id ${existing.externalId}; not relinking to ${externalId}.`
      );
      return {
        customerId: existing.id,
        existingExternalId: existing.externalId,
        requestedExternalId: externalId,
        status: "conflict",
      };
    }

    if (!existing.externalId) {
      await client.customers.update({
        customerUpdate: { externalId },
        id: existing.id,
      });
      return {
        customerId: existing.id,
        externalId,
        status: "linked_existing",
      };
    }

    return {
      customerId: existing.id,
      externalId,
      status: "already_linked",
    };
  } catch (error) {
    logger.error?.(
      `[polar] customer sync failed for ${user.email}; sign-up continues.`,
      error
    );
    if (options.throwOnError) {
      throw error;
    }
    return { error, status: "error" };
  }
};
