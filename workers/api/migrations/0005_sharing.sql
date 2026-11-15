-- 共有の拡張: パス単位の招待・招待リンク・管理セッション（docs/API.md / docs/DELIVERY.md）。

-- パス単位の招待。パス規則（site_path_rules）に紐づき、その規則が当たるファイル（そのパス配下）でだけ
-- サイト単位の招待と同じ viewer / editor として扱う。規則を外すと一緒に消える。email は小文字。
CREATE TABLE site_path_invitations (
  site TEXT NOT NULL REFERENCES sites (name) ON DELETE CASCADE,
  path_prefix TEXT NOT NULL,
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('viewer', 'editor')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (site, path_prefix, email),
  FOREIGN KEY (site, path_prefix)
    REFERENCES site_path_rules (site, path_prefix) ON DELETE CASCADE
);

CREATE INDEX site_path_invitations_email ON site_path_invitations (email);

-- 招待リンク。平文のトークンは発行時に一度だけ返し、ここには SHA-256（hex）だけを持つ。
-- 参加（配信 Worker の /_yoyou/join/<token>）で、ログインした閲覧者のメールを対象
-- （サイト、または path_prefix のパス規則）の招待に加え、use_count を 1 つ進める。
-- 対象が消えた（サイトを消した・作り直した、パス規則を外した・作り直した）ことを見分けられるよう、
-- 外部キーは張らずに対象の代（site_incarnation = sites.created_at、rule_incarnation =
-- site_path_rules.created_at）を持つ。サイトを消しても行は残る（監査ログと同じ扱い）。
-- join_nonce は参加の batch の中で「この参加が回数を進めた」ことを後続の文に伝える使い捨ての値。
CREATE TABLE site_invite_links (
  id TEXT PRIMARY KEY NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  site TEXT NOT NULL,
  site_incarnation TEXT NOT NULL,
  path_prefix TEXT,
  rule_incarnation TEXT,
  role TEXT NOT NULL CHECK (role IN ('viewer', 'editor')),
  max_uses INTEGER NOT NULL CHECK (max_uses > 0),
  use_count INTEGER NOT NULL DEFAULT 0 CHECK (use_count >= 0),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_by_token TEXT,
  created_by_email TEXT,
  revoked_at TEXT,
  join_nonce TEXT,
  CHECK ((path_prefix IS NULL) = (rule_incarnation IS NULL))
);

CREATE INDEX site_invite_links_site ON site_invite_links (site, created_at);

-- トークンの種類。api: 管理者が発行する従来のトークン。session: POST /v1/session で
-- Access の JWT と引き換えに発行する短命の管理トークン（id は ses_…）。
ALTER TABLE tokens ADD COLUMN kind TEXT NOT NULL DEFAULT 'api'
  CHECK (kind IN ('api', 'session'));

CREATE INDEX tokens_kind_expires ON tokens (kind, expires_at);
