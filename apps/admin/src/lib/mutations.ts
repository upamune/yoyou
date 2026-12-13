/**
 * 変更の操作。画面は先に変え（楽観的更新）、トーストに「元に戻す」を付ける。
 *
 * - 元に戻せる操作（公開範囲・パス規則の公開範囲・招待・ロールバック）はすぐ送り、元に戻すは逆の操作を送る
 * - 取り消せない操作（招待リンク・トークンの失効、パス規則を外す）は 5 秒遅らせて送り、その間の元に戻すは送らずに戻す
 */
import { hashKey, useMutation, useQueryClient } from "@tanstack/react-query";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { Effect } from "effect";
import { toast } from "sonner";

import type { AclCoordinator, MutationTicket } from "./acl-coordinator.ts";
import {
  aclCoordinator,
  invitationPendingKey,
  pathRulePendingKey,
  visibilityPendingKey,
} from "./acl-coordinator.ts";
import type {
  InvitationInput,
  InviteLinkInput,
  TokenInput,
} from "./api/api.ts";
import { errorMessage, runApi } from "./api/client.ts";
import type { ApiFailure } from "./api/client.ts";
import type {
  Invitation,
  PathRule,
  InviteLink,
  Role,
  Site,
  SiteDetail,
  Token,
  TokenKind,
  Visibility,
} from "./api/schema.ts";
import { deferCommit, UNDO_WINDOW_MS } from "./deferred.ts";
import type { Timers } from "./deferred.ts";
import { logout } from "./logout.ts";
import { maybe } from "./optional.ts";
import { keys } from "./queries.ts";
import { api, session } from "./runtime.ts";
import { VISIBILITY_LABEL } from "./visibility.ts";

type SiteUpdate = (site: SiteDetail) => SiteDetail;

/**
 * 一覧と詳細の両方のキャッシュを書き換え、戻すための関数を返す。
 * 詳細をまだ読んでいなければ、一覧の公開範囲だけを visibility で書き換える。
 */
const patchSite = (
  client: QueryClient,
  name: string,
  update: SiteUpdate,
  visibility?: Visibility
) => {
  const list = client.getQueryData<readonly Site[]>(keys.sites);
  const detail = client.getQueryData<SiteDetail>(keys.site(name));
  const next = detail === undefined ? undefined : update(detail);

  if (next !== undefined) {
    client.setQueryData(keys.site(name), next);
  }

  const listVisibility = visibility ?? next?.visibility;

  if (list !== undefined && listVisibility !== undefined) {
    client.setQueryData(
      keys.sites,
      list.map((site) =>
        site.name === name ? { ...site, visibility: listVisibility } : site
      )
    );
  }

  return () => {
    client.setQueryData(keys.site(name), detail);
    client.setQueryData(keys.sites, list);
  };
};

const settleSite = async (client: QueryClient, name: string) => {
  await Promise.all([
    client.invalidateQueries({ exact: true, queryKey: keys.site(name) }),
    client.invalidateQueries({ exact: true, queryKey: keys.sites }),
    client.invalidateQueries({ queryKey: keys.auditAll }),
  ]);
};

const undoToast = (message: string, onUndo: () => void): number | string =>
  toast.success(message, {
    action: { label: "元に戻す", onClick: onUndo },
    duration: UNDO_WINDOW_MS,
  });

const failToast = (error: Error) => {
  toast.error(errorMessage(error));
};

/** 遅らせた操作を送る。失敗したら画面を戻して知らせ、どちらでも最後に settle を呼ぶ。 */
const sendDeferred = (
  effect: Effect.Effect<unknown, ApiFailure>,
  restore: () => void,
  settle: () => void
): void => {
  void runApi(
    effect.pipe(
      Effect.tapError((failure) =>
        Effect.sync(() => {
          restore();
          failToast(failure);
        })
      ),
      Effect.ignore,
      Effect.ensuring(Effect.sync(settle))
    )
  );
};

interface SiteVars {
  readonly site: string;
}

interface Restorable {
  readonly restore: () => void;
  readonly ticket: MutationTicket;
}

/**
 * サイトを書き換える変更の共通部分:
 * - 先に進行中キーを立ててキャッシュを書き換える（同期的に反映し、後続の操作が古いキャッシュを見ない）
 * - 失敗時は後から別の変更が始まっていないときだけ戻し、トーストで知らせる
 * - サイトの進行中キューが空になったタイミングでサイト・一覧・監査ログを読み直す
 */
