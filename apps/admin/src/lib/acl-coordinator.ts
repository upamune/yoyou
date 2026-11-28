/**
 * サイト単位の共有設定（公開範囲・パス規則・招待）の直列化と進行中状態の管理。
 *
 * - 同じサイトへの ACL 変更は 1 本の FIFO キューに並べ、前のリクエストが終わってから次を送る
 *   （private → public → private が逆順に着地したり、古いロール変更が削除後に招待を作り直すのを防ぐ）
 * - 進行中の操作キーを外部ストアとして公開し、サイト一覧・アクセス設定・共有パネルの操作を無効化する
 */
import { useSyncExternalStore } from "react";

export interface MutationTicket {
  /** このサイトで後から別の変更が始まっていなければ true（失敗時にキャッシュを戻してよいかの判定）。 */
  readonly isLatest: () => boolean;
  /** 進行中カウンタを減らす。サイトの進行中変更が 0 になったら true（再取得してよい）。 */
  readonly finish: () => boolean;
}

export interface PendingPathRuleDelete {
  /** 送信前（猶予中）なら送信を取りやめて true。すでに送信中なら false（キャッシュの適用だけ外す）。 */
  readonly cancel: () => boolean;
}

export interface AclCoordinator {
  readonly begin: (site: string, keys: readonly string[]) => MutationTicket;
  readonly cancelPendingPathRuleDelete: (site: string, path: string) => boolean;
  readonly enqueue: <T>(site: string, run: () => Promise<T>) => Promise<T>;
  readonly isAnyPending: (keys: readonly string[]) => boolean;
  readonly isDeletingPathRule: (site: string, path: string) => boolean;
  readonly isPending: (key: string) => boolean;
  readonly registerPathRuleDelete: (
    site: string,
    path: string,
    entry: PendingPathRuleDelete
  ) => () => void;
  readonly subscribe: (listener: () => void) => () => void;
}

const sitePendingKey = (site: string): string => `site:${site}`;

export const visibilityPendingKey = (site: string): string =>
  `visibility:${site}`;

export const pathRulePendingKey = (site: string, path: string): string =>
  `rule:${site}\0${path}`;

export const invitationPendingKey = (
  site: string,
  path: string | null,
  email: string
): string => `invite:${site}\0${path ?? ""}\0${email.toLowerCase()}`;

const increment = (counts: Map<string, number>, key: string): void => {
  counts.set(key, (counts.get(key) ?? 0) + 1);
};

const decrement = (counts: Map<string, number>, key: string): number => {
  const next = (counts.get(key) ?? 0) - 1;

  if (next <= 0) {
    counts.delete(key);

    return 0;
  }

  counts.set(key, next);

  return next;
};

export const makeAclCoordinator = (): AclCoordinator => {
  const tails = new Map<string, Promise<void>>();
  const counts = new Map<string, number>();
  const latestSeq = new Map<string, number>();
  const pendingDeletes = new Map<string, PendingPathRuleDelete>();
  const listeners = new Set<() => void>();

  const notify = (): void => {
    for (const listener of listeners) {
      listener();
    }
  };

  const begin = (site: string, keys: readonly string[]): MutationTicket => {
    const siteKey = sitePendingKey(site);
    const tracked = [siteKey, ...new Set(keys)];
    const seq = (latestSeq.get(site) ?? 0) + 1;
    let done = false;

    latestSeq.set(site, seq);

    for (const key of tracked) {
      increment(counts, key);
    }

    notify();

    return {
      finish: () => {
        if (done) {
          return false;
        }

        done = true;

        for (const key of tracked) {
          decrement(counts, key);
        }

        const remaining = counts.get(siteKey) ?? 0;

        if (remaining === 0) {
          latestSeq.delete(site);
        }

        notify();

        return remaining === 0;
      },
      isLatest: () => latestSeq.get(site) === seq,
    };
  };

  const enqueue = async <T>(
    site: string,
    run: () => Promise<T>
  ): Promise<T> => {
    const prev = tails.get(site);

    const waitAndRun = async (previous: Promise<void>): Promise<T> => {
      await previous;

      return await run();
    };

    // キューが空なら同期的に開始する（pagehide 時の keepalive 送信を遅らせない）。
    const current = prev === undefined ? run() : waitAndRun(prev);

    const settle = async (): Promise<void> => {
      try {
        await current;
      } catch {
        // 先行の失敗は呼び出し元へ返しつつ、同じサイトの後続タスクへ進める。
      } finally {
        if (tails.get(site) === tail) {
          tails.delete(site);
        }
      }
    };

    const tail = settle();

    tails.set(site, tail);

    return await current;
  };

  const registerPathRuleDelete = (
    site: string,
    path: string,
    entry: PendingPathRuleDelete
  ): (() => void) => {
    const key = pathRulePendingKey(site, path);

    pendingDeletes.set(key, entry);
    notify();

    return () => {
      if (pendingDeletes.get(key) === entry) {
        pendingDeletes.delete(key);
        notify();
      }
    };
  };

  const cancelPendingPathRuleDelete = (site: string, path: string): boolean => {
    const key = pathRulePendingKey(site, path);
    const entry = pendingDeletes.get(key);

    if (entry === undefined) {
      return false;
    }

    const cancelled = entry.cancel();

    if (cancelled && pendingDeletes.get(key) === entry) {
      pendingDeletes.delete(key);
      notify();
    }

    return cancelled;
  };

  const isDeletingPathRule = (site: string, path: string): boolean =>
    pendingDeletes.has(pathRulePendingKey(site, path));

  const isPending = (key: string): boolean =>
    (counts.get(key) ?? 0) > 0 || pendingDeletes.has(key);

  return {
    begin,
    cancelPendingPathRuleDelete,
    enqueue,
    isAnyPending: (keys) => keys.some(isPending),
    isDeletingPathRule,
    isPending,
    registerPathRuleDelete,
    subscribe: (listener) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
  };
};

export const aclCoordinator = makeAclCoordinator();

const useAnyPending = (keys: readonly string[]): boolean =>
  useSyncExternalStore(
    aclCoordinator.subscribe,
    () => aclCoordinator.isAnyPending(keys),
    () => aclCoordinator.isAnyPending(keys)
  );

export const useVisibilityPending = (site: string): boolean =>
  useAnyPending([visibilityPendingKey(site)]);

export const usePathRulePending = (site: string, path: string): boolean =>
  useAnyPending([pathRulePendingKey(site, path)]);

export const usePathRuleDeleting = (site: string, path: string): boolean =>
  useSyncExternalStore(
    aclCoordinator.subscribe,
    () => aclCoordinator.isDeletingPathRule(site, path),
    () => aclCoordinator.isDeletingPathRule(site, path)
  );

export const useInvitationPending = (
  site: string,
  path: string | null,
  email: string
): boolean => {
  const keys =
    path === null
      ? [invitationPendingKey(site, null, email)]
      : [
          invitationPendingKey(site, path, email),
          pathRulePendingKey(site, path),
        ];

  return useAnyPending(keys);
};
