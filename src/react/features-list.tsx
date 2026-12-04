import type { ReactNode } from "react";

import { CheckCircleIcon } from "./icons.js";
import { cn } from "./utils.js";

export interface FeaturesListClassNames {
  root?: string;
  item?: string;
  extraItem?: string;
  icon?: string;
  extraIcon?: string;
  label?: string;
  extraLabel?: string;
}

export interface FeaturesListProps {
  features: readonly string[];
  extraFeatures?: readonly string[];
  className?: string;
  classNames?: FeaturesListClassNames;
  checkIcon?: ReactNode;
  extraCheckIcon?: ReactNode;
}

export const FeaturesList = ({
  features,
  extraFeatures,
  className,
  classNames,
  checkIcon,
  extraCheckIcon,
}: FeaturesListProps) => (
  <ul className={cn("space-y-3", className, classNames?.root)}>
    {features.map((feature, index) => (
      <li
        key={`feature-${index}-${feature}`}
        className={cn("flex items-start gap-3", classNames?.item)}
      >
        {checkIcon ?? (
          <CheckCircleIcon
            className={cn(
              "mt-0.5 h-5 w-5 shrink-0 text-emerald-500",
              classNames?.icon
            )}
          />
        )}
        <span className={cn("text-sm", classNames?.label)}>{feature}</span>
      </li>
    ))}
    {extraFeatures?.map((feature, index) => (
      <li
        key={`extra-${index}-${feature}`}
        className={cn(
          "flex items-start gap-3",
          classNames?.item,
          classNames?.extraItem
        )}
      >
        {extraCheckIcon ?? (
          <CheckCircleIcon
            className={cn(
              "mt-0.5 h-5 w-5 shrink-0 text-violet-500",
              classNames?.extraIcon
            )}
          />
        )}
        <span
          className={cn(
            "text-sm font-medium",
            classNames?.label,
            classNames?.extraLabel
          )}
        >
          {feature}
        </span>
      </li>
    ))}
  </ul>
);
