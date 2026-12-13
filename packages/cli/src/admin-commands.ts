/**
 * 管理コマンド（rollback / sites / visibility / invites / tokens / audit）の引数の解釈。
 * 列挙値・サイト名・数値はここで検証し、不正なら UsageError にする。
 */
import { Effect, Schema } from "effect";

import { Role, Scope, Visibility } from "./api.ts";
import { runSpec } from "./args.ts";
import type { Parsed, Spec, Values } from "./args.ts";
import { UsageError } from "./errors.ts";
import { checkExistingSiteName } from "./site-name.ts";

export interface ActionMap {
  readonly audit: {
    readonly site: string | undefined;
    readonly limit: number | undefined;
  };
  readonly "invites.add": {
    readonly site: string;
    readonly email: string;
    readonly role: typeof Role.Type;
    readonly path: string | undefined;
  };
  readonly "invites.list": { readonly site: string };
  readonly "invites.remove": {
    readonly site: string;
    readonly email: string;
    readonly path: string | undefined;
  };
  readonly "links.create": {
    readonly site: string;
    readonly role: typeof Role.Type;
    readonly path: string | undefined;
    readonly expiresAt: string | undefined;
    readonly maxUses: number | undefined;
  };
  readonly "links.list": { readonly site: string };
  readonly "links.revoke": { readonly site: string; readonly id: string };
  readonly rollback: {
    readonly site: string;
    readonly revision: number | undefined;
  };
  readonly "sites.create": {
    readonly site: string;
    readonly visibility: typeof Visibility.Type | undefined;
  };
  readonly "sites.delete": { readonly site: string };
  readonly "sites.list": { readonly site?: never };
  readonly "sites.schedule": {
    readonly site: string;
    readonly publishFrom: string | null;
    readonly publishUntil: string | null;
  };
  readonly "sites.show": { readonly site: string };
  readonly "tokens.issue": {
    readonly name: string;
    readonly scopes: readonly (typeof Scope.Type)[];
    readonly namespaces: readonly string[];
    readonly ownerEmail: string | undefined;
    readonly expiresAt: string | undefined;
  };
  readonly "tokens.list": { readonly site?: never };
  readonly "tokens.revoke": { readonly id: string };
  readonly "visibility.clear": {
    readonly site: string;
    readonly path: string;
  };
  readonly "visibility.set": {
    readonly site: string;
    readonly visibility: typeof Visibility.Type;
    readonly path: string | undefined;
  };
}

export type AdminAction = {
  readonly [K in keyof ActionMap]: ActionMap[K] & { readonly kind: K };
}[keyof ActionMap];

export interface AdminCommand {
  readonly kind: "admin";
  readonly action: AdminAction;
  readonly api: string | undefined;
  readonly json: boolean;
}

const usageError = (message: string) => new UsageError({ message });

const siteArg = (raw: string | undefined) =>
  checkExistingSiteName(raw ?? "").pipe(
    Effect.mapError((invalid) => usageError(invalid.message))
  );

const enumArg = <S extends Schema.Decoder<unknown>>(
  schema: S,
  label: string,
  choices: string,
  raw: string | undefined
) => {
  const input: unknown = raw;

  return Schema.decodeUnknownEffect(schema)(input).pipe(
    Effect.mapError(() =>
      usageError(`${label} は ${choices} のどれかです: ${raw ?? "(未指定)"}`)
    )
  );
};

const visibilityArg = (raw: string | undefined) =>
  enumArg(Visibility, "公開範囲", "public / invited / private", raw);

const roleArg = (raw: string | undefined) =>
  enumArg(Role, "ロール", "viewer / editor", raw);

/** --role（省略で viewer）。 */
const roleOrViewer = (raw: string | undefined) =>
  raw === undefined ? Effect.succeed("viewer" as const) : roleArg(raw);

const scopeArgs = (raw: readonly string[] | undefined) =>
  raw === undefined || raw.length === 0
    ? Effect.fail(
        usageError(
          "--scope が要ります（deploy / share / admin。admin を既定にはしません）"
        )
      )
    : Effect.forEach(raw, (scope) =>
        enumArg(Scope, "スコープ", "deploy / share / admin", scope)
      );

