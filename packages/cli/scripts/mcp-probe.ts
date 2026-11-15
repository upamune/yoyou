/**
 * MCP サーバーを MCP クライアントと同じやり方（子プロセスの stdio に改行区切りの JSON-RPC）で起動し、
 * initialize と tools/list に応答するかを確かめる（release-check.ts が使う）。
 *
 * 標準出力に JSON-RPC 以外が 1 行でも出たら失敗にする。初回の bunx はインストールの経過を出すので、
 * それが標準出力に混ざるとクライアントが壊れるため。
 */
import { Schema } from "effect";

const JsonRpcLine = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optionalKey(
      Schema.Union([Schema.Finite, Schema.String, Schema.Null])
    ),
    jsonrpc: Schema.Literal("2.0"),
  })
);

const InitializeResponse = Schema.fromJsonString(
  Schema.Struct({
    result: Schema.Struct({
      protocolVersion: Schema.String,
      serverInfo: Schema.Struct({
        name: Schema.String,
        version: Schema.String,
      }),
    }),
  })
);

const ToolsResponse = Schema.fromJsonString(
  Schema.Struct({
    result: Schema.Struct({
      tools: Schema.Array(Schema.Struct({ name: Schema.String })),
    }),
  })
);

const REQUESTS = [
  {
    id: 1,
    jsonrpc: "2.0",
    method: "initialize",
    params: {
      capabilities: {},
      clientInfo: { name: "yoyou-release-check", version: "0" },
      protocolVersion: "2025-06-18",
    },
  },
  { jsonrpc: "2.0", method: "notifications/initialized" },
  { id: 2, jsonrpc: "2.0", method: "tools/list" },
] as const;

const INPUT = REQUESTS.map((request) => `${JSON.stringify(request)}\n`).join(
  ""
);

export interface McpProbe {
  readonly protocolVersion: string;
  readonly serverName: string;
  readonly serverVersion: string;
  readonly tools: readonly string[];
}

const decodeLine = (line: string) => {
  try {
    return Schema.decodeSync(JsonRpcLine)(line);
  } catch {
    throw new Error(
      `標準出力に JSON-RPC 以外が出ました: ${line.slice(0, 200)}`
    );
  }
};

/** 溜めた文字列を、改行で終わった行（空行を除く）と残りに分ける。 */
const splitLines = (text: string) => {
  const lines = text.split("\n");
  const rest = lines.pop() ?? "";

  return { lines: lines.filter((line) => line.trim() !== ""), rest };
};

/** 行を id ごとに記録し、応答（id 1 と 2）が揃ったかを返す。 */
const record = (
  responses: Map<unknown, string>,
  lines: readonly string[]
): boolean => {
  for (const line of lines) {
    responses.set(decodeLine(line).id, line);
  }

  return responses.has(1) && responses.has(2);
};

/** 標準出力を行ごとに読んで応答を集める。揃ったら stdin を閉じてサーバーを終わらせる。 */
const collect = async (
  stdout: ReadableStream<Uint8Array>,
  done: () => void
): Promise<ReadonlyMap<unknown, string>> => {
  const responses = new Map<unknown, string>();
  const decoder = new TextDecoder();
  let rest = "";

  for await (const chunk of stdout) {
    const split = splitLines(
      `${rest}${decoder.decode(chunk, { stream: true })}`
    );

    ({ rest } = split);

    if (record(responses, split.lines)) {
      done();
    }
  }

  // 改行で終わらない最後の行も JSON-RPC であること。
  record(responses, splitLines(`${rest}\n`).lines);

  return responses;
};

const spawnServer = (options: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs: number;
}) =>
  Bun.spawn([options.command, ...options.args], {
    cwd: options.cwd,
    env: options.env,
    stderr: "pipe",
    stdin: "pipe",
    stdout: "pipe",
    timeout: options.timeoutMs,
  });

export const probeMcp = async (
  options: Parameters<typeof spawnServer>[0]
): Promise<McpProbe> => {
  const child = spawnServer(options);

  await Promise.resolve(child.stdin.write(INPUT));
  await Promise.resolve(child.stdin.flush());

  let responses: ReadonlyMap<unknown, string> = new Map();

  try {
    responses = await collect(child.stdout, () => {
      void child.stdin.end();
    });
  } catch (error) {
    child.kill();
    throw error;
  }

  const code = await child.exited;

  if (code !== 0) {
    const stderr = await new Response(child.stderr).text();

    throw new Error(
      `MCP サーバーが終了コード ${code} で終わりました\n${stderr}`
    );
  }

  const init = Schema.decodeUnknownSync(InitializeResponse)(responses.get(1));
  const list = Schema.decodeUnknownSync(ToolsResponse)(responses.get(2));

  return {
    protocolVersion: init.result.protocolVersion,
    serverName: init.result.serverInfo.name,
    serverVersion: init.result.serverInfo.version,
    tools: list.result.tools.map((tool) => tool.name),
  };
};
