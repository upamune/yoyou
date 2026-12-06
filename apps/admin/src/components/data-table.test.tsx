// @vitest-environment happy-dom
/**
 * 表（DataTable）の再描画が止まることを、ブラウザ相当の DOM（happy-dom）で確かめる。
 * 親が描き直すたびに行モデルを作り直し、そのたびに TanStack Table が自身の状態を更新して再描画する…
 * という無限ループ（サイト一覧の絞り込みでの固まり）の回帰テスト。
 */
import { setTimeout as sleep } from "node:timers/promises";

import type { ColumnDef } from "@tanstack/react-table";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DataTable } from "./data-table.tsx";

interface Row {
  readonly name: string;
}

/** ループしても テストが固まらないよう、描画の回数がこれを超えたらセルが投げて止める。 */
const RENDER_LIMIT = 200;

/** 1 回だけイベントループを回す（TanStack Table や React が予約した後続の更新を走らせる）。 */
const macrotask = async () => {
  await sleep(0);
};

describe(DataTable, () => {
  let container: HTMLElement;
  let root: Root;
  let renders = 0;

  const columns: ColumnDef<Row>[] = [
    {
      accessorKey: "name",
      cell: ({ row }) => {
        renders += 1;

        if (renders > RENDER_LIMIT) {
          throw new Error("DataTable が再描画し続けている");
        }

        return row.original.name;
      },
      header: "名前",
    },
  ];

  const draw = (data: readonly Row[]) => {
    root.render(
      <DataTable
        columns={columns}
        data={data}
        empty={<p>なし</p>}
        label="テスト"
        rowId={(row) => row.name}
      />
    );
  };

  beforeEach(() => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    renders = 0;
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("親が新しい配列で描き直しても、再描画は一度で止まる", async () => {
    const rows = [{ name: "a" }, { name: "b" }, { name: "c" }];

    await act(async () => {
      draw(rows);
      await macrotask();
    });

    // 絞り込みのように、親が描き直すたびに新しい配列を渡す。
    for (const shown of [rows.slice(0, 1), rows.slice(1), [...rows]]) {
      renders = 0;

      // oxlint-disable-next-line no-await-in-loop -- 描き直しを 1 回ずつ確かめる
      await act(async () => {
        draw(shown);
        await macrotask();
        await macrotask();
      });

      expect(renders).toBe(shown.length);
      expect(container.querySelectorAll("tbody tr")).toHaveLength(shown.length);
    }
  });
});
