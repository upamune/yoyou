// effect/ai（McpServer / Tool / Toolkit）は unstable 扱いの API。
// @effect-diagnostics unstableApiUsage:off
/**
 * エージェント向けの MCP サーバー（`yoyou mcp`、stdio）。
 *
 * 管理 API（docs/API.md）の主要な操作をツールにする。認証は管理 API のトークンをそのまま使い、
 * 権限（スコープ・名前空間）の判定は API に任せる（このサーバーは権限を足しも引きもしない）。
 * 接続先とトークンはツールを呼ぶたびに読む（`yoyou login` をサーバーの起動後にしても効く）。
 * 設定が無くてもサーバーは起動し、ツールの結果で設定の仕方を伝える。
 */
import { realpath } from "node:fs/promises";
import path from "node:path";

import { Effect, Layer, Logger, Schema } from "effect";
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai";

import { makeClient, Role, Scope, Visibility } from "./api.ts";
import type { Client } from "./api.ts";
import { collectDirectory, collectInline } from "./bundle.ts";
import type { BundleError } from "./bundle.ts";
import { loadConfig } from "./config.ts";
import type { ConfigError, Env } from "./config.ts";
import { deployBundle } from "./deploy.ts";
import type { ClientError } from "./errors.ts";
import { checkSiteName } from "./site-name.ts";
import type { SiteNameError } from "./site-name.ts";
import { processStdio } from "./stdio.ts";
import { VERSION } from "./version.ts";

/** ツールの失敗。message がそのままエージェントに見える（isError の結果になる）。 */
// Schema.TaggedError<Self>() はクラスを返すファクトリで、Error の生成ではない（new を付けると壊れる）。
// oxlint-disable-next-line unicorn/throw-new-error
class YoyouToolError extends Schema.TaggedError<
  YoyouToolError,
  { readonly brand: unique symbol }
>()("YoyouToolError", { message: Schema.String }) {}

type HandlerError = BundleError | ClientError | ConfigError | SiteNameError;

const toToolError = (error: HandlerError): YoyouToolError =>
  new YoyouToolError({
    message:
      error._tag === "ApiError"
        ? `${error.message}（HTTP ${error.status} ${error.code}）`
        : error.message,
  });

const Result = Schema.Record(Schema.String, Schema.Unknown);

const SiteField = Schema.String.annotate({
  description: "サイト名（サブドメインのラベル。小文字英数とハイフン）",
});

const VisibilityField = Visibility.annotate({
  description:
    "公開範囲。private: 持ち主と editor だけ / invited: 招待した人だけ / public: インターネットの誰でも",
});

