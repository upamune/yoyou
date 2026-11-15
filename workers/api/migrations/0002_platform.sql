-- プラットフォーム API（サイトのページから使う DB / File / Identity）のスキーマ。
-- どの表もサイト名を主キーの先頭に持ち、他サイトの行には触れない（名前空間の分離）。
-- サイトを消したら一緒に消えるよう sites に外部キーを張る。

-- Database API: スキーマレスなドキュメント。data は JSON オブジェクトの文字列。
-- created_by / updated_by は書いた閲覧者のメールアドレス（API の応答には出さない）。
CREATE TABLE db_documents (
  site TEXT NOT NULL REFERENCES sites (name) ON DELETE CASCADE,
  collection TEXT NOT NULL,
  id TEXT NOT NULL,
  data TEXT NOT NULL CHECK (json_valid(data) AND json_type(data) = 'object'),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  created_by TEXT,
  updated_by TEXT,
  PRIMARY KEY (site, collection, id)
);

-- 既定の並び（作成順）で一覧するための索引。
CREATE INDEX db_documents_created ON db_documents (site, collection, created_at);

-- File uploads: 本体は R2 の uploads/<site>/<id>、ここは一覧と配信用のメタデータ。
CREATE TABLE site_files (
  site TEXT NOT NULL REFERENCES sites (name) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size >= 0),
  created_at TEXT NOT NULL,
  created_by TEXT,
  PRIMARY KEY (site, id)
);

CREATE INDEX site_files_created ON site_files (site, created_at);

-- Identity: Access の JWT はメールアドレスしか持たないので、表示名は本人が登録する。
-- サイトごとに持つ（全サイト共通にすると、どのサイトのページの JS からでも
-- 閲覧者の名前を書き換えられ、それが他のサイトにも出てしまうため）。email は小文字。
CREATE TABLE profiles (
  site TEXT NOT NULL REFERENCES sites (name) ON DELETE CASCADE,
  email TEXT NOT NULL,
  display_name TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (site, email)
);
