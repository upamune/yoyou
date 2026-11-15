import { describe, expect, it, vi } from "vitest";

import { deferCommit, flushPending, pendingCount } from "./deferred.ts";
import type { Timers } from "./deferred.ts";

/** 手で進めるタイマー。 */
const manualTimers = () => {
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

describe(deferCommit, () => {
  it("時間が来たら 1 度だけ送る", () => {
    const { fire, timers } = manualTimers();
    const commit = vi.fn<() => void>();
    const pending = deferCommit(commit, 5000, timers);

    fire();
    pending.flush();

    expect(commit).toHaveBeenCalledOnce();
    expect(pending.cancel()).toBeFalsy();
  });

  it("元に戻すと送らない", () => {
    const { fire, timers } = manualTimers();
    const commit = vi.fn<() => void>();
    const pending = deferCommit(commit, 5000, timers);

    expect(pending.cancel()).toBeTruthy();
    fire();

    expect(commit).not.toHaveBeenCalled();
  });

  it("ページを離れるときは待っているものをすべて送る", () => {
    const { timers } = manualTimers();
    const first = vi.fn<() => void>();
    const second = vi.fn<() => void>();

    deferCommit(first, 5000, timers);
    deferCommit(second, 5000, timers);
    expect(pendingCount()).toBe(2);

    flushPending();

    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
    expect(pendingCount()).toBe(0);
  });
});