const namespaceArgs = (raw: readonly string[] | undefined) =>
  raw === undefined || raw.length === 0 || raw.includes("")
    ? Effect.fail(
        usageError(
          "--namespace が要ります（書いてよいサイト名。例: agent-*、複数指定可）"
        )
      )
    : Effect.succeed(raw);

const INTEGER_PATTERN = /^[1-9][0-9]*$/u;
const LIMIT_MAX = 500;

/** 1 以上の整数。`max` があればその上限も確かめる。 */
const integerArg = (
  label: string,
  raw: string | undefined,
  max = Number.MAX_SAFE_INTEGER
) => {
  const value = Number(raw);

  return raw !== undefined &&
    INTEGER_PATTERN.test(raw) &&
    Number.isSafeInteger(value) &&
    value <= max
    ? Effect.succeed(value)
    : Effect.fail(
        usageError(
          max === Number.MAX_SAFE_INTEGER
            ? `${label} は 1 以上の整数です: ${raw ?? "(未指定)"}`
            : `${label} は 1〜${max} の整数です: ${raw ?? "(未指定)"}`
        )
      );
};

const optional = <A>(
  raw: string | undefined,
  parseValue: (value: string) => Effect.Effect<A, UsageError>
): Effect.Effect<A | undefined, UsageError> =>
  raw === undefined ? Effect.undefined : parseValue(raw);

const pathArg = (raw: string | undefined) =>
  raw?.startsWith("/") === true
    ? Effect.succeed(raw)
    : Effect.fail(
        usageError(
          `--path は / で始まるパスです（例: /private/）: ${raw ?? "(未指定)"}`
        )
      );

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+$/u;

const emailArg = (label: string, raw: string | undefined) =>
  raw !== undefined && EMAIL_PATTERN.test(raw)
    ? Effect.succeed(raw)
    : Effect.fail(
        usageError(
          `${label} の形が不正です（例: friend@example.com）: ${raw ?? "(未指定)"}`
        )
      );

const expiresAtArg = (raw: string) =>
  Number.isNaN(Date.parse(raw))
    ? Effect.fail(
        usageError(
          `--expires-at は ISO 8601 の日時です（例: 2027-01-01T00:00:00Z）: ${raw}`
        )
      )
    : Effect.succeed(raw);

const nonEmptyArg = (
  label: string,
  raw: string | undefined
): Effect.Effect<string, UsageError> =>
  raw === undefined || raw === ""
    ? Effect.fail(usageError(`${label} が空です`))
    : Effect.succeed(raw);

const RELATIVE_EXPIRES = /^(?<amount>[1-9][0-9]*)(?<unit>[dh])$/u;
const MS_PER_DAY = 86_400_000;
const MS_PER_HOUR = 3_600_000;

/** `--expires`: ISO 8601 の日時か、相対（7d / 24h）。相対はここで ISO に直す。 */
const expiresArg = (raw: string) => {
  const relative = RELATIVE_EXPIRES.exec(raw)?.groups;

  if (relative !== undefined) {
    const factor = relative.unit === "h" ? MS_PER_HOUR : MS_PER_DAY;

    return Effect.sync(() =>
      new Date(Date.now() + Number(relative.amount) * factor).toISOString()
    );
  }

  return Number.isNaN(Date.parse(raw))
    ? Effect.fail(
        usageError(
          `--expires は ISO 8601 の日時か 7d / 24h の形です（例: 2027-01-01T00:00:00Z）: ${raw}`
        )
      )
    : Effect.succeed(raw);
};

const LINK_ID_PATTERN = /^lnk_[0-9a-f]{16}$/u;
const MAX_USES_MAX = 1000;

const linkIdArg = (raw: string | undefined) =>
  raw !== undefined && LINK_ID_PATTERN.test(raw)
    ? Effect.succeed(raw)
    : Effect.fail(
        usageError(
          `招待リンクの ID は lnk_ と 16 桁の英数字（hex）です: ${raw ?? "(未指定)"}`
        )
      );

const COMMON = ["api", "json"] as const;

