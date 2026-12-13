/**
 * 管理コマンド（rollback / sites / visibility / invites / links / tokens / audit）の実行。
 * MCP のツールと同じ管理 API を叩く。結果は標準出力、説明は標準エラーに出す。
 * `--json` のときは API の応答をそのまま標準出力に出す。
 */
import { Effect, Option, Schema } from "effect";

import type { ActionMap, AdminCommand } from "./admin-commands.ts";
import { makeClient } from "./api.ts";
import type { Client, JsonBody } from "./api.ts";
import { loadConfig } from "./config.ts";
import type { Env } from "./config.ts";
import { CommandError, NetworkError } from "./errors.ts";
import type { ClientError } from "./errors.ts";
import {
  AuditListSchema,
  CreatedInviteLinkSchema,
  InvitationListSchema,
  InviteLinkListSchema,
  IssuedTokenSchema,
  RollbackSchema,
  SiteDeletionSchema,
  SiteDetailSchema,
  SiteListSchema,
  SiteViewSchema,
  TokenListSchema,
  auditTable,
  inviteLinksTable,
  invitationsTable,
  pathScope,
  siteDetailText,
  sitesTable,
  tokensTable,
} from "./views.ts";

export interface AdminIo {
  readonly env: Env;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

interface Ctx {
  readonly client: Client;
  readonly io: AdminIo;
  readonly json: boolean;
}

type Handler<K extends keyof ActionMap> = (
  ctx: Ctx,
  action: ActionMap[K]
) => Effect.Effect<void, ClientError | CommandError>;

/** 同じ DELETE を繰り返す回数の上限（1 回で R2 の 20,000 件ほど消すので、普通は 1〜2 回で終わる）。 */
const MAX_DELETE_CALLS = 10;

const decodeView = <S extends Schema.Decoder<unknown>>(
  schema: S,
  value: JsonBody
) => {
  const input: unknown = value;

  return Schema.decodeUnknownEffect(schema)(input).pipe(
    Effect.mapError(
      () => new NetworkError({ message: "API の応答の形式が想定と違います" })
    )
  );
};

const printJson = (ctx: Ctx, value: JsonBody) =>
  Effect.sync(() => {
    ctx.io.out(`${JSON.stringify(value, null, 2)}\n`);
  });

/**
 * 応答を表示する。`--json` なら応答をそのまま、そうでなければスキーマで検証して整形する。
 */
const present = <S extends Schema.Decoder<unknown>>(
  ctx: Ctx,
  raw: JsonBody,
  schema: S,
  render: (view: S["Type"]) => void
) =>
  ctx.json
    ? printJson(ctx, raw)
    : decodeView(schema, raw).pipe(Effect.map(render));

/** 変更系の結果。`--json` なら応答をそのまま、そうでなければ値を標準出力・説明を標準エラーに出す。 */
const report = (ctx: Ctx, raw: JsonBody, value: string, message: string) =>
  ctx.json
    ? printJson(ctx, raw)
    : Effect.sync(() => {
        ctx.io.err(`${message}\n`);
        ctx.io.out(`${value}\n`);
      });

const printTable = (ctx: Ctx, empty: string, table: string, count: number) => {
  if (count === 0) {
    ctx.io.err(`${empty}\n`);
  } else {
    ctx.io.out(table);
  }
};

/** サイトの URL。引けなければ注意を出して null（呼び出し元の操作は済んでいる）。 */
const currentUrl = (ctx: Ctx, site: string) =>
  ctx.client.getSite(site).pipe(
    Effect.flatMap((raw) => decodeView(SiteViewSchema, raw)),
    Effect.matchEffect({
      onFailure: (failure) =>
        Effect.sync((): string | null => {
          ctx.io.err(
            `注意: サイトの URL を取得できませんでした（${failure.message}）\n`
          );

          return null;
        }),
      onSuccess: (detail) => Effect.succeed<string | null>(detail.url),
    })
  );

const rollback: Handler<"rollback"> = (ctx, { revision, site }) =>
  Effect.gen(function* run() {
    const raw = yield* ctx.client.rollback(site, revision);

    if (ctx.json) {
      yield* printJson(ctx, raw);

      return;
    }

    const result = yield* decodeView(RollbackSchema, raw);

    // 切り替えは済んでいる。この先で失敗しても終了コードを 1 にしない
    // （失敗と思ってやり直すと、さらに 1 つ前へ戻ってしまうため）。
    ctx.io.err(
      `${site} をリビジョン ${result.revision} に切り替えました（前: ${result.previous ?? "なし"}）\n`
    );

    const url = result.url ?? (yield* currentUrl(ctx, site));

    if (url !== null) {
      ctx.io.out(`${url}\n`);
    }
  });

const sitesList: Handler<"sites.list"> = (ctx) =>
  Effect.gen(function* run() {
    const raw = yield* ctx.client.listSites();

    yield* present(ctx, raw, SiteListSchema, (sites) => {
      printTable(ctx, "サイトはありません", sitesTable(sites), sites.length);
    });
  });

const sitesShow: Handler<"sites.show"> = (ctx, { site }) =>
  Effect.gen(function* run() {
    const raw = yield* ctx.client.getSite(site);

    yield* present(ctx, raw, SiteDetailSchema, (detail) => {
      ctx.io.out(siteDetailText(detail));
    });
  });

const sitesCreate: Handler<"sites.create"> = (ctx, action) =>
  Effect.gen(function* run() {
    const raw = yield* ctx.client.createSite({
      name: action.site,
      visibility: action.visibility,
    });

    yield* present(ctx, raw, SiteViewSchema, (created) => {
      ctx.io.err(
        `${created.name} を作りました（公開範囲: ${created.visibility}）\n`
      );
      ctx.io.out(`${created.url}\n`);
    });
  });

/** 同じ DELETE を、消し終わるか上限に達するまで繰り返す（202 は R2 に残りがある）。 */
const sitesDelete: Handler<"sites.delete"> = (ctx, { site }) =>
  Effect.gen(function* run() {
    let removed = 0;

    for (let call = 1; call <= MAX_DELETE_CALLS; call += 1) {
      const raw = yield* ctx.client.deleteSite(site);
      const result = yield* decodeView(SiteDeletionSchema, raw);

      removed += result.removedObjects;

      if (result.deleted) {
        return yield* report(
          ctx,
          raw,
          site,
          `${site} を削除しました（R2 のオブジェクト ${removed} 件）`
        );
      }

      ctx.io.err(
        `まだ残りがあります（${call} 回目、${removed} 件削除）。続けます\n`
      );
    }

    return yield* new CommandError({
      message: `${MAX_DELETE_CALLS} 回繰り返しても ${site} を消し切れませんでした（削除中のままです）。もう一度 yoyou sites delete ${site} --yes を実行してください`,
    });
  });

const visibilitySet: Handler<"visibility.set"> = (ctx, action) =>
  Effect.gen(function* run() {
    const { path, site, visibility } = action;

    const raw =
      path === undefined
        ? yield* ctx.client.setVisibility(site, visibility)
        : yield* ctx.client.putPathRule(site, { path, visibility });

    yield* report(
      ctx,
      raw,
      visibility,
      path === undefined
        ? `${site} の公開範囲を ${visibility} にしました`
        : `${site} の ${path} 以下の公開範囲を ${visibility} にしました`
    );
  });

const visibilityClear: Handler<"visibility.clear"> = (ctx, { path, site }) =>
  Effect.gen(function* run() {
    const raw = yield* ctx.client.deletePathRule(site, path);

    yield* report(
      ctx,
      raw,
      path,
      `${site} の ${path} のパス規則を外しました（サイト全体の公開範囲に従います）`
    );
  });

const invitesList: Handler<"invites.list"> = (ctx, { site }) =>
  Effect.gen(function* run() {
    const raw = yield* ctx.client.listInvitations(site);

    yield* present(ctx, raw, InvitationListSchema, (invitations) => {
      printTable(
        ctx,
        "招待はありません",
        invitationsTable(invitations),
        invitations.length
      );
    });
  });

const invitesAdd: Handler<"invites.add"> = (ctx, { email, path, role, site }) =>
  Effect.gen(function* run() {
    const raw = yield* ctx.client.putInvitation(site, { email, path, role });

    yield* report(
      ctx,
      raw,
      `${email.toLowerCase()} ${role}`,
      path === undefined
        ? `${site} に ${email} を ${role} として招待しました`
        : `${site} の ${path} 以下に ${email} を ${role} として招待しました`
    );
  });

const invitesRemove: Handler<"invites.remove"> = (ctx, { email, path, site }) =>
  Effect.gen(function* run() {
    const raw = yield* ctx.client.removeInvitation(site, email, path);

    yield* report(
      ctx,
      raw,
      email.toLowerCase(),
      path === undefined
        ? `${site} から ${email} の招待を外しました`
        : `${site} の ${path} から ${email} の招待を外しました`
    );
  });

const linksCreate: Handler<"links.create"> = (ctx, action) =>
  Effect.gen(function* run() {
    const raw = yield* ctx.client.createInviteLink(action.site, {
      expiresAt: action.expiresAt,
      maxUses: action.maxUses,
      path: action.path,
      role: action.role,
    });

    yield* present(ctx, raw, CreatedInviteLinkSchema, (link) => {
      ctx.io.err(
        [
          `招待リンクを作りました: ${link.id}`,
          `  サイト: ${link.site}`,
          `  対象: ${pathScope(link.path)}`,
          `  ロール: ${link.role}`,
          `  使える回数: ${link.maxUses}`,
          `  期限: ${link.expiresAt}`,
          "この URL は再表示できません。開いた人は、期限か回数の上限までサイトに入れます。渡す相手を選んでください（失効は yoyou links revoke）",
          "",
        ].join("\n")
      );
      ctx.io.out(`${link.url}\n`);
    });
  });

const linksList: Handler<"links.list"> = (ctx, { site }) =>
  Effect.gen(function* run() {
    const raw = yield* ctx.client.listInviteLinks(site);

    yield* present(ctx, raw, InviteLinkListSchema, (links) => {
      printTable(
        ctx,
        "招待リンクはありません",
        inviteLinksTable(links),
        links.length
      );
    });
  });

const linksRevoke: Handler<"links.revoke"> = (ctx, { id, site }) =>
  Effect.gen(function* run() {
    const raw = yield* ctx.client.revokeInviteLink(site, id);

    yield* report(ctx, raw, id, `${site} の招待リンク ${id} を失効させました`);
  });

const tokensList: Handler<"tokens.list"> = (ctx) =>
  Effect.gen(function* run() {
    const raw = yield* ctx.client.listTokens();

    yield* present(ctx, raw, TokenListSchema, (tokens) => {
      printTable(
        ctx,
        "トークンはありません",
        tokensTable(tokens),
        tokens.length
      );
    });
  });

const PlainTokenSchema = Schema.Struct({ token: Schema.String });

/** 発行の応答から平文のトークンだけを取り出す（応答の他の部分の形を問わない）。 */
const plainToken = (raw: JsonBody): string | null => {
  const input: unknown = raw;

  return Option.getOrNull(
    Option.map(
      Schema.decodeUnknownOption(PlainTokenSchema)(input),
      ({ token }) => token
    )
  );
};

const tokensIssue: Handler<"tokens.issue"> = (ctx, action) =>
  Effect.gen(function* run() {
    const raw = yield* ctx.client.issueToken({
      expiresAt: action.expiresAt,
      name: action.name,
      namespaces: action.namespaces,
      ownerEmail: action.ownerEmail,
      scopes: action.scopes,
    });

    yield* present(ctx, raw, IssuedTokenSchema, (issued) => {
      ctx.io.err(
        [
          `トークンを発行しました: ${issued.name}（${issued.id}）`,
          `  スコープ: ${issued.scopes.join(", ")}`,
          `  名前空間: ${issued.namespaces.join(", ")}`,
          `  持ち主: ${issued.ownerEmail ?? "-"}`,
          `  期限: ${issued.expiresAt ?? "なし"}`,
          "この値は再表示できません。ファイルやリポジトリに書かず、使う場所の秘密情報として保管してください",
          "",
        ].join("\n")
      );
      ctx.io.out(`${issued.token}\n`);
    }).pipe(
      // 発行は済んでいて平文は二度と取れない。応答の形が想定と違っても、平文だけは渡す。
      Effect.catchTag("NetworkError", (failure) => {
        const token = plainToken(raw);

        return token === null
          ? Effect.fail(failure)
          : Effect.sync(() => {
              ctx.io.err(
                "注意: 発行の応答の形式が想定と違うため、平文のトークンだけを表示します（詳細は yoyou tokens list か --json で確かめる）。この値は再表示できません\n"
              );
              ctx.io.out(`${token}\n`);
            });
      })
    );
  });

const tokensRevoke: Handler<"tokens.revoke"> = (ctx, { id }) =>
  Effect.gen(function* run() {
    const raw = yield* ctx.client.revokeToken(id);

    yield* report(ctx, raw, id, `トークン ${id} を失効させました`);
  });

const audit: Handler<"audit"> = (ctx, { limit, site }) =>
  Effect.gen(function* run() {
    const raw = yield* ctx.client.audit({ limit, site });

    yield* present(ctx, raw, AuditListSchema, (entries) => {
      printTable(
        ctx,
        "監査ログはありません",
        auditTable(entries),
        entries.length
      );
    });
  });

type Handlers = { readonly [K in keyof ActionMap]: Handler<K> };

const HANDLERS: Handlers = {
  audit,
  "invites.add": invitesAdd,
  "invites.list": invitesList,
  "invites.remove": invitesRemove,
  "links.create": linksCreate,
  "links.list": linksList,
  "links.revoke": linksRevoke,
  rollback,
  "sites.create": sitesCreate,
  "sites.delete": sitesDelete,
  "sites.list": sitesList,
  "sites.schedule": (ctx, { site, publishFrom, publishUntil }) =>
    Effect.gen(function* run() {
      const raw = yield* ctx.client.setPublication(
        site,
        publishFrom,
        publishUntil
      );

      yield* report(
        ctx,
        raw,
        site,
        `${site} の公開期間を設定しました（${publishFrom ?? "制限なし"} 〜 ${publishUntil ?? "制限なし"}）`
      );
    }),
  "sites.show": sitesShow,
  "tokens.issue": tokensIssue,
  "tokens.list": tokensList,
  "tokens.revoke": tokensRevoke,
  "visibility.clear": visibilityClear,
  "visibility.set": visibilitySet,
};

const dispatch = <K extends keyof ActionMap>(
  ctx: Ctx,
  kind: K,
  action: ActionMap[K]
) => HANDLERS[kind](ctx, action);

export const runAdmin = (io: AdminIo, command: AdminCommand) =>
  Effect.gen(function* run() {
    const config = yield* loadConfig({ apiUrl: command.api, env: io.env });

    yield* dispatch(
      { client: makeClient(config), io, json: command.json },
      command.action.kind,
      command.action
    );
  });
