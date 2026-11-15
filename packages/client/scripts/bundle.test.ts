import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { bundleClient, GENERATED_FILE, renderGenerated } from "./bundle";

describe("client-script.generated.ts", () => {
  it("packages/client/src を束ね直したものと一致する（ずれたら `bun run --cwd packages/client build`）", async () => {
    const expected = renderGenerated(await bundleClient());

    await expect(readFile(GENERATED_FILE, "utf-8")).resolves.toBe(expected);
  });

  it("ブラウザでそのまま読める ES モジュールで、yoyou と createClient を export する", async () => {
    const script = await bundleClient();

    expect(script).not.toMatch(/\bimport\s*[{("']|\brequire\(/u);
    expect(script).toMatch(/export\s*\{[^}]*\bcreateClient\b[^}]*\}/u);
    expect(script).toMatch(/export\s*\{[^}]*\byoyou\b[^}]*\}/u);
    expect(script).toMatch(/export\s*\{[^}]*\bas default\b[^}]*\}/u);
  });
});
