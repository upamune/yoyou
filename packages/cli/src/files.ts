import { readFile } from "node:fs/promises";

import { Data, Effect, Schema } from "effect";

const ErrnoException = Schema.Struct({ code: Schema.String });

class FileReadError extends Data.TaggedError("FileReadError")<{
  readonly file: string;
}> {}

/** テキストファイルを読む。無ければ null。 */
export const readTextIfExists = (
  file: string
): Effect.Effect<string | null, FileReadError> =>
  Effect.tryPromise({
    catch: () => new FileReadError({ file }),
    try: async () => {
      try {
        return await readFile(file, "utf-8");
      } catch (error) {
        if (Schema.is(ErrnoException)(error) && error.code === "ENOENT") {
          return null;
        }

        throw error;
      }
    },
  });
