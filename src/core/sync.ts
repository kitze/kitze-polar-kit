import { safePolarLog } from "./customer-sync.js";
import type { PolarLogger } from "./customer-sync.js";
import { resolveActivePlan } from "./entitlement.js";
import { isCheckoutRejectedError } from "./gateway.js";
import type { PolarPlanGateway } from "./gateway.js";
import {
  createEmptyPlanAccessRecord,
  DEFAULT_PLAN_SYNC_INTERVAL_MS,
  nextPlanAccess,
} from "./transition.js";
import type {
  PlanAccessPatch,
  PlanAccessRecord,
  PlanObservation,
  PlanTransitionConfig,
} from "./transition.js";

/** Maximum exponential backoff delay between failed Polar sync retries (1 hour). */
export const DEFAULT_MAX_SYNC_BACKOFF_MS = 60 * 60_000;

export interface PlanAccessTransaction<TPlan extends string = string> {
  findByUserId: (userId: string) => Promise<PlanAccessRecord<TPlan> | null>;
  upsert: (userId: string, patch: PlanAccessPatch<TPlan>) => Promise<void>;
  update: (userId: string, patch: PlanAccessPatch<TPlan>) => Promise<void>;
}

/**
 * Storage adapter interface for billing plan sync and checkout reservations.
 * Implement this against Prisma/Postgres (using `pg_advisory_xact_lock`),
 * Drizzle, SQLite, or use `createInMemoryPlanAccessStore` for tests.
 */
export interface PlanAccessStore<TPlan extends string = string>
  extends PlanAccessTransaction<TPlan> {
  /**
   * Run `fn` under a per-user serialized lock / transaction so concurrent
   * syncs and checkout reservations cannot race.
   */
  withUserLock: <T>(
    userId: string,
    fn: (tx: PlanAccessTransaction<TPlan>) => Promise<T>
  ) => Promise<T>;
  /**
   * Return user IDs that have a subscription or in-flight checkout and are due
   * for background sync (`nextSyncAt == null || nextSyncAt <= now`).
   */
  listDueForSync?: (now: Date, limit: number) => Promise<string[]>;
}

/**
 * Compute exponential backoff delay in milliseconds for `failures` consecutive sync failures.
 */
export const computeSyncBackoffMs = (
  failures: number,
  options: { baseIntervalMs?: number; maxBackoffMs?: number } = {}
): number => {
  const baseIntervalMs =
    options.baseIntervalMs ?? DEFAULT_PLAN_SYNC_INTERVAL_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_SYNC_BACKOFF_MS;
  const clamped = Math.min(Math.max(failures, 1), 10);
  return Math.min(maxBackoffMs, baseIntervalMs * 2 ** (clamped - 1));
};

const isAbortError = (error: unknown, signal?: AbortSignal): boolean => {
  if (signal?.aborted) {
    return true;
  }
  if (error instanceof DOMException && error.name === "AbortError") {
    return true;
  }
  if (error instanceof Error && error.name === "AbortError") {
    return true;
  }
  return false;
};

/**
 * Read Polar's current view of a user's subscriptions and in-flight checkout.
 * Always called outside any DB lock/transaction.
 */
export const observePlan = async <TPlan extends string>(
  gateway: PolarPlanGateway,
  userId: string,
  previous: PlanAccessRecord<TPlan> | null,
  signal?: AbortSignal
): Promise<PlanObservation> => {
  const active = await gateway.activeSubscriptions(userId, signal);
  let checkout: PlanObservation["checkout"] = null;
  if (previous?.checkoutId) {
    const found = await gateway.checkout(previous.checkoutId, signal);
    checkout = found ?? "missing";
  } else if (previous?.checkoutPendingAt) {
    checkout = await gateway.recoverCheckout(
      userId,
      previous.checkoutPendingAt,
      {
        reservationId: previous.checkoutReservationId ?? undefined,
        signal,
      }
    );
  }
  // A paid checkout's subscription is tracked even before it turns active.
  const checkoutSubId =
    checkout && checkout !== "missing" ? checkout.subscriptionId : null;
  const trackedId = previous?.subscriptionId ?? checkoutSubId;
  let tracked: PlanObservation["tracked"] = null;
  if (trackedId && !active.some((item) => item.id === trackedId)) {
    tracked = (await gateway.subscription(trackedId, signal)) ?? "missing";
  }
  return { active, checkout, tracked };
};