const optimisticSite = <V extends SiteVars>(
  client: QueryClient,
  update: (vars: V) => SiteUpdate,
  pendingKeys: (vars: V) => readonly string[],
  listVisibility?: (vars: V) => Visibility
) => ({
  onError: (error: Error, _vars: V, context: Restorable | undefined) => {
    if (context?.ticket.isLatest() === true) {
      context.restore();
    }

    failToast(error);
  },
  onMutate: (vars: V): Restorable => {
    void client.cancelQueries({ queryKey: keys.sites });

    const ticket = aclCoordinator.begin(vars.site, pendingKeys(vars));

    return {
      restore: patchSite(
        client,
        vars.site,
        update(vars),
        listVisibility?.(vars)
      ),
      ticket,
    };
  },
  // 応答と失敗は見ず、サイトの進行中キューが空になったときだけ読み直す。
  onSettled: async (
    ...args: readonly [unknown, Error | null, V, Restorable | undefined]
  ) => {
    const [_data, _error, vars, context] = args;
    const drained = context?.ticket.finish() ?? true;

    if (drained) {
      await settleSite(client, vars.site);
    }
  },
});

/** トーストの「元に戻す」から送る削除なども、同じサイト単位キューに並べる。 */
const runQueuedSiteMutation = (
  client: QueryClient,
  input: {
    readonly effect: Effect.Effect<unknown, ApiFailure>;
    readonly pendingKeys: readonly string[];
    readonly site: string;
    readonly update: SiteUpdate;
  }
): void => {
  void client.cancelQueries({ queryKey: keys.sites });

  const ticket = aclCoordinator.begin(input.site, input.pendingKeys);
  const restore = patchSite(client, input.site, input.update);

  const task = input.effect.pipe(
    Effect.tapError((failure) =>
      Effect.sync(() => {
        if (ticket.isLatest()) {
          restore();
        }

        failToast(failure);
      })
    ),
    Effect.ignore
  );

  const execute = async (): Promise<void> => {
    try {
      await aclCoordinator.enqueue(input.site, async () => await runApi(task));
    } finally {
      if (ticket.finish()) {
        await settleSite(client, input.site);
      }
    }
  };

  void execute();
};

/** まだ送っていない（元に戻せる間の）変更。読み直したキャッシュにもかけ直す。 */
interface PendingPatch {
  readonly hash: string;
  readonly reapply: () => void;
}

const pendingPatches = new Set<PendingPatch>();

/**
 * サーバーから読み直したキャッシュに、まだ送っていない変更をかけ直す（main.tsx が QueryCache の更新で呼ぶ）。
 * かけ直さないと、元に戻せる間にフォーカスなどで読み直したとき、消したものが一瞬戻って見える。
 */
export const reapplyPendingPatches = (queryHash: string): void => {
  for (const patch of pendingPatches) {
    if (patch.hash === queryHash) {
      patch.reapply();
    }
  }
};

/**
 * 取り消せない操作を 5 秒遅らせて送る。画面には先に apply をかけ、「元に戻す」と送信の失敗では
 * そのときのキャッシュに revert をかける（前の状態をまるごと戻さないので、並んだ操作を巻き込まない）。
 */
const deferPatch = <T>(
  client: QueryClient,
  input: {
    readonly key: QueryKey;
    readonly apply: (data: T) => T;
    readonly revert: (data: T) => T;
    readonly send: Effect.Effect<unknown, ApiFailure>;
    readonly settle: () => void;
    readonly message: string;
  }
) => {
  const update = (change: (data: T) => T) => {
    client.setQueryData<T>(input.key, (data) =>
      data === undefined ? data : change(data)
    );
  };

  const patch: PendingPatch = {
    hash: hashKey(input.key),
    reapply: () => {
      update(input.apply);
    },
  };

  const revert = () => {
    pendingPatches.delete(patch);
    update(input.revert);
  };

  pendingPatches.add(patch);
  update(input.apply);

  const pending = deferCommit(() => {
    sendDeferred(input.send, revert, () => {
      pendingPatches.delete(patch);
      input.settle();
    });
  });

  undoToast(input.message, () => {
    if (pending.cancel()) {
      revert();
    }
  });
};

