// @vitest-environment happy-dom
/**
 * 公開範囲フィルタの「非公開」「招待のみ」のように3文字を超えるラベルが、
 * タブ幅に収まらず「非公／開」のように改行される不具合（PR #24 後）の回帰テスト。
 * 実際の折り返しは実ブラウザのレイアウトでしか見えないため、折り返しを止める
 * CSS の契約（各タブが nowrap かつ内容幅に追従し、はみ出す分はタブ列全体を
 * 横スクロールで逃がす）がマークアップに付いていることを確かめる。
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Segmented } from "./segmented.tsx";

const OPTIONS = [
  { label: "すべて 10", value: "all" },
  { label: "公開 6", value: "public" },
  { label: "招待のみ 1", value: "invited" },
  { label: "非公開 3", value: "private" },
] as const;

describe(Segmented, () => {
  let container: HTMLElement;
  let root: Root;

  beforeEach(() => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("各タブが nowrap で幅を内容に追従させ、列全体は横スクロールで逃がす", () => {
    act(() => {
      root.render(
        <Segmented
          label="公開範囲で絞り込む"
          onChange={() => {}}
          options={OPTIONS.map((option) => ({ ...option }))}
          value="all"
        />
      );
    });

    const tabs = container.querySelectorAll("button");

    expect(tabs).toHaveLength(OPTIONS.length);

    for (const tab of tabs) {
      // 折り返しの直接原因（white-space が通常のまま）を塞ぐ。
      expect(tab.className).toContain("whitespace-nowrap");
      // 均等割り（flex-1 = flex-basis: 0%）だとラベルより先にタブ幅が尽きて折り返す。
      // 内容幅を basis にし、縮まないようにする。
      expect(tab.className).not.toMatch(/(?:^|\s)flex-1(?:\s|$)/u);
      expect(tab.className).toContain("shrink-0");
      expect(tab.className).toContain("basis-auto");
    }

    const group = container.querySelector('[role="group"]');

    expect(group?.className).toContain("overflow-x-auto");
  });
});
