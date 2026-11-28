import { QueryClient } from "@tanstack/react-query";
import { Deferred, Effect } from "effect";
import { describe, expect, it, vi } from "vitest";

import {
  invitationPendingKey,
  makeAclCoordinator,
  pathRulePendingKey,
  visibilityPendingKey,
} from "./acl-coordinator.ts";
import type { SiteDetail } from "./api/schema.ts";
import type { Timers } from "./deferred.ts";
import { schedulePathRuleDelete } from "./mutations.ts";
import { keys } from "./queries.ts";

const makeManualTimers = () => {
  const tasks = new Map<number, () => void>();
  let next = 0;

  const timers: Timers = (task) => {
    next += 1;

    const handle = next;

    tasks.set(handle, task);

    return () => {
      tasks.delete(handle);
    };
  };

  const fire = () => {
    for (const [handle, task] of tasks) {
      tasks.delete(handle);
      task();
    }
  };

  return { fire, timers };
};

const makeSiteDetail = (): SiteDetail => ({
  createdAt: "2026-11-01T00:00:00.000Z",
  currentRevision: 1,
  deletingAt: null,
  invitations: [
    {
      createdAt: "2026-11-02T00:00:00.000Z",
      email: "bob@example.test",
      path: "/docs/",
      role: "viewer",
    },
  ],
  name: "team-wiki",
  ownerEmail: "owner@example.test",
  pathRules: [
    {
      createdAt: "2026-11-02T00:00:00.000Z",
      pathPrefix: "/docs/",
      visibility: "invited",
    },
  ],
  revisions: [],
  updatedAt: "2026-11-02T00:00:00.000Z",
  url: "https://team-wiki.example.test/",
  visibility: "public",
});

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

  it("遅延削除の猶予中に同じパスの変更が入ると、遅延 DELETE を取り消して招待と規則を残す", () => {
    const coordinator = makeAclCoordinator();
    const client = new QueryClient();
    const { fire, timers } = makeManualTimers();
    const dismissToast = vi.fn<(id: number | string) => void>();
    const sendDelete = vi.fn<() => Effect.Effect<void>>(() => Effect.void);

    client.setQueryData(keys.site("team-wiki"), makeSiteDetail());

    const scheduled = schedulePathRuleDelete(client, "team-wiki", "/docs/", {
      coordinator,
      dismissToast,
      notifyUndo: () => "toast-1",
      sendDelete,
      timers,
    });

    const deletingBeforeCancel = coordinator.isDeletingPathRule(
      "team-wiki",
      "/docs/"
    );

    const cancelled = coordinator.cancelPendingPathRuleDelete(
      "team-wiki",
      "/docs/"
    );

    // 5 秒タイマーが発火しても DELETE は送られない。
    fire();

    const cached = client.getQueryData<SiteDetail>(keys.site("team-wiki"));

    expect({
      cancelled,
      deletingAfter: coordinator.isDeletingPathRule("team-wiki", "/docs/"),
      deletingBeforeCancel,
      dismissed: dismissToast.mock.calls[0]?.[0],
      invitations: cached?.invitations?.map((item) => item.email),
      rules: cached?.pathRules.map((item) => item.pathPrefix),
      scheduled,
      sentDeletes: sendDelete.mock.calls.length,
    }).toStrictEqual({
      cancelled: true,
      deletingAfter: false,
      deletingBeforeCancel: true,
      dismissed: "toast-1",
      invitations: ["bob@example.test"],
      rules: ["/docs/"],
      scheduled: true,
      sentDeletes: 0,
    });
  });

  it("遅延削除の送信が始まったあとに後続の PUT が来ても、DELETE 完了後に PUT を直列実行する", async () => {
    const coordinator = makeAclCoordinator();
    const client = new QueryClient();
    const { fire, timers } = makeManualTimers();
    const deleteGate = await makeGate();
    const order: string[] = [];

    client.setQueryData(keys.site("team-wiki"), makeSiteDetail());

    schedulePathRuleDelete(client, "team-wiki", "/docs/", {
      coordinator,
      dismissToast: () => {
        // no-op
      },
      notifyUndo: () => "toast-2",
      sendDelete: () =>
        Effect.promise(async () => {
          order.push("delete:start");
          await deleteGate.wait();
          order.push("delete:end");
        }),
      timers,
    });

    // 5 秒経過で DELETE が送信開始。
    fire();
    expect(order).toStrictEqual(["delete:start"]);

    // 送信中に後続の PUT が来たら cancel は false を返し、サイトキューの後ろに並ぶ。
    const cancelled = coordinator.cancelPendingPathRuleDelete(
      "team-wiki",
      "/docs/"
    );

    const put = coordinator.enqueue("team-wiki", async () => {
      order.push("put:start", "put:end");

      await Promise.resolve();
    });

    await Promise.resolve();
    expect({ cancelled, order }).toStrictEqual({
      cancelled: false,
      order: ["delete:start"],
    });

    await deleteGate.release();
    await put;

    expect(order).toStrictEqual([
      "delete:start",
      "delete:end",
      "put:start",
      "put:end",
    ]);
  });
});
