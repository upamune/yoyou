/**
 * クライアントが投げるエラー。API の失敗（`{ "error": "<Tag>", "message": "..." }`）も、
 * 通信の失敗・壊れた応答も、すべて YoyouError にそろえる。
 */
import { isJsonObject, isJsonValue, isString } from "./json.ts";
import type { JsonObject } from "./json.ts";

interface YoyouErrorInit {
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly retryAfter?: number | null;
  readonly cause?: unknown;
}

export class YoyouError extends Error {
  override readonly name = "YoyouError";

  /** HTTP のステータス。HTTP の応答が無い失敗（通信・WebSocket・ストリームの途切れ）は 0。 */
  readonly status: number;

  /**
   * API の error タグ（`Unauthorized` / `NotFound` / `TooManyRequests` など）か、クライアント側の種類
   * （`NetworkError` / `BadResponse` / `StreamInterrupted` / `RoomFull` / `TooManyConnections` など）。
   */
  readonly code: string;

  /** 429 のとき、次に試してよいまでの秒数（`Retry-After`）。無ければ null。 */
  readonly retryAfter: number | null;

  constructor(init: YoyouErrorInit) {
    super(init.message, { cause: init.cause });
    this.status = init.status;
    this.code = init.code;
    this.retryAfter = init.retryAfter ?? null;
  }
}

/** API のエラーの本文（`{ error, message }`）を YoyouError にする。欠けていれば fallback。 */
export const errorFromBody = (
  body: JsonObject,
  fallback: { readonly code: string; readonly message: string },
  status: number,
  retryAfter: number | null = null
): YoyouError =>
  new YoyouError({
    code: isString(body.error) ? body.error : fallback.code,
    message: isString(body.message) ? body.message : fallback.message,
    retryAfter,
    status,
  });

const readErrorBody = async (response: Response): Promise<JsonObject> => {
  try {
    const body: unknown = await response.json();

    return isJsonValue(body) && isJsonObject(body) ? body : {};
  } catch {
    return {};
  }
};

const retryAfterOf = (response: Response): number | null => {
  const raw = response.headers.get("retry-after");
  const seconds = raw === null ? Number.NaN : Number(raw);

  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
};

/** 失敗した応答（2xx 以外）を YoyouError にする。本文が JSON でなくても投げられる形にする。 */
export const errorFromResponse = async (
  response: Response
): Promise<YoyouError> =>
  errorFromBody(
    await readErrorBody(response),
    { code: "HttpError", message: `HTTP ${response.status}` },
    response.status,
    retryAfterOf(response)
  );

export const badResponse = (
  status: number,
  message: string,
  cause?: unknown
): YoyouError =>
  new YoyouError({ cause, code: "BadResponse", message, status });

export const networkError = (cause: unknown): YoyouError =>
  new YoyouError({
    cause,
    code: "NetworkError",
    message: "サーバーに接続できません",
    status: 0,
  });

/** ページの中断（AbortController）。YoyouError に包まずそのまま投げ直す。 */
export const isAbort = (cause: unknown): cause is Error =>
  cause instanceof Error && cause.name === "AbortError";
