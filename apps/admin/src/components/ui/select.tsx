/** 選択肢の少ないセレクト（Base UI の Select）。値はラベル付きで渡す。 */
import { Select as BaseSelect } from "@base-ui/react/select";
import type { ReactNode } from "react";

import { cn } from "../../lib/cn.ts";
import { CheckIcon, ChevronDownIcon } from "../icons.tsx";
import { itemClass, popupClass } from "./menu.tsx";

export interface SelectOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly icon?: ReactNode;
  readonly hint?: string;
}

export const Select = <T extends string>({
  value,
  options,
  onChange,
  label,
  className,
  disabled = false,
}: {
  readonly value: T;
  readonly options: readonly SelectOption<T>[];
  readonly onChange: (value: T) => void;
  /** 読み上げ用の名前（見えるラベルが無いとき）。 */
  readonly label: string;
  readonly className?: string;
  readonly disabled?: boolean;
}) => {
  const current = options.find((option) => option.value === value);

  return (
    <BaseSelect.Root
      disabled={disabled}
      items={options.map((option) => ({
        label: option.label,
        value: option.value,
      }))}
      onValueChange={(next) => {
        const match = options.find((option) => option.value === next);

        if (match !== undefined) {
          onChange(match.value);
        }
      }}
      value={value}
    >
      <BaseSelect.Trigger
        aria-label={label}
        className={cn(
          "press border-line bg-surface text-fg inline-flex h-(--control-h) min-w-0 items-center gap-1.5 rounded-md border px-2 text-sm",
          "hover:border-line-strong hover:bg-hover data-popup-open:bg-hover data-disabled:opacity-50",
          className
        )}
      >
        {current?.icon}
        <BaseSelect.Value className="truncate">
          {() => current?.label ?? ""}
        </BaseSelect.Value>
        <BaseSelect.Icon className="text-fg-subtle ml-auto">
          <ChevronDownIcon className="size-3.5" />
        </BaseSelect.Icon>
      </BaseSelect.Trigger>
      <BaseSelect.Portal>
        <BaseSelect.Positioner
          alignItemWithTrigger={false}
          className="z-50"
          sideOffset={4}
        >
          <BaseSelect.Popup className={popupClass}>
            <BaseSelect.List>
              {options.map((option) => (
                <BaseSelect.Item
                  className={cn(itemClass, "h-auto min-h-7 py-1")}
                  key={option.value}
                  value={option.value}
                >
                  {option.icon}
                  <span className="flex min-w-0 flex-col">
                    <BaseSelect.ItemText className="text-fg">
                      {option.label}
                    </BaseSelect.ItemText>
                    {option.hint === undefined ? null : (
                      <span className="text-fg-subtle text-xs">
                        {option.hint}
                      </span>
                    )}
                  </span>
                  <BaseSelect.ItemIndicator className="text-accent ml-auto pl-2">
                    <CheckIcon className="size-3.5" />
                  </BaseSelect.ItemIndicator>
                </BaseSelect.Item>
              ))}
            </BaseSelect.List>
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );
};
