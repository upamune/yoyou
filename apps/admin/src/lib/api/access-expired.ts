import { Data } from "effect";

/** Access のログインが切れた（Access がログイン画面へリダイレクトしようとした）。 */
export class AccessExpired extends Data.TaggedError("AccessExpired")<{
  readonly message: string;
}> {}
