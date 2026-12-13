import type { ReactNode } from "react";

import { formatPlanPrice } from "../core/plans.js";
import {
  AlertCircleIcon,
  CalendarIcon,
  CheckCircleIcon,
  CurrencyIcon,
  RepeatIcon,
  XCircleIcon,
} from "./icons.js";
import { cn } from "./utils.js";

export interface ActiveSubscriptionInfo {
  id: string;
  planName?: string;
  status: string;
  /** Amount in minor units (cents) by default, e.g. `1900` -> `$19.00`. */
  amount: number;
  currency: string;
  recurringInterval?: string;
  currentPeriodEnd: Date | string;
  cancelAtPeriodEnd?: boolean;
  /** Optional grace period end date (shown when past `currentPeriodEnd` but still in grace). */
  graceUntil?: Date | string | null;
}

export interface ActiveSubscriptionCardClassNames {
  root?: string;
  header?: string;
  title?: string;
  statusBadge?: string;
  details?: string;
  detailRow?: string;
  actions?: string;
  manageButton?: string;
}

export interface ActiveSubscriptionCardProps {
  subscription: ActiveSubscriptionInfo;
  /** Override plan heading (defaults to `subscription.planName ?? "Subscription Plan"`). */
  title?: string;
  /** Set `"major"` if `subscription.amount` is already in major units (default: `"cents"`). */
  amountUnit?: "cents" | "major";
  locale?: string;
  formatDate?: (date: Date) => string;
  now?: Date;
  /** Optional customer billing portal URL. */
  manageBillingUrl?: string;
  /** Optional click handler for managing billing. */
  onManageBilling?: () => void;
  manageBillingLabel?: string;
  renderManageAction?: (props: {
    href?: string;
    onClick?: () => void;
    label: string;
    className: string;
  }) => ReactNode;
  className?: string;
  classNames?: ActiveSubscriptionCardClassNames;
}

const toValidDate = (value: Date | string): Date | null => {
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
};

const NON_RENEWING_STATUSES = new Set([
  "canceled",
  "ended",
  "incomplete",
  "incomplete_expired",
  "revoked",
  "unpaid",
]);

const defaultFormatDate = (date: Date, locale: string): string =>
  new Intl.DateTimeFormat(locale, {
    day: "2-digit",
    month: "long",
    timeZone: "UTC",
    year: "numeric",
  }).format(date);

const formatStatusLabel = (status: string): string =>
  status
    .split("_")
    .map((part) => (part ? part.charAt(0).toUpperCase() + part.slice(1) : ""))
    .join(" ");

