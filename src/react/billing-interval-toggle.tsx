import { SubscriptionInterval } from "../core/plans.js";
import { cn } from "./utils.js";

export type BillingIntervalChoice = SubscriptionInterval | "lifetime";

export interface BillingIntervalOption<TValue extends string = string> {
  value: TValue;
  label: string;
  badge?: string;
  disabled?: boolean;
}

export interface CreateBillingIntervalOptionsInput {
  includeLifetime?: boolean;
  savingsPercent?: number;
  labels?: {
    monthly?: string;
    annual?: string;
    lifetime?: string;
  };
}

/**
 * Build standard Monthly / Annual (and optional Lifetime) toggle options
 * with an automatic savings badge when `savingsPercent > 0`.
 */
export const createBillingIntervalOptions = (
  input: CreateBillingIntervalOptionsInput = {}
): BillingIntervalOption<BillingIntervalChoice>[] => {
  const { includeLifetime = false, savingsPercent = 0, labels } = input;
  const options: BillingIntervalOption<BillingIntervalChoice>[] = [
    {
      label: labels?.monthly ?? "Monthly",
      value: SubscriptionInterval.Monthly,
    },
    {
      badge: savingsPercent > 0 ? `Save ${savingsPercent}%` : undefined,
      label: labels?.annual ?? "Annual",
      value: SubscriptionInterval.Annual,
    },
  ];
  if (includeLifetime) {
    options.push({
      label: labels?.lifetime ?? "Lifetime",
      value: "lifetime",
    });
  }
  return options;
};

export interface BillingIntervalToggleClassNames {
  root?: string;
  option?: string;
  activeOption?: string;
  inactiveOption?: string;
  badge?: string;
}

export interface BillingIntervalToggleProps<TValue extends string = string> {
  value: TValue;
  onChange: (value: TValue) => void;
  options?: readonly BillingIntervalOption<TValue>[];
  savingsPercent?: number;
  ariaLabel?: string;
  className?: string;
  classNames?: BillingIntervalToggleClassNames;
}

export const BillingIntervalToggle = <
  TValue extends string = BillingIntervalChoice,
>({
  value,
  onChange,
  options,
  savingsPercent = 0,
  ariaLabel = "Billing interval",
  className,
  classNames,
}: BillingIntervalToggleProps<TValue>) => {
  const resolvedOptions = (options ??
    createBillingIntervalOptions({ savingsPercent })) as ReadonlyArray<
    BillingIntervalOption<TValue>
  >;

  return (
    <div
      aria-label={ariaLabel}
      className={cn(
        "inline-flex items-center gap-1 rounded-full border border-neutral-200 bg-neutral-100 p-1 dark:border-neutral-800 dark:bg-neutral-900",
        className,
        classNames?.root
      )}
      role="group"
    >
      {resolvedOptions.map((option) => {
        const isActive = option.value === value;
        return (
          <button
            key={option.value}
            aria-pressed={isActive}
            className={cn(
              "inline-flex items-center gap-2 rounded-full px-4 py-1.5 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-500 disabled:cursor-not-allowed disabled:opacity-50",
              isActive
                ? cn(
                    "bg-white text-neutral-950 shadow-sm dark:bg-neutral-800 dark:text-white",
                    classNames?.activeOption
                  )
                : cn(
                    "text-neutral-600 hover:text-neutral-950 dark:text-neutral-400 dark:hover:text-white",
                    classNames?.inactiveOption
                  ),
              classNames?.option
            )}
            data-state={isActive ? "active" : "inactive"}
            data-value={option.value}
            disabled={option.disabled}
            onClick={() => {
              if (!isActive && !option.disabled) {
                onChange(option.value);
              }
            }}
            type="button"
          >
            <span>{option.label}</span>
            {option.badge ? (
              <span
                className={cn(
                  "rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-semibold text-emerald-800 dark:bg-emerald-900/60 dark:text-emerald-300",
                  classNames?.badge
                )}
              >
                {option.badge}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
};
