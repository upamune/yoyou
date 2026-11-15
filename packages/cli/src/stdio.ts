// Stdio / PlatformError は unstable 扱いの API。
// @effect-diagnostics unstableApiUsage:off
/**
 * Node / Bun の process の標準入出力を Effect の Stdio にする（MCP の stdio 用）。
 */
import { once } from "node:events";

import { Effect, Layer, PlatformError, Sink, Stdio, Stream } from "effect";

/** 書き込み、溜まりすぎていれば drain まで待つ。 */
const writeTo = (stream: NodeJS.WriteStream) => (chunk: string | Uint8Array) =>
  Effect.promise(async () => {
    if (!stream.write(chunk)) {
      await once(stream, "drain");
    }
  });

export const processStdio: Layer.Layer<Stdio.Stdio> = Layer.succeed(
  Stdio.Stdio,
  Stdio.make({
    args: Effect.sync(() => process.argv.slice(2)),
    // Sink.forEach は Array#forEach ではない（unicorn/no-array-for-each の誤検知）。
    // oxlint-disable-next-line unicorn/no-array-for-each
    stderr: () => Sink.forEach(writeTo(process.stderr)),
    stderrIsTerminal: Effect.sync(() => process.stderr.isTTY),
    stdin: Stream.fromAsyncIterable<Uint8Array, PlatformError.PlatformError>(
      process.stdin,
      (cause) =>
        PlatformError.systemError({
          _tag: "Unknown",
          cause,
          method: "stdin",
          module: "Stdio",
        })
    ),
    stdinIsTerminal: Effect.sync(() => process.stdin.isTTY),
    // oxlint-disable-next-line unicorn/no-array-for-each
    stdout: () => Sink.forEach(writeTo(process.stdout)),
    stdoutIsTerminal: Effect.sync(() => process.stdout.isTTY),
  })
);