/** 一覧の 1 件を失効させる操作（招待リンク・トークン）。 */
const useDeferredRevoke = () => {
  const client = useQueryClient();

  return <T extends { readonly id: string }>(input: {
    readonly key: QueryKey;
    readonly item: T;
    readonly revoked: (item: T) => T;
    readonly send: Effect.Effect<unknown, ApiFailure>;
    readonly message: string;
  }) => {
    const replace = (next: T) => (list: readonly T[]) =>
      list.map((item) => (item.id === input.item.id ? next : item));

    deferPatch<readonly T[]>(client, {
      apply: replace(input.revoked(input.item)),
      key: input.key,
      message: input.message,
      revert: replace(input.item),
      send: input.send,
      settle: () => {
        void client.invalidateQueries({ queryKey: input.key });
        void client.invalidateQueries({ queryKey: keys.auditAll });
      },
    });
  };
};

interface Undoable {
  /** 元に戻す操作として送るとき（トーストを重ねない）。 */
  readonly undo?: boolean;
}

// --- 公開範囲 ---------------------------------------------------------------

interface VisibilityVars extends Undoable {
  readonly site: string;
  readonly visibility: Visibility;
  readonly previous: Visibility;
}

export const useSetPublication = (site: string) => {
  const client = useQueryClient();

  return useMutation({
    mutationFn: async ({
      publishFrom,
      publishUntil,
    }: {
      publishFrom: string | null;
      publishUntil: string | null;
    }) => await runApi(api.setPublication(site, publishFrom, publishUntil)),
    onError: failToast,
    onSuccess: () => {
      toast.success("公開期間を保存しました");
    },
    onSettled: async () => await settleSite(client, site),
  });
};

export const useSetVisibility = () => {
  const client = useQueryClient();

  const mutation = useMutation({
    mutationFn: async (vars: VisibilityVars) =>
      await aclCoordinator.enqueue(
        vars.site,
        async () => await runApi(api.setVisibility(vars.site, vars.visibility))
      ),
    ...optimisticSite(
      client,
      (vars) => (site) => ({ ...site, visibility: vars.visibility }),
      (vars) => [visibilityPendingKey(vars.site)],
      (vars) => vars.visibility
    ),
    onSuccess: (_data, vars) => {
      if (vars.undo === true) {
        toast(
          `${vars.site} を「${VISIBILITY_LABEL[vars.visibility]}」に戻しました`
        );

        return;
      }

      undoToast(
        `${vars.site} を「${VISIBILITY_LABEL[vars.visibility]}」にしました`,
        () => {
          mutation.mutate({
            previous: vars.visibility,
            site: vars.site,
            undo: true,
            visibility: vars.previous,
          });
        }
      );
    },
  });

  return mutation;
};

// --- パス規則 ---------------------------------------------------------------

interface PathRuleVars extends Undoable {
  readonly site: string;
  readonly path: string;
  readonly visibility: Visibility;
  /** 変える前の公開範囲（新しく作るなら null）。 */
  readonly previous: Visibility | null;
}

const withRule =
  (path: string, visibility: Visibility): SiteUpdate =>
  (site) => {
    const now = new Date().toISOString();
    const exists = site.pathRules.some((rule) => rule.pathPrefix === path);

    return {
      ...site,
      pathRules: exists
        ? site.pathRules.map((rule) =>
            rule.pathPrefix === path ? { ...rule, visibility } : rule
          )
        : [
            ...site.pathRules,
            { createdAt: now, pathPrefix: path, visibility },
          ].toSorted((a, b) => a.pathPrefix.localeCompare(b.pathPrefix)),
    };
  };

const withoutRule =
  (path: string): SiteUpdate =>
  (site) => ({
    ...site,
    invitations:
      site.invitations?.filter((invite) => invite.path !== path) ?? null,
    pathRules: site.pathRules.filter((rule) => rule.pathPrefix !== path),
  });

/** 外した規則と、そのパスの招待を戻す（まだ無ければ足す）。 */
const withRestoredRule =
  (rule: PathRule, invitations: readonly Invitation[]): SiteUpdate =>
  (site) => ({
    ...site,
    invitations:
      site.invitations === null
        ? null
        : [
            ...site.invitations.filter(
              (invite) => invite.path !== rule.pathPrefix
            ),
            ...invitations,
          ],
    pathRules: site.pathRules.some(
      (item) => item.pathPrefix === rule.pathPrefix
    )
      ? site.pathRules
      : [...site.pathRules, rule].toSorted((a, b) =>
          a.pathPrefix.localeCompare(b.pathPrefix)
        ),
  });

