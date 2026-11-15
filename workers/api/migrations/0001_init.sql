-- yoyou 管理 API の初期スキーマ（SPEC 3: リビジョン管理・トークン・監査ログ・公開範囲と招待）。
-- 適用: wrangler d1 migrations apply <DB 名> [--local|--remote]
-- 時刻はすべて ISO 8601（UTC）の文字列で持つ。

-- サイト。name はサブドメインのラベル（<name>.<BASE_DOMAIN>）。
-- current_revision が現行ポインタの正。配信 Worker 向けには R2 の
-- sites/<name>/current.json に同じ値を書き出す。
CREATE TABLE sites (
  name TEXT PRIMARY KEY NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private'
    CHECK (visibility IN ('public', 'invited', 'private')),
  owner_email TEXT,
  current_revision INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- デプロイごとの不変スナップショット。ファイル本体は R2 の
-- sites/<site>/revisions/<number>/ 以下に置き、作成後は上書きしない。
-- uploading → ready（切替可能）/ failed（切替不可）と遷移する。
CREATE TABLE revisions (
  site TEXT NOT NULL REFERENCES sites (name) ON DELETE CASCADE,
  number INTEGER NOT NULL CHECK (number > 0),
  status TEXT NOT NULL CHECK (status IN ('uploading', 'ready', 'failed')),
  file_count INTEGER NOT NULL DEFAULT 0,
  total_bytes INTEGER NOT NULL DEFAULT 0,
  token_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (site, number)
);

-- パス単位の公開範囲の上書き。最長一致の path_prefix を採用し、
-- 一致しなければ sites.visibility を使う（判定は配信 Worker 側）。
CREATE TABLE site_path_rules (
  site TEXT NOT NULL REFERENCES sites (name) ON DELETE CASCADE,
  path_prefix TEXT NOT NULL CHECK (substr(path_prefix, 1, 1) = '/'),
  visibility TEXT NOT NULL
    CHECK (visibility IN ('public', 'invited', 'private')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (site, path_prefix)
);

-- メールアドレス単位の招待。viewer は閲覧のみ、editor はデプロイ・ロールバックも可。
-- email は小文字に正規化して保存する。
CREATE TABLE site_invitations (
  site TEXT NOT NULL REFERENCES sites (name) ON DELETE CASCADE,
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('viewer', 'editor')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (site, email)
);

CREATE INDEX site_invitations_email ON site_invitations (email);

-- API トークン。平文は発行時に一度だけ返し、ここには SHA-256（hex）だけを持つ。
-- namespaces: 書けるサイト名のパターン（JSON 配列。"*" / "name" / "prefix-*"）
-- scopes: deploy（作成・デプロイ・ロールバック）/ share（公開範囲・招待）/ admin（全権）
CREATE TABLE tokens (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  owner_email TEXT,
  namespaces TEXT NOT NULL DEFAULT '[]',
  scopes TEXT NOT NULL DEFAULT '["deploy"]',
  created_at TEXT NOT NULL,
  expires_at TEXT,
  last_used_at TEXT,
  revoked_at TEXT
);

-- 監査ログ。誰が（token / email）・いつ・何を（action / site / detail）したか。
-- サイトやトークンが消えても残すため外部キーは張らない。
CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  token_id TEXT,
  actor_email TEXT,
  action TEXT NOT NULL,
  site TEXT,
  detail TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX audit_log_site_at ON audit_log (site, at);
CREATE INDEX audit_log_at ON audit_log (at);
