/**
 * デプロイするファイルを集めて、管理 API の multipart（フィールド名 = サイト内の相対パス）にする。
 *
 * 「フォルダを投げる」体験を崩さないよう、ビルドも設定ファイルも要求しない。
 * その代わり、公開してはいけないものを既定で送らない:
 * ドットで始まるファイル・ディレクトリ（.git、.env など。.well-known だけは送る）と node_modules。
 * シンボリックリンクはフォルダの中を指すファイルだけをたどる（外のファイルを送らない）。
 *
 * パスの規則と上限はサーバー（workers/api/src/snapshot.ts）と揃え、送る前に分かるものは手元で断る。
 */
import type { Dirent } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

import { Data, Effect, Ref } from "effect";

export class BundleError extends Data.TaggedError("BundleError")<{
  readonly message: string;
}> {}

/** サーバーと同じ上限（docs/API.md の「デプロイ」）。 */
export const MAX_FILES = 900;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_PATH_LENGTH = 512;

/**
 * 1 回のデプロイの合計。Workers のリクエスト本体の上限（100MB）から
 * multipart の見出しの分を引いた値。超えると API に届く前に 413 になる。
 */
const MAX_TOTAL_BYTES = 95_000_000;

/** 配信 Worker が使うため、サイト直下に置けないディレクトリ。 */
const RESERVED_TOP_DIRECTORIES: ReadonlySet<string> = new Set([
  "rev",
  "_yoyou",
]);

const IGNORED_DIRECTORIES: ReadonlySet<string> = new Set(["node_modules"]);
const ALLOWED_DOT_ENTRIES: ReadonlySet<string> = new Set([".well-known"]);

const CONTROL_CHARACTER = /\p{Cc}/u;

interface UploadEntry {
  /** サイト内の相対パス（"/" 区切り、先頭スラッシュなし）。 */
  readonly path: string;
  readonly size: number;
  readonly load: Effect.Effect<Blob, BundleError>;
}

export interface Bundle {
  readonly entries: readonly UploadEntry[];
  /** 既定の除外やリンクの扱いで送らなかったもの（表示用）。 */
  readonly skipped: readonly string[];
  readonly totalBytes: number;
}

const isIgnoredName = (name: string): boolean =>
  IGNORED_DIRECTORIES.has(name) ||
  (name.startsWith(".") && !ALLOWED_DOT_ENTRIES.has(name));

