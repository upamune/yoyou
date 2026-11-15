import type { ButtonHTMLAttributes } from "react";

import { cn } from "../../lib/cn.ts";

const VARIANT = {
  danger:
    "bg-danger-soft text-danger hover:bg-danger/20 border border-danger/30",
  ghost: "text-fg-muted hover:bg-hover hover:text-fg",
  outline:
    "border border-line bg-surface text-fg hover:bg-hover hover:border-line-strong",
  primary:
    "bg-accent text-accent-fg hover:bg-accent-hover shadow-[inset_0_1px_0_oklch(1_0_0/0.12)]",
} as const;

const SIZE = {
  icon: "size-(--control-h) justify-center",
  md: "h-(--control-h) px-3 gap-1.5",
  sm: "h-6 px-2 gap-1 text-xs",
} as const;

export type ButtonVariant = keyof typeof VARIANT;

export type ButtonSize = keyof typeof SIZE;

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
}

export const buttonClass = (
  variant: ButtonVariant = "outline",
  size: ButtonSize = "md"
) =>
  cn(
    "press inline-flex shrink-0 cursor-default items-center rounded-md text-sm font-medium whitespace-nowrap select-none",
    "disabled:pointer-events-none disabled:opacity-50 [&_svg]:shrink-0",
    VARIANT[variant],
    SIZE[size]
  );

export const Button = ({
  className,
  variant,
  size,
  type = "button",
  ...props
}: ButtonProps) => (
  <button
    className={cn(buttonClass(variant, size), className)}
    // oxlint-disable-next-line react/button-has-type -- type は props で受け取り、既定は "button"
    type={type}
    {...props}
  />
);
