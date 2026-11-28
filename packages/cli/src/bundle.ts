/**
 * デプロイするファイルを集めて、管理 API の multipart（フィールド名 = サイト内の相対パス）にする。
 *
 * 「フォルダを投げる」体験を崩さないよう、ビルドも設定ファイルも要求しない。
 * その代わり、公開してはいけないものを既定で送らない:
 * ドットで始まるファイル・ディレクトリ（.git、.env など。.well-known だけは送る）と node_modules。
 * シンボリックリンクはフォルダの中を指すファイルだけをたどる（外のファイルを送らない）。
 *
 * 走査・検証・読み込みはすべてディレクトリハンドル起点かつ O_NOFOLLOW で行い、
 * 同じ FileHandle から上限監視しながら不変の Blob へ即座に読み切る（後追い readFile や
 * 途中のシンボリックリンク差し替えによる外部ファイル流出・上限迂回を防ぐ）。
 *
 * パスの規則と上限はサーバー（workers/api/src/snapshot.ts）と揃え、送る前に分かるものは手元で断る。
 */
import type { Dirent } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";

import { Data, Effect, Ref } from "effect";

import {
  errnoOf,
  lstatChild,
  openChildDir,
  openChildFileNoFollow,
  openDirBeneath,
  openRootDir,
  readBoundedFile,
  readChildLink,
  readDirEntries,
  relativeSegmentsBeneath,
} from "./safe-fs.ts";
import type { BoundedReadResult, DirHandle } from "./safe-fs.ts";

export class BundleError extends Data.TaggedError("BundleError")<{
  readonly message: string;
}> {}

/** サーバーと同じ上限（docs/API.md の「デプロイ」）。 */
export const MAX_FILES = 900;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_PATH_LENGTH = 512;
const MAX_SYMLINK_HOPS = 40;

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
  readonly blob: Blob;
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

const fileTooLargeError = (sitePath: string) =>
  new BundleError({
    message: `${sitePath}: 大きすぎます（1 ファイル ${MAX_FILE_BYTES / 1024 / 1024}MiB まで）`,
  });

const totalTooLargeError = (total: number) =>
  new BundleError({
    message: `合計が大きすぎます（${Math.ceil(total / MB)}MB。1 回 ${MAX_TOTAL_BYTES / MB}MB まで）`,
  });