// Compare full row revision & observation basis so a concurrent renewal or
// checkout mutation cannot be overwritten by an older observation.
const sameBasis = <TPlan extends string>(
  a: PlanAccessRecord<TPlan> | null,
  b: PlanAccessRecord<TPlan> | null
): boolean => {
  if (a === null || b === null) {
    return a === b;
  }
  return (
    (a.revision ?? 0) === (b.revision ?? 0) &&
    a.plan === b.plan &&
    a.subscriptionId === b.subscriptionId &&
    a.checkoutId === b.checkoutId &&
    a.checkoutReservationId === b.checkoutReservationId &&
    a.checkoutPendingAt?.getTime() === b.checkoutPendingAt?.getTime() &&
    a.paidUntil?.getTime() === b.paidUntil?.getTime() &&
    a.graceUntil?.getTime() === b.graceUntil?.getTime() &&
    a.paidAmount === b.paidAmount &&
    a.paidCurrency === b.paidCurrency &&
    a.syncedAt?.getTime() === b.syncedAt?.getTime()
  );
};

export interface RecordSyncFailureOptions<TPlan extends string = string> {
  now?: Date;
  baseIntervalMs?: number;
  maxBackoffMs?: number;
  maxErrorLength?: number;
  logger?: PolarLogger;
  /** Optional snapshot observed before the failed read; skips writing if a newer revision committed. */
  expectedRecord?: PlanAccessRecord<TPlan> | null;
}

/**
 * Record a failed Polar sync with exponential backoff while leaving the user's
 * paid entitlement completely untouched.
 */
export const recordPlanSyncFailure = async <TPlan extends string>(
  store: PlanAccessStore<TPlan>,
  userId: string,
  message: string,
  options: RecordSyncFailureOptions<TPlan> = {}
): Promise<void> => {
  const now = options.now ?? new Date();
  const maxErrorLength = options.maxErrorLength ?? 300;
  const logger = options.logger ?? console;

  try {
    await store.withUserLock(userId, async (tx) => {
      const existing = await tx.findByUserId(userId);
      if (!existing) {
        return;
      }
      if (
        options.expectedRecord !== undefined &&
        !sameBasis(options.expectedRecord, existing)
      ) {
        return;
      }
      const nextFailures = existing.syncFailures + 1;
      const delay = computeSyncBackoffMs(nextFailures, {
        baseIntervalMs: options.baseIntervalMs,
        maxBackoffMs: options.maxBackoffMs,
      });
      await tx.update(userId, {
        nextSyncAt: new Date(now.getTime() + delay),
        revision: (existing.revision ?? 0) + 1,
        syncError: message.slice(0, maxErrorLength),
        syncFailedAt: now,
        syncFailures: nextFailures,
      });
    });
  } catch (error) {
    safePolarLog(
      logger,
      "error",
      "[polar-plan-sync] could not record failure",
      userId,
      error
    );
  }
};

export interface SyncUserPlanDependencies<
  TPlan extends string,
  TFree extends string = "free",
> {
  store: PlanAccessStore<TPlan | TFree>;
  gateway: PolarPlanGateway | null | undefined;
  config: PlanTransitionConfig<TPlan, TFree>;
  now?: () => Date;
  maxAttempts?: number;
  maxBackoffMs?: number;
  logger?: PolarLogger;
  signal?: AbortSignal;
}

/**
 * Read Polar outside any transaction, then apply `nextPlanAccess` under the
 * store's per-user lock. Throws if Polar cannot be read (after recording
 * backoff failure); the user's stored paid state is never downgraded on error.
 */
export const syncUserPlan = async <
  TPlan extends string,
  TFree extends string = "free",
>(
  userId: string,
  dependencies: SyncUserPlanDependencies<TPlan, TFree>
): Promise<{ applied: boolean }> => {
  const { gateway, store, config, signal } = dependencies;
  if (!gateway) {
    return { applied: false };
  }

  const now = dependencies.now ?? (() => new Date());
  const maxAttempts = dependencies.maxAttempts ?? 3;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (signal?.aborted) {
      return { applied: false };
    }
    const previous = await store.findByUserId(userId);
    let observed: PlanObservation;
    try {
      observed = await observePlan(gateway, userId, previous, signal);
    } catch (error) {
      if (isAbortError(error, signal)) {
        return { applied: false };
      }
      const message = error instanceof Error ? error.message : String(error);
      await recordPlanSyncFailure(store, userId, message, {
        baseIntervalMs: config.syncIntervalMs,
        expectedRecord: previous,
        logger: dependencies.logger,
        maxBackoffMs: dependencies.maxBackoffMs,
        now: now(),
      });
      throw error;
    }

    if (signal?.aborted) {
      return { applied: false };
    }

    const applied = await store.withUserLock(userId, async (tx) => {
      const current = await tx.findByUserId(userId);
      if (!sameBasis(previous, current)) {
        return false;
      }
      const patch = nextPlanAccess(current, observed, config, now());
      if (patch) {
        await tx.upsert(userId, patch);
      }
      return true;
    });

    if (applied) {
      return { applied: true };
    }
  }

  // The row kept changing concurrently; the next scheduled sync catches up.
  return { applied: false };
};

