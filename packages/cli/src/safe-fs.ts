/**
 * シンボリックリンク差し替え（TOCTOU）を防ぐためのディレクトリハンドル起点のファイル操作。
 *
 * - Linux では開いたディレクトリ記述子に紐づく `/proc/self/fd/<fd>/<name>` 経由で子を開くことで、
 *   親ディレクトリの差し替えや rename に影響されない記述子相対（openat 相当）の走査を行う
 * - 非 Linux 環境でも `O_DIRECTORY | O_NOFOLLOW` と `(dev, ino)`・`realpath` の再検証で同一性を守る
 * - ファイルの読み込みは `O_NOFOLLOW | O_NONBLOCK` で開いた単一の `FileHandle` から `fstat` 検証し、
 *   上限バイト数を監視しながら即座に読み切る（パス文字列での後追い readFile を行わない）
 */
import { constants } from "node:fs";
import type { Dirent, Stats } from "node:fs";
import {
  lstat,
  open,
  readdir,
  readlink,
  realpath,
  stat,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";

import { Schema } from "effect";

const ErrnoException = Schema.Struct({ code: Schema.String });

export const errnoOf = (error: Error): string | null =>
  Schema.is(ErrnoException)(error) ? error.code : null;

const combineFlags = (...flags: readonly number[]): number =>
  // oxlint-disable-next-line eslint/no-bitwise -- POSIX open(2) フラグの合成
  flags.reduce((acc, flag) => acc | flag, 0);

const DIR_OPEN_FLAGS = combineFlags(
  constants.O_RDONLY,
  constants.O_DIRECTORY,
  constants.O_NOFOLLOW
);

const FILE_OPEN_FLAGS = combineFlags(
  constants.O_RDONLY,
  constants.O_NOFOLLOW,
  constants.O_NONBLOCK
);

const READ_CHUNK_BYTES = 64 * 1024;

export interface DirHandle {
  readonly close: () => Promise<void>;
  readonly dev: number;
  readonly fd: number;
  readonly ino: number;
  readonly realPath: string;
  readonly useProcFd: boolean;
}

const makeErrnoError = (code: string, message: string): Error =>
  Object.assign(new Error(message), { code });

const assertChildName = (name: string): void => {
  if (
    name === "" ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0")
  ) {
    throw makeErrnoError("EINVAL", `invalid child entry name: ${name}`);
  }
};

const supportsProcFd = async (
  fd: number,
  dev: number,
  ino: number
): Promise<boolean> => {
  if (process.platform !== "linux") {
    return false;
  }

  try {
    const info = await stat(`/proc/self/fd/${fd}`);

    return info.isDirectory() && info.dev === dev && info.ino === ino;
  } catch {
    return false;
  }
};

const verifyDirIdentity = async (dir: DirHandle): Promise<void> => {
  if (dir.useProcFd) {
    return;
  }

  const [linkInfo, resolved] = await Promise.all([
    lstat(dir.realPath),
    realpath(dir.realPath),
  ]);

  if (
    linkInfo.isSymbolicLink() ||
    !linkInfo.isDirectory() ||
    linkInfo.dev !== dir.dev ||
    linkInfo.ino !== dir.ino ||
    resolved !== dir.realPath
  ) {
    throw makeErrnoError(
      "ELOOP",
      `directory changed during traversal: ${dir.realPath}`
    );
  }
};

const childPath = async (dir: DirHandle, name: string): Promise<string> => {
  assertChildName(name);

  if (dir.useProcFd) {
    return `/proc/self/fd/${dir.fd}/${name}`;
  }

  await verifyDirIdentity(dir);

  return path.join(dir.realPath, name);
};

/** 基準ディレクトリを実体パスに解決してハンドルで固定する。ディレクトリでなければ ENOTDIR。 */
export const openRootDir = async (directory: string): Promise<DirHandle> => {
  const resolved = await realpath(directory);
  const handle = await open(resolved, DIR_OPEN_FLAGS);

  try {
    const info = await handle.stat();

    if (!info.isDirectory()) {
      throw makeErrnoError("ENOTDIR", `not a directory: ${directory}`);
    }

    const useProcFd = await supportsProcFd(handle.fd, info.dev, info.ino);

    return {
      close: async () => {
        await handle.close();
      },
      dev: info.dev,
      fd: handle.fd,
      ino: info.ino,
      realPath: resolved,
      useProcFd,
    };
  } catch (error) {
    await handle.close();

    throw error;
  }
};

/** 開いているディレクトリハンドルから直接エントリ一覧を読む。 */
export const readDirEntries = async (dir: DirHandle): Promise<Dirent[]> => {
  if (dir.useProcFd) {
    return await readdir(`/proc/self/fd/${dir.fd}`, { withFileTypes: true });
  }

  await verifyDirIdentity(dir);

  return await readdir(dir.realPath, { withFileTypes: true });
};

/** 親ディレクトリハンドル直下の子ディレクトリをシンボリックリンクを辿らずに開く。 */
export const openChildDir = async (
  parent: DirHandle,
  name: string
): Promise<DirHandle> => {
  const target = await childPath(parent, name);
  const handle = await open(target, DIR_OPEN_FLAGS);

  try {
    const info = await handle.stat();

    if (!info.isDirectory()) {
      throw makeErrnoError("ENOTDIR", `not a directory: ${name}`);
    }

    return {
      close: async () => {
        await handle.close();
      },
      dev: info.dev,
      fd: handle.fd,
      ino: info.ino,
      realPath: path.join(parent.realPath, name),
      useProcFd: parent.useProcFd,
    };
  } catch (error) {
    await handle.close();

    throw error;
  }
};

/** 親ディレクトリハンドル直下のファイルをシンボリックリンクを辿らずに開く。 */
export const openChildFileNoFollow = async (
  parent: DirHandle,
  name: string
): Promise<FileHandle> => {
  const target = await childPath(parent, name);

  return await open(target, FILE_OPEN_FLAGS);
};

/** 親ディレクトリハンドル直下のシンボリックリンク先文字列を読む。 */
export const readChildLink = async (
  parent: DirHandle,
  name: string
): Promise<string> => await readlink(await childPath(parent, name));

/** 親ディレクトリハンドル直下のエントリ種別をシンボリックリンクを辿らずに調べる。 */
export const lstatChild = async (
  parent: DirHandle,
  name: string
): Promise<Stats> => await lstat(await childPath(parent, name));

export type BoundedReadResult =
  | { readonly kind: "ok"; readonly blob: Blob; readonly size: number }
  | { readonly kind: "not-file" }
  | { readonly kind: "file-too-large" }
  | { readonly kind: "total-too-large"; readonly size: number };

const checkLimitBeforeRead = (
  size: number,
  limits: {
    readonly maxFileBytes: number;
    readonly remainingTotalBytes: number;
  }
): BoundedReadResult | null => {
  if (size > limits.maxFileBytes) {
    return { kind: "file-too-large" };
  }

  if (size > limits.remainingTotalBytes) {
    return { kind: "total-too-large", size };
  }

  return null;
};

const readChunks = async (
  handle: FileHandle,
  limits: {
    readonly maxFileBytes: number;
    readonly remainingTotalBytes: number;
  }
): Promise<BoundedReadResult> => {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let total = 0;

  while (true) {
    const buffer = new Uint8Array(new ArrayBuffer(READ_CHUNK_BYTES));
    // oxlint-disable-next-line eslint/no-await-in-loop -- 単一の FileHandle から順にチャンクを読む
    const { bytesRead } = await handle.read(buffer, 0, READ_CHUNK_BYTES, null);

    if (bytesRead === 0) {
      const blob = new Blob(chunks);

      return { blob, kind: "ok", size: blob.size };
    }

    total += bytesRead;

    const exceeded = checkLimitBeforeRead(total, limits);

    if (exceeded !== null) {
      return exceeded;
    }

    chunks.push(
      bytesRead === READ_CHUNK_BYTES ? buffer : buffer.slice(0, bytesRead)
    );
  }
};

/**
 * 開いた FileHandle を fstat で通常ファイルと確認した上で、同じハンドルから上限バイト数まで読み切る。
 * 読み込み中にファイルが肥大化しても上限を超えた時点で即座に打ち切る。
 */
export const readBoundedFile = async (
  handle: FileHandle,
  limits: {
    readonly maxFileBytes: number;
    readonly remainingTotalBytes: number;
  }
): Promise<BoundedReadResult> => {
  const info = await handle.stat();

  if (!info.isFile()) {
    return { kind: "not-file" };
  }

  return (
    checkLimitBeforeRead(info.size, limits) ??
    (await readChunks(handle, limits))
  );
};

/** 絶対パスが指定した基準ディレクトリ配下なら相対セグメント列を返す。外または一致そのものなら null。 */
export const relativeSegmentsBeneath = (
  base: string,
  target: string
): readonly string[] | null => {
  const relative = path.relative(base, target);

  if (
    relative === "" ||
    relative.startsWith("..") ||
    path.isAbsolute(relative)
  ) {
    return null;
  }

  return relative.split(path.sep).filter((segment) => segment !== "");
};
