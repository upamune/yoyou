import { describe, expect, it } from "vitest";

import { createApp } from "./app";

const app = createApp();

describe("yoyou-api", () => {
  it("health が ok を返す", async () => {
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toStrictEqual({
      ok: true,
      service: "yoyou-api",
    });
  });

  it("トークンなしの /v1 は 401", async () => {
    const res = await app.request("/v1/sites");
    expect(res.status).toBe(401);
  });

  it("トークンありの /v1/sites は骨組みとして 501", async () => {
    const res = await app.request("/v1/sites", {
      headers: { Authorization: "Bearer test-token" },
    });

    expect(res.status).toBe(501);
  });
});
