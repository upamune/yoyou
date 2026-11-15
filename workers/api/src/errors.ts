import { Data } from "effect";

/** トークンが無い・不正・失効・期限切れ。 */
export class Unauthorized extends Data.TaggedError("Unauthorized")<{
  readonly message: string;
}> {}

/** トークンは有効だが、その操作の権限（スコープ・名前空間）が無い。 */
export class Forbidden extends Data.TaggedError("Forbidden")<{
  readonly message: string;
}> {}

export class NotFound extends Data.TaggedError("NotFound")<{
  readonly message: string;
}> {}

export class Conflict extends Data.TaggedError("Conflict")<{
  readonly message: string;
}> {}

/** 外部入力の検証エラー。 */
export class BadRequest extends Data.TaggedError("BadRequest")<{
  readonly message: string;
}> {}

export class PayloadTooLarge extends Data.TaggedError("PayloadTooLarge")<{
  readonly message: string;
}> {}

/** 回数の上限（レート制限）を超えた。 */
export class TooManyRequests extends Data.TaggedError("TooManyRequests")<{
  readonly message: string;
  /** 次に試してよいまでの秒数（Retry-After）。 */
  readonly retryAfter: number;
}> {}

/** 外部サービス（Workers AI など）の呼び出しが失敗した。詳細はログにだけ出す。 */
export class UpstreamError extends Data.TaggedError("UpstreamError")<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

/** その機能がこの環境で設定されていない（バインディングや環境変数が無い）。 */
export class NotConfigured extends Data.TaggedError("NotConfigured")<{
  readonly message: string;
}> {}

/** D1 / R2 の呼び出し失敗。詳細はログにだけ出し、クライアントには返さない。 */
export class StorageError extends Data.TaggedError("StorageError")<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

export type AppError =
  | BadRequest
  | Conflict
  | Forbidden
  | NotConfigured
  | NotFound
  | PayloadTooLarge
  | StorageError
  | TooManyRequests
  | Unauthorized
  | UpstreamError;

type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 429 | 500 | 502 | 503;

const STATUS: Record<AppError["_tag"], ErrorStatus> = {
  BadRequest: 400,
  Conflict: 409,
  Forbidden: 403,
  NotConfigured: 503,
  NotFound: 404,
  PayloadTooLarge: 413,
  StorageError: 500,
  TooManyRequests: 429,
  Unauthorized: 401,
  UpstreamError: 502,
};

interface ErrorBody {
  readonly error: string;
  readonly message: string;
}

export interface ErrorResponse {
  readonly body: ErrorBody;
  readonly status: ErrorStatus;
  /** 応答に付けるヘッダ（429 の Retry-After など）。 */
  readonly headers?: Readonly<Record<string, string>>;
}

export const toErrorResponse = (error: AppError): ErrorResponse => {
  const status = STATUS[error._tag];

  // 中身の詳細（D1 / R2 / 外部サービスの失敗理由）はクライアントに返さない。
  if (error._tag === "StorageError") {
    return {
      body: { error: error._tag, message: "storage operation failed" },
      status,
    };
  }

  if (error._tag === "UpstreamError") {
    return {
      body: { error: error._tag, message: "upstream service failed" },
      status,
    };
  }

  if (error._tag === "TooManyRequests") {
    return {
      body: { error: error._tag, message: error.message },
      headers: { "retry-after": String(error.retryAfter) },
      status,
    };
  }

  return { body: { error: error._tag, message: error.message }, status };
};
