/**
 * MCP サーバーを MCP クライアントと同じやり方（子プロセスの stdio に改行区切りの JSON-RPC）で起動し、
 * initialize と tools/list に応答するかを確かめる（release-check.ts が使う）。
 *
 * 標準出力に JSON-RPC 以外が 1 行でも出たら失敗にする。初回の npx はインストールの経過を出しうるので、
 * それが標準出力に混ざるとクライアントが壊れるため。
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { Readable } from "node:stream";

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

/** 溜めた文字列を、改行で終わった行（空行を除く）と残りに分ける（JSON-RPC の区切りは \n だけ）。 */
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
  stdout: Readable,
  done: () => void
): Promise<ReadonlyMap<unknown, string>> => {
  const responses = new Map<unknown, string>();
  const chunks = Readable.toWeb(stdout).pipeThrough(new TextDecoderStream());
  let rest = "";

  for await (const chunk of chunks) {
    const split = splitLines(`${rest}${chunk}`);

    ({ rest } = split);

    if (record(responses, split.lines)) {
      done();
    }
  }

  // 改行で終わらない最後の行も JSON-RPC であること。
  record(responses, splitLines(`${rest}\n`).lines);

  return responses;
};

interface ServerOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs: number;
}

/**
 * MCP サーバーを起動する。exited は終了コード（シグナルで止まったら null）で、起動できなかったときも
 * 例外にせず null にする（理由は failure に残す）。timeoutMs を過ぎたら SIGTERM で止める。
 */
const spawnServer = (options: ServerOptions) => {
  const child = spawn(options.command, [...options.args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    timeout: options.timeoutMs,
  });

  const stderr: Buffer[] = [];
  let failure = "";

  child.stderr.on("data", (chunk: Buffer) => {
    stderr.push(chunk);
  });
  // サーバーが先に終わると書き込みが EPIPE になる。終了コードと標準エラーで報告するので、ここでは握る。
  child.stdin.on("error", () => {
    // 何もしない
  });

  const exited = (async () => {
    try {
      await once(child, "close");

      return child.exitCode;
    } catch (error) {
      failure = `起動できません: ${String(error)}\n`;

      return null;
    }
  })();

  return {
    child,
    exited,
    stderr: () => `${failure}${Buffer.concat(stderr).toString("utf-8")}`,
  };
};

export const probeMcp = async (options: ServerOptions): Promise<McpProbe> => {
  const server = spawnServer(options);
  const { child } = server;

  child.stdin.write(INPUT);

  let responses: ReadonlyMap<unknown, string> = new Map();

  try {
    responses = await collect(child.stdout, () => {
      child.stdin.end();
    });
  } catch (error) {
    child.kill();
    throw error;
  }

  const code = await server.exited;

  if (code !== 0) {
    throw new Error(
      `MCP サーバーが終了コード ${String(code)} で終わりました\n${server.stderr()}`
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