export const ActiveSubscriptionCard = ({
  subscription,
  title,
  amountUnit = "cents",
  locale = "en-US",
  formatDate,
  now,
  manageBillingUrl,
  onManageBilling,
  manageBillingLabel = "Manage billing",
  renderManageAction,
  className,
  classNames,
}: ActiveSubscriptionCardProps) => {
  const {
    status,
    amount,
    currency,
    recurringInterval,
    currentPeriodEnd,
    cancelAtPeriodEnd = false,
    graceUntil,
  } = subscription;

  const periodEndDate = toValidDate(currentPeriodEnd);
  const graceEndDate = graceUntil ? toValidDate(graceUntil) : null;
  const referenceNow = now ?? new Date();

  const isInGracePeriod =
    !cancelAtPeriodEnd &&
    periodEndDate !== null &&
    graceEndDate !== null &&
    periodEndDate <= referenceNow &&
    graceEndDate > referenceNow;

  const formattedAmount = formatPlanPrice(amount, {
    currency,
    fromCents: amountUnit === "cents",
    locale,
    stripTrailingZeros: false,
  });

  const formatDisplayDate = (date: Date) =>
    formatDate ? formatDate(date) : defaultFormatDate(date, locale);

  const formattedEndDate = periodEndDate
    ? formatDisplayDate(periodEndDate)
    : "Unknown date";
  const formattedGraceDate =
    isInGracePeriod && graceEndDate ? formatDisplayDate(graceEndDate) : null;

  const isRenewing =
    !cancelAtPeriodEnd && !NON_RENEWING_STATUSES.has(status);

  let badgeTone: "positive" | "warning" | "negative" = "negative";
  let badgeText = formatStatusLabel(status);

  if (cancelAtPeriodEnd) {
    badgeTone = "warning";
    badgeText = `Cancels on ${formattedEndDate}`;
  } else if (isInGracePeriod || status === "past_due") {
    badgeTone = "warning";
    badgeText = isInGracePeriod ? "Grace period" : "Past due";
  } else if (status === "active" || status === "trialing") {
    badgeTone = "positive";
    badgeText = formatStatusLabel(status);
  }

  const badgeToneClasses =
    badgeTone === "positive"
      ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300"
      : badgeTone === "warning"
        ? "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300"
        : "bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300";

  const manageClassName = cn(
    "inline-flex items-center justify-center rounded-lg border border-neutral-200 bg-white px-3.5 py-2 text-sm font-medium text-neutral-900 transition-colors hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100 dark:hover:bg-neutral-800",
    classNames?.manageButton
  );

  const hasManageAction = Boolean(
    renderManageAction || manageBillingUrl || onManageBilling
  );

  return (
    <section
      className={cn(
        "rounded-xl border border-neutral-200 bg-white p-5 text-neutral-950 shadow-sm dark:border-neutral-800 dark:bg-neutral-950 dark:text-white",
        className,
        classNames?.root
      )}
      data-canceling={cancelAtPeriodEnd ? "true" : undefined}
      data-grace={isInGracePeriod ? "true" : undefined}
      data-status={status}
    >
      <div
        className={cn(
          "mb-3 flex flex-wrap items-center justify-between gap-2",
          classNames?.header
        )}
      >
        <h4 className={cn("text-lg font-semibold", classNames?.title)}>
          {title ?? subscription.planName ?? "Subscription Plan"}
        </h4>
        <span
          className={cn(
            "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold",
            badgeToneClasses,
            classNames?.statusBadge
          )}
        >
          {badgeTone === "positive" ? (
            <CheckCircleIcon className="h-3.5 w-3.5" />
          ) : badgeTone === "warning" ? (
            <AlertCircleIcon className="h-3.5 w-3.5" />
          ) : (
            <XCircleIcon className="h-3.5 w-3.5" />
          )}
          <span>{badgeText}</span>
        </span>
      </div>

      <div
        className={cn(
          "space-y-1.5 text-sm text-neutral-600 dark:text-neutral-400",
          classNames?.details
        )}
      >
        <div className={cn("flex items-center gap-2", classNames?.detailRow)}>
          <CurrencyIcon className="h-4 w-4 shrink-0" />
          <span>{formattedAmount}</span>
        </div>

        {recurringInterval && isRenewing ? (
          <div className={cn("flex items-center gap-2", classNames?.detailRow)}>
            <RepeatIcon className="h-4 w-4 shrink-0" />
            <span>Renews every {recurringInterval}</span>
          </div>
        ) : null}

        {!cancelAtPeriodEnd ? (
          <div className={cn("flex items-center gap-2", classNames?.detailRow)}>
            <CalendarIcon className="h-4 w-4 shrink-0" />
            <span>
              {isInGracePeriod && formattedGraceDate
                ? `Grace access until: ${formattedGraceDate}`
                : `Current period ends: ${formattedEndDate}`}
            </span>
          </div>
        ) : null}
      </div>

      {hasManageAction ? (
        <div className={cn("mt-4 flex items-center gap-2", classNames?.actions)}>
          {renderManageAction ? (
            renderManageAction({
              className: manageClassName,
              href: manageBillingUrl,
              label: manageBillingLabel,
              onClick: onManageBilling,
            })
          ) : onManageBilling ? (
            <button
              className={manageClassName}
              onClick={onManageBilling}
              type="button"
            >
              {manageBillingLabel}
            </button>
          ) : manageBillingUrl ? (
            <a
              className={manageClassName}
              href={manageBillingUrl}
              rel="noopener noreferrer"
              target="_blank"
            >
              {manageBillingLabel}
            </a>
          ) : null}
        </div>
      ) : null}
    </section>
  );
};

export interface ActiveSubscriptionsListProps {
  subscriptions: readonly ActiveSubscriptionInfo[];
  heading?: string;
  emptyState?: ReactNode;
  cardProps?: Omit<ActiveSubscriptionCardProps, "subscription">;
  className?: string;
}

export const ActiveSubscriptionsList = ({
  subscriptions,
  heading = "Active Subscriptions",
  emptyState,
  cardProps,
  className,
}: ActiveSubscriptionsListProps) => {
  if (subscriptions.length === 0) {
    return (
      <>
        {emptyState ?? (
          <p className="text-sm text-neutral-500 dark:text-neutral-400">
            No active subscriptions found.
          </p>
        )}
      </>
    );
  }

  return (
    <div className={cn("space-y-4", className)}>
      {heading ? (
        <h4 className="text-base font-medium text-neutral-900 dark:text-neutral-100">
          {heading}
        </h4>
      ) : null}
      {subscriptions.map((subscription) => (
        <ActiveSubscriptionCard
          key={subscription.id}
          subscription={subscription}
          {...cardProps}
        />
      ))}
    </div>
  );
};
