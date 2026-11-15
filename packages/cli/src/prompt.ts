/**
 * トークンの入力。端末なら入力を表示せずに読み、パイプなら標準入力の 1 行目を読む。
 * （トークンを引数に取らないのは、シェルの履歴や ps に残さないため。）
 */
import { createInterface } from "node:readline";

import { Data, Effect } from "effect";

export class PromptError extends Data.TaggedError("PromptError")<{
  readonly message: string;
}> {}

const ENTER: ReadonlySet<string> = new Set(["\r", "\n", "\u0004"]);
const CTRL_C = "\u0003";
const BACKSPACE: ReadonlySet<string> = new Set(["\u007F", "\b"]);

/** 1 文字を反映する。Enter で確定（done）、Ctrl-C で中断（例外）。 */
interface KeyState {
  readonly value: string;
  readonly done: boolean;
}

const applyKey = (value: string, char: string): KeyState => {
  if (char === CTRL_C) {
    throw new Error("中断しました");
  }

  if (ENTER.has(char)) {
    return { done: true, value };
  }

  return {
    done: false,
    value: BACKSPACE.has(char) ? value.slice(0, -1) : value + char,
  };
};

/** 端末を raw モードにして、1 文字ずつ読む（エコーしない）。 */
const readHidden = async (label: string): Promise<string> => {
  const { stdin, stderr } = process;
  let state: KeyState = { done: false, value: "" };

  stderr.write(label);
  stdin.setRawMode(true);
  stdin.setEncoding("utf-8");

  try {
    for await (const chunk of stdin) {
      for (const char of String(chunk)) {
        state = applyKey(state.value, char);

        if (state.done) {
          return state.value;
        }
      }
    }

    return state.value;
  } finally {
    stdin.setRawMode(false);
    stderr.write("\n");
  }
};

const readLine = async (): Promise<string> => {
  const lines = createInterface({ input: process.stdin });

  try {
    const first = await lines[Symbol.asyncIterator]().next();

    return first.done === true ? "" : first.value;
  } finally {
    lines.close();
  }
};

export const promptSecret = (
  label: string
): Effect.Effect<string, PromptError> =>
  Effect.tryPromise({
    catch: (error) =>
      new PromptError({
        message: error instanceof Error ? error.message : "入力を読めません",
      }),
    try: async () =>
      process.stdin.isTTY ? await readHidden(label) : await readLine(),
  }).pipe(Effect.map((value) => value.trim()));
