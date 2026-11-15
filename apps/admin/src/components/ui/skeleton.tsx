import { cn } from "../../lib/cn.ts";

export const Skeleton = ({ className }: { readonly className?: string }) => (
  <div
    aria-hidden="true"
    className={cn(
      "bg-raised animate-pulse rounded motion-reduce:animate-none",
      className
    )}
  />
);
