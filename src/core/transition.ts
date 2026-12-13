import {
  DEFAULT_PLAN_GRACE_MS,
  resolveActivePlan,
  resolvePlanEntitlement,
  subscriptionPhase,
} from "./entitlement.js";
import type { PlanSubscription } from "./entitlement.js";
import type { PlanCheckout } from "./gateway.js";

/** Default interval between scheduled background syncs (5 minutes). */
export const DEFAULT_PLAN_SYNC_INTERVAL_MS = 5 * 60_000;

/**
 * A reservation with no checkout found in Polar after this long is released.
 * Polar checkouts expire after 1 hour, so none created for it can still be
 * paid; a payment that did complete shows up as a subscription instead.
 */
export const DEFAULT_CHECKOUT_RESERVATION_TTL_MS = 2 * 60 * 60_000;

/** An open/confirmed checkout this far past its expiry without a subscription is released. */
export const DEFAULT_CHECKOUT_STALE_MS = 24 * 60 * 60_000;

/**
 * Database-agnostic billing access row for a single user.
 * Adapt this cleanly to Postgres/Prisma, Drizzle, SQLite, or in-memory stores.
 */
export interface PlanAccessRecord<TPlan extends string = string> {
  userId: string;
  plan: TPlan;
  paidUntil: Date | null;
  graceUntil: Date | null;
  paidAmount: number | null;
  paidCurrency: string | null;
  subscriptionId: string | null;
  checkoutId: string | null;
  checkoutPlan: string | null;
  checkoutUrl: string | null;
  checkoutExpiresAt: Date | null;
  checkoutPendingAt: Date | null;
  /** Optional unique reservation token used to correlate checkout recovery and finalization. */
  checkoutReservationId?: string | null;
  /** Optional monotonic revision counter incremented on every mutation for optimistic concurrency. */
  revision?: number;
  syncedAt: Date | null;
  syncFailures: number;
  syncFailedAt: Date | null;
  syncError: string | null;
  nextSyncAt: Date | null;
}

export type PlanAccessPatch<TPlan extends string = string> = Partial<
  Omit<PlanAccessRecord<TPlan>, "userId">
>;

/** Polar's view of one user, read outside any DB transaction. */
export interface PlanObservation {
  /** Customer-state subscriptions (Polar lists active/trialing only). */
  active: PlanSubscription[];
  /** The stored subscription when not in `active`; `"missing"` on 404. */
  tracked: PlanSubscription | "missing" | null;
  /** Observed checkout, `"missing"` when Polar returned 404 for a stored `checkoutId`, or `null`. */
  checkout: PlanCheckout | "missing" | null;
}

export interface PlanTransitionConfig<
  TPlan extends string,
  TFree extends string = "free",
> {
  /** Paid tiers ordered from lowest to highest priority. */
  tiers: readonly TPlan[];
  products: Partial<Record<TPlan, string | undefined>>;
  freePlan?: TFree;
  graceMs?: number;
  syncIntervalMs?: number;
  checkoutReservationTtlMs?: number;
  checkoutStaleMs?: number;
}

/**
 * Create a zeroed-out `PlanAccessRecord` for a user (useful in storage adapters and tests).
 */
export const createEmptyPlanAccessRecord = <
  TPlan extends string = string,
  TFree extends string = "free",
>(
  userId: string,
  freePlan: TFree = "free" as TFree,
  overrides: PlanAccessPatch<TPlan | TFree> = {}
): PlanAccessRecord<TPlan | TFree> => ({
  checkoutExpiresAt: null,
  checkoutId: null,
  checkoutPendingAt: null,
  checkoutPlan: null,
  checkoutReservationId: null,
  checkoutUrl: null,
  graceUntil: null,
  nextSyncAt: null,
  paidAmount: null,
  paidCurrency: null,
  paidUntil: null,
  plan: freePlan,
  revision: 0,
  subscriptionId: null,
  syncError: null,
  syncFailedAt: null,
  syncFailures: 0,
  syncedAt: null,
  userId,
  ...overrides,
});

const CHECKOUT_CLEARED: PlanAccessPatch<never> = {
  checkoutExpiresAt: null,
  checkoutId: null,
  checkoutPendingAt: null,
  checkoutPlan: null,
  checkoutReservationId: null,
  checkoutUrl: null,
};

