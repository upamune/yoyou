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

/** D1 / R2 の呼び出し失敗。詳細はログにだけ出し、クライアントには返さない。 */
export class StorageError extends Data.TaggedError("StorageError")<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

export type AppError =
  | BadRequest
  | Conflict
  | Forbidden
  | NotFound
  | PayloadTooLarge
  | StorageError
  | Unauthorized;

type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 500;

const STATUS: Record<AppError["_tag"], ErrorStatus> = {
  BadRequest: 400,
  Conflict: 409,
  Forbidden: 403,
  NotFound: 404,
  PayloadTooLarge: 413,
  StorageError: 500,
  Unauthorized: 401,
};

interface ErrorBody {
  readonly error: string;
  readonly message: string;
}

export interface ErrorResponse {
  readonly body: ErrorBody;
  readonly status: ErrorStatus;
}

export const toErrorResponse = (error: AppError): ErrorResponse => {
  const status = STATUS[error._tag];

  if (error._tag === "StorageError") {
    return {
      body: { error: error._tag, message: "storage operation failed" },
      status,
    };
  }

  return { body: { error: error._tag, message: error.message }, status };
};
