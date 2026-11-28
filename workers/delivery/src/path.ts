/**
 * リクエストパスの解釈（デコードと経路の振り分け）。
 *
 * URL.pathname は percent-encoded のままなので、R2 キーや公開範囲の規則と
 * 突き合わせる前にセグメントごとにデコードする。デコード後に区切り文字や
 * ドット区間・制御文字が現れるものは、キーの組み立てを壊すので拒否する。
 */

const toPath = (segments: readonly string[]): string =>
  `/${segments.join("/")}`;

/** 制御文字（Unicode の Cc: NUL を含む C0・DEL・C1）。 */
const CONTROL_CHARACTER = /\p{Cc}/u;

/** 旧リビジョンのプレビュー（/rev/<n>/）。管理 API がサイト直下の rev/ を予約している。 */
const PREVIEW_DIRECTORY = "rev";

/** 配信 Worker 自身が使う経路（ログイン・ログアウト・同梱クライアント）。管理 API がサイト直下の _yoyou/ を予約している。 */
const SYSTEM_DIRECTORY = "_yoyou";

const REVISION_PATTERN = /^[1-9]\d{0,8}$/u;

const decodeSegment = (raw: string): string | null => {
  let segment: string;

  try {
    segment = decodeURIComponent(raw);
  } catch {
    return null;
  }

  if (
    segment === "" ||
    segment === "." ||
    segment === ".." ||
    segment.includes("/") ||
    CONTROL_CHARACTER.test(segment)
  ) {
    return null;
  }

  return segment;
};

/**
 * pathname をデコード済みのセグメント列にする。
 * 末尾の空セグメントはディレクトリ（index.html）を表すので残し、
 * 途中の空セグメント（"//"）や不正なエンコードは null。
 */
export const decodePathname = (pathname: string): readonly string[] | null => {
  if (!pathname.startsWith("/")) {
    return null;
  }

  const raw = pathname.slice(1).split("/");
  const last = raw.pop() ?? "";

  const segments = [
    ...raw.map(decodeSegment),
    last === "" ? "" : decodeSegment(last),
  ];

  return segments.every((segment) => segment !== null) ? segments : null;
};

/**
 * パス規則の接頭辞もリクエストと同じくデコードして比べる（アドレスバーから
 * コピーした percent-encoded の規則でも当たるように）。デコードできなければそのまま。
 */
export const decodePathPrefix = (prefix: string): string => {
  const segments = decodePathname(prefix);

  return segments === null ? prefix : toPath(segments);
};

export type Route =
  /** 現行リビジョンのファイル。path はデコード済みで "/" 始まり。 */
  | { readonly kind: "current"; readonly path: string }
  /** /rev/<n>/ 以下。path はリビジョン内のパス。 */
  | {
      readonly kind: "preview";
      readonly revision: number;
      readonly path: string;
    }
  /** /rev/<n> → /rev/<n>/ のように、末尾スラッシュを補うリダイレクト。 */
  | { readonly kind: "redirect"; readonly location: string }
  /** /_yoyou/login（ログインの入口。state を Cookie に置き、管理ホストの /auth/site へ送る）。 */
  | { readonly kind: "login" }
  /** /_yoyou/auth（管理ホストから認可コードを受け取り、検証・消費してセッション Cookie を発行する）。 */
  | { readonly kind: "auth" }
  /** /_yoyou/logout（このホストの Cookie を消して Access からもログアウトする）。 */
  | { readonly kind: "logout" }
  /** /_yoyou/client.js（同梱クライアント。どのサイトでも同じ中身）。 */
  | { readonly kind: "client" }
  /** /_yoyou/join/<token>（招待リンクの参加。token は形を確かめる前の生の値）。 */
  | { readonly kind: "join"; readonly token: string };

const parsePreview = (rest: readonly string[]): Route | null => {
  const [revision, ...inner] = rest;

  if (revision === undefined || !REVISION_PATTERN.test(revision)) {
    return null;
  }

  if (inner.length === 0) {
    return { kind: "redirect", location: `/${PREVIEW_DIRECTORY}/${revision}/` };
  }

  return { kind: "preview", path: toPath(inner), revision: Number(revision) };
};

const SYSTEM_ROUTES: ReadonlyMap<string, Route> = new Map([
  ["auth", { kind: "auth" }],
  ["client.js", { kind: "client" }],
  ["login", { kind: "login" }],
  ["logout", { kind: "logout" }],
]);

/** /_yoyou/join/<token> の join。 */
const JOIN_SEGMENT = "join";

const parseSystem = (rest: readonly string[]): Route | null => {
  const [name, token, ...extra] = rest;

  if (name === JOIN_SEGMENT && token !== undefined && extra.length === 0) {
    return token === "" ? null : { kind: "join", token };
  }

  return rest.length === 1 ? (SYSTEM_ROUTES.get(name ?? "") ?? null) : null;
};

/**
 * pathname を経路に振り分ける。デコードできないもの、予約済みディレクトリの
 * 未定義の経路は null（404）。サイト直下の "rev" や "_yoyou" という名前の
 * ファイル（子を持たない）は通常のファイルとして扱う。
 */
export const parseRoute = (pathname: string): Route | null => {
  const segments = decodePathname(pathname);

  if (segments === null) {
    return null;
  }

  const [top, ...rest] = segments;

  if (rest.length > 0 && top === PREVIEW_DIRECTORY) {
    return parsePreview(rest);
  }

  if (rest.length > 0 && top === SYSTEM_DIRECTORY) {
    return parseSystem(rest);
  }

  return { kind: "current", path: toPath(segments) };
};

/** ディレクトリ（末尾 "/"）は index.html を補って、実際に返すファイルのパスにする。 */
export const resolveFilePath = (path: string): string =>
  path.endsWith("/") ? `${path}index.html` : path;

/** サイト・サイトの代（incarnation）・リビジョン・ファイルパス（"/" 始まり）から R2 のキーを作る。 */
export const objectKey = (
  site: string,
  incarnation: string,
  revision: number,
  filePath: string
): string =>
  `sites/${site}/${encodeURIComponent(incarnation)}/revisions/${revision}${filePath}`;

/** 移行前（revisions.incarnation が NULL）のリビジョンにだけ使う旧 R2 キー。 */
export const legacyObjectKey = (
  site: string,
  revision: number,
  filePath: string
): string => `sites/${site}/revisions/${revision}${filePath}`;

export const LOGIN_PATH = `/${SYSTEM_DIRECTORY}/login`;

/** 招待リンクの参加の経路（管理 API が発行する URL は <サイト>/_yoyou/join/<token>）。 */
export const joinPath = (token: string): string =>
  `/${SYSTEM_DIRECTORY}/${JOIN_SEGMENT}/${token}`;

/**
 * ログイン後に戻る先。同じオリジンの URL だけを許し（オープンリダイレクト防止）、
 * それ以外はサイトのトップに倒す。Location には絶対 URL を返す: 正規化後のパスが
 * "//evil.example" のようになっても、相対参照として別ホストに解釈されない。
 */
export const safeNextUrl = (next: string | null, origin: string): string => {
  const fallback = `${origin}/`;

  if (next === null || !next.startsWith("/")) {
    return fallback;
  }

  try {
    const target = new URL(next, origin);

    return target.origin === origin ? target.href : fallback;
  } catch {
    return fallback;
  }
};