export const usePutPathRule = () => {
  const client = useQueryClient();

  const mutation = useMutation({
    mutationFn: async (vars: PathRuleVars) =>
      await aclCoordinator.enqueue(
        vars.site,
        async () =>
          await runApi(api.putPathRule(vars.site, vars.path, vars.visibility))
      ),
    onError: (error: Error, _vars: PathRuleVars, context) => {
      if (context?.ticket.isLatest() === true) {
        context.restore();
      }

      failToast(error);
    },
    onMutate: (vars: PathRuleVars) => {
      void client.cancelQueries({ queryKey: keys.sites });

      // 同じパス規則に保留中の遅延削除があれば先に取り消し（送信中ならキューの後ろに並べる）、
      // 後から遅延 DELETE が走って新しい PUT と招待を消さないようにする。
      aclCoordinator.cancelPendingPathRuleDelete(vars.site, vars.path);

      const existing =
        client
          .getQueryData<SiteDetail>(keys.site(vars.site))
          ?.pathRules.find((item) => item.pathPrefix === vars.path)
          ?.visibility ?? null;

      const ticket = aclCoordinator.begin(vars.site, [
        pathRulePendingKey(vars.site, vars.path),
      ]);

      return {
        previousVisibility: vars.previous ?? existing,
        restore: patchSite(
          client,
          vars.site,
          withRule(vars.path, vars.visibility)
        ),
        ticket,
      };
    },
    onSettled: async (...args) => {
      const [_data, _error, vars, context] = args;
      const drained = context?.ticket.finish() ?? true;

      if (drained) {
        await settleSite(client, vars.site);
      }
    },
    onSuccess: (_data, vars, context) => {
      if (vars.undo === true) {
        return;
      }

      const previous = context?.previousVisibility ?? vars.previous;
      const label = VISIBILITY_LABEL[vars.visibility];

      undoToast(`${vars.path} を「${label}」にしました`, () => {
        if (previous === null) {
          // 作ったばかりの規則（まだ招待もリンクも無い）なので、同じサイトキューに載せてすぐ外す。
          runQueuedSiteMutation(client, {
            effect: api.deletePathRule(vars.site, vars.path),
            pendingKeys: [pathRulePendingKey(vars.site, vars.path)],
            site: vars.site,
            update: withoutRule(vars.path),
          });

          return;
        }

        mutation.mutate({
          path: vars.path,
          previous: vars.visibility,
          site: vars.site,
          undo: true,
          visibility: previous,
        });
      });
    },
  });

  return mutation;
};

interface PathRuleDeleteDeps {
  readonly coordinator: AclCoordinator;
  readonly dismissToast: (id: number | string) => void;
  readonly notifyUndo: (message: string, onUndo: () => void) => number | string;
  readonly sendDelete: (
    site: string,
    path: string
  ) => Effect.Effect<unknown, ApiFailure>;
  readonly timers?: Timers;
}

/**
 * パス規則の遅延削除を予約する。
 *
 * - サイト＋パス単位で保留中削除を登録し、UI の公開範囲操作を無効化する
 * - 5 秒の猶予中に同じパスの PUT が来たら送信前に取り消し、招待を戻す
 * - 送信がすでに始まったあとの PUT は同じサイトキューの後ろに並べて逆転を防ぐ
 */
