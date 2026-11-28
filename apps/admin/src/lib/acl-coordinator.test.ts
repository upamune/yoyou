import { Deferred, Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  invitationPendingKey,
  makeAclCoordinator,
  pathRulePendingKey,
  visibilityPendingKey,
} from "./acl-coordinator.ts";

const makeGate = async () => {
  const gate = await Effect.runPromise(Deferred.make<boolean>());

  return {
    release: async () => {
      await Effect.runPromise(Deferred.succeed(gate, true));
    },
    wait: async () => {
      await Effect.runPromise(Deferred.await(gate));
    },
  };
};

describe("AclCoordinator", () => {
  it("同じサイトへの連続した公開範囲変更は直列実行され、最後の選択（private）が最後に確定する", async () => {
    const coordinator = makeAclCoordinator();
    const firstGate = await makeGate();
    const committed: string[] = [];
    const started: string[] = [];

    const first = coordinator.enqueue("team-wiki", async () => {
      started.push("public");
      await firstGate.wait();
      committed.push("public");
    });

    const second = coordinator.enqueue("team-wiki", async () => {
      started.push("private");
      committed.push("private");

      await Promise.resolve();
    });

    // 1 つ目が終わるまで 2 つ目のリクエストは開始しない。
    await Promise.resolve();
    expect(started).toStrictEqual(["public"]);

    await firstGate.release();
    await Promise.all([first, second]);

    expect(committed).toStrictEqual(["public", "private"]);
  });

  it("ロール変更 PUT の直後に招待 DELETE を呼んでも、PUT が先に完了してから DELETE が走る", async () => {
    const coordinator = makeAclCoordinator();
    const putGate = await makeGate();
    const order: string[] = [];

    const put = coordinator.enqueue("team-wiki", async () => {
      order.push("put:start");
      await putGate.wait();
      order.push("put:end");
    });

    const remove = coordinator.enqueue("team-wiki", async () => {
      order.push("delete:start", "delete:end");

      await Promise.resolve();
    });

    await Promise.resolve();
    expect(order).toStrictEqual(["put:start"]);

    await putGate.release();
    await Promise.all([put, remove]);

    expect(order).toStrictEqual([
      "put:start",
      "put:end",
      "delete:start",
      "delete:end",
    ]);
  });

  it("別のサイト同士の変更は互いに待たずに並行実行できる", async () => {
    const coordinator = makeAclCoordinator();
    const gateA = await makeGate();
    const started: string[] = [];

    const siteA = coordinator.enqueue("site-a", async () => {
      started.push("site-a");
      await gateA.wait();
    });

    const siteB = coordinator.enqueue("site-b", async () => {
      started.push("site-b");

      await Promise.resolve();
    });

    await siteB;
    expect(started).toStrictEqual(["site-a", "site-b"]);

    await gateA.release();
    await siteA;
  });

  it("先の変更が失敗しても、後続の変更が進行中なら直列実行を止めず最後の完了でのみ settle を許可する", async () => {
    const coordinator = makeAclCoordinator();
    const key = visibilityPendingKey("team-wiki");
    const ticket1 = coordinator.begin("team-wiki", [key]);
    const ticket2 = coordinator.begin("team-wiki", [key]);

    const first = coordinator.enqueue("team-wiki", async () => {
      await Promise.resolve();

      throw new Error("network");
    });

    const second = coordinator.enqueue(
      "team-wiki",
      async () => await Promise.resolve("ok")
    );

    await expect(first).rejects.toThrow("network");

    const afterFirst = {
      drained: ticket1.finish(),
      firstIsLatest: ticket1.isLatest(),
      stillPending: coordinator.isPending(key),
    };

    await expect(second).resolves.toBe("ok");

    const afterSecond = {
      drained: ticket2.finish(),
      stillPending: coordinator.isPending(key),
    };

    expect({ afterFirst, afterSecond }).toStrictEqual({
      afterFirst: {
        drained: false,
        firstIsLatest: false,
        stillPending: true,
      },
      afterSecond: {
        drained: true,
        stillPending: false,
      },
    });
  });

  it("パス規則や招待のキーはサイト・パス・メール単位で独立して進行中状態を管理する", () => {
    const coordinator = makeAclCoordinator();

    const inviteKey = invitationPendingKey(
      "team-wiki",
      "/docs/",
      "Bob@Example.Test"
    );

    const ruleKey = pathRulePendingKey("team-wiki", "/docs/");
    const ticket = coordinator.begin("team-wiki", [inviteKey]);

    expect({
      inviteLower: coordinator.isPending(
        invitationPendingKey("team-wiki", "/docs/", "bob@example.test")
      ),
      otherInvite: coordinator.isPending(
        invitationPendingKey("team-wiki", "/docs/", "alice@example.test")
      ),
      rule: coordinator.isPending(ruleKey),
    }).toStrictEqual({
      inviteLower: true,
      otherInvite: false,
      rule: false,
    });

    ticket.finish();
    expect(coordinator.isPending(inviteKey)).toBeFalsy();
  });
});
