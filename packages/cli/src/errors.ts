/** 管理 API のクライアントのエラー（CLI と MCP サーバーで共有）。 */
import { Data } from "effect";

/** API がエラーを返した（docs/API.md の { error, message }）。 */
export class ApiError extends Data.TaggedError("ApiError")<{
  readonly status: number;
  readonly code: string;
  readonly message: string;
}> {}

/** API に届かなかった、または応答が読めなかった。 */
export class NetworkError extends Data.TaggedError("NetworkError")<{
  readonly message: string;
}> {}

export type ClientError = ApiError | NetworkError;