export const schedulePathRuleDelete = (
  client: QueryClient,
  site: string,
  path: string,
  deps: PathRuleDeleteDeps
): boolean => {
  if (deps.coordinator.isDeletingPathRule(site, path)) {
    return false;
  }

  const detail = client.getQueryData<SiteDetail>(keys.site(site));
  const rule = detail?.pathRules.find((item) => item.pathPrefix === path);

  if (detail === undefined || rule === undefined) {
    return false;
  }

  const key = keys.site(site);

  const removedInvitations = (detail.invitations ?? []).filter(
    (invite) => invite.path === path
  );

  const apply = withoutRule(path);
  const restore = withRestoredRule(rule, removedInvitations);

  const update = (change: SiteUpdate) => {
    client.setQueryData<SiteDetail>(key, (data) =>
      data === undefined ? data : change(data)
    );
  };

  const patch: PendingPatch = {
    hash: hashKey(key),
    reapply: () => {
      update(apply);
    },
  };

  const revert = () => {
    pendingPatches.delete(patch);
    update(restore);
  };

  pendingPatches.add(patch);
  update(apply);

  let unregister: (() => void) | null = null;

  const commit = async (): Promise<void> => {
    const ticket = deps.coordinator.begin(site, [
      pathRulePendingKey(site, path),
    ]);

    const task = deps.sendDelete(site, path).pipe(
      Effect.tapError((failure) =>
        Effect.sync(() => {
          if (ticket.isLatest()) {
            revert();
          }

          failToast(failure);
        })
      ),
      Effect.ignore
    );

    try {
      await deps.coordinator.enqueue(site, async () => await runApi(task));
    } finally {
      pendingPatches.delete(patch);
      unregister?.();

      if (ticket.finish()) {
        await settleSite(client, site);
        await client.invalidateQueries({ queryKey: keys.links(site) });
      }
    }
  };

  const pending = deferCommit(
    () => {
      void commit();
    },
    UNDO_WINDOW_MS,
    deps.timers
  );

  let toastId: number | string | null = null;

  const cancel = (): boolean => {
    pendingPatches.delete(patch);

    if (!pending.cancel()) {
      return false;
    }

    if (toastId !== null) {
      deps.dismissToast(toastId);
    }

    unregister?.();
    revert();

    return true;
  };

  unregister = deps.coordinator.registerPathRuleDelete(site, path, { cancel });
  toastId = deps.notifyUndo(`パス規則 ${path} を外しました`, () => {
    cancel();
  });

  return true;
};

/** パス規則を外す（そのパスの招待も消え、招待リンクは使えなくなるので、5 秒遅らせて送る）。 */
export const useDeletePathRule = () => {
  const client = useQueryClient();

  return (site: string, path: string) => {
    schedulePathRuleDelete(client, site, path, {
      coordinator: aclCoordinator,
      dismissToast: (id) => {
        toast.dismiss(id);
      },
      notifyUndo: undoToast,
      sendDelete: api.deletePathRule,
    });
  };
};

// --- 招待 -------------------------------------------------------------------

interface InvitationVars extends Undoable, InvitationInput {
  readonly site: string;
  /** 変える前のロール（新しく招待するなら null）。 */
  readonly previous: Role | null;
}

const sameInvite = (invite: Invitation, email: string, path: string | null) =>
  invite.email === email && invite.path === path;

const withInvitation =
  (email: string, role: Role, path: string | null): SiteUpdate =>
  (site) => {
    const current = site.invitations ?? [];
    const exists = current.some((invite) => sameInvite(invite, email, path));

    return {
      ...site,
      invitations: exists
        ? current.map((invite) =>
            sameInvite(invite, email, path) ? { ...invite, role } : invite
          )
        : [
            ...current,
            { createdAt: new Date().toISOString(), email, path, role },
          ],
    };
  };

const withoutInvitation =
  (email: string, path: string | null): SiteUpdate =>
  (site) => ({
    ...site,
    invitations:
      site.invitations?.filter((invite) => !sameInvite(invite, email, path)) ??
      null,
  });

const scopeLabel = (path: string | undefined | null) => path ?? "サイト全体";

export const usePutInvitation = () => {
  const client = useQueryClient();

  const mutation = useMutation({
    mutationFn: async (vars: InvitationVars) =>
      await aclCoordinator.enqueue(
        vars.site,
        async () =>
          await runApi(
            api.putInvitation(vars.site, {
              email: vars.email,
              role: vars.role,
              ...maybe("path", vars.path),
            })
          )
      ),
    ...optimisticSite(
      client,
      (vars: InvitationVars) =>
        withInvitation(vars.email.toLowerCase(), vars.role, vars.path ?? null),
      (vars: InvitationVars) => [
        invitationPendingKey(vars.site, vars.path ?? null, vars.email),
      ]
    ),
    onSuccess: (_data, vars) => {
      if (vars.undo === true) {
        return;
      }

      const email = vars.email.toLowerCase();
      const path = vars.path ?? null;

      undoToast(
        `${email} を ${vars.role} で招待しました（${scopeLabel(path)}）`,
        () => {
          if (vars.previous === null) {
            runQueuedSiteMutation(client, {
              effect: api.deleteInvitation(vars.site, email, path),
              pendingKeys: [invitationPendingKey(vars.site, path, email)],
              site: vars.site,
              update: withoutInvitation(email, path),
            });

            return;
          }

          mutation.mutate({
            email,
            previous: vars.role,
            role: vars.previous,
            site: vars.site,
            undo: true,
            ...maybe("path", vars.path),
          });
        }
      );
    },
  });

  return mutation;
};

