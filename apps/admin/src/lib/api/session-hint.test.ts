import { describe, expect, it } from "vitest";

import { AccessExpired } from "./access-expired.ts";
import { ApiError } from "./api-error.ts";
import { NetworkError } from "./network-error.ts";
import { sessionHint } from "./session-hint.ts";

const apiError = (status: number) =>
  new ApiError({ code: "X", message: "x", status });

describe(sessionHint, () => {
  it("原因ごとに確かめる設定を案内する", () => {
    expect(sessionHint(new AccessExpired({ message: "x" }))).toContain(
      "読み込み直す"
    );
    expect(sessionHint(apiError(503))).toContain("ADMIN_ACCESS_AUD が空");
    expect(sessionHint(apiError(401))).toContain(
      "管理画面の Access アプリの AUD"
    );
    expect(sessionHint(new NetworkError({ message: "x" }))).toContain(
      "サービスバインディング"
    );
  });
});
