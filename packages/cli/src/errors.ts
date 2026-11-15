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

/** 使い方の誤り（コマンド・オプション・引数）。 */
export class UsageError extends Data.TaggedError("UsageError")<{
  readonly message: string;
}> {}

/** 引数は正しいが、結果として失敗とする（削除が終わらなかった、権限が足りず一覧が見えない、など）。 */
export class CommandError extends Data.TaggedError("CommandError")<{
  readonly message: string;
}> {}