interface RemoveInvitationVars {
  readonly site: string;
  readonly email: string;
  readonly role: Role;
  readonly path: string | null;
}

export const useDeleteInvitation = () => {
  const client = useQueryClient();
  const reinvite = usePutInvitation();

  return useMutation({
    mutationFn: async (vars: RemoveInvitationVars) =>
      await aclCoordinator.enqueue(
        vars.site,
        async () =>
          await runApi(api.deleteInvitation(vars.site, vars.email, vars.path))
      ),
    ...optimisticSite(
      client,
      (vars) => withoutInvitation(vars.email, vars.path),
      (vars) => [invitationPendingKey(vars.site, vars.path, vars.email)]
    ),
    onSuccess: (_data, vars) => {
      undoToast(
        `${vars.email} の招待を外しました（${scopeLabel(vars.path)}）`,
        () => {
          reinvite.mutate({
            email: vars.email,
            previous: null,
            role: vars.role,
            site: vars.site,
            undo: true,
            ...maybe("path", vars.path),
          });
        }
      );
    },
  });
};

// --- 招待リンク ---------------------------------------------------------------

export const useCreateInviteLink = (site: string) => {
  const client = useQueryClient();

  return useMutation({
    mutationFn: async (input: InviteLinkInput) =>
      await runApi(api.createInviteLink(site, input)),
    onError: failToast,
    onSettled: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: keys.links(site) }),
        client.invalidateQueries({ queryKey: keys.auditAll }),
      ]);
    },
  });
};

export const useRevokeInviteLink = () => {
  const revoke = useDeferredRevoke();

  return (link: InviteLink) => {
    revoke<InviteLink>({
      item: link,
      key: keys.links(link.site),
      message: "招待リンクを失効させました",
      revoked: (item) => ({
        ...item,
        revokedAt: new Date().toISOString(),
        status: "revoked",
      }),
      send: api.revokeInviteLink(link.site, link.id),
    });
  };
};

// --- ロールバック -------------------------------------------------------------

interface RollbackVars extends Undoable {
  readonly site: string;
  readonly revision: number;
  readonly previous: number | null;
}

export const useRollback = () => {
  const client = useQueryClient();

  const mutation = useMutation({
    mutationFn: async (vars: RollbackVars) =>
      await runApi(api.rollback(vars.site, vars.revision)),
    ...optimisticSite(
      client,
      (vars) => (site) => ({
        ...site,
        currentRevision: vars.revision,
      }),
      () => []
    ),
    onSuccess: (result, vars) => {
      if (vars.undo === true || result.previous === null) {
        toast.success(`${vars.site} を r${result.revision} に切り替えました`);

        return;
      }

      const { previous } = result;

      undoToast(`${vars.site} を r${result.revision} に切り替えました`, () => {
        mutation.mutate({
          previous: result.revision,
          revision: previous,
          site: vars.site,
          undo: true,
        });
      });
    },
  });

  return mutation;
};

// --- トークン ---------------------------------------------------------------

export const useIssueToken = () => {
  const client = useQueryClient();

  return useMutation({
    mutationFn: async (input: TokenInput) =>
      await runApi(api.issueToken(input)),
    onError: failToast,
    onSettled: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: keys.tokens("api") }),
        client.invalidateQueries({ queryKey: keys.auditAll }),
      ]);
    },
  });
};

export const useRevokeToken = () => {
  const revoke = useDeferredRevoke();

  return (token: Token, kind: TokenKind) => {
    // いま使っている管理セッションは、遅延失効＋再取得ではなくログアウトへ進める
    // （再取得で 401 → Access の JWT で新しいセッションが自動交換されるのを防ぐ）。
    if (token.id === session.current()?.id) {
      void logout();

      return;
    }

    revoke<Token>({
      item: token,
      key: keys.tokens(kind),
      message: `トークン ${token.name} を失効させました`,
      revoked: (item) => ({ ...item, revokedAt: new Date().toISOString() }),
      send: api.revokeToken(token.id),
    });
  };
};