/** `yoyou <group> <sub>` の仕様。キーは "sites show" のように空白でつなぐ。 */
const SPECS = {
  audit: {
    allowed: [...COMMON, "site", "limit"],
    build: (_, values) =>
      Effect.all({
        limit: optional(values.limit, (raw) =>
          integerArg("--limit", raw, LIMIT_MAX)
        ),
        site: optional(values.site, siteArg),
      }).pipe(Effect.map((rest) => ({ ...rest, kind: "audit" }) as const)),
    max: 0,
  },
  "invites add": {
    allowed: [...COMMON, "role", "path"],
    build: ([site, email], values) =>
      Effect.all({
        email: emailArg("メールアドレス", email),
        path: optional(values.path, pathArg),
        role: roleOrViewer(values.role),
        site: siteArg(site),
      }).pipe(
        Effect.map((rest) => ({ ...rest, kind: "invites.add" }) as const)
      ),
    max: 2,
    min: 2,
  },
  "invites list": {
    allowed: COMMON,
    build: ([site]) =>
      siteArg(site).pipe(
        Effect.map((name) => ({ kind: "invites.list", site: name }) as const)
      ),
    max: 1,
    min: 1,
  },
  "invites remove": {
    allowed: [...COMMON, "path"],
    build: ([site, email], values) =>
      Effect.all({
        email: emailArg("メールアドレス", email),
        path: optional(values.path, pathArg),
        site: siteArg(site),
      }).pipe(
        Effect.map((rest) => ({ ...rest, kind: "invites.remove" }) as const)
      ),
    max: 2,
    min: 2,
  },
  "links create": {
    allowed: [...COMMON, "role", "path", "expires", "max-uses"],
    build: ([site], values) =>
      Effect.all({
        expiresAt: optional(values.expires, expiresArg),
        maxUses: optional(values["max-uses"], (raw) =>
          integerArg("--max-uses", raw, MAX_USES_MAX)
        ),
        path: optional(values.path, pathArg),
        role: roleOrViewer(values.role),
        site: siteArg(site),
      }).pipe(
        Effect.map((rest) => ({ ...rest, kind: "links.create" }) as const)
      ),
    max: 1,
    min: 1,
  },
  "links list": {
    allowed: COMMON,
    build: ([site]) =>
      siteArg(site).pipe(
        Effect.map((name) => ({ kind: "links.list", site: name }) as const)
      ),
    max: 1,
    min: 1,
  },
  "links revoke": {
    allowed: COMMON,
    build: ([site, id]) =>
      Effect.all({ id: linkIdArg(id), site: siteArg(site) }).pipe(
        Effect.map((rest) => ({ ...rest, kind: "links.revoke" }) as const)
      ),
    max: 2,
    min: 2,
  },
  rollback: {
    allowed: COMMON,
    build: ([site, revision]) =>
      Effect.all({
        revision: optional(revision, (raw) => integerArg("リビジョン", raw)),
        site: siteArg(site),
      }).pipe(Effect.map((rest) => ({ ...rest, kind: "rollback" }) as const)),
    max: 2,
    min: 1,
  },
  "sites create": {
    allowed: [...COMMON, "visibility"],
    build: ([site], values) =>
      Effect.all({
        site: siteArg(site),
        visibility: optional(values.visibility, visibilityArg),
      }).pipe(
        Effect.map((rest) => ({ ...rest, kind: "sites.create" }) as const)
      ),
    max: 1,
    min: 1,
  },
  "sites delete": {
    allowed: [...COMMON, "yes"],
    build: ([site], values) =>
      values.yes
        ? siteArg(site).pipe(
            Effect.map(
              (name) => ({ kind: "sites.delete", site: name }) as const
            )
          )
        : Effect.fail(
            usageError(
              "サイトの削除は元に戻せません。実行するには --yes を付けてください"
            )
          ),
    max: 1,
    min: 1,
  },
  "sites list": {
    allowed: COMMON,
    build: () => ({ kind: "sites.list" }) as const,
    max: 0,
  },
  "sites schedule": {
    allowed: [...COMMON, "start", "end"],
    build: ([site], values) =>
      siteArg(site).pipe(
        Effect.map(
          (name) =>
            ({
              kind: "sites.schedule",
              site: name,
              publishFrom: values.start ?? null,
              publishUntil: values.end ?? null,
            }) as const
        )
      ),
    min: 1,
    max: 1,
  },
  "sites show": {
    allowed: COMMON,
    build: ([site]) =>
      siteArg(site).pipe(
        Effect.map((name) => ({ kind: "sites.show", site: name }) as const)
      ),
    max: 1,
    min: 1,
  },
  "tokens issue": {
    allowed: [...COMMON, "scope", "namespace", "owner-email", "expires-at"],
    build: ([name], values) =>
      Effect.all({
        expiresAt: optional(values["expires-at"], expiresAtArg),
        name: nonEmptyArg("トークンの名前", name),
        namespaces: namespaceArgs(values.namespace),
        ownerEmail: optional(values["owner-email"], (raw) =>
          emailArg("--owner-email", raw)
        ),
        scopes: scopeArgs(values.scope),
      }).pipe(
        Effect.map((rest) => ({ ...rest, kind: "tokens.issue" }) as const)
      ),
    max: 1,
    min: 1,
  },
  "tokens list": {
    allowed: COMMON,
    build: () => ({ kind: "tokens.list" }) as const,
    max: 0,
  },
  "tokens revoke": {
    allowed: COMMON,
    build: ([id]) =>
      nonEmptyArg("トークン ID", id).pipe(
        Effect.map((value) => ({ id: value, kind: "tokens.revoke" }) as const)
      ),
    max: 1,
    min: 1,
  },
  "visibility clear": {
    allowed: [...COMMON, "path"],
    build: ([site], values) =>
      Effect.all({
        path: pathArg(values.path),
        site: siteArg(site),
      }).pipe(
        Effect.map((rest) => ({ ...rest, kind: "visibility.clear" }) as const)
      ),
    max: 1,
    min: 1,
  },
  "visibility set": {
    allowed: [...COMMON, "path"],
    build: ([site, visibility], values) =>
      Effect.all({
        path: optional(values.path, pathArg),
        site: siteArg(site),
        visibility: visibilityArg(visibility),
      }).pipe(
        Effect.map((rest) => ({ ...rest, kind: "visibility.set" }) as const)
      ),
    max: 2,
    min: 2,
  },
} satisfies Readonly<Record<string, Spec<AdminAction>>>;