export interface RefreshDuePlansOptions<
  TPlan extends string,
  TFree extends string = "free",
> extends SyncUserPlanDependencies<TPlan, TFree> {
  /** Optional explicit user IDs to refresh instead of querying `store.listDueForSync`. */
  userIds?: readonly string[];
  limit?: number;
  concurrency?: number;
  /** Stop starting new syncs and abort in-flight requests after this duration. */
  budgetMs?: number;
}

export interface RefreshDuePlansResult {
  synced: number;
  failed: number;
  deferred: number;
}

/**
 * Background reconciliation for rows with a subscription or in-flight checkout.
 * Each user is synced independently with bounded concurrency and a time budget:
 * one user's Polar failure records backoff on that row and never stops others.
 */
export const refreshDuePlans = async <
  TPlan extends string,
  TFree extends string = "free",
>(
  options: RefreshDuePlansOptions<TPlan, TFree>
): Promise<RefreshDuePlansResult> => {
  const {
    limit = 100,
    concurrency = 4,
    budgetMs = 25_000,
    logger = console,
    store,
    signal: callerSignal,
  } = options;
  const now = options.now ?? (() => new Date());
  const started = now().getTime();

  let accounts: readonly string[];
  if (options.userIds) {
    accounts = options.userIds.slice(0, limit);
  } else if (store.listDueForSync) {
    accounts = await store.listDueForSync(now(), limit);
  } else {
    throw new Error(
      "refreshDuePlans requires either `options.userIds` or `store.listDueForSync`."
    );
  }

  const budgetController = new AbortController();
  const onCallerAbort = () => budgetController.abort(callerSignal?.reason);
  if (callerSignal?.aborted) {
    onCallerAbort();
  } else {
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  }

  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  if (Number.isFinite(budgetMs) && budgetMs > 0) {
    budgetTimer = setTimeout(() => {
      budgetController.abort(
        new DOMException("Refresh budget exceeded", "AbortError")
      );
    }, budgetMs);
  }

  const result: RefreshDuePlansResult = { deferred: 0, failed: 0, synced: 0 };
  let next = 0;

  const worker = async () => {
    while (
      next < accounts.length &&
      !budgetController.signal.aborted &&
      now().getTime() - started < budgetMs
    ) {
      const userId = accounts[next];
      next += 1;
      if (!userId) {
        return;
      }
      try {
        const { applied } = await syncUserPlan(userId, {
          ...options,
          signal: budgetController.signal,
        });
        if (applied) {
          result.synced += 1;
        }
      } catch (error) {
        if (isAbortError(error, budgetController.signal)) {
          return;
        }
        result.failed += 1;
        safePolarLog(
          logger,
          "error",
          "[polar-plan-sync] user sync failed",
          userId,
          error
        );
      }
    }
  };

  try {
    const workerCount = Math.max(
      1,
      Math.min(concurrency, accounts.length || 1)
    );
    await Promise.all(Array.from({ length: workerCount }, worker));
  } finally {
    if (budgetTimer !== undefined) {
      clearTimeout(budgetTimer);
    }
    callerSignal?.removeEventListener("abort", onCallerAbort);
  }

  result.deferred = accounts.length - result.synced - result.failed;
  return result;
};

export interface CreatedCheckoutSession {
  id: string;
  url: string;
  expiresAt: Date;
}

export interface ReservePlanCheckoutContext {
  /** Unique reservation token persisted on the row; attach as `metadata.reservationId` when creating the Polar checkout. */
  reservationId: string;
}

export interface ReservePlanCheckoutOptions<
  TPlan extends string,
  TFree extends string = "free",
