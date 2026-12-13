/**
 * Default duration (7 days) paid limits survive past `currentPeriodEnd` when
 * no authoritative cancel/expiry has been observed: renewal processing,
 * `past_due` dunning retries, or Polar API outages.
 */
export const DEFAULT_PLAN_GRACE_MS = 7 * 86_400_000;

export interface PlanSubscription {
  id: string;
  productId: string;
  status: string;
  currentPeriodEnd: Date;
  cancelAtPeriodEnd?: boolean;
  endedAt?: Date | null;
  endsAt?: Date | null;
  amount?: number;
  currency?: string;
}

/**
 * Local view of a Polar subscription status.
 * - `entitled`: paid limits until `paidUntil`, then outage/dunning grace until `graceUntil`.
 * - `pending`: exists but never paid (`incomplete`); grants nothing, revokes nothing.
 * - `ended`: authoritative cancel/expiry; the only phase that downgrades.
 * - `unknown`: unrecognized status; preserves the last known state.
 */
export type SubscriptionPhase =
  | { kind: "entitled"; paidUntil: Date; graceUntil: Date }
  | { kind: "pending" }
  | { kind: "ended" }
  | { kind: "unknown" };

const ENDED_STATUSES = new Set(["incomplete_expired", "unpaid"]);

export interface SubscriptionPhaseOptions {
  now?: Date;
  graceMs?: number;
}

export const subscriptionPhase = (
  subscription: PlanSubscription,
  nowOrOptions: Date | SubscriptionPhaseOptions = {}
): SubscriptionPhase => {
  const now =
    nowOrOptions instanceof Date
      ? nowOrOptions
      : (nowOrOptions.now ?? new Date());
  const graceMs =
    nowOrOptions instanceof Date
      ? DEFAULT_PLAN_GRACE_MS
      : (nowOrOptions.graceMs ?? DEFAULT_PLAN_GRACE_MS);

  const periodEnd = subscription.currentPeriodEnd;
  const withGrace = new Date(periodEnd.getTime() + graceMs);

  switch (subscription.status) {
    case "active":
    case "trialing": {
      // Renewal may land after currentPeriodEnd; cancel-at-period-end gets no grace.
      return {
        graceUntil: subscription.cancelAtPeriodEnd ? periodEnd : withGrace,
        kind: "entitled",
        paidUntil: periodEnd,
      };
    }
    case "past_due": {
      // Dunning: Polar is still retrying the renewal charge.
      return {
        graceUntil: withGrace,
        kind: "entitled",
        paidUntil: periodEnd,
      };
    }
    case "canceled": {
      const end =
        subscription.endedAt ??
        subscription.endsAt ??
        subscription.currentPeriodEnd;
      return end > now
        ? { graceUntil: end, kind: "entitled", paidUntil: end }
        : { kind: "ended" };
    }
    case "incomplete": {
      return { kind: "pending" };
    }
    default: {
      return ENDED_STATUSES.has(subscription.status)
        ? { kind: "ended" }
        : { kind: "unknown" };
    }
  }
};

/**
 * Find the paid plan tier associated with a Polar `productId`.
 */
export const planForProduct = <TPlan extends string>(
  productId: string,
  tiers: readonly TPlan[],
  products: Partial<Record<TPlan, string | undefined>>
): TPlan | null => tiers.find((plan) => products[plan] === productId) ?? null;

export interface PlanEntitlementMatch<TPlan extends string = string> {
  plan: TPlan;
  subscriptionId: string;
  paidUntil: Date;
  graceUntil: Date;
  paidAmount: number | null;
  paidCurrency: string | null;
}

export interface ResolvePlanEntitlementOptions<TPlan extends string> {
  /** Paid tiers ordered from lowest to highest priority (highest tier wins). */
  tiers: readonly TPlan[];
  products: Partial<Record<TPlan, string | undefined>>;
  now?: Date;
  graceMs?: number;
}

