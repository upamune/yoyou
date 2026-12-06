/** API トークンと管理セッションの一覧・発行・失効（admin のみ）。 */
import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import type { ColumnDef } from "@tanstack/react-table";
import { useMemo, useState } from "react";
import type { SubmitEvent } from "react";

import { CopyButton } from "../components/copy-button.tsx";
import { DataTable } from "../components/data-table.tsx";
import { EmptyState } from "../components/empty-state.tsx";
import {
  KeyIcon,
  PlusIcon,
  ShieldIcon,
  TrashIcon,
} from "../components/icons.tsx";
import {
  ErrorNote,
  PageBody,
  PageHeader,
  Toolbar,
} from "../components/page.tsx";
import { Badge } from "../components/ui/badge.tsx";
import type { BadgeTone } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Dialog, DialogContent } from "../components/ui/dialog.tsx";
import { Input } from "../components/ui/input.tsx";
import { Segmented } from "../components/ui/segmented.tsx";
import { Select } from "../components/ui/select.tsx";
import { Skeleton } from "../components/ui/skeleton.tsx";
import { Tooltip } from "../components/ui/tooltip.tsx";
import { errorMessage } from "../lib/api/client.ts";
import type {
  IssuedToken,
  Scope,
  Token,
  TokenKind,
} from "../lib/api/schema.ts";
import { formatDateTime, formatRelative } from "../lib/format.ts";
import { logout } from "../lib/logout.ts";
import { useIssueToken, useRevokeToken } from "../lib/mutations.ts";
import { maybe } from "../lib/optional.ts";
import { tokensQuery } from "../lib/queries.ts";
import { without } from "../lib/search.ts";
import type { TokensSearch } from "../lib/search.ts";
import { useNow } from "../lib/use-now.ts";
import { usePermissions, useSession } from "../lib/use-session.ts";

const route = getRouteApi("/tokens");

type TokenState = "active" | "expired" | "revoked";

const STATE: Readonly<
  Record<TokenState, { readonly label: string; readonly tone: BadgeTone }>
> = {
  active: { label: "有効", tone: "ok" },
  expired: { label: "期限切れ", tone: "muted" },
  revoked: { label: "失効", tone: "danger" },
};

const tokenState = (token: Token, now: number): TokenState => {
  if (token.revokedAt !== null) {
    return "revoked";
  }

  return token.expiresAt !== null && Date.parse(token.expiresAt) <= now
    ? "expired"
    : "active";
};

const SCOPES: readonly { readonly value: Scope; readonly hint: string }[] = [
  { hint: "サイト作成・デプロイ・ロールバック・閲覧", value: "deploy" },
  { hint: "公開範囲・パス規則・招待の変更", value: "share" },
  { hint: "全権（トークン管理・監査ログを含む）", value: "admin" },
];

const EXPIRY = [
  { label: "無期限", value: "none" },
  { label: "30 日", value: "30" },
  { label: "90 日", value: "90" },
  { label: "1 年", value: "365" },
] as const;

type Expiry = (typeof EXPIRY)[number]["value"];

const DAY_MS = 24 * 60 * 60 * 1000;

const parseNamespaces = (text: string): readonly string[] => [
  ...new Set(text.split(/[\s,]+/u).filter((item) => item !== "")),
];

const Issued = ({
  token,
  onDone,
}: {
  readonly token: IssuedToken;
  readonly onDone: () => void;
}) => (
  <div className="space-y-3">
    <p className="border-warn/30 bg-warn/10 text-warn rounded-md border px-3 py-2 text-sm">
      平文はいまだけ表示されます。閉じる前にパスワードマネージャなどに保存してください。
    </p>
    <div className="flex items-center gap-2">
      <code className="border-line bg-canvas text-fg min-w-0 flex-1 truncate rounded-md border px-2 py-1.5 font-mono text-xs select-all">
        {token.token}
      </code>
      <CopyButton
        label="トークンをコピー"
        showLabel={false}
        text={token.token}
      />
    </div>
    <div className="flex justify-end">
      <Button onClick={onDone} variant="primary">
        保存しました
      </Button>
    </div>
  </div>
);

