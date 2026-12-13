/**
 * コマンドラインの解釈（parseArgs）と、コマンドごとの「使えるオプション・引数の数」の判定。
 */
import { parseArgs } from "node:util";

import { Effect } from "effect";

import { UsageError } from "./errors.ts";

const OPTIONS = {
  activate: { default: true, type: "boolean" },
  api: { type: "string" },
  expires: { type: "string" },
  start: { type: "string" },
  end: { type: "string" },
  "expires-at": { type: "string" },
  force: { default: false, type: "boolean" },
  help: { default: false, short: "h", type: "boolean" },
  json: { default: false, type: "boolean" },
  limit: { type: "string" },
  "max-uses": { type: "string" },
  namespace: { multiple: true, type: "string" },
  "owner-email": { type: "string" },
  path: { type: "string" },
  role: { type: "string" },
  scope: { multiple: true, type: "string" },
  site: { type: "string" },
  version: { default: false, short: "v", type: "boolean" },
  visibility: { type: "string" },
  yes: { default: false, short: "y", type: "boolean" },
} as const;

type OptionName = keyof typeof OPTIONS;

const parseRaw = (argv: readonly string[]) =>
  parseArgs({
    allowNegative: true,
    allowPositionals: true,
    args: [...argv],
    options: OPTIONS,
    strict: true,
    tokens: true,
  });

type Raw = ReturnType<typeof parseRaw>;

export type Values = Raw["values"];

export interface Parsed {
  readonly positionals: readonly string[];
  readonly values: Values;
  /** コマンドラインに実際に書かれたオプション（既定値は含まない）。 */
  readonly used: ReadonlySet<string>;
}

export const parse = (argv: readonly string[]) =>
  Effect.try({
    catch: (error) =>
      new UsageError({
        message: error instanceof Error ? error.message : "引数が不正です",
      }),
    try: (): Parsed => {
      const raw = parseRaw(argv);

      return {
        positionals: raw.positionals,
        used: new Set(
          raw.tokens.flatMap((token) =>
            token.kind === "option" ? [token.name] : []
          )
        ),
        values: raw.values,
      };
    },
  });

/** 1 つのコマンドの仕様。`allowed` 以外のオプションが付いていたら UsageError にする。 */
export interface Spec<C> {
  readonly allowed: readonly OptionName[];
  readonly min?: number;
  readonly max: number;
  readonly build: (
    rest: readonly string[],
    values: Values
  ) => C | Effect.Effect<C, UsageError>;
}

const checkOptions = (
  name: string,
  used: ReadonlySet<string>,
  allowed: readonly OptionName[]
) => {
  const allowedNames: readonly string[] = allowed;
  const rejected = [...used].filter((option) => !allowedNames.includes(option));

  return rejected.length === 0
    ? Effect.void
    : Effect.fail(
        new UsageError({
          message: `${name} では ${rejected.map((option) => `--${option}`).join(", ")} は使えません`,
        })
      );
};

const checkCount = (name: string, spec: Spec<unknown>, count: number) => {
  if (count > spec.max) {
    return Effect.fail(
      new UsageError({ message: `${name} の引数が多すぎます` })
    );
  }

  return count < (spec.min ?? 0)
    ? Effect.fail(new UsageError({ message: `${name} の引数が足りません` }))
    : Effect.void;
};

/** オプションと位置引数の数を確かめてから、コマンドを組み立てる。 */
export const runSpec = <C>(
  name: string,
  spec: Spec<C>,
  parsed: Parsed,
  rest: readonly string[]
): Effect.Effect<C, UsageError> =>
  Effect.gen(function* run() {
    yield* checkOptions(name, parsed.used, spec.allowed);
    yield* checkCount(name, spec, rest.length);

    const built = spec.build(rest, parsed.values);

    return Effect.isEffect(built) ? yield* built : built;
  });
