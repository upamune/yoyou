-- サイトログインの単回使用認可コードとホスト限定セッション（docs/DELIVERY.md）。
-- 管理ホスト（admin.<BASE_DOMAIN>）で ADMIN_ACCESS_AUD の Access 認証を終えた閲覧者に
-- 短命・単回使用の認可コードを発行し、サイト側コールバック（/_yoyou/auth）で原子的に消費して
-- そのホスト専用の不透明セッション（ys_…）へ引き換える。
CREATE TABLE site_auth_codes (
  code_hash TEXT PRIMARY KEY NOT NULL,
  host TEXT NOT NULL,
  state_hash TEXT NOT NULL,
  email TEXT NOT NULL,
  session_expires_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  consumed_at TEXT,
  session_token_hash TEXT
);

CREATE INDEX site_auth_codes_expires ON site_auth_codes (expires_at);

CREATE TABLE site_sessions (
  token_hash TEXT PRIMARY KEY NOT NULL,
  host TEXT NOT NULL,
  email TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX site_sessions_expires ON site_sessions (expires_at);