const IssueForm = ({
  onIssued,
}: {
  readonly onIssued: (token: IssuedToken) => void;
}) => {
  const current = useSession();
  const [name, setName] = useState("");
  const [namespaces, setNamespaces] = useState("");
  const [owner, setOwner] = useState(current?.email ?? "");
  const [scopes, setScopes] = useState<ReadonlySet<Scope>>(new Set(["deploy"]));
  const [expiry, setExpiry] = useState<Expiry>("90");
  const issue = useIssueToken();
  const list = parseNamespaces(namespaces);
  const valid = name.trim() !== "" && list.length > 0 && scopes.size > 0;

  const toggle = (scope: Scope) =>
    setScopes((prev) => {
      const next = new Set(prev);

      if (!next.delete(scope)) {
        next.add(scope);
      }

      return next;
    });

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    issue.mutate(
      {
        name: name.trim(),
        namespaces: list,
        scopes: SCOPES.flatMap((scope) =>
          scopes.has(scope.value) ? [scope.value] : []
        ),
        ...maybe("ownerEmail", owner.trim() === "" ? null : owner.trim()),
        ...maybe(
          "expiresAt",
          expiry === "none"
            ? null
            : new Date(Date.now() + Number(expiry) * DAY_MS).toISOString()
        ),
      },
      { onSuccess: onIssued }
    );
  };

  return (
    <form className="space-y-4" onSubmit={submit}>
      <label className="text-fg-subtle block space-y-1 text-xs">
        名前
        <Input
          autoComplete="off"
          onChange={(event) => setName(event.target.value)}
          placeholder="agent-blog"
          value={name}
        />
      </label>
      <label className="text-fg-subtle block space-y-1 text-xs">
        名前空間（カンマ区切り。* / blog / agent-* / @invited）
        <Input
          autoComplete="off"
          className="font-mono"
          onChange={(event) => setNamespaces(event.target.value)}
          placeholder="agent-*"
          spellCheck={false}
          value={namespaces}
        />
      </label>
      <fieldset className="space-y-1.5">
        <legend className="text-fg-subtle text-xs">権限</legend>
        {SCOPES.map((scope) => (
          <label className="flex items-center gap-2 text-sm" key={scope.value}>
            <input
              checked={scopes.has(scope.value)}
              className="size-3.5 accent-(--color-accent)"
              onChange={() => toggle(scope.value)}
              type="checkbox"
            />
            <code className="text-fg font-mono">{scope.value}</code>
            <span className="text-fg-subtle text-xs">{scope.hint}</span>
          </label>
        ))}
      </fieldset>
      <div className="grid grid-cols-[1fr_8rem] gap-2">
        <label className="text-fg-subtle space-y-1 text-xs">
          持ち主のメールアドレス（任意）
          <Input
            autoComplete="off"
            onChange={(event) => setOwner(event.target.value)}
            spellCheck={false}
            type="email"
            value={owner}
          />
        </label>
        <label className="text-fg-subtle space-y-1 text-xs">
          期限
          <Select
            className="w-full"
            label="期限"
            onChange={setExpiry}
            options={EXPIRY}
            value={expiry}
          />
        </label>
      </div>
      <div className="flex justify-end">
        <Button
          disabled={!valid || issue.isPending}
          type="submit"
          variant="primary"
        >
          発行
        </Button>
      </div>
    </form>
  );
};

const IssueDialog = () => {
  const [open, setOpen] = useState(false);
  const [issued, setIssued] = useState<IssuedToken | null>(null);

  return (
    <Dialog
      onOpenChange={(next) => {
        setOpen(next);

        if (!next) {
          setIssued(null);
        }
      }}
      open={open}
    >
      <Button onClick={() => setOpen(true)} variant="primary">
        <PlusIcon />
        トークンを発行
      </Button>
      <DialogContent
        description="エージェントや招待した人に渡す API トークン。権限は必要なだけに絞ります。"
        title={issued === null ? "トークンを発行" : "発行しました"}
      >
        {issued === null ? (
          <IssueForm onIssued={setIssued} />
        ) : (
          <Issued onDone={() => setOpen(false)} token={issued} />
        )}
      </DialogContent>
    </Dialog>
  );
};

/**
 * トークン行の失効ボタンの振り分け。
 * いま使っている管理セッション自身なら遅延失効（＋再取得）には回さず、ログアウト処理へ進める。
 */
export const dispatchTokenRevoke = (input: {
  readonly kind: TokenKind;
  readonly logoutCurrent: () => void;
  readonly revokeOther: (token: Token, kind: TokenKind) => void;
  readonly selfId: string | undefined;
  readonly token: Token;
}): "logout" | "revoke" => {
  if (input.token.id === input.selfId) {
    input.logoutCurrent();

    return "logout";
  }

  input.revokeOther(input.token, input.kind);

  return "revoke";
};