const countProblem = (entries: readonly UploadEntry[]): string | null => {
  if (entries.length === 0) {
    return "デプロイするファイルがありません";
  }

  if (entries.length > MAX_FILES) {
    return `ファイルが多すぎます（${entries.length} 個。1 回 ${MAX_FILES} 個まで）`;
  }

  const total = entries.reduce((sum, entry) => sum + entry.blob.size, 0);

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

  return entry.blob.size > MAX_FILE_BYTES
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

const fsCall = <A>(message: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    catch: () => new BundleError({ message }),
    try: run,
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
  /** ユーザーが指定したルートの絶対パス（OS の親リンク解決前との照合用）。 */
  readonly inputRoot: string;
  readonly rootDir: DirHandle;
  /** 見つけたファイルの数。上限を超えたらそこで打ち切る（ホームディレクトリ全体などを走査しない）。 */
  readonly count: Ref.Ref<number>;
  /** これまでに読み込んだ実バイト数の合計。 */
  readonly totalBytes: Ref.Ref<number>;
}

const tooManyFiles = new BundleError({
  message: `ファイルが多すぎます（1 回 ${MAX_FILES} 個まで）。デプロイするフォルダを確かめてください`,
});

const reserveSlot = (
  walk: Walk,
  sitePath: string
): Effect.Effect<void, BundleError> => {
  const problem = pathProblem(sitePath);

  if (problem !== null) {
    return Effect.fail(new BundleError({ message: `${sitePath}: ${problem}` }));
  }

  return Ref.updateAndGet(walk.count, (value) => value + 1).pipe(
    Effect.flatMap((count) =>
      count > MAX_FILES ? Effect.fail(tooManyFiles) : Effect.void
    )
  );
};

const commitCapture = (
  walk: Walk,
  sitePath: string,
  result: BoundedReadResult,
  currentTotal: number
): Effect.Effect<UploadEntry | null, BundleError> => {
  if (result.kind === "not-file") {
    return Effect.succeed(null);
  }

  if (result.kind === "file-too-large") {
    return Effect.fail(fileTooLargeError(sitePath));
  }

  if (result.kind === "total-too-large") {
    return Effect.fail(totalTooLargeError(currentTotal + result.size));
  }

  return Ref.update(walk.totalBytes, (value) => value + result.size).pipe(
    Effect.as<UploadEntry>({
      blob: result.blob,
      path: sitePath,
      size: result.size,
    })
  );
};

/** 開いた FileHandle を fstat 検証＋上限監視つきで読み切り、必ず閉じる。 */
const captureHandle = (
  walk: Walk,
  sitePath: string,
  handle: FileHandle
): Effect.Effect<UploadEntry | null, BundleError> =>
  Effect.gen(function* capture() {
    const currentTotal = yield* Ref.get(walk.totalBytes);
    const remainingTotalBytes = Math.max(0, MAX_TOTAL_BYTES - currentTotal);

    const result = yield* fsCall(
      `${sitePath} を読めません`,
      async () =>
        await readBoundedFile(handle, {
          maxFileBytes: MAX_FILE_BYTES,
          remainingTotalBytes,
        })
    );

    return yield* commitCapture(walk, sitePath, result, currentTotal);
  }).pipe(
    Effect.ensuring(
      Effect.promise(async () => {
        await handle.close().catch(() => {
          // close 時のエラーは無視する。
        });
      })
    )
  );

type LinkResolution =
  | { readonly kind: "file"; readonly handle: FileHandle }
  | { readonly kind: "outside" }
  | { readonly kind: "ignored" }
  | { readonly kind: "not-file" };

const splitLinkSegments = (target: string): string[] =>
  target.split(/[\\/]/u).filter((segment) => segment !== "");

const absoluteLinkSegments = (
  walk: Walk,
  target: string
): readonly string[] | null =>
  relativeSegmentsBeneath(walk.rootDir.realPath, target) ??
  relativeSegmentsBeneath(walk.inputRoot, target);

interface LinkState {
  readonly stack: DirHandle[];
  readonly owned: DirHandle[];
  readonly queue: string[];
  hops: number;
}

const applyLinkTarget = (
  walk: Walk,
  state: LinkState,
  target: string
): "ok" | "outside" | "too-deep" => {
  state.hops += 1;

  if (state.hops > MAX_SYMLINK_HOPS) {
    return "too-deep";
  }

  if (path.isAbsolute(target)) {
    const segments = absoluteLinkSegments(walk, target);

    if (segments === null) {
      return "outside";
    }

    state.stack.length = 1;
    state.queue.unshift(...segments);

    return "ok";
  }

  state.queue.unshift(...splitLinkSegments(target));

  return "ok";
};

const appliedToResolution = (
  applied: "ok" | "outside" | "too-deep"
): LinkResolution | "continue" => {
  if (applied === "ok") {
    return "continue";
  }

  return applied === "outside" ? { kind: "outside" } : { kind: "not-file" };
};

const followNestedLink = async (
  walk: Walk,
  state: LinkState,
  top: DirHandle,
  segment: string,
  error: Error
): Promise<LinkResolution | "continue"> => {
  if (errnoOf(error) !== "ELOOP") {
    return { kind: "not-file" };
  }

  const nested = await readChildLink(top, segment);

  return appliedToResolution(applyLinkTarget(walk, state, nested));
};

const stepIntermediateSegment = async (
  walk: Walk,
  state: LinkState,
  top: DirHandle,
  segment: string
): Promise<LinkResolution | "continue"> => {
  try {
    const child = await openChildDir(top, segment);

    state.owned.push(child);
    state.stack.push(child);

    return "continue";
  } catch (error) {
    return error instanceof Error
      ? await followNestedLink(walk, state, top, segment, error)
      : { kind: "not-file" };
  }
};

const stepFinalSegment = async (
  walk: Walk,
  state: LinkState,
  top: DirHandle,
  segment: string
): Promise<LinkResolution | "continue"> => {
  try {
    const handle = await openChildFileNoFollow(top, segment);

    return { handle, kind: "file" };
  } catch (error) {
    return error instanceof Error
      ? await followNestedLink(walk, state, top, segment, error)
      : { kind: "not-file" };
  }
};

const stepLinkSegment = async (
  walk: Walk,
  state: LinkState,
  segment: string
): Promise<LinkResolution | "continue"> => {
  if (segment === ".") {
    return "continue";
  }

  if (segment === "..") {
    if (state.stack.length === 1) {
      return { kind: "outside" };
    }

    state.stack.pop();

    return "continue";
  }

  if (isIgnoredName(segment)) {
    return { kind: "ignored" };
  }

  const top = state.stack.at(-1);

  if (top === undefined) {
    return { kind: "outside" };
  }

  return state.queue.length > 0
    ? await stepIntermediateSegment(walk, state, top, segment)
    : await stepFinalSegment(walk, state, top, segment);
};

const drainLinkQueue = async (
  walk: Walk,
  state: LinkState
): Promise<LinkResolution> => {
  while (state.queue.length > 0) {
    const segment = state.queue.shift();

    if (segment === undefined) {
      break;
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- 親から子へ順に記述子相対でたどる必要がある
    const outcome = await stepLinkSegment(walk, state, segment);

    if (outcome !== "continue") {
      return outcome;
    }
  }

  return { kind: "not-file" };
};

/**
 * シンボリックリンクを rootDir の内側に限って記述子相対で解決し、
 * 最終対象を O_NOFOLLOW で開いた FileHandle として返す。
 */
const resolveLinkInsideRoot = async (
  walk: Walk,
  ancestors: readonly DirHandle[],
  childName: string
): Promise<LinkResolution> => {
  const currentDir = ancestors.at(-1);

  if (currentDir === undefined) {
    return { kind: "not-file" };
  }

  const state: LinkState = {
    hops: 0,
    owned: [],
    queue: [],
    stack: [...ancestors],
  };

  try {
    const initial = await readChildLink(currentDir, childName);
    const applied = appliedToResolution(applyLinkTarget(walk, state, initial));

    return applied === "continue" ? await drainLinkQueue(walk, state) : applied;
  } catch {
    return { kind: "not-file" };
  } finally {
    await Promise.all(
      state.owned.map(async (dir) => {
        await dir.close().catch(() => {
          // close 時のエラーは無視する。
        });
      })
    );
  }
};

/** シンボリックリンク: フォルダの中の、送ってよいファイルを指すものだけ読み込んで送る。 */
const linkEntry = (
  walk: Walk,
  ancestors: readonly DirHandle[],
  sitePath: string,
  childName: string
): Effect.Effect<Found, BundleError> =>
  Effect.gen(function* link() {
    const resolved = yield* Effect.promise(
      async () => await resolveLinkInsideRoot(walk, ancestors, childName)
    );

    if (resolved.kind === "outside") {
      return skip(`${sitePath}（フォルダの外へのリンク）`);
    }

    if (resolved.kind === "ignored") {
      return skip(`${sitePath}（送らないファイルへのリンク）`);
    }

    if (resolved.kind === "not-file") {
      return skip(`${sitePath}（リンク）`);
    }

    const entry = yield* captureHandle(walk, sitePath, resolved.handle);

    if (entry === null) {
      return skip(`${sitePath}（リンク）`);
    }

    yield* reserveSlot(walk, sitePath);

    return { entries: [entry], skipped: [] };
  });

const readRegularEntry = (
  walk: Walk,
  currentDir: DirHandle,
  sitePath: string,
  childName: string
): Effect.Effect<Found, BundleError> =>
  Effect.gen(function* readRegular() {
    yield* reserveSlot(walk, sitePath);

    const handle = yield* Effect.tryPromise({
      catch: (error) => {
        const code = error instanceof Error ? errnoOf(error) : null;

        return new BundleError({
          message:
            code === "ELOOP"
              ? `${sitePath} が走査中にシンボリックリンクへ差し替えられました`
              : `${sitePath} を読めません`,
        });
      },
      try: async () => await openChildFileNoFollow(currentDir, childName),
    });

    const entry = yield* captureHandle(walk, sitePath, handle);

    if (entry === null) {
      return yield* new BundleError({
        message: `${sitePath} は通常ファイルではありません`,
      });
    }

    return { entries: [entry], skipped: [] };
  });

const visitDirectory = (
  walk: Walk,
  ancestors: readonly DirHandle[],
  currentDir: DirHandle,
  sitePath: string,
  childName: string
): Effect.Effect<Found, BundleError> =>
  Effect.acquireUseRelease(
    fsCall(
      `フォルダを読めません: ${sitePath}/`,
      async () => await openChildDir(currentDir, childName)
    ),
    (subDir) =>
      // oxlint-disable-next-line typescript/no-use-before-define -- visitDirectory と walkDirectory は相互再帰
      walkDirectory(walk, [...ancestors, subDir], `${sitePath}/`),
    (subDir) =>
      Effect.promise(async () => {
        await subDir.close().catch(() => {
          // close 時のエラーは無視する。
        });
      })
  );

const visitUnknownEntry = (
  walk: Walk,
  ancestors: readonly DirHandle[],
  currentDir: DirHandle,
  sitePath: string,
  childName: string
): Effect.Effect<Found, BundleError> =>
  fsCall(
    `${sitePath} を読めません`,
    async () => await lstatChild(currentDir, childName)
  ).pipe(
    Effect.flatMap((info) => {
      if (info.isSymbolicLink()) {
        return linkEntry(walk, ancestors, sitePath, childName);
      }

      if (info.isDirectory()) {
        return visitDirectory(walk, ancestors, currentDir, sitePath, childName);
      }

      if (info.isFile()) {
        return readRegularEntry(walk, currentDir, sitePath, childName);
      }

      return Effect.succeed(NOTHING);
    })
  );

const visit = (
  walk: Walk,
  ancestors: readonly DirHandle[],
  currentDir: DirHandle,
  child: Dirent,
  prefix: string
): Effect.Effect<Found, BundleError> => {
  const sitePath = `${prefix}${child.name}`;

  if (isIgnoredName(child.name)) {
    return Effect.succeed(
      skip(child.isDirectory() ? `${sitePath}/` : sitePath)
    );
  }

  if (child.isSymbolicLink()) {
    return linkEntry(walk, ancestors, sitePath, child.name);
  }

  if (child.isDirectory()) {
    return visitDirectory(walk, ancestors, currentDir, sitePath, child.name);
  }

  if (child.isFile()) {
    return readRegularEntry(walk, currentDir, sitePath, child.name);
  }

  return visitUnknownEntry(walk, ancestors, currentDir, sitePath, child.name);
};

const walkEntries = (
  walk: Walk,
  ancestors: readonly DirHandle[],
  currentDir: DirHandle,
  children: readonly Dirent[],
  prefix: string
): Effect.Effect<Found, BundleError> =>
  Effect.forEach(
    children.toSorted((a, b) => (a.name < b.name ? -1 : 1)),
    (child) => visit(walk, ancestors, currentDir, child, prefix)
  ).pipe(Effect.map(merge));

/** 1 つずつ順に走査する（同時に開くファイルを増やさず、上限を超えたらすぐ止まる）。 */
const walkDirectory = (
  walk: Walk,
  ancestors: readonly DirHandle[],
  prefix: string
): Effect.Effect<Found, BundleError> => {
  const currentDir = ancestors.at(-1);

  if (currentDir === undefined) {
    return Effect.succeed(NOTHING);
  }

  return fsCall(
    `フォルダを読めません: ${prefix === "" ? "." : prefix}`,
    async () => await readDirEntries(currentDir)
  ).pipe(
    Effect.flatMap((children) =>
      walkEntries(walk, ancestors, currentDir, children, prefix)
    )
  );
};

/** プロジェクトのルート（リポジトリやパッケージ）らしいのに index.html が無い。 */
const looksLikeProjectRoot = (names: ReadonlySet<string>): boolean =>
  (names.has(".git") || names.has("package.json")) && !names.has("index.html");

export interface CollectOptions {
  /** プロジェクトのルートらしいフォルダも送る（CLI の --yes）。 */
  readonly allowProjectRoot: boolean;
  /**
   * 指定すると、対象フォルダをこのワークスペースの中に限る（MCP の deploy 用）。
   * ワークスペースのハンドルを開いたうえで記述子相対に対象ディレクトリまでたどり、
   * そのハンドルからそのまま収集する（検証と収集の間でパス文字列を再解決しない）。
   */
  readonly workspace?: string;
}

const outsideWorkspaceError = (workspace: string) =>
  new BundleError({
    message: `directory はプロジェクト（${workspace}）の中のフォルダにしてください。外のファイルを公開したいときは、プロジェクトの中にコピーしてからデプロイします`,
  });

const openContainedRoot = (
  workspace: string,
  directory: string
): Effect.Effect<DirHandle, BundleError> =>
  Effect.promise(async () => await openDirBeneath(workspace, directory)).pipe(
    Effect.flatMap((result) => {
      if (result.kind === "ok") {
        return Effect.succeed(result.dir);
      }

      if (result.kind === "outside") {
        return Effect.fail(outsideWorkspaceError(workspace));
      }

      if (result.kind === "not-directory") {
        return Effect.fail(
          new BundleError({
            message: `フォルダを指定してください: ${directory}`,
          })
        );
      }

      return Effect.fail(
        new BundleError({
          message:
            result.kind === "not-found"
              ? `フォルダが見つかりません: ${directory}`
              : `フォルダを読めません: ${directory}`,
        })
      );
    })
  );

const openTargetRoot = (
  directory: string,
  workspace?: string
): Effect.Effect<DirHandle, BundleError> => {
  if (workspace !== undefined) {
    return openContainedRoot(workspace, directory);
  }

  return Effect.tryPromise({
    catch: (error) => {
      const code = error instanceof Error ? errnoOf(error) : null;

      if (code === "ENOTDIR") {
        return new BundleError({
          message: `フォルダを指定してください: ${directory}`,
        });
      }

      return new BundleError({
        message:
          code === "ENOENT"
            ? `フォルダが見つかりません: ${directory}`
            : `フォルダを読めません: ${directory}`,
      });
    },
    try: async () => await openRootDir(directory),
  });
};

const collectFromRootDir = (
  rootDir: DirHandle,
  directory: string,
  options: CollectOptions
): Effect.Effect<Bundle, BundleError> =>
  Effect.gen(function* collect() {
    const top = yield* fsCall(
      `フォルダを読めません: ${directory}`,
      async () => await readDirEntries(rootDir)
    );

    if (
      !options.allowProjectRoot &&
      looksLikeProjectRoot(new Set(top.map((entry) => entry.name)))
    ) {
      return yield* new BundleError({
        message: `${directory} はプロジェクトのルートのようです（.git / package.json があり index.html がありません）。ソースや設定まで公開しないよう、サイトのファイルだけを入れたフォルダを指定してください（CLI ではそのまま送るなら --yes）`,
      });
    }

    const walk: Walk = {
      count: yield* Ref.make(0),
      inputRoot:
        options.workspace === undefined
          ? path.resolve(directory)
          : rootDir.realPath,
      rootDir,
      totalBytes: yield* Ref.make(0),
    };

    const result = yield* walkEntries(walk, [rootDir], rootDir, top, "");

    yield* validateEntries(result.entries);

    return {
      entries: result.entries,
      skipped: result.skipped,
      totalBytes: result.entries.reduce(
        (sum, entry) => sum + entry.blob.size,
        0
      ),
    };
  });

/** フォルダの中身を集める。 */
export const collectDirectory = (
  directory: string,
  options: CollectOptions
): Effect.Effect<Bundle, BundleError> =>
  Effect.acquireUseRelease(
    openTargetRoot(directory, options.workspace),
    (rootDir) => collectFromRootDir(rootDir, directory, options),
    (rootDir) =>
      Effect.promise(async () => {
        await rootDir.close().catch(() => {
          // close 時のエラーは無視する。
        });
      })
  );

/** 文字列で渡されたファイル群（MCP のツールから）。キーがサイト内の相対パス。 */
export const collectInline = (
  files: Readonly<Record<string, string>>
): Effect.Effect<Bundle, BundleError> =>
  Effect.gen(function* collect() {
    const entries = Object.entries(files)
      .map(([rawPath, content]): UploadEntry => {
        const blob = new Blob([content]);

        return {
          blob,
          path: rawPath.replace(/^(?:\.\/|\/)+/u, ""),
          size: blob.size,
        };
      })
      .toSorted((a, b) => (a.path < b.path ? -1 : 1));

    yield* validateEntries(entries);

    return {
      entries,
      skipped: [],
      totalBytes: entries.reduce((sum, entry) => sum + entry.blob.size, 0),
    };
  });

/** 管理 API に送る multipart を組み立てる（ファイルの中身は収集時に固定済み）。 */
export const toFormData = (
  bundle: Bundle
): Effect.Effect<FormData, BundleError> =>
  Effect.sync(() => {
    const form = new FormData();

    for (const entry of bundle.entries) {
      form.append(entry.path, entry.blob, path.posix.basename(entry.path));
    }

    return form;
  });

export const hasIndexHtml = (bundle: Bundle): boolean =>
  bundle.entries.some((entry) => entry.path === "index.html");