const SPEC_TABLE = new Map<string, Spec<AdminAction>>(Object.entries(SPECS));

/** サブコマンドを持つコマンドと、その選択肢。 */
const SUBCOMMANDS = {
  invites: ["list", "add", "remove"],
  links: ["create", "list", "revoke"],
  sites: ["schedule", "list", "show", "create", "delete"],
  tokens: ["list", "issue", "revoke"],
  visibility: ["set", "clear"],
} satisfies Readonly<Record<string, readonly string[]>>;

const SUBCOMMAND_TABLE = new Map<string, readonly string[]>(
  Object.entries(SUBCOMMANDS)
);

export const isAdminName = (name: string): boolean =>
  name === "audit" || name === "rollback" || SUBCOMMAND_TABLE.has(name);

/** `sites` だけはサブコマンドを省くと一覧。 */
const resolveSpecKey = (name: string, rest: readonly string[]) => {
  const choices = SUBCOMMAND_TABLE.get(name);

  if (choices === undefined) {
    return Effect.succeed({ args: rest, key: name });
  }

  const sub = rest[0] ?? (name === "sites" ? "list" : undefined);

  return sub !== undefined && choices.includes(sub)
    ? Effect.succeed({ args: rest.slice(1), key: `${name} ${sub}` })
    : Effect.fail(
        usageError(
          `${name} のサブコマンドは ${choices.join(" / ")} のどれかです${sub === undefined ? "" : `: ${sub}`}`
        )
      );
};

export const parseAdmin = (
  name: string,
  rest: readonly string[],
  parsed: Parsed
): Effect.Effect<AdminCommand, UsageError> =>
  Effect.gen(function* run() {
    const { args, key } = yield* resolveSpecKey(name, rest);
    const spec = SPEC_TABLE.get(key);

    if (spec === undefined) {
      return yield* usageError(`不明なコマンドです: ${key}`);
    }

    const action = yield* runSpec(key, spec, parsed, args);
    const values: Values = parsed.values;

    return {
      action,
      api: values.api,
      json: values.json,
      kind: "admin",
    } as const;
  });
