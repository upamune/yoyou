/** File uploads（サイトごとのファイル置き場）。 */
import { withQuery } from "./transport.ts";
import type { Transport } from "./transport.ts";
import { segment } from "./util.ts";

export interface FileInfo {
  readonly id: string;
  readonly name: string;
  readonly contentType: string;
  readonly size: number;
  readonly createdAt: string;
  /** そのまま `<img src>` などに使える URL（同一オリジン）。 */
  readonly url: string;
}

export interface FileList {
  readonly files: readonly FileInfo[];
  readonly hasMore: boolean;
}

export interface Files {
  /** 1 ファイルをアップロードする。name を省くと File の名前（Blob なら "blob"）。 */
  readonly upload: (
    file: Blob,
    options?: { readonly name?: string }
  ) => Promise<FileInfo>;
  /** 新しい順。 */
  readonly list: (options?: {
    readonly limit?: number;
    readonly offset?: number;
  }) => Promise<FileList>;
  /** 本体の URL（アップロードの応答の url と同じ）。 */
  readonly url: (id: string) => string;
  /** 無ければ YoyouError（404）。 */
  readonly delete: (
    id: string
  ) => Promise<{ readonly deleted: true; readonly id: string }>;
}

const filePath = (id: string) => `/files/${segment(id)}`;

const formOf = (file: Blob, name: string | undefined): FormData => {
  const form = new FormData();

  if (name === undefined) {
    form.append("file", file);
  } else {
    form.append("file", file, name);
  }

  return form;
};

export const createFiles = (transport: Transport): Files => ({
  delete: async (id) =>
    await transport.json(filePath(id), { method: "DELETE" }),
  list: async (options = {}) =>
    await transport.json(withQuery("/files", { ...options })),
  upload: async (file, options = {}) =>
    await transport.json("/files", {
      body: formOf(file, options.name),
      method: "POST",
    }),
  url: (id) => transport.url(filePath(id)),
});
