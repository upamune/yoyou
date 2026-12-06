/** 表（TanStack Table）。行の高さは密度の --row-h に従い、数字は桁を揃える。 */
import {
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  useReactTable,
} from "@tanstack/react-table";
import type { ColumnDef, RowData, SortingState } from "@tanstack/react-table";
import { useMemo, useState } from "react";
import type { ReactElement } from "react";

import { cn } from "../lib/cn.ts";
import { ChevronDownIcon } from "./icons.tsx";

declare module "@tanstack/react-table" {
  // 列ごとのセルの見た目（className）を meta に持たせる。
  interface ColumnMeta<TData extends RowData, TValue> {
    readonly className?: string;
  }
}

const NO_SORTING: SortingState = [];

const ariaSortOf = (
  sorted: false | "asc" | "desc"
): "ascending" | "descending" | undefined => {
  if (sorted === false) {
    return undefined;
  }

  return sorted === "asc" ? "ascending" : "descending";
};

export const DataTable = <Row,>({
  data,
  columns,
  rowId,
  empty,
  label,
  initialSorting = NO_SORTING,
}: {
  readonly data: readonly Row[];
  readonly columns: readonly ColumnDef<Row>[];
  readonly rowId: (row: Row) => string;
  readonly empty: ReactElement;
  readonly label: string;
  readonly initialSorting?: SortingState;
}) => {
  const [sorting, setSorting] = useState<SortingState>(initialSorting);
  // TanStack Table は data / columns の同一性で行モデルを作り直す。描画のたびに新しい配列を渡すと、
  // 作り直しのたびに自身の状態を更新して再描画し、また新しい配列で作り直す…と止まらなくなるので、
  // 受け取った配列が変わったときだけ写す（読み取り専用の配列を TanStack Table の可変の型に合わせるための写し）。
  const rows = useMemo(() => [...data], [data]);
  const columnDefs = useMemo(() => [...columns], [columns]);

  // oxlint-disable-next-line react/incompatible-library -- TanStack Table の標準の使い方（React Compiler とは噛み合わないが、このコンポーネントは最適化しない）
  const table = useReactTable({
    // ページ送りも行の展開も使わない。既定（行モデルが変わるたびにページ番号を戻す）のままだと、
    // 行モデルの作り直しのたびにマイクロタスクで状態を更新して再描画する（上の無限再描画の引き金）。
    autoResetAll: false,
    columns: columnDefs,
    data: rows,
    getCoreRowModel: getCoreRowModel(),
    getRowId: rowId,
    getSortedRowModel: getSortedRowModel(),
    onSortingChange: setSorting,
    state: { sorting },
  });

  if (data.length === 0) {
    return empty;
  }

  return (
    <div className="overflow-x-auto">
      <table
        aria-label={label}
        className="w-full min-w-[36rem] table-fixed border-collapse text-sm"
      >
        <thead>
          {table.getHeaderGroups().map((group) => (
            <tr className="border-line border-b" key={group.id}>
              {group.headers.map((header) => {
                const sorted = header.column.getIsSorted();

                return (
                  <th
                    aria-sort={ariaSortOf(sorted)}
                    className={cn(
                      "text-fg-subtle h-8 px-(--cell-px) text-left text-xs font-medium whitespace-nowrap first:pl-(--page-px) last:pr-(--page-px)",
                      header.column.columnDef.meta?.className
                    )}
                    key={header.id}
                    style={{
                      width:
                        header.column.columnDef.size === undefined
                          ? undefined
                          : header.getSize(),
                    }}
                  >
                    {header.column.getCanSort() ? (
                      <button
                        className="hover:text-fg-muted inline-flex items-center gap-1"
                        onClick={header.column.getToggleSortingHandler()}
                        type="button"
                      >
                        {flexRender(
                          header.column.columnDef.header,
                          header.getContext()
                        )}
                        <ChevronDownIcon
                          className={cn(
                            "size-3 transition-[rotate,opacity] duration-(--duration-fast)",
                            sorted === false ? "opacity-0" : "opacity-100",
                            sorted === "asc" && "rotate-180"
                          )}
                        />
                      </button>
                    ) : (
                      flexRender(
                        header.column.columnDef.header,
                        header.getContext()
                      )
                    )}
                  </th>
                );
              })}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getRowModel().rows.map((row) => (
            <tr
              className="group border-line/70 hover:bg-surface border-b transition-colors duration-(--duration-fast)"
              key={row.id}
            >
              {row.getVisibleCells().map((cell) => (
                <td
                  className={cn(
                    "h-(--row-h) truncate px-(--cell-px) align-middle first:pl-(--page-px) last:pr-(--page-px)",
                    cell.column.columnDef.meta?.className
                  )}
                  key={cell.id}
                >
                  {flexRender(cell.column.columnDef.cell, cell.getContext())}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};
