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
  checkout: PlanCheckout | null;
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
  checkoutUrl: null,
  graceUntil: null,
  nextSyncAt: null,
  paidAmount: null,
  paidCurrency: null,
  paidUntil: null,
  plan: freePlan,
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
  checkoutUrl: null,
};

type SubscriptionOutcome<TPlan extends string> =
  | { kind: "entitled"; patch: PlanAccessPatch<TPlan> }
  | { kind: "ended"; warning: string | null }
  | { kind: "keep"; warning: string | null };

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
  const { tracked } = observed;

  if (tracked === "missing") {
    const warning = "Tracked subscription not found in Polar";
    // Detach only once its paid/grace time has run out; until then keep serving it.
    const expired =
      resolveActivePlan(previous, config.tiers, { freePlan, now }) === freePlan;
    const entitlement = resolvePlanEntitlement(observed.active, {
      graceMs,
      now,
      products: config.products,
      tiers: config.tiers,
    });
    if (entitlement) {
      return { kind: "entitled", patch: entitlement };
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

  const phase = tracked ? subscriptionPhase(tracked, { graceMs, now }) : null;
  if (phase?.kind === "ended") {
    return { kind: "ended", warning: null };
  }

  const warning =
    phase?.kind === "unknown" && tracked
      ? `Unknown subscription status ${tracked.status}`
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
  checkout: PlanCheckout | null,
  outcome: SubscriptionOutcome<TPlan>,
  now: Date,
  reservationTtlMs: number,
  staleMs: number
): PlanAccessPatch<TPlan> => {
  if (outcome.kind !== "keep") {
    return CHECKOUT_CLEARED;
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
  return {
    checkoutExpiresAt: checkout.expiresAt,
    checkoutId: checkout.id,
    checkoutUrl: checkout.url,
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
