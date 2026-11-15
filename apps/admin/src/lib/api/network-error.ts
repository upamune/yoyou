import { Data } from "effect";

export class NetworkError extends Data.TaggedError("NetworkError")<{
  readonly message: string;
}> {}
