/**
 * 取り消せない操作（招待リンク・トークンの失効、パス規則を外す）を数秒遅らせて送る。
 * その間は画面だけ先に変え（楽観的更新）、トーストの「元に戻す」で送らずに戻す。
 * ページを離れるときは待たずに送る（flushPending。fetch は keepalive で送る）。
 */

/** callback を ms 後に呼ぶ予約を立て、その予約を取り消す関数を返す（テストでは手で進める実装を渡す）。 */
export type Timers = (callback: () => void, ms: number) => () => void;

const defaultTimers: Timers = (callback, ms) => {
  const handle = setTimeout(callback, ms);

  return () => clearTimeout(handle);
};

export interface DeferredCommit {
  /** まだ送っていなければ取りやめて true。 */
  readonly cancel: () => boolean;
  /** 待たずにいま送る。 */
  readonly flush: () => void;
}

const pending = new Set<DeferredCommit>();

export const UNDO_WINDOW_MS = 5000;

export const deferCommit = (
  commit: () => void,
  delayMs: number = UNDO_WINDOW_MS,
  timers: Timers = defaultTimers
): DeferredCommit => {
  let done = false;

  const finish = (run: boolean): boolean => {
    if (done) {
      return false;
    }

    done = true;
    pending.delete(handle);

    if (run) {
      commit();
    }

    return true;
  };

  const cancelTimer = timers(() => {
    finish(true);
  }, delayMs);

  const handle: DeferredCommit = {
    cancel: () => {
      cancelTimer();

      return finish(false);
    },
    flush: () => {
      cancelTimer();
      finish(true);
    },
  };

  pending.add(handle);

  return handle;
};

/** 待っている操作をすべていま送る（pagehide で呼ぶ）。 */
export const flushPending = (): void => {
  for (const handle of pending) {
    handle.flush();
  }
};

export const pendingCount = (): number => pending.size;