> {
  store: PlanAccessStore<TPlan | TFree>;
  tiers: readonly TPlan[];
  freePlan?: TFree;
  create: (
    context: ReservePlanCheckoutContext
  ) => Promise<CreatedCheckoutSession>;
  isRejected?: (error: unknown) => boolean;
  now?: () => Date;
}

export interface ReservePlanCheckoutResult {
  url: string;
  checkoutId: string | null;
  reused: boolean;
}

let reservationCounter = 0;

const generateReservationId = (): string => {
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.randomUUID === "function"
  ) {
    return globalThis.crypto.randomUUID();
  }
  reservationCounter += 1;
  return `res_${Date.now().toString(36)}_${reservationCounter}`;
};

/**
 * Concurrency-safe checkout reservation that prevents duplicate subscriptions:
 * 1. Serializes per user via `store.withUserLock`.
 * 2. Rejects users who already have a subscription or active paid/grace plan.
 * 3. Reuses an open unexpired checkout for the same plan (or rejects if another
 *    plan already has an open checkout).
 * 4. Persists `checkoutPendingAt` and a unique `checkoutReservationId` BEFORE
 *    calling Polar; both success finalization and deterministic 4xx release
 *    re-acquire `store.withUserLock` and verify reservation ownership.
 */
export const reservePlanCheckout = async <
  TPlan extends string,
  TFree extends string = "free",
>(
  userId: string,
  plan: TPlan,
  options: ReservePlanCheckoutOptions<TPlan, TFree>
): Promise<ReservePlanCheckoutResult> => {
  const {
    store,
    tiers,
    create,
    freePlan = "free" as TFree,
    isRejected = isCheckoutRejectedError,
    now = () => new Date(),
  } = options;

  const reservationId = generateReservationId();

  const existing = await store.withUserLock(userId, async (tx) => {
    const currentNow = now();
    const access = await tx.findByUserId(userId);
    if (
      access?.subscriptionId ||
      resolveActivePlan(access, tiers, { freePlan, now: currentNow }) !==
        freePlan
    ) {
      throw new Error(
        "You already have a subscription. Change or cancel it in Manage billing."
      );
    }
    if (
      access?.checkoutUrl &&
      access.checkoutExpiresAt &&
      access.checkoutExpiresAt > currentNow
    ) {
      if (access.checkoutPlan !== plan) {
        throw new Error(
          "Another plan has an open checkout. Finish it or wait for it to expire before selecting a different plan."
        );
      }
      return {
        checkoutId: access.checkoutId,
        reused: true,
        url: access.checkoutUrl,
      };
    }
    if (access?.checkoutPendingAt) {
      throw new Error(
        "Payment status is being verified. Refresh billing before trying again."
      );
    }
    // Persist the reservation before any external call to prevent duplicate subscriptions.
    await tx.upsert(userId, {
      checkoutPendingAt: currentNow,
      checkoutPlan: plan,
      checkoutReservationId: reservationId,
      revision: (access?.revision ?? 0) + 1,
    });
    return null;
  });

  if (existing) {
    return existing;
  }

  let checkout: CreatedCheckoutSession;
  try {
    checkout = await create({ reservationId });
  } catch (error) {
    if (isRejected(error)) {
      await store.withUserLock(userId, async (tx) => {
        const current = await tx.findByUserId(userId);
        if (
          !current ||
          current.checkoutReservationId !== reservationId ||
          current.checkoutId !== null ||
          current.subscriptionId !== null
        ) {
          return;
        }
        await tx.update(userId, {
          checkoutPendingAt: null,
          checkoutPlan: null,
          checkoutReservationId: null,
          revision: (current.revision ?? 0) + 1,
        });
      });
      throw new Error("Checkout was rejected. Please try again.");
    }
    throw new Error(
      "Payment status is uncertain. Refresh billing to recover your checkout."
    );
  }

  await store.withUserLock(userId, async (tx) => {
    const current = await tx.findByUserId(userId);
    if (!current || current.checkoutReservationId !== reservationId) {
      return;
    }
    await tx.update(userId, {
      checkoutExpiresAt: checkout.expiresAt,
      checkoutId: checkout.id,
      checkoutUrl: checkout.url,
      revision: (current.revision ?? 0) + 1,
    });
  });

  return {
    checkoutId: checkout.id,
    reused: false,
    url: checkout.url,
  };
};

export interface InMemoryPlanAccessStore<TPlan extends string = string>
  extends PlanAccessStore<TPlan> {
  readonly rows: Map<string, PlanAccessRecord<TPlan>>;
  seed: (
    userId: string,
    patch?: PlanAccessPatch<TPlan>
  ) => PlanAccessRecord<TPlan>;
  clear: () => void;
}

