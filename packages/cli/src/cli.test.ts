import { describe, expect, it } from "vitest";

import { parseCommand } from "./cli";

describe(parseCommand, () => {
  it("引数なしは help", () => {
    expect(parseCommand([])).toBe("help");
  });

  it("deploy / init を判別する", () => {
    expect(parseCommand(["deploy", "./site"])).toBe("deploy");
    expect(parseCommand(["init"])).toBe("init");
  });

  it("--version を判別する", () => {
    expect(parseCommand(["--version"])).toBe("version");
  });

  it("未知のコマンドは unknown", () => {
    expect(parseCommand(["frobnicate"])).toBe("unknown");
  });
});