const Whoami = Tool.make("whoami", {
  description:
    "使っている管理 API のトークンの情報（名前・書けるサイト名のパターン・スコープ・持ち主のメールアドレス）を返す。",
  failure: YoyouToolError,
  success: Result,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ListSites = Tool.make("list_sites", {
  description:
    "このトークンで書けるサイトの一覧（URL・公開範囲・現行リビジョン）。",
  failure: YoyouToolError,
  success: Result,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const GetSite = Tool.make("get_site", {
  description:
    "サイトの詳細。リビジョンの履歴、パス単位の公開範囲、招待（share 権限があるときだけ）を含む。",
  failure: YoyouToolError,
  parameters: Schema.Struct({ site: SiteField }),
  success: Result,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const CreateSite = Tool.make("create_site", {
  description:
    "空のサイトを作る。deploy は無ければ自動で作るので、公開範囲を先に決めたいときだけ使う。既定の公開範囲は private。",
  failure: YoyouToolError,
  parameters: Schema.Struct({
    name: SiteField,
    visibility: Schema.optionalKey(VisibilityField),
  }),
  success: Result,
}).annotate(Tool.Destructive, false);

const Deploy = Tool.make("deploy", {
  description: [
    "静的ファイル（HTML / CSS / JS など）をサイトにデプロイし、URL を返す。ビルドや設定ファイルは不要。",
    "directory（プロジェクト内のフォルダ）か files（サイト内のパス → ファイルの中身の文字列）のどちらか一方を渡す。",
    "サイトが無ければ private で作られる。デプロイごとに新しいリビジョンになり、前のものは rollback で戻せる。",
    "ドットで始まるファイル（.env など）と node_modules は送らない。",
  ].join(""),
  failure: YoyouToolError,
  parameters: Schema.Struct({
    activate: Schema.optionalKey(
      Schema.Boolean.annotate({
        description:
          "false なら公開中のサイトを切り替えずにアップロードだけする（previewUrl で確認し、rollback でそのリビジョンに切り替える）。既定 true",
      })
    ),
    directory: Schema.optionalKey(
      Schema.String.annotate({
        description:
          "デプロイするフォルダ。プロジェクト（MCP サーバーの作業ディレクトリ）からの相対パスか、その中の絶対パス",
      })
    ),
    files: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.String).annotate({
        description:
          'サイト内の相対パスとテキストの中身の組。例: { "index.html": "<!doctype html>..." }',
      })
    ),
    site: SiteField,
  }),
  success: Result,
});

const Rollback = Tool.make("rollback", {
  description:
    "サイトの現行リビジョンを付け替える。revision を省略すると 1 つ前に戻す。指定すればそのリビジョンに切り替える（プレビューしたものの公開にも使う）。",
  failure: YoyouToolError,
  parameters: Schema.Struct({
    revision: Schema.optionalKey(
      Schema.Int.annotate({ description: "切り替え先のリビジョン番号" })
    ),
    site: SiteField,
  }),
  success: Result,
});

const SetVisibility = Tool.make("set_visibility", {
  description:
    "サイト全体の公開範囲を変える。頼まれていないのに public にしないこと（共有なら invited と invite を使う）。",
  failure: YoyouToolError,
  parameters: Schema.Struct({ site: SiteField, visibility: VisibilityField }),
  success: Result,
});

const SetPathRule = Tool.make("set_path_rule", {
  description:
    "パス単位で公開範囲を上書きする（最長一致）。例: /admin/ だけ private にする。",
  failure: YoyouToolError,
  parameters: Schema.Struct({
    path: Schema.String.annotate({
      description: "/ で始まるパスの接頭辞（例: /admin/）",
    }),
    site: SiteField,
    visibility: VisibilityField,
  }),
  success: Result,
});

const DeletePathRule = Tool.make("delete_path_rule", {
  description:
    "パス単位の公開範囲の上書きを外す（サイト全体の公開範囲に戻る）。",
  failure: YoyouToolError,
  parameters: Schema.Struct({
    path: Schema.String.annotate({ description: "外すパスの接頭辞" }),
    site: SiteField,
  }),
  success: Result,
});

const Invite = Tool.make("invite", {
  description:
    "メールアドレスでサイトに招待する（既にあればロールを変える）。viewer は閲覧だけ、editor はデプロイ・ロールバックもできる。invited のサイトは招待した人だけが見られる。path を付けると、そのパス規則の配下のファイルだけに効く招待になる（先に set_path_rule で規則を作る。強いロールが勝つ）。",
  failure: YoyouToolError,
  parameters: Schema.Struct({
    email: Schema.String.annotate({
      description: "招待する人のメールアドレス",
    }),
    path: Schema.optionalKey(
      Schema.String.annotate({
        description:
          "指定すると、そのパス規則（set_path_rule で作ったものと同じ接頭辞）の配下だけの招待。省略するとサイト全体",
      })
    ),
    role: Role.annotate({ description: "viewer か editor" }),
    site: SiteField,
  }),
  success: Result,
});

const Uninvite = Tool.make("uninvite", {
  description:
    "サイトへの招待を外す。path を付けるとパス単位の招待を外す（省略するとサイト全体の招待）。",
  failure: YoyouToolError,
  parameters: Schema.Struct({
    email: Schema.String.annotate({ description: "外す人のメールアドレス" }),
    path: Schema.optionalKey(
      Schema.String.annotate({
        description: "パス単位の招待を外すときの接頭辞",
      })
    ),
    site: SiteField,
  }),
  success: Result,
});

const CreateInviteLink = Tool.make("create_invite_link", {
  description: [
    "招待リンクを作る。結果の url を開いた人は、ログイン（Cloudflare Access）のあとに自動で招待される。",
    "注意: リンクは URL を知っている誰にでも、有効期限か使える回数の上限まで閲覧（editor ならデプロイ）の権限を与える。",
    "url はこの結果にだけ含まれ、再表示できない。渡す相手を選び、チャットやリポジトリに残さないこと。",
    "editor のリンクは強力なので、頼まれたときだけ作る。期限・回数は必要最小限にする（既定は 7 日・1 回）。",
    "失効は revoke_invite_link。",
  ].join(""),
  failure: YoyouToolError,
  parameters: Schema.Struct({
    expiresAt: Schema.optionalKey(
      Schema.String.annotate({
        description: "有効期限（ISO 8601）。省略すると 7 日後、最長 90 日",
      })
    ),
    maxUses: Schema.optionalKey(
      Schema.Int.annotate({
        description: "使える回数（1〜1000）。省略すると 1 回",
      })
    ),
    path: Schema.optionalKey(
      Schema.String.annotate({
        description:
          "指定すると、そのパス規則の配下だけに入れるリンク。省略するとサイト全体",
      })
    ),
    role: Role.annotate({ description: "viewer か editor" }),
    site: SiteField,
  }),
  success: Result,
});

const ListInviteLinks = Tool.make("list_invite_links", {
  description:
    "サイトの招待リンクの一覧（使用回数・期限・状態。url は含まない）。",
  failure: YoyouToolError,
  parameters: Schema.Struct({ site: SiteField }),
  success: Result,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const RevokeInviteLink = Tool.make("revoke_invite_link", {
  description: "招待リンクを失効させる（以後そのリンクでは入れない）。",
  failure: YoyouToolError,
  parameters: Schema.Struct({
    id: Schema.String.annotate({
      description: "招待リンクの ID（lnk_ で始まる）",
    }),
    site: SiteField,
  }),
  success: Result,
});

const ListTokens = Tool.make("list_tokens", {
  description:
    "発行済みのトークンの一覧（平文やハッシュは含まない）。admin のトークンが必要。",
  failure: YoyouToolError,
  success: Result,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const IssueToken = Tool.make("issue_token", {
  description: [
    "トークンを発行する。admin のトークンが必要。平文のトークンはこの結果にだけ含まれるので、",
    "そのまま相手に渡す。ファイルやリポジトリには書かないこと。",
    '招待した友人に渡すなら namespaces: ["@invited"]、エージェント用なら書けるサイト名を絞る（例: ["agent-*"]）。',
  ].join(""),
  failure: YoyouToolError,
  parameters: Schema.Struct({
    expiresAt: Schema.optionalKey(
      Schema.String.annotate({ description: "有効期限（ISO 8601）" })
    ),
    name: Schema.String.annotate({ description: "用途が分かる名前" }),
    namespaces: Schema.Array(Schema.String).annotate({
      description:
        '書けるサイト名のパターン。"*"（全部）、"blog"（完全一致）、"agent-*"（前方一致）、"@invited"（editor 招待されたサイト）',
    }),
    ownerEmail: Schema.optionalKey(
      Schema.String.annotate({
        description:
          "このトークンが代理する人のメールアドレス（サイトの持ち主・招待の照合に使う）",
      })
    ),
    // MCP からは admin を既定にしない（必ず明示させる）。
    scopes: Schema.Array(Scope).annotate({
      description:
        "deploy: 作成・デプロイ・ロールバック / share: 公開範囲と招待 / admin: 全権。必要なものだけを選ぶ",
    }),
  }),
  success: Result,
});

const RevokeToken = Tool.make("revoke_token", {
  description: "トークンを失効させる。admin のトークンが必要。",
  failure: YoyouToolError,
  parameters: Schema.Struct({
    id: Schema.String.annotate({ description: "トークン ID（tok_ で始まる）" }),
  }),
  success: Result,
});

const AuditLog = Tool.make("audit_log", {
  description:
    "監査ログ（誰が・いつ・何をしたか）を新しい順に返す。admin のトークンが必要。",
  failure: YoyouToolError,
  parameters: Schema.Struct({
    limit: Schema.optionalKey(
      Schema.Int.annotate({ description: "件数（既定 100、最大 500）" })
    ),
    site: Schema.optionalKey(SiteField),
  }),
  success: Result,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const YoyouTools = Toolkit.make(
  Whoami,
  ListSites,
  GetSite,
  CreateSite,
  Deploy,
  Rollback,
  SetVisibility,
  SetPathRule,
  DeletePathRule,
  Invite,
  Uninvite,
  CreateInviteLink,
  ListInviteLinks,
  RevokeInviteLink,
  ListTokens,
  IssueToken,
  RevokeToken,
  AuditLog
);

export interface ToolDeps {
  /** ツールを呼ぶたびに管理 API のクライアントを用意する（設定はその都度読む）。 */
  readonly client: Effect.Effect<Client, ConfigError>;
  /** deploy の directory の基準。この外のフォルダはデプロイしない。 */
  readonly workspace: string;
}

/**
 * deploy の directory を作業ディレクトリの中に限る。
 * エージェントがプロンプトインジェクションで ~/.ssh などを公開させられないようにする。
 */
const outsideWorkspace = (workspace: string) =>
  new YoyouToolError({
    message: `directory はプロジェクト（${workspace}）の中のフォルダにしてください。外のファイルを公開したいときは、プロジェクトの中にコピーしてからデプロイします`,
  });

/**
 * シンボリックリンクを解決した実体どうしで比べる（ws/keys -> ~/.ssh のようなリンクで外に出さない）。
 * 返すのは解決済みの実体のパスで、そのまま走査に使う。
 */
const resolveDirectory = (workspace: string, directory: string) =>
  Effect.gen(function* resolve() {
    const real = (target: string) =>
      Effect.tryPromise({
        catch: () =>
          new YoyouToolError({
            message: `フォルダが見つかりません: ${directory}`,
          }),
        try: async () => await realpath(target),
      });

    const root = yield* real(workspace);
    const target = yield* real(path.resolve(workspace, directory));
    const relative = path.relative(root, target);

    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      return yield* outsideWorkspace(workspace);
    }

    return target;
  });

const deployHandler =
  (deps: ToolDeps) =>
  (params: {
    readonly site: string;
    readonly directory?: string;
    readonly files?: Readonly<Record<string, string>>;
    readonly activate?: boolean;
  }) =>
    Effect.gen(function* run() {
      if ((params.directory === undefined) === (params.files === undefined)) {
        return yield* new YoyouToolError({
          message: "directory と files のどちらか一方を指定してください",
        });
      }

      const site = yield* checkSiteName(params.site);

      const bundle =
        params.directory === undefined
          ? yield* collectInline(params.files ?? {})
          : yield* collectDirectory(
              yield* resolveDirectory(deps.workspace, params.directory),
              { allowProjectRoot: false }
            );

      const client = yield* deps.client;

      const outcome = yield* deployBundle(client, {
        activate: params.activate ?? true,
        bundle,
        site,
      });

      return {
        ...outcome.result,
        skipped: outcome.bundle.skipped,
        warnings: outcome.warnings,
      };
    }).pipe(
      Effect.mapError((failure) =>
        failure._tag === "YoyouToolError" ? failure : toToolError(failure)
      )
    );

const toolHandlers = (deps: ToolDeps) => {
  /** クライアントを用意して呼び、失敗はエージェント向けのメッセージにする。 */
  const call = <A>(
    f: (client: Client) => Effect.Effect<A, ClientError>
  ): Effect.Effect<A, YoyouToolError> =>
    deps.client.pipe(Effect.flatMap(f), Effect.mapError(toToolError));

  return YoyouTools.toLayer({
    audit_log: ({ limit, site }) =>
      call((client) => client.audit({ limit, site })).pipe(
        Effect.map((entries) => ({ entries }))
      ),
    create_site: (params) => call((client) => client.createSite(params)),
    delete_path_rule: ({ path: prefix, site }) =>
      call((client) => client.deletePathRule(site, prefix)),
    deploy: deployHandler(deps),
    get_site: ({ site }) => call((client) => client.getSite(site)),
    create_invite_link: ({ site, ...body }) =>
      call((client) => client.createInviteLink(site, body)),
    invite: ({ email, path: prefix, role, site }) =>
      call((client) =>
        client.putInvitation(site, { email, path: prefix, role })
      ),
    list_invite_links: ({ site }) =>
      call((client) => client.listInviteLinks(site)).pipe(
        Effect.map((links) => ({ links }))
      ),
    issue_token: (params) => call((client) => client.issueToken(params)),
    list_sites: () =>
      call((client) => client.listSites()).pipe(
        Effect.map((sites) => ({ sites }))
      ),
    list_tokens: () =>
      call((client) => client.listTokens()).pipe(
        Effect.map((tokens) => ({ tokens }))
      ),
    revoke_invite_link: ({ id, site }) =>
      call((client) => client.revokeInviteLink(site, id)),
    revoke_token: ({ id }) => call((client) => client.revokeToken(id)),
    rollback: ({ revision, site }) =>
      call((client) => client.rollback(site, revision)),
    set_path_rule: ({ path: prefix, site, visibility }) =>
      call((client) => client.putPathRule(site, { path: prefix, visibility })),
    set_visibility: ({ site, visibility }) =>
      call((client) => client.setVisibility(site, visibility)),
    uninvite: ({ email, path: prefix, site }) =>
      call((client) => client.removeInvitation(site, email, prefix)),
    whoami: () => call((client) => client.me()),
  });
};

/** MCP の登録（ツール一式とハンドラ）。テストでは McpTest にそのまま渡す。 */
export const registrations = (deps: ToolDeps) =>
  McpServer.toolkit(YoyouTools).pipe(Layer.provide(toolHandlers(deps)));

/** 対応する MCP のプロトコル版（新しい順。クライアントの要求に合わせて選ばれる）。 */
export const PROTOCOLS = [
  McpProtocol.v2025_11_25,
  McpProtocol.v2025_06_18,
  McpProtocol.v2025_03_26,
] as const;

const INSTRUCTIONS = [
  "yoyou にサイトを作って公開するためのツール群。",
  "静的ファイルのフォルダを deploy すると https://<site>.<ドメイン>/ の URL が返る（ビルド・設定ファイルは不要）。",
  "新しいサイトは private。頼まれていないのに public にせず、共有は invited と invite を使う。",
].join("");

export const clientFromEnv = (env: Env): Effect.Effect<Client, ConfigError> =>
  loadConfig({ env }).pipe(Effect.map(makeClient));

/** `yoyou mcp` の本体。stdin が閉じるまで動く。ログは stdout（プロトコル）を汚さないよう stderr へ。 */
export const runMcpServer = (deps: ToolDeps): Effect.Effect<void> =>
  Layer.launch(
    McpServer.layerStdio({
      instructions: INSTRUCTIONS,
      name: "yoyou",
      protocols: PROTOCOLS,
      registrations: registrations(deps),
      version: VERSION,
    }).pipe(Layer.provide(processStdio))
  ).pipe(Effect.provideService(Logger.LogToStderr, true), Effect.orDie);
