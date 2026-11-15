/**
 * 管理 API を呼ぶ土台。呼び先は同じオリジンの /api/*（管理 Web UI の Worker が API Worker へ中継する）。
 * 応答は Effect Schema で検証し、失敗は ApiError / NetworkError / AccessExpired に寄せる。
 */
import { Cause, Effect, Exit, Schema } from "effect";

import { AccessExpired } from "./access-expired.ts";
import { ApiError } from "./api-error.ts";
import { NetworkError } from "./network-error.ts";
import { ErrorBody } from "./schema.ts";

export type ApiFailure = AccessExpired | ApiError | NetworkError;

/** fetch の差し替え口（テストではネットワークに出ない実装を渡す）。 */
export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export type Method = "DELETE" | "GET" | "POST" | "PUT";

export interface RequestOptions {
  readonly json?: unknown;
  readonly query?: Readonly<Record<string, string | undefined>>;
  readonly token?: string;
  readonly keepalive?: boolean;
}

const API_BASE = "/api";

export const toUrl = (
  path: string,
  query: RequestOptions["query"] = {}
): string => {
  const params = new URLSearchParams();

  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) {
      params.set(key, value);
    }
  }

  const search = params.toString();

  return `${API_BASE}${path}${search === "" ? "" : `?${search}`}`;
};

const headersFor = (options: RequestOptions): Headers => {
  const headers = new Headers({ Accept: "application/json" });

  if (options.token !== undefined) {
    headers.set("Authorization", `Bearer ${options.token}`);
  }

  if (options.json !== undefined) {
    headers.set("Content-Type", "application/json");
  }

  return headers;
};

const decodeError = Schema.decodeUnknownOption(
  Schema.fromJsonString(ErrorBody)
);

const describeFailure = (status: number, text: string): ApiError => {
  const body = decodeError(text);

  return body._tag === "Some"
    ? new ApiError({
        code: body.value.error,
        message: body.value.message,
        status,
      })
    : new ApiError({
        code: "HttpError",
        message: `管理 API が ${status} を返しました`,
        status,
      });
};

const isAccessRedirect = (response: Response): boolean =>
  response.type === "opaqueredirect" ||
  (response.status >= 300 && response.status < 400);

/** 1 回のリクエスト。応答の本文は schema で検証する（空なら null として検証する）。 */
export const request = <S extends Schema.Decoder<unknown>>(
  fetcher: Fetch,
  method: Method,
  path: string,
  schema: S,
  options: RequestOptions = {}
): Effect.Effect<S["Type"], ApiFailure> =>
  Effect.gen(function* run() {
    const response = yield* Effect.tryPromise({
      catch: () => new NetworkError({ message: "管理 API に接続できません" }),
      try: async (signal) =>
        await fetcher(toUrl(path, options.query), {
          body:
            options.json === undefined
              ? undefined
              : JSON.stringify(options.json),
          credentials: "same-origin",
          headers: headersFor(options),
          keepalive: options.keepalive,
          method,
          // Access のセッションが切れると Access のログイン画面へのリダイレクトが返る。追わずに知らせる。
          redirect: "manual",
          signal,
        }),
    });

    if (isAccessRedirect(response)) {
      return yield* new AccessExpired({
        message:
          "Access のログインが切れました。ページを読み込み直してください",
      });
    }

    const text = yield* Effect.tryPromise({
      catch: () => new NetworkError({ message: "管理 API の応答を読めません" }),
      try: async () => await response.text(),
    });

    if (!response.ok) {
      return yield* describeFailure(response.status, text);
    }

    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(
      text === "" ? "null" : text
    ).pipe(
      Effect.mapError(
        () =>
          new NetworkError({ message: "管理 API の応答の形式が想定と違います" })
      )
    );
  });

/** Effect を Promise にする境界（TanStack Query の queryFn / mutationFn から呼ぶ）。失敗はタグ付きのエラーのまま投げる。 */
export const runApi = async <A, E>(effect: Effect.Effect<A, E>): Promise<A> => {
  const exit = await Effect.runPromiseExit(effect);

  if (Exit.isSuccess(exit)) {
    return exit.value;
  }

  throw Cause.squash(exit.cause);
};

/** 画面に出すエラーの文。 */
export const errorMessage = (error: Error): string => {
  if (
    error instanceof ApiError ||
    error instanceof NetworkError ||
    error instanceof AccessExpired
  ) {
    return error.message;
  }

  return "予期しないエラーが起きました";
};

export const isStatus = (error: Error, status: number): boolean =>
  error instanceof ApiError && error.status === status;
