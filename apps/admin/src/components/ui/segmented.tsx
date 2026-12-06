/** 少数の択一（Base UI の ToggleGroup）。公開範囲・ロール・密度の切り替えに使う。 */
import { Toggle } from "@base-ui/react/toggle";
import { ToggleGroup } from "@base-ui/react/toggle-group";
import type { ReactNode } from "react";

import { cn } from "../../lib/cn.ts";

export interface SegmentOption<T extends string> {
  readonly value: T;
  readonly label: ReactNode;
  readonly title?: string;
}

export const Segmented = <T extends string>({
  value,
  options,
  onChange,
  label,
  className,
  disabled = false,
}: {
  readonly value: T;
  readonly options: readonly SegmentOption<T>[];
  readonly onChange: (value: T) => void;
  readonly label: string;
  readonly className?: string;
  readonly disabled?: boolean;
}) => (
  <ToggleGroup
    aria-label={label}
    className={cn(
      "border-line bg-canvas inline-flex max-w-full [scrollbar-width:none] overflow-x-auto rounded-md border p-0.5 data-disabled:opacity-50 [&::-webkit-scrollbar]:hidden",
      className
    )}
    disabled={disabled}
    onValueChange={(next) => {
      const [first] = next;
      const match = options.find((option) => option.value === first);

      // 押されたままの項目をもう一度押すと Base UI は空の配列を返すので、択一は保ったまま何もしない。
      // 今と同じ値も呼び出し元へ返さない（URL の書き換えなどを無駄に起こさない）。
      if (match !== undefined && match.value !== value) {
        onChange(match.value);
      }
    }}
    value={[value]}
  >
    {options.map((option) => (
      <Toggle
        className={cn(
          "press text-fg-muted inline-flex h-[calc(var(--control-h)-6px)] shrink-0 grow basis-auto items-center justify-center gap-1.5 rounded px-2.5 text-xs font-medium whitespace-nowrap",
          "hover:text-fg data-pressed:bg-raised data-pressed:text-fg data-pressed:shadow-[0_0_0_1px_var(--color-line-strong)]"
        )}
        key={option.value}
        title={option.title}
        value={option.value}
      >
        {option.label}
      </Toggle>
    ))}
  </ToggleGroup>
);