const compareNullableDateAscNullsFirst = (
  a: Date | null,
  b: Date | null
): number => {
  if (a === null && b === null) {
    return 0;
  }
  if (a === null) {
    return -1;
  }
  if (b === null) {
    return 1;
  }
  return a.getTime() - b.getTime();
};

/**
 * In-memory `PlanAccessStore` with a real per-user async mutex lock.
 * Ideal for unit tests, local prototyping, and deterministic simulations.
 */
export const createInMemoryPlanAccessStore = <
  TPlan extends string = string,
  TFree extends string = "free",
>(
  freePlan: TFree = "free" as TFree
): InMemoryPlanAccessStore<TPlan | TFree> => {
  const rows = new Map<string, PlanAccessRecord<TPlan | TFree>>();
  const locks = new Map<string, Promise<void>>();

  const clone = (
    row: PlanAccessRecord<TPlan | TFree>
  ): PlanAccessRecord<TPlan | TFree> => ({
    ...row,
    checkoutExpiresAt: row.checkoutExpiresAt
      ? new Date(row.checkoutExpiresAt)
      : null,
    checkoutPendingAt: row.checkoutPendingAt
      ? new Date(row.checkoutPendingAt)
      : null,
    graceUntil: row.graceUntil ? new Date(row.graceUntil) : null,
    nextSyncAt: row.nextSyncAt ? new Date(row.nextSyncAt) : null,
    paidUntil: row.paidUntil ? new Date(row.paidUntil) : null,
    syncFailedAt: row.syncFailedAt ? new Date(row.syncFailedAt) : null,
    syncedAt: row.syncedAt ? new Date(row.syncedAt) : null,
  });

  const nextRevision = (
    existing: PlanAccessRecord<TPlan | TFree>,
    patch: PlanAccessPatch<TPlan | TFree>
  ): number => {
    const prev = existing.revision ?? 0;
    return patch.revision !== undefined && patch.revision > prev
      ? patch.revision
      : prev + 1;
  };

  const tx: PlanAccessTransaction<TPlan | TFree> = {
    findByUserId: async (userId) => {
      const existing = rows.get(userId);
      return existing ? clone(existing) : null;
    },
    update: async (userId, patch) => {
      const existing = rows.get(userId);
      if (!existing) {
        throw new Error(`PlanAccessRecord not found for user ${userId}`);
      }
      rows.set(
        userId,
        clone({ ...existing, ...patch, revision: nextRevision(existing, patch) })
      );
    },
    upsert: async (userId, patch) => {
      const existing =
        rows.get(userId) ??
        createEmptyPlanAccessRecord<TPlan, TFree>(userId, freePlan);
      rows.set(
        userId,
        clone({ ...existing, ...patch, revision: nextRevision(existing, patch) })
      );
    },
  };

  return {
    ...tx,
    clear: () => {
      rows.clear();
      locks.clear();
    },
    listDueForSync: async (now, limit) => {
      const due = Array.from(rows.values())
        .filter(
          (row) =>
            (row.subscriptionId !== null ||
              row.checkoutPendingAt !== null ||
              row.checkoutId !== null) &&
            (row.nextSyncAt === null || row.nextSyncAt.getTime() <= now.getTime())
        )
        .sort(
          (a, b) =>
            compareNullableDateAscNullsFirst(a.nextSyncAt, b.nextSyncAt) ||
            compareNullableDateAscNullsFirst(a.syncedAt, b.syncedAt)
        );
      return due.slice(0, limit).map((row) => row.userId);
    },
    rows,
    seed: (userId, patch = {}) => {
      const record = createEmptyPlanAccessRecord<TPlan, TFree>(
        userId,
        freePlan,
        patch
      );
      rows.set(userId, clone(record));
      return clone(record);
    },
    withUserLock: async <T>(
      userId: string,
      fn: (lockTx: PlanAccessTransaction<TPlan | TFree>) => Promise<T>
    ): Promise<T> => {
      const prev = locks.get(userId) ?? Promise.resolve();
      let release!: () => void;
      const current = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = prev.then(() => current);
      locks.set(userId, tail);

      await prev;
      try {
        return await fn(tx);
      } finally {
        release();
        if (locks.get(userId) === tail) {
          locks.delete(userId);
        }
      }
    },
  };
};
