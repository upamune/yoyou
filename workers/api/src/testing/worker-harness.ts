/**
 * 結合テスト用に、API Worker（testing/worker.ts の入口）を workerd で立ち上げる。
 * D1 / R2 / Durable Objects / Rate Limiting はローカル、AI はリモートに繋がない（使わない）。
 */
import path from "node:path";

import {
  accessClaims,
  createSigner,
  TEST_AUD,
  TEST_TEAM_DOMAIN,
} from "@yoyou/access/testing";
import { unstable_startWorker } from "wrangler";

import { migrationStatements } from "./env.ts";

const API_DIR = path.resolve(import.meta.dirname, "../..");

export const TEST_BASE_DOMAIN = "example.test";

type SqlParam = string | number | null;

interface SqlStatement {
  readonly sql: string;
  readonly params?: readonly SqlParam[];
}

export interface TestWorker {
  /** 例: http://127.0.0.1:54321 */
  readonly origin: string;
  /** D1 に SQL を流す（1 つの batch で順番どおり）。 */
  readonly sql: (statements: readonly SqlStatement[]) => Promise<void>;
  /** その閲覧者の Access の JWT（__Host- の Cookie に載せる値）。 */
  readonly jwtFor: (email: string) => Promise<string>;
  readonly dispose: () => Promise<void>;
}

/** vars に足す・上書きする値（回数の上限を小さくするなど）。 */
export const startTestWorker = async (
  vars: Readonly<Record<string, string>> = {}
): Promise<TestWorker> => {
  const signer = await createSigner("worker-test-key");

  const worker = await unstable_startWorker({
    bindings: {
      ACCESS_AUD: { type: "plain_text", value: TEST_AUD },
      ACCESS_TEAM_DOMAIN: { type: "plain_text", value: TEST_TEAM_DOMAIN },
      BASE_DOMAIN: { type: "plain_text", value: TEST_BASE_DOMAIN },
      TEST_JWKS: {
        type: "plain_text",
        value: JSON.stringify({ keys: [signer.jwk] }),
      },
      ...Object.fromEntries(
        Object.entries(vars).map(([name, value]) => [
          name,
          { type: "plain_text" as const, value },
        ])
      ),
    },
    config: path.join(API_DIR, "wrangler.jsonc"),
    dev: {
      inspector: false,
      logLevel: "none",
      persist: false,
      remote: false,
      server: { hostname: "127.0.0.1", port: 0 },
      watch: false,
    },
    entrypoint: path.join(API_DIR, "src/testing/worker.ts"),
  });

  await worker.ready;
  const { origin } = await worker.url;

  const sql = async (statements: readonly SqlStatement[]) => {
    const res = await fetch(`${origin}/__test/sql`, {
      body: JSON.stringify({
        statements: statements.map((statement) => ({
          params: statement.params ?? [],
          sql: statement.sql,
        })),
      }),
      method: "POST",
    });

    if (!res.ok) {
      throw new Error(`SQL の投入に失敗: ${res.status} ${await res.text()}`);
    }
  };

  await sql(migrationStatements().map((statement) => ({ sql: statement })));

  return {
    dispose: async () => {
      await worker.dispose();
    },
    jwtFor: async (email) =>
      await signer.sign(accessClaims(email, Math.floor(Date.now() / 1000))),
    origin,
    sql,
  };
};
