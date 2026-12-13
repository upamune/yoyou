/**
 * 管理 API（docs/API.md）のクライアント。CLI と MCP サーバーが共有する。
 *
 * トークンは Authorization ヘッダにだけ載せ、エラーメッセージやログには出さない。
 * 応答は外部入力として扱い、使うフィールドは Effect Schema で検証する。
 */
import { Effect, Schema } from "effect";

import type { Config } from "./config.ts";
import { ApiError, NetworkError } from "./errors.ts";
import type { ClientError } from "./errors.ts";

const ErrorBody = Schema.Struct({
  error: Schema.String,
  message: Schema.String,
});

export const Visibility = Schema.Literals(["public", "invited", "private"]);
export const Role = Schema.Literals(["viewer", "editor"]);
export const Scope = Schema.Literals(["deploy", "share", "admin"]);

const Me = Schema.Struct({
  id: Schema.String,
  // 古い API は返さない。
  kind: Schema.optionalKey(Schema.String),
  name: Schema.String,
  namespaces: Schema.Array(Schema.String),
  ownerEmail: Schema.NullOr(Schema.String),
  scopes: Schema.Array(Schema.String),
});

const DeployResultSchema = Schema.Struct({
  active: Schema.Boolean,
  fileCount: Schema.Int,
  previewUrl: Schema.String,
  revision: Schema.Int,
  site: Schema.String,
  totalBytes: Schema.Int,
  url: Schema.String,
});

export type DeployResult = typeof DeployResultSchema.Type;

/** 形を決めずにそのまま渡す応答（MCP のツール結果など）。 */
const JsonObject = Schema.Record(Schema.String, Schema.Unknown);
const JsonArray = Schema.Array(Schema.Unknown);

/** 形を決めずにそのまま渡す応答の型。 */
export type JsonBody = typeof JsonObject.Type | typeof JsonArray.Type;

type Method = "DELETE" | "GET" | "POST" | "PUT";

interface RequestOptions {
  readonly json?: unknown;
  readonly form?: FormData;
  readonly query?: Readonly<Record<string, string | undefined>>;
}

const toUrl = (
  base: string,
  path: string,
  query: RequestOptions["query"] = {}
): string => {
  const url = new URL(`${base}${path}`);

  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) {
      url.searchParams.set(key, value);
    }
  }

  return url.toString();
};

const requestBody = (options: RequestOptions) => {
  if (options.form !== undefined) {
    return options.form;
  }

  return options.json === undefined ? undefined : JSON.stringify(options.json);
};

const describeFailure = (status: number, text: string): ApiError => {
  try {
    const body = Schema.decodeSync(Schema.fromJsonString(ErrorBody))(text);

    return new ApiError({ code: body.error, message: body.message, status });
  } catch {
    return new ApiError({
      code: "HttpError",
      message: `API が ${status} を返しました`,
      status,
    });
  }
};

const decodeResponse = <S extends Schema.Decoder<unknown>>(
  schema: S,
  text: string
) =>
  Schema.decodeEffect(Schema.fromJsonString(schema))(text).pipe(
    Effect.mapError(
      () => new NetworkError({ message: "API の応答の形式が想定と違います" })
    )
  );

const site = (name: string) => `/v1/sites/${encodeURIComponent(name)}`;