const isBetterEntitlementMatch = <TPlan extends string>(
  candidate: PlanEntitlementMatch<TPlan>,
  current: PlanEntitlementMatch<TPlan>,
  now: Date
): boolean => {
  const candidatePaid = candidate.paidUntil.getTime() > now.getTime();
  const currentPaid = current.paidUntil.getTime() > now.getTime();
  if (candidatePaid !== currentPaid) {
    return candidatePaid;
  }
  const paidDiff = candidate.paidUntil.getTime() - current.paidUntil.getTime();
  if (paidDiff !== 0) {
    return paidDiff > 0;
  }
  const graceDiff =
    candidate.graceUntil.getTime() - current.graceUntil.getTime();
  if (graceDiff !== 0) {
    return graceDiff > 0;
  }
  return candidate.subscriptionId.localeCompare(current.subscriptionId) < 0;
};

/**
 * Resolve the highest entitled paid tier among observed Polar subscriptions.
 * `tiers` must be ordered lowest-to-highest so upgrades always win during
 * provider-side plan transitions.
 */
export const resolvePlanEntitlement = <TPlan extends string>(
  subscriptions: readonly PlanSubscription[],
  options: ResolvePlanEntitlementOptions<TPlan>
): PlanEntitlementMatch<TPlan> | null => {
  const {
    tiers,
    products,
    now = new Date(),
    graceMs = DEFAULT_PLAN_GRACE_MS,
  } = options;

  for (let i = tiers.length - 1; i >= 0; i -= 1) {
    const plan = tiers[i];
    if (plan === undefined) {
      continue;
    }
    const productId = products[plan];
    if (!productId) {
      continue;
    }
    let best: PlanEntitlementMatch<TPlan> | null = null;
    for (const subscription of subscriptions) {
      if (subscription.productId !== productId) {
        continue;
      }
      const phase = subscriptionPhase(subscription, { graceMs, now });
      if (phase.kind === "entitled" && phase.graceUntil > now) {
        const candidate: PlanEntitlementMatch<TPlan> = {
          graceUntil: phase.graceUntil,
          paidAmount: subscription.amount ?? null,
          paidCurrency: subscription.currency ?? null,
          paidUntil: phase.paidUntil,
          plan,
          subscriptionId: subscription.id,
        };
        if (!best || isBetterEntitlementMatch(candidate, best, now)) {
          best = candidate;
        }
      }
    }
    if (best) {
      return best;
    }
  }

  return null;
};

export interface PlanAccessSnapshot {
  plan: string;
  paidUntil: Date | null;
  graceUntil?: Date | null;
}

/**
 * Last-known paid entitlement state evaluated purely from persisted timestamps.
 * Sync freshness is deliberately excluded: a failing sync or Polar outage must
 * never downgrade a paying customer before their paid/grace window expires.
 */
export type PlanEntitlementState<
  TPlan extends string = string,
  TFree extends string = "free",
> =
  | { kind: "free"; plan: TFree }
  | { kind: "paid"; plan: TPlan; until: Date }
  | { kind: "grace"; plan: TPlan; until: Date };

export interface ResolveEntitlementStateOptions<
  TFree extends string = "free",
> {
  now?: Date;
  freePlan?: TFree;
}

const isKnownPaidTier = <TPlan extends string>(
  value: string,
  tiers: readonly TPlan[]
): value is TPlan => (tiers as readonly string[]).includes(value);

export const resolveEntitlementState = <
  TPlan extends string,
  TFree extends string = "free",
>(
  access: PlanAccessSnapshot | null,
  tiers: readonly TPlan[],
  options: ResolveEntitlementStateOptions<TFree> = {}
): PlanEntitlementState<TPlan, TFree> => {
  const now = options.now ?? new Date();
  const freePlan = (options.freePlan ?? "free") as TFree;

  if (!access?.paidUntil || !isKnownPaidTier(access.plan, tiers)) {
    return { kind: "free", plan: freePlan };
  }
  if (access.paidUntil > now) {
    return { kind: "paid", plan: access.plan, until: access.paidUntil };
  }
  if (access.graceUntil && access.graceUntil > now) {
    return { kind: "grace", plan: access.plan, until: access.graceUntil };
  }
  return { kind: "free", plan: freePlan };
};

export const resolveActivePlan = <
  TPlan extends string,
  TFree extends string = "free",
>(
  access: PlanAccessSnapshot | null,
  tiers: readonly TPlan[],
  options: ResolveEntitlementStateOptions<TFree> = {}
): TPlan | TFree => resolveEntitlementState(access, tiers, options).plan;