const useColumns = (
  now: number,
  onRevoke: (token: Token) => void,
  self: string | undefined,
  loggingOut: boolean
) =>
  useMemo<ColumnDef<Token>[]>(
    () => [
      {
        accessorKey: "name",
        cell: ({ row }) => (
          <span className="flex min-w-0 flex-col">
            <span className="text-fg truncate">{row.original.name}</span>
            <code className="text-fg-subtle truncate font-mono text-xs">
              {row.original.id}
            </code>
          </span>
        ),
        header: "名前",
      },
      {
        cell: ({ row }) => {
          const state = STATE[tokenState(row.original, now)];

          return <Badge tone={state.tone}>{state.label}</Badge>;
        },
        header: "状態",
        id: "state",
        size: 90,
      },
      {
        accessorKey: "scopes",
        cell: ({ row }) => (
          <span className="flex gap-1">
            {row.original.scopes.map((scope) => (
              <Badge key={scope} tone={scope === "admin" ? "accent" : "muted"}>
                {scope}
              </Badge>
            ))}
          </span>
        ),
        enableSorting: false,
        header: "権限",
        size: 150,
      },
      {
        accessorKey: "namespaces",
        cell: ({ row }) => (
          <code className="text-fg-muted font-mono text-xs">
            {row.original.namespaces.join(", ")}
          </code>
        ),
        enableSorting: false,
        header: "名前空間",
        meta: { className: "hidden md:table-cell" },
        size: 140,
      },
      {
        accessorKey: "ownerEmail",
        cell: ({ row }) => (
          <span className="text-fg-muted">
            {row.original.ownerEmail ?? "—"}
          </span>
        ),
        header: "持ち主",
        meta: { className: "hidden lg:table-cell" },
      },
      {
        accessorKey: "lastUsedAt",
        cell: ({ row }) =>
          row.original.lastUsedAt === null ? (
            <span className="text-fg-subtle text-xs">未使用</span>
          ) : (
            <time
              className="text-fg-muted text-xs"
              dateTime={row.original.lastUsedAt}
              title={formatDateTime(row.original.lastUsedAt)}
            >
              {formatRelative(row.original.lastUsedAt, now)}
            </time>
          ),
        header: "最終利用",
        size: 110,
      },
      {
        accessorKey: "expiresAt",
        cell: ({ row }) => (
          <span className="text-fg-muted text-xs">
            {row.original.expiresAt === null
              ? "無期限"
              : formatRelative(row.original.expiresAt, now)}
          </span>
        ),
        header: "期限",
        meta: { className: "hidden sm:table-cell" },
        size: 100,
      },
      {
        cell: ({ row }) => {
          if (tokenState(row.original, now) !== "active") {
            return null;
          }

          const isCurrent = row.original.id === self;

          return (
            <Tooltip
              content={
                isCurrent
                  ? "いま使っているセッション（失効させるとログアウトする）"
                  : "失効させる"
              }
            >
              <Button
                aria-label={
                  isCurrent
                    ? "現在のセッションを失効させてログアウトする"
                    : `${row.original.name} を失効させる`
                }
                disabled={isCurrent && loggingOut}
                onClick={() => onRevoke(row.original)}
                size="icon"
                variant="ghost"
              >
                <TrashIcon />
              </Button>
            </Tooltip>
          );
        },
        enableSorting: false,
        header: () => <span className="sr-only">操作</span>,
        id: "actions",
        meta: { className: "text-right" },
        size: 56,
      },
    ],
    [loggingOut, now, onRevoke, self]
  );

const withKind = (value: TokenKind) => (prev: TokensSearch) =>
  value === "api" ? without(prev, "kind") : { ...prev, kind: value };

const TokensEmpty = ({ kind }: { readonly kind: TokenKind }) => (
  <EmptyState
    icon={<KeyIcon />}
    title={
      kind === "api"
        ? "API トークンはまだありません"
        : "管理セッションはありません"
    }
  >
    {kind === "api"
      ? "エージェントには名前空間を絞ったトークンを渡します。"
      : "期限を 1 日以上過ぎた行は自動で消えます。"}
  </EmptyState>
);

const TokensResult = ({ kind }: { readonly kind: TokenKind }) => {
  const tokens = useQuery(tokensQuery(kind));
  const revoke = useRevokeToken();
  const selfId = useSession()?.id;
  const [loggingOut, setLoggingOut] = useState(false);

  const onRevoke = (token: Token) => {
    dispatchTokenRevoke({
      kind,
      logoutCurrent: () => {
        setLoggingOut(true);
        void logout();
      },
      revokeOther: revoke,
      selfId,
      token,
    });
  };

  const columns = useColumns(useNow(), onRevoke, selfId, loggingOut);

  if (tokens.isPending) {
    return <Skeleton className="m-(--page-px) h-40" />;
  }

  if (tokens.isError) {
    return <ErrorNote>{errorMessage(tokens.error)}</ErrorNote>;
  }

  return (
    <DataTable
      columns={columns}
      data={tokens.data.toReversed()}
      empty={<TokensEmpty kind={kind} />}
      label="トークン"
      rowId={(token) => token.id}
    />
  );
};

export const TokensPage = () => {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const kind = search.kind ?? "api";

  const can = usePermissions();

  if (!can.admin) {
    return (
      <EmptyState
        className="flex-1"
        icon={<ShieldIcon />}
        title="admin の権限が要ります"
      >
        トークンの管理は ADMIN_EMAILS に入っている人だけができます。
      </EmptyState>
    );
  }

  return (
    <>
      <PageHeader
        actions={<IssueDialog />}
        title={<h1 className="font-medium">トークン</h1>}
      />
      <Toolbar>
        <Segmented
          label="トークンの種類"
          onChange={(value: TokenKind) => {
            void navigate({ replace: true, search: withKind(value) });
          }}
          options={[
            { label: "API トークン", value: "api" },
            { label: "管理セッション", value: "session" },
          ]}
          value={kind}
        />
        <span className="text-fg-subtle text-xs">
          {kind === "api"
            ? "CLI・エージェント・招待した人に渡したもの"
            : "管理画面のログインで発行された 15 分のトークン"}
        </span>
      </Toolbar>
      <PageBody>
        <TokensResult kind={kind} />
      </PageBody>
    </>
  );
};