export const makeClient = (config: Config) => {
  const request = <S extends Schema.Decoder<unknown>>(
    method: Method,
    path: string,
    schema: S,
    options: RequestOptions = {}
  ): Effect.Effect<S["Type"], ClientError> =>
    Effect.gen(function* run() {
      const headers = new Headers({
        Accept: "application/json",
        Authorization: `Bearer ${config.token}`,
      });

      if (options.json !== undefined) {
        headers.set("Content-Type", "application/json");
      }

      const response = yield* Effect.tryPromise({
        catch: () =>
          new NetworkError({
            message: `API（${config.apiUrl}）に接続できません`,
          }),
        try: async (signal) =>
          await fetch(toUrl(config.apiUrl, path, options.query), {
            body: requestBody(options),
            headers,
            method,
            // API はリダイレクトしない。Authorization を別のホストへ持ち越さないよう、追わずに失敗させる。
            redirect: "error",
            signal,
          }),
      });

      const text = yield* Effect.tryPromise({
        catch: () => new NetworkError({ message: "API の応答を読めません" }),
        try: async () => await response.text(),
      });

      if (!response.ok) {
        return yield* describeFailure(response.status, text);
      }

      return yield* decodeResponse(schema, text);
    });

  return {
    apiUrl: config.apiUrl,

    audit: (query: { readonly site?: string; readonly limit?: number }) =>
      request("GET", "/v1/audit", JsonArray, {
        query: { limit: query.limit?.toString(), site: query.site },
      }),

    createInviteLink: (
      name: string,
      body: {
        readonly role: typeof Role.Type;
        readonly path?: string;
        readonly expiresAt?: string;
        readonly maxUses?: number;
      }
    ) =>
      request("POST", `${site(name)}/invite-links`, JsonObject, { json: body }),

    createSite: (body: {
      readonly name: string;
      readonly visibility?: typeof Visibility.Type;
    }) => request("POST", "/v1/sites", JsonObject, { json: body }),

    deletePathRule: (name: string, path: string) =>
      request("DELETE", `${site(name)}/path-rules`, JsonObject, {
        query: { path },
      }),

    deleteSite: (name: string) => request("DELETE", site(name), JsonObject),

    deploy: (name: string, form: FormData, activate: boolean) =>
      request("POST", `${site(name)}/revisions`, DeployResultSchema, {
        form,
        query: { activate: activate ? undefined : "false" },
      }),

    getSite: (name: string) => request("GET", site(name), JsonObject),

    issueToken: (body: {
      readonly name: string;
      readonly namespaces: readonly string[];
      readonly scopes?: readonly (typeof Scope.Type)[];
      readonly ownerEmail?: string;
      readonly expiresAt?: string;
    }) => request("POST", "/v1/tokens", JsonObject, { json: body }),

    listInvitations: (name: string) =>
      request("GET", `${site(name)}/invitations`, JsonArray),

    listInviteLinks: (name: string) =>
      request("GET", `${site(name)}/invite-links`, JsonArray),

    listSites: () => request("GET", "/v1/sites", JsonArray),

    listTokens: () => request("GET", "/v1/tokens", JsonArray),

    me: () => request("GET", "/v1/me", Me),

    putInvitation: (
      name: string,
      body: {
        readonly email: string;
        readonly role: typeof Role.Type;
        readonly path?: string;
      }
    ) =>
      request("PUT", `${site(name)}/invitations`, JsonObject, { json: body }),

    putPathRule: (
      name: string,
      body: {
        readonly path: string;
        readonly visibility: typeof Visibility.Type;
      }
    ) => request("PUT", `${site(name)}/path-rules`, JsonObject, { json: body }),

    removeInvitation: (name: string, email: string, path?: string) =>
      request(
        "DELETE",
        `${site(name)}/invitations/${encodeURIComponent(email)}`,
        JsonObject,
        { query: { path } }
      ),

    revokeInviteLink: (name: string, id: string) =>
      request(
        "DELETE",
        `${site(name)}/invite-links/${encodeURIComponent(id)}`,
        JsonObject
      ),

    revokeToken: (id: string) =>
      request("DELETE", `/v1/tokens/${encodeURIComponent(id)}`, JsonObject),

    rollback: (name: string, revision?: number) =>
      request("POST", `${site(name)}/rollback`, JsonObject, {
        json: revision === undefined ? {} : { revision },
      }),

    setPublication: (
      name: string,
      publishFrom: string | null,
      publishUntil: string | null
    ) =>
      request("PUT", `${site(name)}/publication`, JsonObject, {
        json: { publishFrom, publishUntil },
      }),

    setVisibility: (name: string, visibility: typeof Visibility.Type) =>
      request("PUT", `${site(name)}/visibility`, JsonObject, {
        json: { visibility },
      }),
  };
};

export type Client = ReturnType<typeof makeClient>;
