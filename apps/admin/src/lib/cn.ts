import { twMerge } from "tailwind-merge";

type ClassValue = string | false | null | undefined;

/** クラス名をつなぎ、Tailwind の衝突は後ろを勝たせる（shadcn/ui の cn と同じ役目）。 */
export const cn = (...classes: readonly ClassValue[]): string =>
  twMerge(
    classes
      .filter(
        (value): value is string =>
          value !== false &&
          value !== null &&
          value !== undefined &&
          value !== ""
      )
      .join(" ")
  );
