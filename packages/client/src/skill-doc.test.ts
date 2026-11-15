/**
 * `yoyou init` が置くスキル（packages/cli/templates/skill/client.md）に、クライアントの公開メソッドが
 * すべて出てくるか。メソッドを足したらスキルにも使い方を書く。
 */
import { afterEach, describe, expect, it } from "vitest";

import { createTestClient, FakeSocket } from "./testing/fakes.ts";

const docs = import.meta.glob<string>("../../cli/templates/skill/client.md", {
  eager: true,
  import: "default",
  query: "?raw",
});

const CLIENT_DOC = Object.values(docs)[0] ?? "";

/** 足りない表記（無ければ空）。 */
const missing = (names: readonly string[]): readonly string[] =>
  names.filter((name) => !CLIENT_DOC.includes(name));

describe("client.md（yoyou init のスキル）", () => {
  afterEach(() => {
    FakeSocket.reset();
  });

  it("読み込めている", () => {
    expect(CLIENT_DOC).toContain('from "/_yoyou/client.js"');
  });

  it("yoyou の名前空間ごとのメソッドがすべて yoyou.<名前空間>.<メソッド> の形で出てくる", () => {
    const { client } = createTestClient();
    const { login, logout, ...namespaces } = client;

    const names = Object.entries(namespaces).flatMap(([namespace, api]) =>
      Object.keys(api).map((method) => `yoyou.${namespace}.${method}(`)
    );

    // login / logout 以外の項目はすべて名前空間（メソッドを持つオブジェクト）。
    expect([login, logout]).toStrictEqual([
      expect.any(Function),
      expect.any(Function),
    ]);
    expect(missing(["yoyou.login(", "yoyou.logout(", ...names])).toStrictEqual(
      []
    );
  });

  it("コレクションとルームのメソッド・プロパティがすべて出てくる", () => {
    const { client } = createTestClient();

    const collection = Object.keys(client.db.collection("posts")).filter(
      (key) => key !== "name"
    );

    const room = Object.keys(client.rooms.join("lobby")).filter(
      (key) => key !== "name"
    );

    expect(
      missing([
        ...collection.map((method) => `posts.${method}(`),
        ...room.map((key) => `room.${key}`),
      ])
    ).toStrictEqual([]);
  });
});