type SubscriptionOutcome<TPlan extends string> =
  | { kind: "entitled"; patch: PlanAccessPatch<TPlan> }
  | { kind: "ended"; warning: string | null }
  | {
      kind: "keep";
      warning: string | null;
      pendingSubscriptionId?: string;
    };

const tierPriority = <TPlan extends string>(
  plan: string | undefined,
  tiers: readonly TPlan[]
): number => (plan ? (tiers as readonly string[]).indexOf(plan) : -1);

const subscriptionOutcome = <
  TPlan extends string,
  TFree extends string = "free",
>(
  previous: PlanAccessRecord<TPlan | TFree> | null,
  observed: PlanObservation,
  config: PlanTransitionConfig<TPlan, TFree>,
  now: Date
): SubscriptionOutcome<TPlan | TFree> => {
  const freePlan = (config.freePlan ?? "free") as TFree;
  const graceMs = config.graceMs ?? DEFAULT_PLAN_GRACE_MS;
  const staleMs = config.checkoutStaleMs ?? DEFAULT_CHECKOUT_STALE_MS;
  const { tracked, checkout } = observed;
  const checkoutSubId =
    checkout && checkout !== "missing" ? checkout.subscriptionId : null;

  if (tracked === "missing") {
    const warning = "Tracked subscription not found in Polar";
    // Detach only once its paid/grace time has run out; until then keep serving it.
    const activePlan = resolveActivePlan(previous, config.tiers, {
      freePlan,
      now,
    });
    const expired = activePlan === freePlan;
    const entitlement = resolvePlanEntitlement(observed.active, {
      graceMs,
      now,
      products: config.products,
      tiers: config.tiers,
    });

    if (entitlement) {
      // Never prematurely downgrade an unexpired higher tier to a lower active tier
      // just because the higher-tier subscription temporarily returned 404.
      if (
        !expired &&
        tierPriority(entitlement.plan, config.tiers) <
          tierPriority(previous?.plan, config.tiers)
      ) {
        return { kind: "keep", warning };
      }
      return { kind: "entitled", patch: entitlement };
    }

    // Distinguish a newly discovered checkout subscription not yet visible in Polar
    // from an established subscription that vanished after expiry.
    const isNewlyDiscovered =
      !previous?.subscriptionId && Boolean(checkoutSubId);
    const isPendingNewSub =
      Boolean(previous?.subscriptionId) &&
      !previous?.paidUntil &&
      Boolean(previous?.checkoutPendingAt) &&
      now.getTime() - previous!.checkoutPendingAt!.getTime() < staleMs;

    if (isNewlyDiscovered) {
      return {
        kind: "keep",
        pendingSubscriptionId: checkoutSubId!,
        warning,
      };
    }
    if (isPendingNewSub) {
      return { kind: "keep", warning };
    }

    return { kind: expired ? "ended" : "keep", warning };
  }

  const all = tracked ? [...observed.active, tracked] : observed.active;
  const entitlement = resolvePlanEntitlement(all, {
    graceMs,
    now,
    products: config.products,
    tiers: config.tiers,
  });
  if (entitlement) {
    return { kind: "entitled", patch: entitlement };
  }

  // Inspect the previously tracked subscription whether it came via `tracked` or `active`.
  const observedTracked =
    tracked ??
    (previous?.subscriptionId
      ? (observed.active.find((item) => item.id === previous.subscriptionId) ??
        null)
      : null);

  const phase = observedTracked
    ? subscriptionPhase(observedTracked, { graceMs, now })
    : null;
  if (phase?.kind === "ended") {
    return { kind: "ended", warning: null };
  }
  if (
    observedTracked &&
    phase?.kind === "entitled" &&
    observedTracked.cancelAtPeriodEnd &&
    phase.graceUntil <= now
  ) {
    return { kind: "ended", warning: null };
  }

  const warning =
    phase?.kind === "unknown" && observedTracked
      ? `Unknown subscription status ${observedTracked.status}`
      : null;
  return { kind: "keep", warning };
};

/**
 * Checkout lifecycle: none -> reserved (`checkoutPendingAt`, no id) -> open
 * (`checkoutId`) -> released (cleared) or handed to the subscription. Every
 * non-terminal state has a deadline so a lost provider response cannot block
 * purchases forever.
 */
