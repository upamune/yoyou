import type { InputHTMLAttributes } from "react";

import { cn } from "../../lib/cn.ts";

const inputClass = cn(
  "border-line bg-canvas text-fg h-(--control-h) w-full min-w-0 rounded-md border px-2.5 text-sm",
  "placeholder:text-fg-subtle transition-[border-color,box-shadow] duration-(--duration-fast)",
  "hover:border-line-strong focus-visible:border-accent focus-visible:ring-accent-soft focus-visible:ring-2 focus-visible:outline-none",
  "aria-invalid:border-danger disabled:opacity-50"
);

export const Input = ({
  className,
  ...props
}: InputHTMLAttributes<HTMLInputElement>) => (
  <input className={cn(inputClass, className)} {...props} />
);
