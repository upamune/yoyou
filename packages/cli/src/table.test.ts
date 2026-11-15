import { describe, expect, it } from "vitest";

import { displayWidth, renderTable } from "./table.ts";

describe(displayWidth, () => {
  it("全角は 2 桁、半角は 1 桁", () => {
    expect(displayWidth("abc")).toBe(3);
    expect(displayWidth("サイト")).toBe(6);
    expect(displayWidth("a日b")).toBe(4);
  });
});

describe(renderTable, () => {
  it("列を表示幅でそろえ、行末の空白を削る", () => {
    expect(
      renderTable(
        ["サイト", "現行"],
        [
          ["a", "1"],
          ["lunch", "-"],
        ]
      )
    ).toBe("サイト  現行\na       1\nlunch   -\n");
  });

  it("足りないセルは空として扱う", () => {
    expect(renderTable(["a", "b"], [["x"]])).toBe("a  b\nx\n");
  });
});