const checkoutPatch = <TPlan extends string>(
  previous: PlanAccessRecord<TPlan> | null,
  checkout: PlanCheckout | "missing" | null,
  outcome: SubscriptionOutcome<TPlan>,
  now: Date,
  reservationTtlMs: number,
  staleMs: number
): PlanAccessPatch<TPlan> => {
  if (outcome.kind !== "keep") {
    return CHECKOUT_CLEARED;
  }
  if (outcome.pendingSubscriptionId) {
    // Paid checkout whose subscription returned 404 on first read: retain the
    // subscription ID and pending timestamp (without a reusable URL) for bounded retry.
    return {
      checkoutExpiresAt: null,
      checkoutId: null,
      checkoutPendingAt: previous?.checkoutPendingAt ?? now,
      checkoutPlan: null,
      checkoutReservationId: null,
      checkoutUrl: null,
      subscriptionId: outcome.pendingSubscriptionId,
    };
  }
  if (checkout === "missing") {
    const reference =
      previous?.checkoutExpiresAt ?? previous?.checkoutPendingAt ?? null;
    const deadlineMs = previous?.checkoutExpiresAt ? staleMs : reservationTtlMs;
    const expired =
      !reference || reference.getTime() < now.getTime() - deadlineMs;
    if (expired) {
      return CHECKOUT_CLEARED;
    }
    return { checkoutUrl: null };
  }
  if (!checkout) {
    const reservedAt = previous?.checkoutId
      ? null
      : previous?.checkoutPendingAt;
    const abandoned =
      reservedAt && reservedAt.getTime() < now.getTime() - reservationTtlMs;
    return abandoned ? CHECKOUT_CLEARED : {};
  }
  if (checkout.subscriptionId) {
    // Paid checkout: the subscription's own phase now decides access.
    return { ...CHECKOUT_CLEARED, subscriptionId: checkout.subscriptionId };
  }
  const stale = checkout.expiresAt.getTime() < now.getTime() - staleMs;
  if (stale || checkout.status === "expired" || checkout.status === "failed") {
    return CHECKOUT_CLEARED;
  }
  // Only explicitly open checkouts have a reusable checkout URL; confirmed/succeeded
  // checkouts awaiting subscription creation stay tracked without a reusable URL.
  return {
    checkoutExpiresAt: checkout.expiresAt,
    checkoutId: checkout.id,
    checkoutUrl: checkout.status === "open" ? checkout.url : null,
  };
};

/**
 * Compute the single authoritative transition for a user's `PlanAccessRecord`
 * after a successful Polar read.
 *
 * Paid state is replaced ONLY by a newer entitlement or an authoritative end
 * (subscription ended, or vanished from Polar after its paid/grace time ran
 * out); anything else keeps the last known paid state, which expires on its own.
 *
 * Returns `null` when there is no existing row and no entitlement to record.
 */
export const nextPlanAccess = <
  TPlan extends string,
  TFree extends string = "free",
>(
  previous: PlanAccessRecord<TPlan | TFree> | null,
  observed: PlanObservation,
  config: PlanTransitionConfig<TPlan, TFree>,
  now = new Date()
): PlanAccessPatch<TPlan | TFree> | null => {
  const outcome = subscriptionOutcome(previous, observed, config, now);
  if (!previous && outcome.kind !== "entitled") {
    return null;
  }

  const freePlan = (config.freePlan ?? "free") as TFree;
  const syncIntervalMs = config.syncIntervalMs ?? DEFAULT_PLAN_SYNC_INTERVAL_MS;
  const reservationTtlMs =
    config.checkoutReservationTtlMs ?? DEFAULT_CHECKOUT_RESERVATION_TTL_MS;
  const staleMs = config.checkoutStaleMs ?? DEFAULT_CHECKOUT_STALE_MS;

  const patch: PlanAccessPatch<TPlan | TFree> = {
    nextSyncAt: new Date(now.getTime() + syncIntervalMs),
    revision: (previous?.revision ?? 0) + 1,
    syncError: outcome.kind === "entitled" ? null : outcome.warning,
    syncFailedAt: null,
    syncFailures: 0,
    syncedAt: now,
  };

  if (outcome.kind === "entitled") {
    Object.assign(patch, outcome.patch);
  } else if (outcome.kind === "ended") {
    Object.assign(patch, {
      graceUntil: null,
      paidAmount: null,
      paidCurrency: null,
      paidUntil: null,
      plan: freePlan,
      subscriptionId: null,
    } satisfies PlanAccessPatch<TPlan | TFree>);
  }

  return Object.assign(
    patch,
    checkoutPatch(
      previous,
      observed.checkout,
      outcome,
      now,
      reservationTtlMs,
      staleMs
    )
  );
};