const pathProblem = (sitePath: string): string | null => {
  const segments = sitePath.split("/");

  if (sitePath.length > MAX_PATH_LENGTH) {
    return `パスが長すぎます（${MAX_PATH_LENGTH} 文字まで）`;
  }

  if (
    segments.some(
      (segment) => segment === "" || segment === "." || segment === ".."
    )
  ) {
    return "空のセグメントや . / .. は使えません";
  }

  // " は multipart のフィールド名で %22 に置き換わってしまい、別のパスで届く。
  if (/["\\]/u.test(sitePath) || CONTROL_CHARACTER.test(sitePath)) {
    return "バックスラッシュ・ダブルクオート・制御文字は使えません";
  }

  const [top] = segments;

  if (
    segments.length > 1 &&
    top !== undefined &&
    RESERVED_TOP_DIRECTORIES.has(top)
  ) {
    return `サイト直下の ${top}/ は予約されています（プレビューとログインに使います）。フォルダ名を変えてください`;
  }

  return null;
};

const MB = 1_000_000;

const countProblem = (entries: readonly UploadEntry[]): string | null => {
  if (entries.length === 0) {
    return "デプロイするファイルがありません";
  }

  if (entries.length > MAX_FILES) {
    return `ファイルが多すぎます（${entries.length} 個。1 回 ${MAX_FILES} 個まで）`;
  }

  const total = entries.reduce((sum, entry) => sum + entry.size, 0);

  return total > MAX_TOTAL_BYTES
    ? `合計が大きすぎます（${Math.ceil(total / MB)}MB。1 回 ${MAX_TOTAL_BYTES / MB}MB まで）`
    : null;
};

const entryProblem = (
  entry: UploadEntry,
  seen: ReadonlySet<string>
): string | null => {
  if (seen.has(entry.path)) {
    return "同じパスが 2 回指定されています";
  }

  return entry.size > MAX_FILE_BYTES
    ? `大きすぎます（1 ファイル ${MAX_FILE_BYTES / 1024 / 1024}MiB まで）`
    : pathProblem(entry.path);
};

/** パスと上限を確かめる。問題があれば最初の 1 件をエラーにする。 */
const validateEntries = (
  entries: readonly UploadEntry[]
): Effect.Effect<void, BundleError> => {
  const tooMany = countProblem(entries);

  if (tooMany !== null) {
    return Effect.fail(new BundleError({ message: tooMany }));
  }

  const seen = new Set<string>();

  for (const entry of entries) {
    const problem = entryProblem(entry, seen);

    if (problem !== null) {
      return Effect.fail(
        new BundleError({ message: `${entry.path}: ${problem}` })
      );
    }

    seen.add(entry.path);
  }

  return Effect.void;
};

const fsError = (message: string) => () => new BundleError({ message });

const fsCall = <A>(message: string, run: () => Promise<A>) =>
  Effect.tryPromise({ catch: fsError(message), try: run });

/** フォルダの中を指すか。中の除外対象（.env や node_modules の中）を指すものは「中」に数えない。 */
const linkTargetProblem = (root: string, target: string): string | null => {
  const relative = path.relative(root, target);

  if (
    relative === "" ||
    relative.startsWith("..") ||
    path.isAbsolute(relative)
  ) {
    return "フォルダの外へのリンク";
  }

  return relative.split(path.sep).some(isIgnoredName)
    ? "送らないファイルへのリンク"
    : null;
};

const fileEntry = (
  sitePath: string,
  absolute: string,
  size: number
): UploadEntry => ({
  load: fsCall(
    `${sitePath} を読めません`,
    async () => new Blob([await readFile(absolute)])
  ),
  path: sitePath,
  size,
});

/** 走査で見つけたもの。 */
interface Found {
  readonly entries: readonly UploadEntry[];
  readonly skipped: readonly string[];
}

const NOTHING: Found = { entries: [], skipped: [] };

const skip = (label: string): Found => ({ entries: [], skipped: [label] });

const merge = (found: readonly Found[]): Found => ({
  entries: found.flatMap((item) => item.entries),
  skipped: found.flatMap((item) => item.skipped),
});

interface Walk {
  readonly root: string;
  /** 見つけたファイルの数。上限を超えたらそこで打ち切る（ホームディレクトリ全体などを走査しない）。 */
  readonly count: Ref.Ref<number>;
}

const tooManyFiles = new BundleError({
  message: `ファイルが多すぎます（1 回 ${MAX_FILES} 個まで）。デプロイするフォルダを確かめてください`,
});

const found = (walk: Walk, entry: UploadEntry) =>
  Ref.updateAndGet(walk.count, (count) => count + 1).pipe(
    Effect.flatMap((count) =>
      count > MAX_FILES
        ? Effect.fail(tooManyFiles)
        : Effect.succeed<Found>({ entries: [entry], skipped: [] })
    )
  );

/** シンボリックリンク: フォルダの中の、送ってよいファイルを指すものだけ送る。 */
const linkEntry = (walk: Walk, sitePath: string, absolute: string) =>
  Effect.gen(function* link() {
    const target = yield* Effect.promise(
      async () => await realpath(absolute).catch(() => null)
    );

    const info =
      target === null
        ? null
        : yield* fsCall(
            `${sitePath} を読めません`,
            async () => await stat(target)
          );

    if (target === null || info === null || !info.isFile()) {
      return skip(`${sitePath}（リンク）`);
    }

    const problem = linkTargetProblem(walk.root, target);

    return problem === null
      ? yield* found(walk, fileEntry(sitePath, target, info.size))
      : skip(`${sitePath}（${problem}）`);
  });

const visit = (
  walk: Walk,
  child: Dirent,
  directory: string,
  prefix: string
): Effect.Effect<Found, BundleError> => {
  const sitePath = `${prefix}${child.name}`;
  const absolute = path.join(directory, child.name);

  if (isIgnoredName(child.name)) {
    return Effect.succeed(
      skip(child.isDirectory() ? `${sitePath}/` : sitePath)
    );
  }

  if (child.isSymbolicLink()) {
    return linkEntry(walk, sitePath, absolute);
  }

  if (child.isDirectory()) {
    // oxlint-disable-next-line typescript/no-use-before-define -- visit と walkDirectory は相互再帰
    return walkDirectory(walk, absolute, `${sitePath}/`);
  }

  if (child.isFile()) {
    return fsCall(
      `${sitePath} を読めません`,
      async () => await lstat(absolute)
    ).pipe(
      Effect.flatMap((info) =>
        found(walk, fileEntry(sitePath, absolute, info.size))
      )
    );
  }

  return Effect.succeed(NOTHING);
};

/** 1 つずつ順に走査する（同時に開くファイルを増やさず、上限を超えたらすぐ止まる）。 */
const walkDirectory = (
  walk: Walk,
  directory: string,
  prefix: string
): Effect.Effect<Found, BundleError> =>
  fsCall(
    `フォルダを読めません: ${prefix === "" ? "." : prefix}`,
    async () => await readdir(directory, { withFileTypes: true })
  ).pipe(
    Effect.map((children) =>
      children.toSorted((a, b) => (a.name < b.name ? -1 : 1))
    ),
    Effect.flatMap((children) =>
      Effect.forEach(children, (child) => visit(walk, child, directory, prefix))
    ),
    Effect.map(merge)
  );

/** プロジェクトのルート（リポジトリやパッケージ）らしいのに index.html が無い。 */
const looksLikeProjectRoot = (names: ReadonlySet<string>): boolean =>
  (names.has(".git") || names.has("package.json")) && !names.has("index.html");

export interface CollectOptions {
  /** プロジェクトのルートらしいフォルダも送る（CLI の --yes）。 */
  readonly allowProjectRoot: boolean;
}

/** フォルダの中身を集める。 */
export const collectDirectory = (
  directory: string,
  options: CollectOptions
): Effect.Effect<Bundle, BundleError> =>
  Effect.gen(function* collect() {
    const root = yield* fsCall(
      `フォルダが見つかりません: ${directory}`,
      async () => await realpath(directory)
    );

    const info = yield* fsCall(
      `フォルダを読めません: ${directory}`,
      async () => await stat(root)
    );

    if (!info.isDirectory()) {
      return yield* new BundleError({
        message: `フォルダを指定してください: ${directory}`,
      });
    }

    const top = yield* fsCall(
      `フォルダを読めません: ${directory}`,
      async () => await readdir(root)
    );

    if (!options.allowProjectRoot && looksLikeProjectRoot(new Set(top))) {
      return yield* new BundleError({
        message: `${directory} はプロジェクトのルートのようです（.git / package.json があり index.html がありません）。ソースや設定まで公開しないよう、サイトのファイルだけを入れたフォルダを指定してください（CLI ではそのまま送るなら --yes）`,
      });
    }

    const walk: Walk = { count: yield* Ref.make(0), root };
    const result = yield* walkDirectory(walk, root, "");

    yield* validateEntries(result.entries);

    return {
      entries: result.entries,
      skipped: result.skipped,
      totalBytes: result.entries.reduce((sum, entry) => sum + entry.size, 0),
    };
  });

/** 文字列で渡されたファイル群（MCP のツールから）。キーがサイト内の相対パス。 */
export const collectInline = (
  files: Readonly<Record<string, string>>
): Effect.Effect<Bundle, BundleError> =>
  Effect.gen(function* collect() {
    const entries = Object.entries(files)
      .map(([rawPath, content]): UploadEntry => {
        const blob = new Blob([content]);

        return {
          load: Effect.succeed(blob),
          path: rawPath.replace(/^(?:\.\/|\/)+/u, ""),
          size: blob.size,
        };
      })
      .toSorted((a, b) => (a.path < b.path ? -1 : 1));

    yield* validateEntries(entries);

    return {
      entries,
      skipped: [],
      totalBytes: entries.reduce((sum, entry) => sum + entry.size, 0),
    };
  });

/** 管理 API に送る multipart を組み立てる（ファイルの読み込みはここで行う）。 */
export const toFormData = (
  bundle: Bundle
): Effect.Effect<FormData, BundleError> =>
  Effect.gen(function* build() {
    const form = new FormData();

    for (const entry of bundle.entries) {
      const blob = yield* entry.load;

      form.append(entry.path, blob, path.posix.basename(entry.path));
    }

    return form;
  });

export const hasIndexHtml = (bundle: Bundle): boolean =>
  bundle.entries.some((entry) => entry.path === "index.html");
