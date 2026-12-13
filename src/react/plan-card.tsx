import type { ReactNode } from "react";

import { FeaturesList } from "./features-list.js";
import type { FeaturesListClassNames } from "./features-list.js";
import { cn } from "./utils.js";

export interface PlanCardClassNames {
  root?: string;
  highlightedRoot?: string;
  badge?: string;
  header?: string;
  title?: string;
  description?: string;
  priceContainer?: string;
  priceRow?: string;
  price?: string;
  priceLabel?: string;
  savingsBadge?: string;
  features?: FeaturesListClassNames;
  action?: string;
  highlightedAction?: string;
  footer?: string;
}

export interface PlanCardActionRenderProps {
  href?: string;
  onClick?: () => void;
  label: string;
  disabled: boolean;
  loading: boolean;
  isHighlighted: boolean;
  isCurrentPlan: boolean;
  className: string;
}

export interface PlanCardProps {
  name: string;
  description?: string;
  price: string;
  priceLabel?: string;
  badge?: string;
  features: readonly string[];
  extraFeatures?: readonly string[];
  /** Checkout or sign-in URL rendered as an `<a>` when `onSelect` is omitted. */
  actionUrl?: string;
  /** Click handler rendered as a `<button>` (for Inertia, TanStack, or modal triggers). */
  onSelect?: () => void;
  /** CTA button label (defaults to "Current plan" when `isCurrentPlan`, else "Get started"). */
  ctaLabel?: string;
  isHighlighted?: boolean;
  isCurrentPlan?: boolean;
  disabled?: boolean;
  loading?: boolean;
  savings?: number;
  savingsLabel?: string;
  className?: string;
  classNames?: PlanCardClassNames;
  /** Custom CTA renderer (e.g. Next.js `<Link>`, TanStack `<Link>`, or Inertia `<Link>`). */
  renderAction?: (props: PlanCardActionRenderProps) => ReactNode;
  /** Optional footer slot rendered beneath the primary CTA. */
  footer?: ReactNode;
  checkIcon?: ReactNode;
  extraCheckIcon?: ReactNode;
}

export const PlanCard = ({
  name,
  description,
  price,
  priceLabel,
  badge,
  features,
  extraFeatures,
  actionUrl,
  onSelect,
  ctaLabel,
  isHighlighted = false,
  isCurrentPlan = false,
  disabled = false,
  loading = false,
  savings,
  savingsLabel,
  className,
  classNames,
  renderAction,
  footer,
  checkIcon,
  extraCheckIcon,
}: PlanCardProps) => {
  const hasAction = Boolean(renderAction || actionUrl || onSelect);
  const isActionDisabled = disabled || loading || isCurrentPlan || !hasAction;
  const resolvedLabel =
    ctaLabel ?? (isCurrentPlan ? "Current plan" : "Get started");

  const actionClassName = cn(
    "mt-auto inline-flex w-full items-center justify-center rounded-xl px-4 py-2.5 text-sm font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-500",
    isActionDisabled
      ? "cursor-not-allowed bg-neutral-200 text-neutral-500 dark:bg-neutral-800 dark:text-neutral-400"
      : isHighlighted
        ? cn(
            "bg-violet-600 text-white hover:bg-violet-700 dark:bg-violet-600 dark:hover:bg-violet-500",
            classNames?.highlightedAction
          )
        : "bg-neutral-900 text-white hover:bg-neutral-800 dark:bg-white dark:text-neutral-950 dark:hover:bg-neutral-200",
    classNames?.action
  );

  const renderDefaultAction = () => {
    if (renderAction) {
      return renderAction({
        className: actionClassName,
        disabled: isActionDisabled,
        href: actionUrl,
        isCurrentPlan,
        isHighlighted,
        label: resolvedLabel,
        loading,
        onClick: onSelect,
      });
    }

    if (onSelect || isActionDisabled || !actionUrl) {
      return (
        <button
          aria-busy={loading || undefined}
          className={actionClassName}
          disabled={isActionDisabled}
          onClick={onSelect}
          type="button"
        >
          {resolvedLabel}
        </button>
      );
    }

    return (
      <a className={actionClassName} href={actionUrl}>
        {resolvedLabel}
      </a>
    );
  };

  return (
    <article
      className={cn(
        "relative flex w-full flex-col gap-6 rounded-2xl bg-white p-8 transition-all dark:bg-neutral-950",
        isHighlighted
          ? cn(
              "border-2 border-violet-500 shadow-md hover:shadow-lg lg:scale-[1.02] dark:border-violet-600",
              classNames?.highlightedRoot
            )
          : "border border-neutral-200 shadow-sm hover:shadow-md dark:border-neutral-800",
        className,
        classNames?.root
      )}
      data-current-plan={isCurrentPlan ? "true" : undefined}
      data-highlighted={isHighlighted ? "true" : undefined}
    >
      {badge ? (
        <div
          className={cn(
            "absolute -top-3.5 right-0 left-0 mx-auto w-fit rounded-full bg-violet-600 px-3.5 py-1 text-center text-xs font-semibold tracking-wide text-white uppercase dark:bg-violet-500",
            classNames?.badge
          )}
        >
          {badge}
        </div>
      ) : null}

      <div className={cn("space-y-2", classNames?.header)}>
        <h3
          className={cn(
            "text-xl font-semibold text-neutral-950 dark:text-white",
            classNames?.title
          )}
        >
          {name}
        </h3>
        {description ? (
          <p
            className={cn(
              "text-sm text-neutral-600 dark:text-neutral-400",
              classNames?.description
            )}
          >
            {description}
          </p>
        ) : null}
      </div>

      <div className={cn("flex flex-col gap-1.5", classNames?.priceContainer)}>
        <div className={cn("flex items-baseline gap-x-1", classNames?.priceRow)}>
          <span
            className={cn(
              "text-4xl font-bold tracking-tight text-neutral-950 dark:text-white",
              classNames?.price
            )}
          >
            {price}
          </span>
          {priceLabel ? (
            <span
              className={cn(
                "text-sm text-neutral-500 dark:text-neutral-400",
                classNames?.priceLabel
              )}
            >
              {priceLabel}
            </span>
          ) : null}
        </div>

        {savings !== undefined && savings > 0 ? (
          <div
            className={cn(
              "inline-flex w-fit items-center rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-semibold text-emerald-800 dark:bg-emerald-900/60 dark:text-emerald-300",
              classNames?.savingsBadge
            )}
          >
            {savingsLabel ?? `Save ${savings}%`}
          </div>
        ) : null}
      </div>

      <FeaturesList
        checkIcon={checkIcon}
        classNames={classNames?.features}
        extraCheckIcon={extraCheckIcon}
        extraFeatures={extraFeatures}
        features={features}
      />

      {renderDefaultAction()}

      {footer ? (
        <div className={cn("text-xs text-neutral-500", classNames?.footer)}>
          {footer}
        </div>
      ) : null}
    </article>
  );
};
